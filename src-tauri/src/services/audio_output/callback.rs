//! Rappel audio : ce qui tourne sur le fil temps réel du pilote.
//!
//! Règles : aucune E/S, aucune allocation (tout est préalloué à la construction),
//! aucun verrou ; le seul état partagé est atomique. Un manque de données est du
//! silence **compté**. Une nouvelle génération (arrêt, déplacement, invalidation)
//! éteint le son en quelques millisecondes (rampe depuis la dernière trame livrée) :
//! aucune trame d'une génération périmée n'est lue après l'invalidation.

use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use super::ring::{FrameRing, Pop};

/// Durée de l'extinction après une invalidation.
pub(super) const FADE_OUT: Duration = Duration::from_millis(4);
/// Durée du fondu d'entrée d'un Play ou d'un saut au milieu d'un son (écoute seulement :
/// le rendu et le pack ne passent jamais par ici).
pub(super) const FADE_IN: Duration = Duration::from_millis(2);

/// Nombre de trames d'une rampe à la fréquence du flux (au moins une).
pub(super) fn ramp_frames(duration: Duration, sample_rate: u32) -> usize {
    ((duration.as_secs_f64() * f64::from(sample_rate)).round() as usize).max(1)
}

/// Gain de la `index`-ième trame d'un fondu d'entrée de `total` trames : rampe linéaire
/// de 0 (première trame) à `(total - 1) / total` ; la trame suivante est à pleine échelle.
pub(super) fn fade_in_gain(index: usize, total: usize) -> f32 {
    index as f32 / total as f32
}

/// Marque « la génération g démarre par un fondu d'entrée » : bit 32 levé, génération dessous.
const FADE_IN_FLAG: u64 = 1 << 32;

/// Ancre publiée pour l'interface : à l'instant `presentation_ns` (horloge de
/// `Shared::epoch`), la trame `frames` de la génération `generation` atteint la
/// sortie. La position à un instant ultérieur s'en déduit par interpolation.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub(crate) struct Anchor {
    pub generation: u32,
    /// Trames livrées de la génération avant le tampon en cours (fréquence du flux).
    pub frames: u64,
    pub presentation_ns: u64,
    pub delivered: u64,
}

/// État partagé entre le rappel, le producteur et les commandes. Tout est atomique.
pub(super) struct Shared {
    pub signal: Arc<super::signal::SignalControl>,
    pub epoch: Instant,
    /// Génération courante : tout geste qui coupe le son l'incrémente.
    pub generation: AtomicU32,
    pub suspend_epoch: AtomicU32,
    /// `FADE_IN_FLAG | génération` quand la génération a été lancée avec un fondu d'entrée.
    fade_in: AtomicU64,
    pub driver_xruns: AtomicU64,
    /// Génération dont le producteur a tout écrit (fin de source), plus un ; 0 = aucune.
    pub finished: AtomicU64,
    pub underrun_frames: AtomicU64,
    pub underrun_events: AtomicU64,
    /// Accusés de traitement et de fin de rampe, publiés après le tampon.
    pub observed_generation: AtomicU32,
    pub settled_generation: AtomicU32,
    // Ancre (verrou de séquence : impair = écriture en cours).
    anchor_seq: AtomicU64,
    anchor_generation: AtomicU32,
    anchor_frames: AtomicU64,
    anchor_presentation: AtomicU64,
    anchor_delivered: AtomicU64,
    /// Nombre de rappels reçus du pilote : diagnostic.
    pub callbacks: AtomicU64,
    pub callback_active: AtomicBool,
    /// Échec de la lecture en cours (génération, texte technique), hors du rappel.
    failure: Mutex<Option<(u32, String)>>,
}

impl Shared {
    pub(super) fn new() -> Arc<Self> {
        Arc::new(Self {
            signal: Arc::new(super::signal::SignalControl::default()),
            epoch: Instant::now(),
            generation: AtomicU32::new(0),
            suspend_epoch: AtomicU32::new(0),
            fade_in: AtomicU64::new(0),
            driver_xruns: AtomicU64::new(0),
            finished: AtomicU64::new(0),
            underrun_frames: AtomicU64::new(0),
            underrun_events: AtomicU64::new(0),
            observed_generation: AtomicU32::new(0),
            settled_generation: AtomicU32::new(0),
            anchor_seq: AtomicU64::new(0),
            anchor_generation: AtomicU32::new(0),
            anchor_frames: AtomicU64::new(0),
            anchor_presentation: AtomicU64::new(0),
            anchor_delivered: AtomicU64::new(0),
            callbacks: AtomicU64::new(0),
            callback_active: AtomicBool::new(false),
            failure: Mutex::new(None),
        })
    }

    /// Note l'échec du producteur pour la génération donnée ; la lecture s'arrête
    /// (la fin est marquée pour ne pas compter de sous-alimentation).
    pub(super) fn set_failure(&self, generation: u32, detail: String) {
        if let Ok(mut slot) = self.failure.lock() {
            *slot = Some((generation, detail));
        }
        self.finished
            .store(u64::from(generation) + 1, Ordering::Release);
    }

