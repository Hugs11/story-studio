//! Adaptateurs PCM en flux pour le décodeur et l'encodeur.

use std::cell::RefCell;
use std::collections::HashMap;
use std::io::{self, BufRead, BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, ChildStdout, Command, ExitStatus, Stdio};
use std::sync::atomic::AtomicBool;
use std::sync::{Arc, Condvar, Mutex, MutexGuard, Weak};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use super::super::profile::{
    decoder_input, v1_channels, v1_decoder_command, v1_encoder_command, v1_quantize_frames,
};
use super::super::provider::{Attachment, Production};
use super::super::recipe::Source;
use super::super::source::POSITION_REGIONS;
use super::super::units::native_to_timeline;
use super::mix::FrameProvider;
use super::RenderStage::{Decode, Encode};
use super::{check_cancelled, RenderError, RenderOutput, RenderStage};
use crate::support::ffmpeg::apply_no_window;

const PCM_BYTES: usize = size_of::<f32>();

pub(in super::super) struct SourceMeasurement {
    pub native_rate: u32,
    pub channels: u16,
    pub native_length: u64,
    pub length: u64,
    pub decoder: String,
    pub position_markers: [Option<u64>; POSITION_REGIONS],
    pub positions_match: bool,
}

fn invalid_measurement() -> RenderError {
    io_error(Decode)(io::Error::new(
        io::ErrorKind::InvalidData,
        "unreadable FFmpeg frame metadata",
    ))
}

fn measure_native(
    path: &Path,
    stream: u32,
    ffmpeg: &Path,
    cancelled: &AtomicBool,
) -> Result<(u32, u16, u64, String), RenderError> {
    // framecrc donne les durées des paquets PCM en trames natives, même si
    // des horodatages sont discontinus. La taille donne le nombre de canaux.
    let mut process = Process::spawn(
        decoder_input(
            Command::new(ffmpeg).args([
                "-hide_banner",
                "-loglevel",
                "info",
                "-nostats",
                "-xerror",
                "-nostdin",
            ]),
            path,
        )
        .arg("-map")
        .arg(format!("0:a:{stream}"))
        .args(["-c:a", "pcm_f32le", "-f", "framecrc", "pipe:1"])
        .stdin(Stdio::null())
        .stdout(Stdio::piped()),
        Decode,
    )?;
    let stdout = process.take_stdout();
    let mut rate = None;
    let mut frames = 0u64;
    let mut bytes = 0u64;
    for line in BufReader::new(stdout).lines() {
        check_cancelled(cancelled)?;
        let line = line.map_err(io_error(Decode))?;
        if let Some(value) = line.strip_prefix("#sample_rate 0: ") {
            rate = value.trim().parse::<u32>().ok();
        } else if !line.starts_with('#') {
            let mut fields = line.split(',').skip(3);
            let mut number = || fields.next()?.trim().parse::<u64>().ok();
            frames += number().ok_or_else(invalid_measurement)?;
            bytes += number().ok_or_else(invalid_measurement)?;
        }
    }
    let stderr = process.finish(cancelled)?;
    let stderr = String::from_utf8_lossy(&stderr);
    let decoder = stderr
        .lines()
        .skip_while(|line| !line.starts_with("Stream mapping:"))
        .nth(1)
        .and_then(|line| line.split_once(" ("))
        .and_then(|(_, mapping)| mapping.split_once(" -> "))
        .map(|(decoder, _)| {
            decoder
                .split_once(" (")
                .map_or(decoder, |(codec, implementation)| {
                    let implementation = implementation.trim_end_matches(')');
                    if implementation == "native" {
                        codec
                    } else {
                        implementation
                    }
                })
        });
    let (Some(rate), Some(decoder)) = (rate, decoder) else {
        return Err(invalid_measurement());
    };
    let channels = bytes
        .checked_div(frames * PCM_BYTES as u64)
        .and_then(|value| u16::try_from(value).ok())
        .filter(|channels| *channels > 0)
        .ok_or_else(invalid_measurement)?;
    Ok((rate, channels, frames, decoder.to_owned()))
}

