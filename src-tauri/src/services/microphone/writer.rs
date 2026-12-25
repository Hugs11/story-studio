//! Fil d'écriture : vide l'anneau et appelle `RecordingJournal::append`.
//!
//! Le rappel audio ne touche jamais au disque : tout passe par ce fil, qui peut
//! attendre une barrière `fsync` (dizaines de millisecondes sous macOS) sans que le
//! son se perde, tant que l'anneau (10 s de son) ne déborde pas. Le fil s'arrête quand
//! l'arrêt est demandé (et l'anneau vidé) ou à la première cause d'interruption :
//! débordement, flux en erreur, micro silencieux depuis trop longtemps, veille du
//! système, écriture impossible. Dans tous les cas ce qui est écrit reste finalisable.
use super::failure::Failure;
use super::pause::{PauseGate, Splice};
use super::source::StreamState;
use crate::services::project_files::RecordingJournal;
use crate::support::user_message::UserMessage;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant, SystemTime};

/// Réglages du fil d'écriture (surchargés par les tests pour aller vite).
#[derive(Clone, Copy)]
pub(crate) struct WriterConfig {
    /// Attente quand l'anneau est vide.
    pub poll: Duration,
    /// Durée sans aucun échantillon après laquelle la prise est déclarée coupée.
    pub stall_timeout: Duration,
    /// Saut de l'horloge murale entre deux tours (veille du système) qui arrête la prise.
    pub clock_jump: Duration,
    /// Intervalle minimal entre deux notifications de progression.
    pub progress_every: Duration,
    /// Durée de son tout à zéro avant de signaler un micro muet.
    pub silence_window: Duration,
}

impl Default for WriterConfig {
    fn default() -> Self {
        Self {
            poll: Duration::from_millis(10),
            stall_timeout: Duration::from_secs(5),
            clock_jump: Duration::from_secs(5),
            progress_every: Duration::from_millis(250),
            silence_window: Duration::from_secs(2),
        }
    }
}

/// Progression notifiée à l'interface.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct Progress {
    pub samples: u64,
    /// Rien que des zéros depuis `silence_window` : micro coupé ou accès refusé en silence.
    pub silent: bool,
    pub clipping: bool,
}

/// Une seconde glissante exacte, préallouée avant la boucle d'écriture.
struct ClippingWindow {
    frames: Box<[bool]>,
    next: usize,
    clipped: usize,
    threshold: usize,
}

impl ClippingWindow {
    fn new(sample_rate: u32) -> Self {
        // Une fréquence nulle donnerait une fenêtre vide, et `push` paniquerait.
        let frames_per_second = (sample_rate as usize).max(1);
        Self {
            frames: vec![false; frames_per_second].into_boxed_slice(),
            next: 0,
            clipped: 0,
            // Le voyant d'écrêtage d'Audacity (Meter Toolbar) se réfère à la pleine
            // échelle. Ici on exige 1 % de la seconde, soit 10 ms cumulées, pour
            // écarter les pics brefs. Le seuil reste fixe au début de la prise.
            threshold: frames_per_second.div_ceil(100),
        }
    }

    fn push(&mut self, clipped: bool) {
        let oldest = &mut self.frames[self.next];
        self.clipped -= usize::from(*oldest);
        self.clipped += usize::from(clipped);
        *oldest = clipped;
        self.next += 1;
        if self.next == self.frames.len() {
            self.next = 0;
        }
    }

    fn active(&self) -> bool {
        self.clipped >= self.threshold
    }
}

pub(crate) struct WriterOutcome {
    pub journal: RecordingJournal,
    /// Cause de l'arrêt si la prise s'est interrompue d'elle-même.
    pub interruption: Option<UserMessage>,
}

pub(crate) struct WriterInput {
    pub journal: RecordingJournal,
    pub gate: Arc<PauseGate>,
    pub stream: Arc<StreamState>,
    pub stop: Arc<AtomicBool>,
    pub sample_rate: u32,
    pub config: WriterConfig,
}

