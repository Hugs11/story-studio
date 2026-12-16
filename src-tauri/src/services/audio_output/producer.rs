//! Producteur : le fil qui lit la session et remplit la file, hors du rappel audio.
//!
//! Un seul fil, une seule lecture à la fois. Une invalidation (génération) arrête
//! la lecture en cours au prochain morceau ; une lecture bloquée dans un décodeur
//! figé retarde la suivante, jamais l'extinction du son (qui ne dépend que du rappel).
//!
//! Sens et vitesse se décident ici, jamais dans le rappel : la vitesse ×N est un
//! rééchantillonnage de la sortie de la session comme une source à 44 100 × N Hz ; l'arrière rend
//! des blocs **en avant** (`session.render`), les inverse trame par trame, puis les rééchantillonne
//! en continu. Une plage s'arrête au producteur (il cesse de produire à sa borne).

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, Receiver, Sender};
use std::sync::Arc;
use std::thread::JoinHandle;
use std::time::Duration;

use super::backend::StreamFormat;
use super::callback::Shared;
use super::resample::Resampler;
use super::ring::FrameRing;
use super::session::{OutputError, PcmSession};

/// Fréquence de la ligne de temps de l'atelier.
pub(super) const SOURCE_RATE: u32 = 44_100;
/// Attente quand la file est pleine.
const FULL_WAIT: Duration = Duration::from_millis(1);
/// Sortie d'un bloc d'arrière, à 44,1 kHz : une demi-seconde (le premier son arrière n'attend pas le
/// rendu de plusieurs secondes de source).
const REVERSE_BLOCK_OUT_FRAMES: u64 = 22_050;
/// Plus grand bloc de source rendu pour l'arrière (à ×8) : mémoire bornée, quatre secondes de source.
pub(super) const MAX_REVERSE_BLOCK_FRAMES: u64 = REVERSE_BLOCK_OUT_FRAMES * 8;

/// Trames de source d'un bloc d'arrière à la vitesse `rate` : une demi-seconde de sortie.
pub(super) fn reverse_block_frames(rate: u32) -> u64 {
    MAX_REVERSE_BLOCK_FRAMES / 8 * u64::from(rate.clamp(1, 8))
}

/// Sens et vitesse de lecture d'une génération.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) struct Motion {
    pub reverse: bool,
    pub rate: u32,
}

impl Motion {
    pub(super) const NORMAL: Self = Self {
        reverse: false,
        rate: 1,
    };
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) struct SessionInfo {
    pub channels: usize,
    pub length: u64,
    pub random_access: bool,
}

pub(super) struct RenderJob {
    pub generation: u32,
    pub start: u64,
    pub cancel: Arc<AtomicBool>,
    pub ring: Arc<FrameRing>,
    pub format: StreamFormat,
    pub motion: Motion,
    /// Fin de plage (trame de source exclue) : le producteur cesse de produire ici.
    pub stop_at: Option<u64>,
}

enum Command {
    Load(
        Box<dyn PcmSession>,
        Arc<AtomicBool>,
        Sender<Result<SessionInfo, OutputError>>,
    ),
    Unload,
    /// Remplace la session par une autre déjà préparée (mise à jour de la recette).
    Swap(Box<dyn PcmSession>),
    Render(RenderJob),
    Shutdown,
}

pub(super) struct Producer {
    commands: Sender<Command>,
    thread: Option<JoinHandle<()>>,
}

impl Producer {
    pub(super) fn spawn(shared: Arc<Shared>) -> Self {
        let (commands, inbox) = mpsc::channel();
        let thread = std::thread::Builder::new()
            .name("audio-output-producer".into())
            .spawn(move || run(&shared, &inbox))
            .expect("audio output producer thread");
        Self {
            commands,
            thread: Some(thread),
        }
    }

    /// Démarre la préparation et fournit le canal sur lequel arrivera sa forme.
    pub(super) fn begin_load(
        &self,
        session: Box<dyn PcmSession>,
        cancel: Arc<AtomicBool>,
    ) -> Result<Receiver<Result<SessionInfo, OutputError>>, OutputError> {
        let (reply, answer) = mpsc::channel();
        self.commands
            .send(Command::Load(session, cancel, reply))
            .map_err(|_| OutputError::Closed)?;
        Ok(answer)
    }

    pub(super) fn unload(&self) {
        let _ = self.commands.send(Command::Unload);
    }

    /// Installe `session` (déjà préparée par l'appelant) à la place de l'actuelle : la lecture en
    /// cours, invalidée avant ou après, finit d'abord ; les rendus suivants lisent la nouvelle.
    pub(super) fn swap(&self, session: Box<dyn PcmSession>) -> Result<(), OutputError> {
        self.commands
            .send(Command::Swap(session))
            .map_err(|_| OutputError::Closed)
    }