pub(in super::super) fn measure_source(
    path: &Path,
    stream: u32,
    ffmpeg: &Path,
    expected: &[Option<u64>; POSITION_REGIONS],
    cancelled: &AtomicBool,
) -> Result<SourceMeasurement, RenderError> {
    check_cancelled(cancelled)?;
    let path = std::path::absolute(path).map_err(io_error(Decode))?;
    let (native_rate, channels, native_length, decoder) =
        measure_native(&path, stream, ffmpeg, cancelled)?;
    let length = native_to_timeline(native_length, native_rate)
        .map_err(|error| io_error(Decode)(io::Error::other(error)))?;
    let output_channels = v1_channels(channels);
    let mut process = Process::spawn(
        v1_decoder_command(ffmpeg, &path, stream, native_rate, output_channels)
            .stdin(Stdio::null())
            .stdout(Stdio::piped()),
        Decode,
    )?;
    let mut stdout = process.take_stdout();
    let frame_bytes = PCM_BYTES * output_channels;
    let mut positions = PositionPeaks::new(length, *expected);
    let mut first = 0;
    let mut buffer = [0; 8192 * 2 * PCM_BYTES];
    while first < length {
        check_cancelled(cancelled)?;
        let count = (length - first).min(8192) as usize;
        let bytes = &mut buffer[..count * frame_bytes];
        if let Err(error) = stdout.read_exact(bytes) {
            process.finish(cancelled)?;
            return Err(io_error(Decode)(error));
        }
        positions.observe_frames(first, bytes, output_channels);
        first += count as u64;
    }
    // Le silence ajouté pour vider swr est hors de la longueur utile.
    io::copy(&mut stdout, &mut io::sink()).map_err(io_error(Decode))?;
    process.finish(cancelled)?;
    let (position_markers, positions_match) = positions.finish();
    Ok(SourceMeasurement {
        native_rate,
        channels,
        native_length,
        length,
        decoder,
        position_markers,
        positions_match,
    })
}

struct PositionPeaks {
    length: u64,
    /// Première trame après chaque quart : `region_end[r]` est la plus petite
    /// trame `f` telle que `f × 4 / length > r`.
    region_end: [u64; POSITION_REGIONS],
    expected: [Option<u64>; POSITION_REGIONS],
    peaks: [(u64, f32); POSITION_REGIONS],
    at_expected: [f32; POSITION_REGIONS],
}

/// Bits de signe et d'exposant : une valeur absolue au moins égale à l'infini
/// (infini ou NaN) n'est pas finie.
const F32_ABS: u32 = 0x7fff_ffff;
const F32_INFINITY: u32 = 0x7f80_0000;

impl PositionPeaks {
    fn new(length: u64, expected: [Option<u64>; POSITION_REGIONS]) -> Self {
        let regions = POSITION_REGIONS as u64;
        Self {
            length,
            region_end: std::array::from_fn(|region| {
                (region as u64 + 1).saturating_mul(length).div_ceil(regions)
            }),
            expected,
            peaks: [(0, 0.0); POSITION_REGIONS],
            at_expected: [0.0; POSITION_REGIONS],
        }
    }

    /// Même résultat que `observe` trame par trame avec, pour pic de trame, le
    /// maximum des valeurs absolues finies de ses canaux (0 au départ). Une
    /// boucle par indices, sans division par trame : le crate de l'app n'est pas
    /// optimisé en `tauri dev`, où la forme par itérateurs coûtait ~6 s pour
    /// 8 min. Pour des flottants positifs finis, l'ordre des bits (u32) est
    /// celui des valeurs : la comparaison se fait sur les bits, sans conversion.
    fn observe_frames(&mut self, first: u64, bytes: &[u8], channels: usize) {
        let frame_bytes = channels * PCM_BYTES;
        let frames = bytes.len() / frame_bytes;
        let mut index = 0;
        while index < frames {
            let frame = first + index as u64;
            let region = (frame * POSITION_REGIONS as u64 / self.length) as usize;
            let end = (self.region_end[region] - first).min(frames as u64) as usize;
            let expected = self.expected[region];
            let (mut peak_frame, peak) = self.peaks[region];
            let mut peak_bits = peak.to_bits();
            let mut at = index;
            while at < end {
                let mut offset = at * frame_bytes;
                let stop = offset + frame_bytes;
                let mut bits = 0u32;
                while offset < stop {
                    let sample = u32::from_le_bytes([
                        bytes[offset],
                        bytes[offset + 1],
                        bytes[offset + 2],
                        bytes[offset + 3],
                    ]) & F32_ABS;
                    if sample < F32_INFINITY && sample > bits {
                        bits = sample;
                    }
                    offset += PCM_BYTES;
                }
                if bits > peak_bits {
                    peak_bits = bits;
                    peak_frame = first + at as u64;
                }
                if expected == Some(first + at as u64) {
                    self.at_expected[region] = f32::from_bits(bits);
                }
                at += 1;
            }
            self.peaks[region] = (peak_frame, f32::from_bits(peak_bits));
            index = end;
        }
    }