    pub(super) fn failure(&self, generation: u32) -> Option<String> {
        let slot = self.failure.lock().ok()?;
        slot.as_ref()
            .filter(|(failed, _)| *failed == generation)
            .map(|(_, detail)| detail.clone())
    }

    pub(super) fn now_ns(&self) -> u64 {
        self.epoch.elapsed().as_nanos() as u64
    }

    /// Incrémente la génération : tout ce qui est en file devient périmé. Rend la
    /// génération qui vient de se terminer.
    /// Incrémente la génération, en annonçant si la génération suivante démarre par un fondu
    /// d'entrée. L'annonce précède l'incrément : le rappel qui voit la nouvelle génération
    /// voit aussi son fondu. Appelée sous le verrou de contrôle (un seul écrivain).
    pub(super) fn invalidate_with_fade_in(&self, fade_in: bool) -> u32 {
        let next = self.generation.load(Ordering::SeqCst).wrapping_add(1);
        self.fade_in.store(
            if fade_in {
                FADE_IN_FLAG | u64::from(next)
            } else {
                0
            },
            Ordering::SeqCst,
        );
        self.generation.fetch_add(1, Ordering::SeqCst)
    }

    fn fade_in_requested(&self, generation: u32) -> bool {
        self.fade_in.load(Ordering::SeqCst) == FADE_IN_FLAG | u64::from(generation)
    }

    fn publish_anchor(&self, anchor: Anchor) {
        let seq = self.anchor_seq.load(Ordering::SeqCst);
        self.anchor_seq.store(seq + 1, Ordering::SeqCst);
        self.anchor_generation
            .store(anchor.generation, Ordering::SeqCst);
        self.anchor_frames.store(anchor.frames, Ordering::SeqCst);
        self.anchor_presentation
            .store(anchor.presentation_ns, Ordering::SeqCst);
        self.anchor_delivered
            .store(anchor.delivered, Ordering::SeqCst);
        self.anchor_seq.store(seq + 2, Ordering::SeqCst);
    }

    /// Dernière ancre cohérente (relit si une écriture était en cours).
    pub(super) fn anchor(&self) -> Anchor {
        loop {
            let before = self.anchor_seq.load(Ordering::SeqCst);
            if before % 2 == 1 {
                std::hint::spin_loop();
                continue;
            }
            let anchor = Anchor {
                generation: self.anchor_generation.load(Ordering::SeqCst),
                frames: self.anchor_frames.load(Ordering::SeqCst),
                delivered: self.anchor_delivered.load(Ordering::SeqCst),
                presentation_ns: self.anchor_presentation.load(Ordering::SeqCst),
            };
            if self.anchor_seq.load(Ordering::SeqCst) == before {
                return anchor;
            }
        }
    }
}

/// Le rappel proprement dit, possédé par le flux.
pub(super) struct CallbackCore {
    signal: super::signal::SignalVoice,
    shared: Arc<Shared>,
    ring: Arc<FrameRing>,
    lost: Arc<AtomicBool>,
    suspend_epoch: u32,
    channels: usize,
    fade_frames: usize,
    fade_in_frames: usize,
    /// Trames du fondu d'entrée déjà livrées (`fade_in_frames` = terminé ou sans fondu).
    fade_in_done: usize,
    sample_rate: u32,
    local_generation: u32,
    delivered: u64,
    /// Dernière trame livrée (point de départ de l'extinction).
    last: Box<[f32]>,
    frame: Box<[f32]>,
    fade_left: usize,
    in_underrun: bool,
    /// Vrai si la dernière trame rendue portait du son (sinon, rien à éteindre).
    sounding: bool,
}

impl CallbackCore {
    pub(super) fn new(
        shared: Arc<Shared>,
        ring: Arc<FrameRing>,
        lost: Arc<AtomicBool>,
        suspend_epoch: u32,
        channels: usize,
        sample_rate: u32,
    ) -> Self {
        let fade_frames = ramp_frames(FADE_OUT, sample_rate);
        let fade_in_frames = ramp_frames(FADE_IN, sample_rate);
        let local_generation = shared.generation.load(Ordering::Acquire);
        Self {
            signal: super::signal::SignalVoice::new(shared.signal.clone(), sample_rate, channels),
            shared,
            ring,
            lost,
            suspend_epoch,
            channels,
            fade_frames,
            fade_in_frames,
            fade_in_done: fade_in_frames,
            sample_rate,
            local_generation,
            delivered: 0,
            last: vec![0.0; channels].into_boxed_slice(),
            frame: vec![0.0; channels].into_boxed_slice(),
            fade_left: 0,
            in_underrun: false,
            sounding: false,
        }
    }