    pub(super) fn render(&self, job: RenderJob) -> Result<(), OutputError> {
        self.commands
            .send(Command::Render(job))
            .map_err(|_| OutputError::Closed)
    }
}

impl Producer {
    /// Arrête le fil producteur et le joint (la session courante est lâchée) ; idempotent.
    pub(super) fn stop(&mut self) {
        let _ = self.commands.send(Command::Shutdown);
        if let Some(thread) = self.thread.take() {
            let _ = thread.join();
        }
    }
}

impl Drop for Producer {
    fn drop(&mut self) {
        self.stop();
    }
}

fn run(shared: &Shared, inbox: &Receiver<Command>) {
    let mut session: Option<Box<dyn PcmSession>> = None;
    while let Ok(command) = inbox.recv() {
        match command {
            Command::Shutdown => return,
            Command::Unload => session = None,
            Command::Swap(next) => session = Some(next),
            Command::Load(mut next, cancel, reply) => {
                session = None;
                if cancel.load(Ordering::Acquire) {
                    let _ = reply.send(Err(OutputError::Session("cancelled".into())));
                    continue;
                }
                let outcome = next.prepare(&cancel).map(|()| SessionInfo {
                    channels: next.channels(),
                    length: next.length(),
                    random_access: next.random_access(),
                });
                if outcome.is_ok() && !cancel.load(Ordering::Acquire) {
                    session = Some(next);
                }
                let _ = reply.send(outcome);
            }
            Command::Render(job) => {
                if let Some(session) = session.as_mut() {
                    render(shared, session.as_mut(), &job);
                }
            }
        }
    }
}

/// Reprend les canaux du PCM dans la disposition du périphérique : un son mono sort
/// à gauche et à droite, un son stéréo sur les deux premiers canaux, le reste est muet.
fn map_channels(input: &[f32], from: usize, to: usize, output: &mut Vec<f32>) {
    output.clear();
    if from == to {
        output.extend_from_slice(input);
        return;
    }
    for frame in input.chunks_exact(from) {
        if (from, to) == (2, 1) {
            output.push((frame[0] + frame[1]) / 2.0);
            continue;
        }
        for channel in 0..to {
            output.push(match (from, channel) {
                (1, 0 | 1) => frame[0],
                (_, c) if c < from => frame[c],
                _ => 0.0,
            });
        }
    }
}

/// Pousse tout dans la file en attendant de la place. Faux si la génération est périmée.
fn push_all(shared: &Shared, job: &RenderJob, samples: &[f32]) -> bool {
    let channels = job.format.channels;
    let mut offset = 0;
    while offset < samples.len() {
        if job.cancel.load(Ordering::Acquire)
            || shared.generation.load(Ordering::Acquire) != job.generation
        {
            return false;
        }
        let written = job.ring.push(job.generation, &samples[offset..]);
        offset += written * channels;
        if written == 0 {
            std::thread::sleep(FULL_WAIT);
        }
    }
    true
}

/// Ce que le producteur fait d'un morceau de la session : canaux du périphérique, vitesse,
/// puis la file (en attendant de la place).
struct Delivery<'a> {
    shared: &'a Shared,
    job: &'a RenderJob,
    source_channels: usize,
    resampler: Option<Resampler>,
    mapped: Vec<f32>,
    converted: Vec<f32>,
    /// Faux dès que la génération est périmée ou la lecture annulée.
    live: bool,
}

impl<'a> Delivery<'a> {
    fn new(shared: &'a Shared, job: &'a RenderJob, source_channels: usize) -> Self {
        // La vitesse ×N est un rééchantillonnage : la session est lue comme une source à 44 100 × N Hz.
        let input_rate = SOURCE_RATE * job.motion.rate;
        let resampler = (job.format.sample_rate != input_rate)
            .then(|| Resampler::new(input_rate, job.format.sample_rate, job.format.channels));
        Self {
            shared,
            job,
            source_channels,
            resampler,
            mapped: Vec::new(),
            converted: Vec::new(),
            live: true,
        }
    }

    fn push(&mut self, chunk: &[f32]) -> bool {
        map_channels(
            chunk,
            self.source_channels,
            self.job.format.channels,
            &mut self.mapped,
        );
        self.live = match self.resampler.as_mut() {
            Some(resampler) => {
                self.converted.clear();
                resampler.process(&self.mapped, &mut self.converted);
                push_all(self.shared, self.job, &self.converted)
            }
            None => push_all(self.shared, self.job, &self.mapped),
        };
        self.live
    }