    #[cfg(test)]
    fn observe(&mut self, frame: u64, amplitude: f32) {
        let region = (frame * POSITION_REGIONS as u64 / self.length) as usize;
        if amplitude > self.peaks[region].1 {
            self.peaks[region] = (frame, amplitude);
        }
        if self.expected[region] == Some(frame) {
            self.at_expected[region] = amplitude;
        }
    }

    fn finish(self) -> ([Option<u64>; POSITION_REGIONS], bool) {
        // Deux LSB s16 couvrent les petits écarts f32 observés sur les trois OS.
        // Un pic ex æquo après décodage valide encore sa position précédente.
        const TOLERANCE: f32 = 2.0 / 32768.0;
        let markers = self
            .peaks
            .map(|(frame, amplitude)| (amplitude > TOLERANCE).then_some(frame));
        // Un repère attendu dont le quart est devenu silencieux a disparu : 0 − 0
        // ne doit pas passer pour une concordance.
        let matches = self
            .peaks
            .iter()
            .zip(self.at_expected)
            .zip(self.expected)
            .all(|(((_, peak), previous), expected)| {
                *peak - previous <= TOLERANCE && (expected.is_none() || *peak > TOLERANCE)
            });
        (markers, matches)
    }
}

fn io_error(stage: RenderStage) -> impl FnOnce(io::Error) -> RenderError {
    move |error| RenderError::Io { stage, error }
}

/// Signal de récolte : levé par le propriétaire une fois le processus attendu et ses fils
/// joints (ou, pour une copie de travail, son fil terminé). Attendu hors de tout verrou.
#[derive(Default)]
pub(crate) struct Reaped {
    done: Mutex<bool>,
    changed: Condvar,
}

impl Reaped {
    pub(crate) fn mark(&self) {
        *self
            .done
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner()) = true;
        self.changed.notify_all();
    }

    #[cfg(test)]
    pub(crate) fn is_marked(&self) -> bool {
        *self
            .done
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// Faux si `deadline` passe avant le signal.
    pub(crate) fn wait(&self, deadline: Instant) -> bool {
        let mut done = self
            .done
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        while !*done {
            let Some(left) = deadline.checked_duration_since(Instant::now()) else {
                return false;
            };
            done = self
                .changed
                .wait_timeout(done, left)
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .0;
        }
        true
    }
}

/// Un processus et son signal de récolte (`Process::drop` le lève).
struct Tracked {
    child: Mutex<Child>,
    reaped: Reaped,
}

type SharedChild = Arc<Tracked>;

#[derive(Default)]
struct Registry {
    closed: bool,
    measurements: Vec<(Weak<crate::support::source_requests::Request>, Weak<Reaped>)>,
    attachments: Vec<Weak<Attachment>>,
    /// Tués par une coupure, attendus par `wait_reaped`.
    killed: Vec<Weak<Tracked>>,
    /// Copies de travail : une génération les conserve ; la révocation détache les
    /// lecteurs de cette prise et tue la production si aucun autre consommateur ne reste.
    watched: Vec<(Weak<Reaped>, Weak<Production>)>,
}

/// Registre des processus lancés par un rendu, pour les arrêter depuis un autre
/// fil quand une lecture ou une écriture de tube est bloquée (ffmpeg figé) :
/// un `read_exact` ne regarde pas l'indicateur d'annulation, la mort du
/// processus le débloque. Chaque entrée signale sa récolte ([`KillSwitch::wait_reaped`]).
#[derive(Clone, Default)]
pub(crate) struct KillSwitch(Arc<Mutex<Registry>>);