    /// Remplit `out` (trames entrelacées). `latency` : délai annoncé par le pilote
    /// entre ce rappel et le passage du premier échantillon à la sortie.
    pub(super) fn fill(&mut self, out: &mut [f32], latency: Option<Duration>) {
        self.shared.callback_active.store(true, Ordering::SeqCst);
        let channels = self.channels;
        let now = self.shared.now_ns();
        self.shared.callbacks.fetch_add(1, Ordering::Relaxed);
        let presentation = now + latency.map_or(0, |d| d.as_nanos() as u64);
        let mut anchor: Option<Anchor> = None;
        let mut continuous = false;
        for (index, frame_out) in out.chunks_exact_mut(channels).enumerate() {
            let current = self.shared.generation.load(Ordering::SeqCst);
            let suspended = self.shared.suspend_epoch.load(Ordering::Acquire) != self.suspend_epoch;
            let lost = self.lost.load(Ordering::Acquire);
            if current != self.local_generation {
                if let Some(prior) = anchor.take() {
                    self.shared.publish_anchor(prior);
                }
                continuous = false;
                self.local_generation = current;
                self.delivered = 0;
                self.fade_in_done = if self.shared.fade_in_requested(current) {
                    0
                } else {
                    self.fade_in_frames
                };
                if self.sounding {
                    self.fade_left = self.fade_frames;
                }
                self.sounding = false;
                self.in_underrun = false;
            }
            if suspended {
                self.fade_left = 0;
                self.sounding = false;
                frame_out.fill(0.0);
                continue;
            }
            if lost && self.sounding {
                self.fade_left = self.fade_frames;
                self.sounding = false;
            }
            if self.fade_left > 0 {
                let gain = self.fade_left as f32 / self.fade_frames as f32;
                for (slot, last) in frame_out.iter_mut().zip(self.last.iter()) {
                    *slot = last * gain;
                }
                self.fade_left -= 1;
                if self.fade_left == 0 {
                    self.last.fill(0.0);
                }
                continue;
            }
            if lost {
                frame_out.fill(0.0);
                continue;
            }
            match self.ring.pop_frame(current, &mut self.frame) {
                Pop::Frame => {
                    if !continuous {
                        anchor = Some(Anchor {
                            generation: current,
                            frames: self.delivered,
                            presentation_ns: presentation
                                + index as u64 * 1_000_000_000 / u64::from(self.sample_rate),
                            delivered: self.delivered,
                        });
                        continuous = true;
                    }
                    frame_out.copy_from_slice(&self.frame);
                    if self.fade_in_done < self.fade_in_frames {
                        let gain = fade_in_gain(self.fade_in_done, self.fade_in_frames);
                        frame_out.iter_mut().for_each(|slot| *slot *= gain);
                        self.fade_in_done += 1;
                    }
                    self.last.copy_from_slice(frame_out);
                    self.sounding = true;
                    self.delivered += 1;
                    if let Some(anchor) = anchor.as_mut() {
                        anchor.delivered = self.delivered;
                    }
                    self.in_underrun = false;
                }
                Pop::Empty => {
                    continuous = false;
                    frame_out.fill(0.0);
                    self.last.fill(0.0);
                    self.sounding = false;
                    let finished =
                        self.shared.finished.load(Ordering::Acquire) == u64::from(current) + 1;
                    if !finished && self.delivered > 0 {
                        self.shared.underrun_frames.fetch_add(1, Ordering::Relaxed);
                        if !self.in_underrun {
                            self.shared.underrun_events.fetch_add(1, Ordering::Relaxed);
                            self.in_underrun = true;
                        }
                    }
                }
            }
        }
        // Voix indépendante, après tous les fondus et hors de l'état de lecture.
        self.signal.mix(
            out,
            !self.lost.load(Ordering::Acquire)
                && self.shared.suspend_epoch.load(Ordering::Acquire) == self.suspend_epoch,
        );
        if let Some(anchor) = anchor {
            self.shared.publish_anchor(anchor);
        }
        self.shared
            .observed_generation
            .store(self.local_generation, Ordering::Release);
        if self.fade_left == 0 {
            self.shared
                .settled_generation
                .store(self.local_generation, Ordering::Release);
        }
        self.shared.callback_active.store(false, Ordering::SeqCst);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_gap_after_the_first_published_frames_is_counted_without_producer_ack() {
        let shared = Shared::new();
        let ring = Arc::new(FrameRing::new(4, 1));
        let mut callback = CallbackCore::new(
            shared.clone(),
            ring.clone(),
            Arc::new(AtomicBool::new(false)),
            0,
            1,
            44_100,
        );
        assert_eq!(ring.push(0, &[0.5, 0.25]), 2);
        let mut out = [0.0; 5];
        callback.fill(&mut out, None);
        assert_eq!(out, [0.5, 0.25, 0.0, 0.0, 0.0]);
        assert_eq!(shared.underrun_frames.load(Ordering::Relaxed), 3);
        assert_eq!(shared.underrun_events.load(Ordering::Relaxed), 1);
    }
}
