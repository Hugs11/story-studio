//! Sortie témoin : un pilote factice qui enregistre les trames livrées au rappel.
//!
//! C'est le contrôle « bits jusqu'au rappel » : ce que le rappel a rendu est
//! exactement ce qui serait parti vers la carte. Deux modes :
//! - manuel : le test appelle `pull(trames)` quand il veut (déterministe) ;
//! - cadencé : un fil tire `trames` toutes les `période` (simule le temps réel d'une
//!   carte, pour les tests de gestes).
//!
//! Jamais choisie dans un paquet livré : voir `select_backend`.
// Les accesseurs d'inspection ne servent qu'aux tests.
#![cfg_attr(not(test), allow(dead_code))]

use std::sync::atomic::{AtomicBool, AtomicU32, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::JoinHandle;
use std::time::Duration;

use super::backend::{
    AudioCallback, CallbackFactory, EventSink, OpenedStream, OutputBackend, OutputFailure,
    StreamEvent, StreamFormat,
};

/// Ce que l'E2E lit de la sortie témoin.
#[derive(Debug, Clone, PartialEq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct WitnessSummary {
    pub sample_rate: u32,
    pub recorded_frames: usize,
    pub non_zero_frames: usize,
    /// Valeur efficace du premier canal sur les trames non nulles.
    pub rms: f32,
    /// Fréquence dominante (passages par zéro du premier canal entre la première et la
    /// dernière trame non nulle) ; absente sans signal.
    pub dominant_hz: Option<f32>,
    pub last_non_zero_frame: Option<usize>,
    /// Silence qui termine l'enregistrement, en millisecondes (l'horloge est celle des trames).
    pub silent_for_ms: Option<u64>,
    /// La fenêtre a atteint son plafond : la suite n'est plus enregistrée.
    pub full: bool,
}

impl WitnessSummary {
    fn of(samples: &[f32], channels: usize, rate: u32, cap: usize) -> Self {
        let frames: Vec<&[f32]> = samples.chunks_exact(channels).collect();
        let active = |frame: &&[f32]| frame.iter().any(|v| *v != 0.0);
        let first = frames.iter().position(active);
        let last = frames.iter().rposition(active);
        let non_zero_frames = frames.iter().filter(|f| active(f)).count();
        let (rms, dominant_hz) = match (first, last) {
            (Some(first), Some(last)) => {
                let span = &frames[first..=last];
                let energy: f64 = span.iter().map(|f| f64::from(f[0]) * f64::from(f[0])).sum();
                let mut crossings = 0_u32;
                let mut sign = 0_i8;
                for frame in span {
                    let now = if frame[0] > 1e-3 {
                        1
                    } else if frame[0] < -1e-3 {
                        -1
                    } else {
                        0
                    };
                    if now != 0 {
                        if sign != 0 && now != sign {
                            crossings += 1;
                        }
                        sign = now;
                    }
                }
                let seconds = span.len() as f32 / rate as f32;
                (
                    (energy / span.len() as f64).sqrt() as f32,
                    (crossings > 0 && seconds > 0.0).then(|| crossings as f32 / 2.0 / seconds),
                )
            }
            _ => (0.0, None),
        };
        Self {
            sample_rate: rate,
            recorded_frames: frames.len(),
            non_zero_frames,
            rms,
            dominant_hz,
            last_non_zero_frame: last,
            silent_for_ms: last
                .map(|last| ((frames.len() - last - 1) as u64 * 1000) / u64::from(rate.max(1))),
            full: samples.len() >= cap,
        }
    }
}

struct Active {
    callback: AudioCallback,
    channels: usize,
}