thread_local! {
    static KILL_SWITCH: RefCell<Option<KillSwitch>> = const { RefCell::new(None) };
}

pub(crate) struct KillSwitchGuard(());

impl Drop for KillSwitchGuard {
    fn drop(&mut self) {
        KILL_SWITCH.with_borrow_mut(|slot| *slot = None);
    }
}

fn lock_child(tracked: &Tracked) -> MutexGuard<'_, Child> {
    tracked
        .child
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

impl KillSwitch {
    /// Lecteur annexe sur une source vivante : annulation à la révocation, puis attente
    /// du propriétaire après récolte de l'outil et de ses tubes.
    pub(crate) fn watch_source_reader(
        &self,
        request: &Arc<crate::support::source_requests::Request>,
        done: &Arc<Reaped>,
    ) {
        let mut registry = self.registry();
        registry
            .measurements
            .retain(|(_, done)| done.strong_count() > 0);
        registry
            .measurements
            .push((Arc::downgrade(request), Arc::downgrade(done)));
        if registry.closed {
            request.cancel();
        }
    }

    #[cfg(test)]
    pub(crate) fn process_probe(&self) -> Box<dyn Fn() -> bool + Send> {
        let registry = self.registry();
        let children: Vec<_> = registry.killed.iter().filter_map(Weak::upgrade).collect();
        let copies: Vec<_> = registry
            .watched
            .iter()
            .filter_map(|(_, production)| {
                production
                    .upgrade()
                    .map(|production| production.process_probe())
            })
            .collect();
        assert!(
            !children.is_empty() || !copies.is_empty(),
            "aucun processus suivi"
        );
        Box::new(move || {
            children.iter().all(|child| {
                lock_child(child).try_wait().unwrap().is_some() && child.reaped.is_marked()
            }) && copies.iter().all(|probe| probe())
        })
    }

    pub(in super::super) fn attach(&self, attachment: &Arc<Attachment>) {
        let mut registry = self.registry();
        registry.attachments.retain(|weak| weak.strong_count() > 0);
        registry.attachments.push(Arc::downgrade(attachment));
        if registry.closed {
            attachment.release();
        }
    }

    /// Les processus lancés ensuite par ce fil sont enregistrés ; le garde
    /// retire l'enregistrement.
    pub(crate) fn install(&self) -> KillSwitchGuard {
        KILL_SWITCH.with_borrow_mut(|slot| *slot = Some(self.clone()));
        KillSwitchGuard(())
    }

    /// Registre installé sur ce fil, s'il y en a un.
    pub(crate) fn current() -> Option<Self> {
        KILL_SWITCH.with_borrow(Clone::clone)
    }

    fn registry(&self) -> MutexGuard<'_, Registry> {
        self.0
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn register(&self, child: &SharedChild) {
        let mut registry = self.registry();
        registry.killed.retain(|weak| weak.strong_count() > 0);
        registry.killed.push(Arc::downgrade(child));
        if registry.closed {
            let _ = lock_child(child).kill();
        }
    }

    /// Suit la récolte de la copie ; ses lecteurs sont révoqués séparément par `close`.
    pub(in super::super) fn watch(&self, reaped: &Arc<Reaped>, production: &Arc<Production>) {
        let mut registry = self.registry();
        registry.watched.retain(|(weak, _)| weak.strong_count() > 0);
        registry
            .watched
            .push((Arc::downgrade(reaped), Arc::downgrade(production)));
    }

    /// Ferme définitivement ce registre de demande ; tue aussi tout enfant
    /// enregistré après la fermeture. Son propriétaire attend chaque enfant.
    pub(crate) fn close(&self) {
        let attachments: Vec<_> = {
            let mut registry = self.registry();
            registry.closed = true;
            for (request, _) in &registry.measurements {
                if let Some(request) = request.upgrade() {
                    request.cancel();
                }
            }
            registry
                .attachments
                .iter()
                .filter_map(Weak::upgrade)
                .collect()
        };
        for attachment in attachments {
            attachment.release();
        }
        self.kill_all();
    }

    /// Tue les processus encore vivants ; leur propriétaire les attend.
    pub(crate) fn kill_all(&self) {
        let killed: Vec<_> = self
            .registry()
            .killed
            .iter()
            .filter_map(Weak::upgrade)
            .collect();
        for child in killed {
            let _ = lock_child(&child).kill();
        }
    }