pub(crate) fn run(input: WriterInput, on_progress: &mut dyn FnMut(Progress)) -> WriterOutcome {
    let WriterInput {
        mut journal,
        gate,
        stream,
        stop,
        sample_rate,
        config,
    } = input;
    let silence_samples = (config.silence_window.as_secs_f64() * sample_rate as f64) as u64;
    let mut buffer = vec![0_i16; sample_rate.max(8_000) as usize / 4];
    let mut clipping = ClippingWindow::new(sample_rate);
    let mut splice = Splice::new(sample_rate);
    let mut last_data = Instant::now();
    let mut last_progress: Option<Instant> = None;
    let mut last_reported = Progress {
        samples: 0,
        silent: false,
        clipping: false,
    };
    let mut heard_sound = false;
    let mut last_wall = SystemTime::now();
    let mut last_mono = Instant::now();
    let mut interruption = None;

    loop {
        let (count, paused) = gate.pop_captured(&mut buffer, |clipped| clipping.push(clipped));
        if count > 0 {
            let block = &mut buffer[..count];
            let written = if !paused {
                splice.kept(block);
                heard_sound |= block.iter().any(|sample| *sample != 0);
                journal.append(block)
            } else if splice.skipped() {
                // La pause peut durer : tout ce qui la précède va sur le disque maintenant.
                journal.sync()
            } else {
                Ok(())
            };
            if let Err(message) = written {
                interruption = Some(UserMessage::from(message));
                break;
            }
            last_data = Instant::now();
        } else {
            // L'anneau est vide : c'est le moment de chercher pourquoi la prise s'arrêterait.
            // Le débordement passe avant l'ordre d'arrêt : il se dit même si l'utilisateur
            // arrête juste après.
            if gate.overflowed() {
                interruption = Some(Failure::Overflow.message());
                break;
            }
            if stop.load(Ordering::Acquire) {
                break;
            }
            if let Some(failure) = stream.failure() {
                interruption = Some(failure.message());
                break;
            }
            if last_data.elapsed() >= config.stall_timeout {
                interruption = Some(Failure::SignalLost.message());
                break;
            }
            std::thread::sleep(config.poll);
        }
        // Une mise en veille fige l'horloge monotone (Linux, macOS) sans arrêter l'horloge
        // murale : seul cet écart la trahit. Une écriture lente (`fsync` sur un partage
        // réseau) fait avancer les deux horloges d'autant et n'y ressemble pas.
        let (wall, mono) = (SystemTime::now(), Instant::now());
        if slept(last_wall, wall, last_mono, mono, config.clock_jump) {
            interruption = Some(Failure::SignalLost.message());
            break;
        }
        last_wall = wall;
        last_mono = mono;

        let progress = Progress {
            samples: journal.sample_count(),
            silent: !heard_sound && journal.sample_count() >= silence_samples,
            clipping: clipping.active(),
        };
        let due = last_progress.is_none_or(|at| at.elapsed() >= config.progress_every);
        if due && progress != last_reported {
            on_progress(progress.clone());
            last_reported = progress;
            last_progress = Some(Instant::now());
        }
    }
    let (xruns, rerouted) = stream.notices();
    if xruns + rerouted > 0 {
        // Journalisé ici, jamais depuis le rappel audio (fil temps réel).
        log::warn!(target: "recording", "Microphone stream notices: {xruns} xrun(s), {rerouted} reroute(s)");
    }
    WriterOutcome {
        journal,
        interruption,
    }
}

/// Vrai si l'horloge murale a avancé d'au moins `threshold` de plus que l'horloge
/// monotone entre deux tours : le processus a dormi.
pub(crate) fn slept(
    wall_before: SystemTime,
    wall_now: SystemTime,
    mono_before: Instant,
    mono_now: Instant,
    threshold: Duration,
) -> bool {
    let wall = wall_now.duration_since(wall_before).unwrap_or_default();
    let mono = mono_now.duration_since(mono_before);
    wall.saturating_sub(mono) >= threshold
}

#[cfg(test)]
mod window_tests {
    use super::ClippingWindow;

    #[test]
    fn a_zero_sample_rate_does_not_panic() {
        let mut window = ClippingWindow::new(0);
        window.push(true);
        assert!(window.active());
        window.push(false);
        assert!(!window.active());
    }
}