struct Inner {
    format: StreamFormat,
    route: Mutex<String>,
    active: Mutex<Option<Active>>,
    recorded: Mutex<Vec<f32>>,
    record_cap: AtomicUsize,
    events: Mutex<Option<EventSink>>,
    opens: AtomicU32,
    fail_open: AtomicBool,
    /// Si présent, la prochaine ouverture attend sa levée (périphérique lent).
    open_hold: Mutex<Option<Arc<AtomicBool>>>,
    /// Vrai pendant qu'une ouverture attend `open_hold`.
    open_waiting: AtomicBool,
    /// Délai annoncé entre le rappel et la présentation, en microsecondes.
    latency_us: std::sync::atomic::AtomicU64,
}

#[derive(Clone)]
pub(crate) struct WitnessBackend {
    inner: Arc<Inner>,
    /// Si présent, un fil tire `(trames, période)` en continu à chaque ouverture.
    pump: Option<(usize, Duration)>,
}

impl WitnessBackend {
    pub(crate) fn new(sample_rate: u32, channels: usize) -> Self {
        Self {
            inner: Arc::new(Inner {
                format: StreamFormat {
                    sample_rate,
                    channels,
                },
                route: Mutex::new("witness-default".into()),
                active: Mutex::new(None),
                recorded: Mutex::new(Vec::new()),
                record_cap: AtomicUsize::new(usize::MAX),
                events: Mutex::new(None),
                opens: AtomicU32::new(0),
                fail_open: AtomicBool::new(false),
                open_hold: Mutex::new(None),
                open_waiting: AtomicBool::new(false),
                latency_us: std::sync::atomic::AtomicU64::new(5_000),
            }),
            pump: None,
        }
    }

    /// Délai de présentation annoncé au rappel (celui d'un pilote lent : 40 ms et plus).
    pub(crate) fn with_latency(self, latency: Duration) -> Self {
        self.inner
            .latency_us
            .store(latency.as_micros() as u64, Ordering::Relaxed);
        self
    }

    /// Tire `frames` trames toutes les `period`, comme une carte (temps réel).
    pub(crate) fn paced(mut self, frames: usize, period: Duration) -> Self {
        self.pump = Some((frames, period));
        self
    }

    /// Limite la mémoire de l'enregistrement (au-delà, les trames sont rendues mais
    /// pas conservées). Pour le binaire E2E et les longues séries.
    pub(crate) fn record_at_most(&self, samples: usize) {
        self.inner.record_cap.store(samples, Ordering::Relaxed);
    }

    /// Une trame tirée à la main : appelle le rappel, enregistre et rend les échantillons.
    pub(crate) fn pull(&self, frames: usize) -> Vec<f32> {
        pull(&self.inner, frames)
    }

    pub(crate) fn recorded(&self) -> Vec<f32> {
        self.inner.recorded.lock().unwrap().clone()
    }

    pub(crate) fn clear_recording(&self) {
        self.inner.recorded.lock().unwrap().clear();
    }

    /// Résumé de ce qui a été livré au rappel depuis le dernier `reset`. Avec `reset`,
    /// une nouvelle fenêtre d'enregistrement s'ouvre (le plafond de dix secondes
    /// s'applique à chaque fenêtre : un résumé figé après dix secondes ne prouve rien).
    pub(crate) fn summary(&self, reset: bool) -> WitnessSummary {
        let samples = {
            let mut recorded = self.inner.recorded.lock().unwrap();
            if reset {
                std::mem::take(&mut *recorded)
            } else {
                recorded.clone()
            }
        };
        WitnessSummary::of(
            &samples,
            self.inner.format.channels,
            self.inner.format.sample_rate,
            self.inner.record_cap.load(Ordering::Relaxed),
        )
    }

    pub(crate) fn opens(&self) -> u32 {
        self.inner.opens.load(Ordering::Relaxed)
    }

    pub(crate) fn is_open(&self) -> bool {
        self.inner.active.lock().unwrap().is_some()
    }

    pub(crate) fn set_route(&self, route: &str) {
        *self.inner.route.lock().unwrap() = route.into();
    }