    /// Attend, sans verrou du registre, que chaque entrée signale sa récolte. Une entrée
    /// lâchée l'a déjà signalée. Faux si `deadline` passe avant.
    pub(crate) fn wait_reaped(&self, deadline: Instant) -> bool {
        let measurements = self.registry().measurements.clone();
        let (killed, watched): (Vec<_>, Vec<_>) = {
            let registry = self.registry();
            (
                registry.killed.iter().filter_map(Weak::upgrade).collect(),
                registry.watched.clone(),
            )
        };
        measurements
            .iter()
            .all(|(_, done)| done.upgrade().is_none_or(|done| done.wait(deadline)))
            && killed.iter().all(|child| child.reaped.wait(deadline))
            && watched.iter().all(|(reaped, production)| {
                // Après close, les lecteurs de la prise sont détachés, même si leurs
                // objets vivent encore. Un lecteur restant appartient à un autre consommateur.
                production
                    .upgrade()
                    .is_some_and(|production| production.has_readers())
                    || reaped.upgrade().is_none_or(|reaped| reaped.wait(deadline))
            })
    }
}

pub(in super::super) struct Process {
    child: SharedChild,
    stderr: Option<JoinHandle<io::Result<Vec<u8>>>>,
    stage: RenderStage,
}

impl Process {
    pub(in super::super) fn spawn(
        command: &mut Command,
        stage: RenderStage,
    ) -> Result<Self, RenderError> {
        apply_no_window(command);
        let child = command
            .stderr(Stdio::piped())
            .spawn()
            .map_err(io_error(stage))?;
        let mut process = Self {
            child: Arc::new(Tracked {
                child: Mutex::new(child),
                reaped: Reaped::default(),
            }),
            stderr: None,
            stage,
        };
        KILL_SWITCH.with_borrow(|slot| {
            if let Some(switch) = slot {
                switch.register(&process.child);
            }
        });
        #[cfg(test)]
        super::ffmpeg_tests::child_started(stage, lock_child(&process.child).id());
        let mut pipe = lock_child(&process.child)
            .stderr
            .take()
            .expect("stderr capturé");
        process.stderr = Some(
            thread::Builder::new()
                .spawn(move || {
                    let mut text = Vec::new();
                    (&mut pipe).take(64 * 1024).read_to_end(&mut text)?;
                    io::copy(&mut pipe, &mut io::sink())?;
                    Ok(text)
                })
                .map_err(io_error(stage))?,
        );
        Ok(process)
    }

    pub(in super::super) fn take_stdout(&mut self) -> ChildStdout {
        lock_child(&self.child)
            .stdout
            .take()
            .expect("stdout capturé")
    }

    fn take_stdin(&mut self) -> ChildStdin {
        lock_child(&self.child).stdin.take().expect("stdin capturé")
    }

    fn poll(&mut self) -> Result<Option<ExitStatus>, RenderError> {
        lock_child(&self.child)
            .try_wait()
            .map_err(io_error(self.stage))
    }

    fn check_status(&mut self, status: ExitStatus) -> Result<Vec<u8>, RenderError> {
        let stderr = self
            .stderr
            .take()
            .expect("fil stderr")
            .join()
            .expect("drainage stderr")
            .map_err(io_error(self.stage))?;
        // Avec -n, ffmpeg peut signaler une sortie déjà existante au niveau
        // "error" sur stderr et rendre tout de même un code de sortie nul.
        if status.success() && (self.stage != Encode || stderr.is_empty()) {
            Ok(stderr)
        } else {
            Err(RenderError::Ffmpeg {
                stage: self.stage,
                status,
                stderr: String::from_utf8_lossy(&stderr).into_owned(),
            })
        }
    }

    pub(in super::super) fn finish(
        &mut self,
        cancelled: &AtomicBool,
    ) -> Result<Vec<u8>, RenderError> {
        loop {
            check_cancelled(cancelled)?;
            if let Some(status) = self.poll()? {
                return self.check_status(status);
            }
            thread::sleep(Duration::from_millis(10));
        }
    }
}