    /// Vide la queue du rééchantillonneur (fin de lecture).
    fn finish(&mut self) {
        if let Some(resampler) = self.resampler.as_mut() {
            self.converted.clear();
            resampler.finish(&mut self.converted);
            self.live = push_all(self.shared, self.job, &self.converted);
        }
    }
}

/// En avant, de `start` à la fin du son ou à la fin de la plage.
fn render_forward(
    session: &mut dyn PcmSession,
    job: &RenderJob,
    delivery: &mut Delivery<'_>,
) -> Result<(), OutputError> {
    let channels = session.channels().max(1);
    let stop = job.stop_at;
    let mut at = job.start;
    session.render(job.start, &job.cancel, &mut |chunk| {
        let frames = (chunk.len() / channels) as u64;
        let keep = stop.map_or(frames, |end| end.saturating_sub(at).min(frames));
        at += frames;
        let alive = keep == 0 || delivery.push(&chunk[..keep as usize * channels]);
        alive && stop.is_none_or(|end| at < end)
    })
}

/// En arrière depuis `start` : des blocs rendus en avant, inversés trame par trame (canaux gardés),
/// du plus proche de `start` au début du son. Aucun trou ni répétition entre deux blocs.
fn render_reverse(
    session: &mut dyn PcmSession,
    job: &RenderJob,
    delivery: &mut Delivery<'_>,
) -> Result<(), OutputError> {
    let channels = session.channels().max(1);
    let block = reverse_block_frames(job.motion.rate);
    let mut end = job.start.min(session.length());
    let mut pcm: Vec<f32> = Vec::new();
    while end > 0 {
        if job.cancel.load(Ordering::Acquire) {
            return Ok(());
        }
        let begin = end.saturating_sub(block);
        let wanted = (end - begin) as usize * channels;
        pcm.clear();
        session.render(begin, &job.cancel, &mut |chunk| {
            let room = wanted - pcm.len();
            pcm.extend_from_slice(&chunk[..chunk.len().min(room)]);
            pcm.len() < wanted
        })?;
        if job.cancel.load(Ordering::Acquire) {
            return Ok(());
        }
        // Un fournisseur qui rend moins que prévu : du silence complète le bloc, pour que la
        // position et la durée restent justes.
        pcm.resize(wanted, 0.0);
        reverse_frames(&mut pcm, channels);
        if !delivery.push(&pcm) {
            return Ok(());
        }
        end = begin;
    }
    Ok(())
}

/// Inverse l'ordre des trames d'un bloc entrelacé.
fn reverse_frames(pcm: &mut [f32], channels: usize) {
    let frames = pcm.len() / channels;
    for first in 0..frames / 2 {
        let last = frames - 1 - first;
        for channel in 0..channels {
            pcm.swap(first * channels + channel, last * channels + channel);
        }
    }
}

fn render(shared: &Shared, session: &mut dyn PcmSession, job: &RenderJob) {
    if shared.generation.load(Ordering::Acquire) != job.generation {
        return;
    }
    // Tout ce qui est déjà en file vient d'une génération périmée.
    job.ring.discard_written();
    let mut delivery = Delivery::new(shared, job, session.channels());
    let result = if job.motion.reverse {
        render_reverse(session, job, &mut delivery)
    } else {
        render_forward(session, job, &mut delivery)
    };
    if !delivery.live
        || job.cancel.load(Ordering::Acquire)
        || shared.generation.load(Ordering::Acquire) != job.generation
    {
        return;
    }
    if result.is_ok() {
        delivery.finish();
        if delivery.live {
            shared
                .finished
                .store(u64::from(job.generation) + 1, Ordering::Release);
        }
    } else if let Err(error) = result {
        log::warn!(target: "audio_output", "render failed: {error}");
        shared.set_failure(job.generation, error.to_string());
    }
}

#[cfg(test)]
mod reverse_tests {
    use super::reverse_frames;

    #[test]
    fn reverse_frames_keeps_the_channel_order_inside_each_frame() {
        // Deux canaux entrelacés : L monte (1, 2, 3, 4, 5), R descend (-1, -2, -3, -4, -5).
        let mut pcm = [1.0, -1.0, 2.0, -2.0, 3.0, -3.0, 4.0, -4.0, 5.0, -5.0];
        reverse_frames(&mut pcm, 2);
        assert_eq!(pcm, [5.0, -5.0, 4.0, -4.0, 3.0, -3.0, 2.0, -2.0, 1.0, -1.0]);
        // Nombre de trames pair.
        let mut even = [1.0, -1.0, 2.0, -2.0];
        reverse_frames(&mut even, 2);
        assert_eq!(even, [2.0, -2.0, 1.0, -1.0]);
    }
}