    /// La prochaine ouverture attend que le drapeau rendu passe à vrai (périphérique lent).
    pub(crate) fn hold_next_open(&self) -> Arc<AtomicBool> {
        let hold = Arc::new(AtomicBool::new(false));
        *self.inner.open_hold.lock().unwrap() = Some(hold.clone());
        hold
    }

    /// Une ouverture est bloquée sur `hold_next_open`.
    pub(crate) fn open_is_waiting(&self) -> bool {
        self.inner.open_waiting.load(Ordering::Acquire)
    }

    pub(crate) fn fail_next_open(&self) {
        self.inner.fail_open.store(true, Ordering::Relaxed);
    }

    /// Simule la veille, le débranchement ou un changement de sortie par défaut.
    pub(crate) fn lose_device(&self) {
        let sink = self.inner.events.lock().unwrap().clone();
        if let Some(sink) = sink {
            sink(StreamEvent::Lost("witness device lost".into()));
        }
    }

    #[cfg(test)]
    pub(crate) fn xrun(&self) {
        if let Some(sink) = self.inner.events.lock().unwrap().as_ref() {
            sink(StreamEvent::Xrun);
        }
    }
}

fn pull(inner: &Inner, frames: usize) -> Vec<f32> {
    let mut active = inner.active.lock().unwrap();
    let Some(active) = active.as_mut() else {
        return Vec::new();
    };
    let mut buffer = vec![0.0_f32; frames * active.channels];
    (active.callback)(
        &mut buffer,
        Some(Duration::from_micros(
            inner.latency_us.load(Ordering::Relaxed),
        )),
    );
    let mut recorded = inner.recorded.lock().unwrap();
    let room = inner
        .record_cap
        .load(Ordering::Relaxed)
        .saturating_sub(recorded.len());
    recorded.extend_from_slice(&buffer[..buffer.len().min(room)]);
    buffer
}

struct Guard {
    inner: Arc<Inner>,
    stop: Arc<AtomicBool>,
    pump: Option<JoinHandle<()>>,
}

impl Drop for Guard {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Release);
        if let Some(pump) = self.pump.take() {
            let _ = pump.join();
        }
        *self.inner.active.lock().unwrap() = None;
        *self.inner.events.lock().unwrap() = None;
    }
}

impl OutputBackend for WitnessBackend {
    fn default_route(&self) -> Result<String, OutputFailure> {
        Ok(self.inner.route.lock().unwrap().clone())
    }

    fn open(
        &self,
        _preferred_rate: u32,
        callback: CallbackFactory,
        events: EventSink,
    ) -> Result<OpenedStream, OutputFailure> {
        if self.inner.fail_open.swap(false, Ordering::Relaxed) {
            return Err(OutputFailure::Open("witness refusal".into()));
        }
        let hold = self.inner.open_hold.lock().unwrap().take();
        if let Some(hold) = hold {
            self.inner.open_waiting.store(true, Ordering::Release);
            while !hold.load(Ordering::Acquire) {
                std::thread::sleep(Duration::from_millis(1));
            }
            self.inner.open_waiting.store(false, Ordering::Release);
        }
        let format = self.inner.format;
        let route = self.inner.route.lock().unwrap().clone();
        *self.inner.active.lock().unwrap() = Some(Active {
            callback: callback(format),
            channels: format.channels,
        });
        *self.inner.events.lock().unwrap() = Some(events);
        self.inner.opens.fetch_add(1, Ordering::Relaxed);
        let stop = Arc::new(AtomicBool::new(false));
        let pump = self.pump.map(|(frames, period)| {
            let inner = self.inner.clone();
            let stop = stop.clone();
            std::thread::spawn(move || {
                while !stop.load(Ordering::Acquire) {
                    std::thread::sleep(period);
                    pull(&inner, frames);
                }
            })
        });
        Ok(OpenedStream {
            format,
            route,
            guard: Box::new(Guard {
                inner: self.inner.clone(),
                stop,
                pump,
            }),
        })
    }
}