impl Drop for Process {
    fn drop(&mut self) {
        // Même si le bloc s'arrête avant la fin de la source ou si son voisin
        // échoue, chaque enfant est arrêté puis attendu avant de rendre la main.
        let mut child = lock_child(&self.child);
        let _ = child.kill();
        let _status = child.wait();
        #[cfg(test)]
        super::ffmpeg_tests::child_waited(self.stage, child.id(), _status);
        drop(child);
        if let Some(stderr) = self.stderr.take() {
            let _ = stderr.join();
        }
        self.child.reaped.mark();
    }
}

struct Decoder {
    process: Process,
    stdout: ChildStdout,
    position: u64,
}

impl Decoder {
    fn open(ffmpeg: &Path, path: &Path, source: &Source) -> Result<Self, RenderError> {
        let path = std::path::absolute(path).map_err(io_error(Decode))?;
        let channels = v1_channels(source.channels);
        let mut process = Process::spawn(
            v1_decoder_command(ffmpeg, &path, source.stream, source.native_rate, channels)
                .stdin(Stdio::null())
                .stdout(Stdio::piped()),
            Decode,
        )?;
        let stdout = process.take_stdout();
        Ok(Self {
            stdout,
            process,
            position: 0,
        })
    }

    fn read(&mut self, bytes: &mut [u8], cancelled: &AtomicBool) -> Result<(), RenderError> {
        check_cancelled(cancelled)?;
        if let Err(error) = self.stdout.read_exact(bytes) {
            check_cancelled(cancelled)?;
            if error.kind() == io::ErrorKind::UnexpectedEof {
                self.process.finish(cancelled)?;
            }
            return Err(io_error(Decode)(error));
        }
        Ok(())
    }
}

pub(super) struct DecoderProvider<'a, F> {
    ffmpeg: &'a Path,
    resolve: F,
    cancelled: &'a AtomicBool,
    // Garder l'identifiant après `last` pour refuser une seconde lecture.
    decoders: HashMap<String, Option<Decoder>>,
    /// Décodeurs libérés par un bloc fini, par source : un bloc suivant de la
    /// même source reprend celui dont la position ne dépasse pas sa première
    /// trame (jamais de retour en arrière). Un décodeur avance en rejetant des
    /// trames, comme un décodeur neuf : mêmes échantillons, sans re-décoder
    /// l'origine pour chaque bloc.
    idle: HashMap<String, Vec<Decoder>>,
    bytes: Vec<u8>,
}

/// Décodeurs en attente au plus (le plus avancé est abandonné : il resservira
/// le moins).
const MAX_IDLE_DECODERS: usize = 4;

impl<'a, F: FnMut(&Source) -> Option<PathBuf>> DecoderProvider<'a, F> {
    pub(super) fn new(ffmpeg: &'a Path, resolve: F, cancelled: &'a AtomicBool) -> Self {
        Self {
            ffmpeg,
            resolve,
            cancelled,
            decoders: HashMap::new(),
            idle: HashMap::new(),
            bytes: Vec::new(),
        }
    }

    fn take_idle(&mut self, source: &Source, first: u64) -> Option<Decoder> {
        let list = self.idle.get_mut(&source.id)?;
        let best = list
            .iter()
            .enumerate()
            .filter(|(_, decoder)| decoder.position <= first)
            .max_by_key(|(_, decoder)| decoder.position)
            .map(|(index, _)| index)?;
        Some(list.swap_remove(best))
    }

    fn park(&mut self, source: &Source, decoder: Decoder) {
        self.idle
            .entry(source.id.clone())
            .or_default()
            .push(decoder);
        let total: usize = self.idle.values().map(Vec::len).sum();
        if total > MAX_IDLE_DECODERS {
            let farthest = self
                .idle
                .iter()
                .flat_map(|(id, list)| {
                    list.iter()
                        .enumerate()
                        .map(move |(index, decoder)| (decoder.position, id.clone(), index))
                })
                .max();
            if let Some((_, id, index)) = farthest {
                if let Some(list) = self.idle.get_mut(&id) {
                    list.swap_remove(index);
                }
            }
        }
    }
}

impl<F: FnMut(&Source) -> Option<PathBuf>> FrameProvider for DecoderProvider<'_, F> {
    type Error = RenderError;

    fn read_frames(
        &mut self,
        block_id: &str,
        source: &Source,
        first: u64,
        samples: &mut [f32],
        last: bool,
    ) -> Result<(), Self::Error> {
        check_cancelled(self.cancelled)?;
        if let Some(slot) = self.decoders.get(block_id) {
            let expected = slot.as_ref().map(|decoder| decoder.position);
            if expected != Some(first) {
                return Err(RenderError::DecodeOrder {
                    block_id: block_id.to_owned(),
                    expected,
                    actual: first,
                });
            }
        } else {
            let decoder = if let Some(decoder) = self.take_idle(source, first) {
                decoder
            } else {
                let path = (self.resolve)(source);
                check_cancelled(self.cancelled)?;
                let path = path.ok_or_else(|| RenderError::UnresolvedSource(source.id.clone()))?;
                Decoder::open(self.ffmpeg, &path, source)?
            };
            self.decoders.insert(block_id.to_owned(), Some(decoder));
        }
        let slot = self.decoders.get_mut(block_id).expect("bloc ouvert");
        let decoder = slot.as_mut().expect("décodeur ouvert");
        let channels = v1_channels(source.channels);
        let frame_bytes = channels * PCM_BYTES;
        // Décoder depuis zéro et jeter les trames avant la première demandée.
        while decoder.position < first {
            let skip = (first - decoder.position).min(8192);
            self.bytes.resize(skip as usize * frame_bytes, 0);
            decoder.read(&mut self.bytes, self.cancelled)?;
            decoder.position += skip;
        }
        debug_assert_eq!(decoder.position, first);
        self.bytes.resize(samples.len() * PCM_BYTES, 0);
        decoder.read(&mut self.bytes, self.cancelled)?;
        for (sample, bytes) in samples.iter_mut().zip(self.bytes.chunks_exact(PCM_BYTES)) {
            *sample = f32::from_le_bytes(bytes.try_into().expect("échantillon f32"));
        }
        decoder.position += (samples.len() / channels) as u64;
        if last {
            let mut decoder = slot.take().expect("décodeur ouvert");
            // Terminé : son état final est contrôlé ; encore ouvert : il peut
            // servir un bloc suivant de la même source.
            match decoder.process.poll()? {
                Some(status) => {
                    decoder.process.check_status(status)?;
                }
                None => self.park(source, decoder),
            }
        }
        Ok(())
    }
}

pub(super) struct Encoder {
    process: Process,
    stdin: Option<ChildStdin>,
    bytes: Vec<u8>,
    channels: usize,
}

impl Encoder {
    pub(super) fn open(
        ffmpeg: &Path,
        output: RenderOutput<'_>,
        channels: usize,
    ) -> Result<Self, RenderError> {
        let (path, stdout) = match output {
            RenderOutput::New(path) => (
                std::path::absolute(path).map_err(io_error(Encode))?,
                Stdio::null(),
            ),
            // Le protocole fd garde le fichier adressable pour finaliser l'en-tête FLAC.
            RenderOutput::Reserved(file) => (PathBuf::from("fd:"), Stdio::from(file)),
        };
        let mut process = Process::spawn(
            v1_encoder_command(ffmpeg, &path, channels)
                .stdin(Stdio::piped())
                .stdout(stdout),
            Encode,
        )?;
        let stdin = process.take_stdin();
        Ok(Self {
            stdin: Some(stdin),
            process,
            bytes: Vec::new(),
            channels,
        })
    }

    pub(super) fn write(
        &mut self,
        first: u64,
        samples: &[f32],
        cancelled: &AtomicBool,
    ) -> Result<(), RenderError> {
        self.bytes.clear();
        self.bytes
            .extend(v1_quantize_frames(first, self.channels, samples).flat_map(i16::to_le_bytes));
        if let Err(error) = self
            .stdin
            .as_mut()
            .expect("encodeur ouvert")
            .write_all(&self.bytes)
        {
            self.stdin.take();
            self.process.finish(cancelled)?;
            return Err(io_error(Encode)(error));
        }
        Ok(())
    }

    pub(super) fn finish(mut self, cancelled: &AtomicBool) -> Result<(), RenderError> {
        self.stdin.take();
        self.process.finish(cancelled).map(|_| ())
    }
}

#[cfg(test)]
mod contract_tests {
    use super::*;

    #[test]
    fn peak_comparison_tolerates_lsb_differences_but_detects_a_frame_shift() {
        let mut peaks = PositionPeaks::new(400, [Some(10), None, None, None]);
        peaks.observe(10, 0.5);
        peaks.observe(11, 0.5 + 1.0 / 32768.0);
        assert!(peaks.finish().1);
        let mut peaks = PositionPeaks::new(400, [Some(10), None, None, None]);
        peaks.observe(11, 0.5);
        assert!(!peaks.finish().1);
    }

    /// Forme d'origine de la boucle (`git show 7a2ee084:src-tauri/src/services/
    /// audio_workshop/render/ffmpeg.rs`, `measure_source`), recopiée telle quelle.
    fn original(
        length: u64,
        expected: [Option<u64>; 4],
        chunks: &[Vec<u8>],
        frame_bytes: usize,
    ) -> PositionPeaks {
        let mut positions = PositionPeaks::new(length, expected);
        let mut first = 0;
        for bytes in chunks {
            for (offset, frame) in bytes.chunks_exact(frame_bytes).enumerate() {
                let peak = frame
                    .chunks_exact(PCM_BYTES)
                    .map(|bytes| {
                        f32::from_le_bytes(bytes.try_into().expect("échantillon f32")).abs()
                    })
                    .filter(|amplitude| amplitude.is_finite())
                    .fold(0.0, f32::max);
                positions.observe(first + offset as u64, peak);
            }
            first += (bytes.len() / frame_bytes) as u64;
        }
        positions
    }

    #[test]
    fn frame_loop_matches_the_original_per_frame_form_bit_for_bit() {
        let special = [
            f32::NAN,
            -f32::NAN,
            f32::INFINITY,
            f32::NEG_INFINITY,
            -0.0,
            0.0,
            f32::MIN_POSITIVE,
            -f32::MAX,
            1.0 / 32768.0,
            0.5,
            -0.5,
        ];
        let mut state = 0x9e37_79b9_7f4a_7c15u64;
        for (length, channels, chunk) in [
            (1u64, 1usize, 1usize),
            (7, 2, 3),
            (13_231, 1, 8192),
            (4_001, 2, 1000),
            (40_000, 2, 8192),
        ] {
            let mut samples = Vec::new();
            for index in 0..length as usize * channels {
                state = state
                    .wrapping_mul(6_364_136_223_846_793_005)
                    .wrapping_add(1_442_695_040_888_963_407);
                let value = match state >> 60 {
                    0 => special[(state >> 32) as usize % special.len()],
                    1 => 0.25, // ex æquo fréquents
                    _ if index < length as usize * channels / 5 => 0.0,
                    _ => ((state >> 40) as f32 / (1u64 << 24) as f32) * 2.0 - 1.0,
                };
                samples.push(value);
            }
            let bytes: Vec<u8> = samples
                .iter()
                .flat_map(|value| value.to_le_bytes())
                .collect();
            let frame_bytes = channels * PCM_BYTES;
            let chunks: Vec<Vec<u8>> = bytes
                .chunks(chunk * frame_bytes)
                .map(<[u8]>::to_vec)
                .collect();
            for expected in [
                [None; 4],
                [
                    Some(0),
                    Some(length / 4),
                    Some(length / 2 + 1),
                    Some(length - 1),
                ],
            ] {
                let reference = original(length, expected, &chunks, frame_bytes);
                let mut positions = PositionPeaks::new(length, expected);
                let mut first = 0;
                for bytes in &chunks {
                    positions.observe_frames(first, bytes, channels);
                    first += (bytes.len() / frame_bytes) as u64;
                }
                let bits = |peaks: &PositionPeaks| {
                    (
                        peaks.peaks.map(|(frame, peak)| (frame, peak.to_bits())),
                        peaks.at_expected.map(f32::to_bits),
                    )
                };
                assert_eq!(
                    bits(&positions),
                    bits(&reference),
                    "{length} {channels} {chunk}"
                );
                assert_eq!(positions.finish(), reference.finish());
            }
        }
    }

    #[test]
    fn peak_comparison_detects_a_marker_that_became_silent() {
        let mut peaks = PositionPeaks::new(400, [Some(10), None, None, None]);
        peaks.observe(10, 0.0);
        assert!(!peaks.finish().1);
    }
}
