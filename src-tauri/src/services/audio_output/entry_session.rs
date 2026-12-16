//! Entrées ZIP décodées par tube : aucun fichier extrait, aucune copie intégrale.
//!
//! Un média `File` de consultation ne passe pas par ici : il est adressable, donc lu comme
//! `open_file` sur son chemin admis (`Resolved::File`). Le tube reste réservé aux entrées
//! d'archive, qui ne se lisent qu'en avant.
//!
//! Récolte (voir `kill.rs`) : une coupure tue sans attendre ; le décodeur est attendu et ses
//! fils joints par son propriétaire (le fil producteur, ou le fil de la commande pendant
//! l'ouverture), jamais sous le verrou de contrôle du moteur.
use std::fs::File;
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{ChildStdout, Command, ExitStatus, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::thread::JoinHandle;
use std::time::{Duration, SystemTime};

use super::kill::{KillSwitch, Reapable};
use super::{OutputError, PcmSession, SessionHandle};
use crate::services::catalogue::open::{consultation::Registry, materialize::Media};
use crate::support::ffmpeg::apply_no_window;
use crate::support::paths::path_for_frontend;
use crate::support::user_message::{codes, UserMessage};

/// Octets d'en-tête retenus pour lire la durée et les canaux sans sonde ffmpeg.
const PREFIX: usize = 8192;
/// Étiquette ID3v2 sautée à l'ouverture pour atteindre la première trame MP3 (pochette).
const MAX_TAG: usize = 2 * 1024 * 1024;
/// Morceau rendu : 50 ms.
const CHUNK_FRAMES: usize = 2_205;
/// Chaîne de `audio_workshop/profile.rs` (`V1_SWR_OPTIONS`, privée à ce module).
const RESAMPLE: &str =
    "aresample=44100:resampler=swr:filter_size=64:phase_shift=10:cutoff=0.97:rematrix_maxval=1.0";

fn lock<T>(value: &Mutex<T>) -> MutexGuard<'_, T> {
    value.lock().unwrap_or_else(|error| error.into_inner())
}

/// Taille et date du ZIP lu directement : un réexport au même chemin se voit.
type Stamp = (u64, Option<SystemTime>);

#[derive(Debug)]
struct Changed;
impl std::fmt::Display for Changed {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("the archive changed since it was opened")
    }
}
impl std::error::Error for Changed {}

fn is_changed(error: &io::Error) -> bool {
    error.get_ref().is_some_and(|inner| inner.is::<Changed>())
}

#[derive(Clone)]
pub(crate) enum EntrySource {
    Zip {
        zip: PathBuf,
        asset: String,
        stamp: Option<Stamp>,
    },
    Consultation {
        registry: Arc<Registry>,
        consultation: String,
        media: String,
    },
    /// Essais : lecteur qui se bloque après `after` octets, sans voir l'arrêt ni la mort de
    /// ffmpeg, jusqu'à l'ouverture de la barrière (E/S figée d'un partage réseau).
    #[cfg(test)]
    Gated {
        inner: Box<EntrySource>,
        after: u64,
        gate: Arc<(Mutex<bool>, std::sync::Condvar)>,
        /// Levé quand le lecteur s'arrête à la porte.
        blocked: Arc<AtomicBool>,
    },
}

/// Ce qu'ouvre `audio_output_open_entry`.
pub(crate) enum Resolved {
    /// Fichier adressable admis sous les racines de la consultation.
    File(PathBuf),
    /// Entrée d'archive, nommée pour l'utilisateur par `label`.
    Entry { source: EntrySource, label: String },
}

/// Ce que la lecture apprend de l'entrée.
#[derive(Default)]
struct Found {
    size: Option<u64>,
    stamp: Option<Stamp>,
}

fn asset_label(asset: &str) -> String {
    asset
        .rsplit(['/', '\\'])
        .next()
        .filter(|name| !name.is_empty())
        .unwrap_or(asset)
        .to_owned()
}

impl EntrySource {
    pub(crate) fn zip(zip: PathBuf, asset: String) -> Self {
        Self::Zip {
            zip,
            asset,
            stamp: None,
        }
    }

    /// Choisit la lecture : un média `File` de consultation est admis (jeton de la
    /// consultation vérifié par `with_media`) puis lu sur son chemin réel.
    pub(crate) fn resolve(self) -> Result<Resolved, UserMessage> {
        enum Kind {
            File(PathBuf),
            Asset(String),
        }
        let label = match &self {
            Self::Zip { zip, asset, .. } => format!("{}/{asset}", path_for_frontend(zip)),
            Self::Consultation {
                registry,
                consultation,
                media,
            } => {
                let kind = registry.with_media(consultation, media, None, |media| match media {
                    Media::File { path, roots } => {
                        roots.admit(path).map(Kind::File).ok_or_else(|| {
                            UserMessage::new(codes::AUDIO_OUTPUT_SOURCE_UNREADABLE)
                                .param("path", path_for_frontend(path))
                                .with_detail("media outside project")
                        })
                    }
                    Media::PackAsset { asset, .. } => Ok(Kind::Asset(asset_label(asset))),
                })?;
                match kind {
                    Kind::File(path) => return Ok(Resolved::File(path)),
                    Kind::Asset(label) => label,
                }
            }
            #[cfg(test)]
            Self::Gated { .. } => "gated".into(),
        };
        Ok(Resolved::Entry {
            source: self,
            label,
        })
    }

    fn set_stamp(&mut self, found: Option<Stamp>) {
        match self {
            Self::Zip { stamp, .. } => *stamp = found,
            Self::Consultation { .. } => (),
            #[cfg(test)]
            Self::Gated { inner, .. } => inner.set_stamp(found),
        }
    }

    fn feed(
        &self,
        writer: &mut dyn Write,
        stop: &AtomicBool,
        on_close: Arc<dyn Fn() + Send + Sync>,
        found: &mut Found,
    ) -> io::Result<()> {
        match self {
            Self::Zip { zip, asset, stamp } => feed_zip(zip, asset, *stamp, writer, stop, found),
            Self::Consultation {
                registry,
                consultation,
                media,
            } => registry
                .with_media(consultation, media, Some(on_close), |source| {
                    let result = match source {
                        Media::PackAsset { zip, asset, roots } => {
                            let path = match roots {
                                Some(roots) => roots.admit(zip),
                                None => Some(zip.clone()),
                            }
                            .ok_or_else(|| io::Error::other("media outside project"));
                            path.and_then(|path| feed_zip(&path, asset, None, writer, stop, found))
                        }
                        // Resolved before: an addressable file never goes through the pipe.
                        Media::File { .. } => Err(io::Error::other("file media is read directly")),
                    };
                    result.or_else(|error| {
                        if error.kind() == io::ErrorKind::BrokenPipe {
                            return Ok(());
                        }
                        Err(UserMessage::new(codes::AUDIO_OUTPUT_SOURCE_UNREADABLE)
                            .with_detail(error.to_string()))
                    })
                })
                .map_err(|error| io::Error::other(format!("{error:?}"))),
            #[cfg(test)]
            Self::Gated {
                inner,
                after,
                gate,
                blocked,
            } => {
                struct GateWriter<'a> {
                    inner: &'a mut dyn Write,
                    written: u64,
                    after: u64,
                    gate: &'a (Mutex<bool>, std::sync::Condvar),
                    blocked: &'a AtomicBool,
                }
                impl Write for GateWriter<'_> {
                    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
                        if self.written >= self.after {
                            self.blocked.store(true, Ordering::Release);
                            let mut open = lock(&self.gate.0);
                            while !*open {
                                open = self
                                    .gate
                                    .1
                                    .wait(open)
                                    .unwrap_or_else(|error| error.into_inner());
                            }
                        }
                        let written = self.inner.write(bytes)?;
                        self.written += written as u64;
                        Ok(written)
                    }
                    fn flush(&mut self) -> io::Result<()> {
                        self.inner.flush()
                    }
                }
                inner.feed(
                    &mut GateWriter {
                        inner: writer,
                        written: 0,
                        after: *after,
                        gate,
                        blocked,
                    },
                    stop,
                    on_close,
                    found,
                )
            }
        }
    }
}

fn copy(reader: &mut impl Read, writer: &mut dyn Write, stop: &AtomicBool) -> io::Result<()> {
    let mut buffer = [0; 8 * 1024];
    while !stop.load(Ordering::Acquire) {
        let count = reader.read(&mut buffer)?;
        if count == 0 {
            break;
        }
        writer.write_all(&buffer[..count])?;
    }
    Ok(())
}

/// Mêmes gardes que `get_pack_asset` pour le nom et le nombre d'entrées ; la vérification
/// complète et la conversion en cache du pack sont faites par la commande à l'ouverture
/// (`ensure_studio_pack_zip`), puis le ZIP converti est réutilisé à chaque saut.
fn feed_zip(
    path: &Path,
    asset: &str,
    expected: Option<Stamp>,
    writer: &mut dyn Write,
    stop: &AtomicBool,
    found: &mut Found,
) -> io::Result<()> {
    let asset =
        crate::services::pack_reader::validate_pack_asset_name(asset).map_err(io::Error::other)?;
    let file = File::open(path)?;
    let meta = file.metadata()?;
    let stamp = (meta.len(), meta.modified().ok());
    if expected.is_some_and(|expected| expected != stamp) {
        return Err(io::Error::other(Changed));
    }
    found.stamp = Some(stamp);
    let mut archive = zip::ZipArchive::new(file)?;
    if archive.len() > crate::support::archive_limits::ARCHIVE_MAX_ENTRIES {
        return Err(io::Error::other("too many archive entries"));
    }
    let name = crate::services::pack_reader::resolve_zip_asset_name(&archive, &asset);
    let mut entry = archive.by_name(&name)?;
    found.size = Some(entry.size());
    copy(&mut entry, writer, stop)
}

/// Fin d'un décodeur, connue une fois récolté.
struct Reaped {
    read_error: Option<io::Error>,
    text: String,
}

/// Un ffmpeg et ses deux fils, possédés par un seul fil. Le registre d'arrêt n'en voit que
/// la partie `Reapable` (arrêt, mort) ; l'attente et la jonction ne se font qu'ici.
struct Decoder {
    pipe: Arc<Reapable>,
    reader: Option<JoinHandle<io::Result<()>>>,
    stderr: Option<JoinHandle<io::Result<Vec<u8>>>>,
    prefix: Arc<Mutex<Vec<u8>>>,
    reaped: Option<Reaped>,
}

impl Decoder {
    /// Fin naturelle du processus, sans le tuer ; `None` si l'annulation passe avant.
    fn exited(&self, cancelled: &AtomicBool) -> io::Result<Option<ExitStatus>> {
        loop {
            if cancelled.load(Ordering::Acquire) {
                return Ok(None);
            }
            if let Some(status) = self.pipe.try_wait()? {
                return Ok(Some(status));
            }
            std::thread::sleep(Duration::from_millis(5));
        }
    }

    /// Tue (sans effet sur un processus déjà sorti), attend, joint les deux fils.
    fn reap(&mut self) -> &Reaped {
        if self.reaped.is_none() {
            self.pipe.kill_and_wait();
            let read_error = match self.reader.take().map(JoinHandle::join) {
                None | Some(Ok(Ok(()))) => None,
                Some(Ok(Err(error))) if error.kind() == io::ErrorKind::BrokenPipe => None,
                Some(Ok(Err(error))) => Some(error),
                Some(Err(_)) => Some(io::Error::other("archive reader panicked")),
            };
            let text = self
                .stderr
                .take()
                .and_then(|stderr| stderr.join().ok())
                .and_then(Result::ok)
                .map(|text| String::from_utf8_lossy(&text).into_owned())
                .unwrap_or_default();
            self.pipe.mark_reaped();
            self.reaped = Some(Reaped { read_error, text });
        }
        self.reaped.as_ref().expect("reaped above")
    }
}

/// Délai laissé aux fils d'un décodeur tué pour finir avant que leur jonction soit confiée à
/// un fil détaché.
const JOIN_GRACE: Duration = Duration::from_millis(50);

impl Drop for Decoder {
    /// Abandon (coupure, Unload, nouveau Load) : le processus est tué et attendu ici (sa mort
    /// est immédiate), mais un lecteur bloqué dans une E/S que cette mort ne débloque pas
    /// (partage réseau muet) n'est pas attendu par le propriétaire. Passé `JOIN_GRACE`, un fil
    /// détaché le joint puis signale la récolte : le producteur et les autres sources repartent
    /// aussitôt, et `unload` attend ce signal (borné), pas le producteur.
    fn drop(&mut self) {
        if self.reaped.is_some() {
            return;
        }
        self.pipe.kill_and_wait();
        let started = std::time::Instant::now();
        let finished = |decoder: &Self| {
            decoder.reader.as_ref().is_none_or(JoinHandle::is_finished)
                && decoder.stderr.as_ref().is_none_or(JoinHandle::is_finished)
        };
        while !finished(self) && started.elapsed() < JOIN_GRACE {
            std::thread::sleep(Duration::from_millis(1));
        }
        if finished(self) {
            self.reap();
            return;
        }
        let (reader, stderr, pipe) = (self.reader.take(), self.stderr.take(), self.pipe.clone());
        let join = move || {
            let _ = reader.map(JoinHandle::join);
            let _ = stderr.map(JoinHandle::join);
            pipe.mark_reaped();
        };
        let (pending, spawned) = {
            // Si le fil ne peut pas partir, la jonction se fait ici (comportement d'avant).
            let join = Arc::new(Mutex::new(Some(join)));
            let run = join.clone();
            let spawned = std::thread::Builder::new()
                .name("audio-entry-reaper".into())
                .spawn(move || {
                    if let Some(join) = lock(&run).take() {
                        join();
                    }
                });
            (join, spawned)
        };
        if let Err(error) = spawned {
            log::warn!(target: "audio_output", "detached reaper not started: {error}");
            if let Some(join) = lock(&pending).take() {
                join();
            }
        }
    }
}

struct HeaderWriter<W> {
    writer: W,
    prefix: Arc<Mutex<Vec<u8>>>,
    #[cfg(test)]
    input_bytes: Arc<AtomicU64>,
}
impl<W: Write> Write for HeaderWriter<W> {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        let written = self.writer.write(bytes)?;
        #[cfg(test)]
        self.input_bytes
            .fetch_add(written as u64, Ordering::Relaxed);
        let mut prefix = lock(&self.prefix);
        let count = written.min(PREFIX - prefix.len());
        prefix.extend_from_slice(&bytes[..count]);
        Ok(written)
    }
    fn flush(&mut self) -> io::Result<()> {
        self.writer.flush()
    }
}

/// En-tête lu à l'ouverture : les premiers octets, et, derrière une grande étiquette ID3v2
/// (pochette), une fenêtre qui commence à la première trame.
#[derive(Default)]
struct Prefix {
    head: Vec<u8>,
    seen: usize,
    tag_end: Option<usize>,
    window: Vec<u8>,
}

impl Prefix {
    /// Octets à analyser et leur position dans l'entrée.
    fn audio(&self) -> (&[u8], usize) {
        match self.tag_end {
            Some(end) if !self.window.is_empty() => (&self.window, end),
            _ => (&self.head, 0),
        }
    }
}

impl Write for Prefix {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        if self.head.len() < PREFIX {
            let count = bytes.len().min(PREFIX - self.head.len());
            self.head.extend_from_slice(&bytes[..count]);
            self.seen += count;
            if self.head.len() == PREFIX {
                self.tag_end =
                    id3_end(&self.head).filter(|&end| end > PREFIX / 2 && end <= MAX_TAG);
            }
            return Ok(count);
        }
        let Some(end) = self.tag_end else {
            return Err(io::ErrorKind::BrokenPipe.into());
        };
        if self.seen < end {
            let count = bytes.len().min(end - self.seen);
            self.seen += count;
            return Ok(count);
        }
        let count = bytes.len().min(PREFIX - self.window.len());
        if count == 0 {
            return Err(io::ErrorKind::BrokenPipe.into());
        }
        self.window.extend_from_slice(&bytes[..count]);
        self.seen += count;
        Ok(count)
    }
    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

/// Fin d'une étiquette ID3v2 en tête d'entrée.
fn id3_end(bytes: &[u8]) -> Option<usize> {
    if !bytes.starts_with(b"ID3") {
        return None;
    }
    let size = bytes
        .get(6..10)?
        .iter()
        .fold(0usize, |size, byte| (size << 7) | usize::from(byte & 0x7f));
    Some(10 + size + if bytes.get(5)? & 0x10 != 0 { 10 } else { 0 })
}

// On a pipe ffmpeg cannot estimate a WAV duration from file size. Its data chunk
// still announces the duration; FLAC STREAMINFO carries the native sample count.
fn mp3_header(bytes: &[u8]) -> Option<(usize, u32)> {
    let at = id3_end(bytes).unwrap_or(0);
    let header = u32::from_be_bytes(bytes.get(at..at + 4)?.try_into().ok()?);
    (header >> 21 == 0x7ff
        && (header >> 19) & 3 != 1
        && (header >> 17) & 3 == 1
        && (header >> 10) & 3 != 3
        && !matches!((header >> 12) & 15, 0 | 15))
    .then_some((at, header))
}

fn header_channels(bytes: &[u8]) -> Option<usize> {
    let channels = if bytes.starts_with(b"RIFF") && bytes.get(8..16)? == b"WAVEfmt " {
        u16::from_le_bytes(bytes.get(22..24)?.try_into().ok()?) as usize
    } else if bytes.starts_with(b"fLaC") {
        let packed = u64::from_be_bytes(bytes.get(18..26)?.try_into().ok()?);
        ((packed >> 41) & 7) as usize + 1
    } else {
        let (_, header) = mp3_header(bytes)?;
        if (header >> 6) & 3 == 3 {
            1
        } else {
            2
        }
    };
    Some(if channels == 1 { 1 } else { 2 })
}

fn mp3_tail_padding(bytes: &[u8]) -> Option<u64> {
    let (at, header) = mp3_header(bytes)?;
    let version = (header >> 19) & 3;
    let mono = (header >> 6) & 3 == 3;
    let side = if version == 3 {
        if mono {
            17
        } else {
            32
        }
    } else if mono {
        9
    } else {
        17
    };
    let offset = at + 4 + if (header >> 16) & 1 == 0 { 2 } else { 0 } + side;
    let xing = bytes.get(offset..)?;
    if xing.get(..4)? != b"Xing" && xing.get(..4)? != b"Info" {
        return None;
    }
    let flags = u32::from_be_bytes(xing.get(4..8)?.try_into().ok()?);
    if flags & 1 == 0 {
        return None;
    }
    let mut encoder = 8;
    for (flag, size) in [(1, 4), (2, 4), (4, 100), (8, 4)] {
        if flags & flag != 0 {
            encoder += size;
        }
    }
    let tag = xing.get(encoder..encoder + 24)?;
    if ![b"LAME", b"Lavc", b"Lavf"]
        .iter()
        .any(|name| tag.starts_with(*name))
    {
        return None;
    }
    let delay = ((u64::from(tag[21])) << 4) | u64::from(tag[22] >> 4);
    let padding = ((u64::from(tag[22] & 15)) << 8) | u64::from(tag[23]);
    if delay == 0 && padding == 0 {
        return None;
    }
    let rate = [44100u64, 48000, 32000][((header >> 10) & 3) as usize]
        / if version == 3 {
            1
        } else if version == 2 {
            2
        } else {
            4
        };
    // The mp3 decoder already skips the encoder delay plus its 529-sample
    // synthesis delay. Only the remaining end padding needs withholding.
    Some((padding.saturating_sub(529) * 44100).div_ceil(rate))
}

/// Without Xing/Info, the announced MP3 duration is estimated like ffmpeg does on a file:
/// audio bytes of the entry (central directory size) at the first frame's bit rate.
fn mp3_cbr_frames(bytes: &[u8], base: usize, size: Option<u64>) -> Option<u64> {
    const MPEG1: [u64; 15] = [
        0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320,
    ];
    const MPEG2: [u64; 15] = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160];
    let (at, header) = mp3_header(bytes)?;
    let index = ((header >> 12) & 15) as usize;
    let kbps = if (header >> 19) & 3 == 3 {
        MPEG1[index]
    } else {
        MPEG2[index]
    };
    let audio = size?.checked_sub((base + at) as u64)?;
    Some(audio * 8 * 44100 / (kbps * 1000))
}

fn header_frames(bytes: &[u8], base: usize, size: Option<u64>) -> Option<u64> {
    if bytes.starts_with(b"fLaC") && bytes.len() >= 26 {
        let packed = u64::from_be_bytes(bytes[18..26].try_into().ok()?);
        let rate = packed >> 44;
        let samples = packed & ((1 << 36) - 1);
        return (rate > 0 && samples > 0).then(|| samples * 44100 / rate);
    }
    if !bytes.starts_with(b"RIFF") || bytes.get(8..12)? != b"WAVE" {
        // MP3 on a pipe is often reported as Duration: N/A even with Xing/Info.
        // The frame count is an announced duration (encoder delay/padding are
        // accounted for by the decoder when the exact end becomes known).
        for at in 0..bytes.len().saturating_sub(4) {
            let header = u32::from_be_bytes(bytes[at..at + 4].try_into().ok()?);
            let version = (header >> 19) & 3;
            let rate_index = ((header >> 10) & 3) as usize;
            if header >> 21 != 0x7ff || version == 1 || (header >> 17) & 3 != 1 || rate_index == 3 {
                continue;
            }
            let mono = (header >> 6) & 3 == 3;
            let side = if version == 3 {
                if mono {
                    17
                } else {
                    32
                }
            } else if mono {
                9
            } else {
                17
            };
            let crc = if (header >> 16) & 1 == 0 { 2 } else { 0 };
            let offset = at + 4 + crc + side;
            let Some(xing) = bytes.get(offset..offset + 12) else {
                continue;
            };
            if (&xing[..4] == b"Xing" || &xing[..4] == b"Info") && xing[7] & 1 != 0 {
                let frames = u32::from_be_bytes(xing[8..12].try_into().ok()?) as u64;
                let rate = [44100u64, 48000, 32000][rate_index]
                    / if version == 3 {
                        1
                    } else if version == 2 {
                        2
                    } else {
                        4
                    };
                let per_frame = if version == 3 { 1152 } else { 576 };
                return Some(frames * per_frame * 44100 / rate);
            }
        }
        return mp3_cbr_frames(bytes, base, size);
    }
    let mut at = 12;
    let mut bytes_per_second = 0;
    while at + 8 <= bytes.len() {
        let size = u32::from_le_bytes(bytes[at + 4..at + 8].try_into().ok()?) as usize;
        match &bytes[at..at + 4] {
            b"fmt " if size >= 16 && at + 24 <= bytes.len() => {
                bytes_per_second =
                    u32::from_le_bytes(bytes[at + 16..at + 20].try_into().ok()?) as u64
            }
            b"data" if bytes_per_second > 0 && size < u32::MAX as usize => {
                return Some(size as u64 * 44100 / bytes_per_second)
            }
            _ => (),
        }
        at = at.checked_add(8 + size + size % 2)?;
    }
    None
}

/// Un décodeur en cours et sa position. Seul le décodeur préparé survit à son rendu : il
/// attend le premier Play ; tout autre est lâché (donc récolté) à la fin de son rendu.
struct Stream {
    decoder: Decoder,
    stdout: ChildStdout,
    /// Trames sorties du décodeur et libérées (au-delà du bourrage de fin retenu).
    at: u64,
    /// Octets déjà lus (préparation) à consommer avant le décodeur.
    carry: Vec<u8>,
    /// Échantillons retenus : bourrage de fin possible.
    pending: Vec<f32>,
}

pub(crate) struct EntrySession {
    source: EntrySource,
    label: String,
    ffmpeg: PathBuf,
    kill: KillSwitch,
    channels: usize,
    length: Arc<AtomicU64>,
    exact: Arc<AtomicBool>,
    parked: Option<Stream>,
    tail_padding: usize,
    size: Option<u64>,
    #[cfg(test)]
    input_bytes: Arc<AtomicU64>,
}

impl EntrySession {
    fn error(&self, detail: impl std::fmt::Debug) -> OutputError {
        OutputError::Source {
            path: self.label.clone(),
            detail: format!("{detail:?}"),
        }
    }

    fn read_failure(&self, error: &io::Error) -> OutputError {
        if is_changed(error) {
            OutputError::SourceChanged {
                path: self.label.clone(),
            }
        } else {
            self.error(error)
        }
    }

    /// Lance ffmpeg **hors** de tout verrou, l'enregistre et revérifie l'annulation avant de
    /// lancer ses fils : une coupure qui a copié le registre avant l'ajout a levé l'annulation
    /// avant, et le décodeur périmé est récolté ici, par son propriétaire.
    fn decoder(
        &self,
        probe: bool,
        cancelled: &AtomicBool,
    ) -> Result<(Decoder, ChildStdout), OutputError> {
        if cancelled.load(Ordering::Acquire) {
            return Err(self.error("cancelled"));
        }
        let mut command = Command::new(&self.ffmpeg);
        command.args([
            "-hide_banner",
            "-loglevel",
            if probe { "info" } else { "error" },
            "-nostdin",
            "-xerror",
            "-probesize",
            "8192",
            "-analyzeduration",
            "1",
            "-blocksize",
            "8192",
            "-i",
            "pipe:0",
            "-map",
            "0:a:0",
        ]);
        if probe {
            command.args(["-frames:a", "1", "-f", "null", "pipe:1"]);
        } else {
            command
                .args(["-af", RESAMPLE, "-ar", "44100", "-ac"])
                .arg(self.channels.to_string())
                .args(["-f", "f32le", "-c:a", "pcm_f32le", "pipe:1"]);
        }
        apply_no_window(&mut command);
        let mut child = command
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(|error| self.error(error))?;
        let stdout = child.stdout.take().expect("stdout piped");
        let stdin = child.stdin.take().expect("stdin piped");
        let mut stderr = child.stderr.take().expect("stderr piped");
        let pipe = Reapable::new(child);
        let prefix = Arc::new(Mutex::new(Vec::new()));
        let mut decoder = Decoder {
            pipe: pipe.clone(),
            reader: None,
            stderr: None,
            prefix: prefix.clone(),
            reaped: None,
        };
        // Enregistré avant le fil lecteur, qui ouvre l'archive : `wait_reaped` voit tout
        // décodeur qui peut la tenir. Un décodeur périmé est récolté par son `Drop`.
        self.kill.register(&pipe);
        if cancelled.load(Ordering::Acquire) {
            return Err(self.error("cancelled"));
        }
        let source = self.source.clone();
        let stop = pipe.stop_flag();
        let weak = Arc::downgrade(&pipe);
        // Registry::close calls this outside its lock. It only stops and kills: the
        // reader leaves the consultation by itself, its owner reaps it.
        let on_close: Arc<dyn Fn() + Send + Sync> = Arc::new(move || {
            if let Some(pipe) = weak.upgrade() {
                pipe.kill();
            }
        });
        let mut stdin = HeaderWriter {
            writer: stdin,
            prefix,
            #[cfg(test)]
            input_bytes: self.input_bytes.clone(),
        };
        decoder.reader = Some(
            std::thread::Builder::new()
                .name("audio-entry-reader".into())
                .spawn(move || source.feed(&mut stdin, &stop, on_close, &mut Found::default()))
                .map_err(|error| self.error(error))?,
        );
        decoder.stderr = Some(
            std::thread::Builder::new()
                .name("audio-entry-stderr".into())
                .spawn(move || {
                    let mut text = Vec::new();
                    (&mut stderr).take(64 * 1024).read_to_end(&mut text)?;
                    io::copy(&mut stderr, &mut io::sink())?;
                    Ok(text)
                })
                .map_err(|error| self.error(error))?,
        );
        Ok((decoder, stdout))
    }

    fn stream(&self, cancelled: &AtomicBool) -> Result<Stream, OutputError> {
        let (decoder, stdout) = self.decoder(false, cancelled)?;
        Ok(Stream {
            decoder,
            stdout,
            at: 0,
            carry: Vec::new(),
            pending: Vec::new(),
        })
    }

    pub(crate) fn open(
        source: EntrySource,
        label: String,
        ffmpeg: &Path,
        kill: KillSwitch,
        cancelled: &AtomicBool,
    ) -> Result<Self, OutputError> {
        let mut session = Self {
            source,
            label,
            ffmpeg: ffmpeg.to_owned(),
            kill,
            channels: 2,
            length: Arc::new(AtomicU64::new(0)),
            exact: Arc::new(AtomicBool::new(false)),
            parked: None,
            tail_padding: 0,
            size: None,
            #[cfg(test)]
            input_bytes: Arc::new(AtomicU64::new(0)),
        };
        // Known streaming headers need no throwaway ffmpeg probe. Keep this
        // read bounded, then let prepare retain the first live decoder for Play.
        let mut prefix = Prefix::default();
        let mut found = Found::default();
        match session
            .source
            .feed(&mut prefix, cancelled, Arc::new(|| {}), &mut found)
        {
            Ok(()) => (),
            Err(error) if error.kind() == io::ErrorKind::BrokenPipe => (),
            Err(error) => return Err(session.error(error)),
        }
        session.source.set_stamp(found.stamp);
        session.size = found.size;
        #[cfg(test)]
        session
            .input_bytes
            .fetch_add(prefix.seen as u64, Ordering::Relaxed);
        let (audio, base) = prefix.audio();
        if let Some(channels) = header_channels(audio) {
            session.channels = channels;
            session.tail_padding = mp3_tail_padding(audio).unwrap_or(0) as usize;
            session.length.store(
                header_frames(audio, base, session.size).unwrap_or(0),
                Ordering::Release,
            );
            return Ok(session);
        }
        let (mut decoder, _stdout) = session.decoder(true, cancelled)?;
        let status = match decoder.exited(cancelled) {
            Ok(Some(status)) => status,
            Ok(None) => return Err(session.error("cancelled")),
            Err(error) => return Err(session.error(error)),
        };
        let reaped = decoder.reap();
        if let Some(error) = &reaped.read_error {
            return Err(session.read_failure(error));
        }
        let text = reaped.text.clone();
        if !status.success() {
            return Err(session.error(text));
        }
        let stream = text
            .lines()
            .find(|line| line.contains(" Audio: "))
            .ok_or_else(|| session.error(&text))?;
        session.channels = if stream.contains(", mono,") { 1 } else { 2 };
        if let Some(duration) = text
            .lines()
            .find_map(|line| line.trim().strip_prefix("Duration: "))
        {
            let parts: Vec<f64> = duration
                .split(',')
                .next()
                .unwrap_or_default()
                .split(':')
                .filter_map(|s| s.trim().parse().ok())
                .collect();
            if let [hours, minutes, seconds] = parts.as_slice() {
                session.length.store(
                    ((hours * 3600.0 + minutes * 60.0 + seconds) * 44100.0).round() as u64,
                    Ordering::Release,
                );
            }
        }
        if session.length() == 0 {
            if let Some(frames) = header_frames(&lock(&decoder.prefix), 0, session.size) {
                session.length.store(frames, Ordering::Release);
            }
        }
        Ok(session)
    }

    fn decode(
        &mut self,
        start: u64,
        cancelled: &AtomicBool,
        sink: &mut dyn FnMut(&[f32]) -> bool,
    ) -> Result<(), OutputError> {
        let channels = self.channels;
        // The prepared decoder (still at 0) serves the first render, whatever its start.
        // Any other render starts a decoder from the beginning; it is dropped, so reaped,
        // when the render stops (pause, seek, cut).
        let mut stream = match self.parked.take() {
            Some(stream) if !stream.decoder.pipe.killed() => {
                // From now on, any cut kills it.
                stream.decoder.pipe.set_prepared(false);
                stream
            }
            other => {
                drop(other);
                self.stream(cancelled)?
            }
        };
        let mut bytes = vec![0; CHUNK_FRAMES * channels * 4];
        loop {
            if cancelled.load(Ordering::Acquire) {
                return Ok(());
            }
            let mut count = stream.carry.len().min(bytes.len());
            bytes[..count].copy_from_slice(&stream.carry[..count]);
            stream.carry.drain(..count);
            while count < bytes.len() {
                let read = stream
                    .stdout
                    .read(&mut bytes[count..])
                    .map_err(|error| self.error(error))?;
                if read == 0 {
                    break;
                }
                count += read;
            }
            stream.pending.extend(
                bytes[..count]
                    .chunks_exact(4)
                    .map(|b| f32::from_le_bytes(b.try_into().unwrap())),
            );
            // Retain only the bounded encoder padding, never bound playback by
            // the header's announced duration: an underestimated header may grow.
            let available = stream
                .pending
                .len()
                .saturating_sub(self.tail_padding * channels);
            let frames = (available / channels) as u64;
            let skip = start.saturating_sub(stream.at).min(frames) as usize * channels;
            stream.at += frames;
            let released: Vec<f32> = stream.pending.drain(..available).collect();
            self.length.fetch_max(stream.at, Ordering::AcqRel);
            if available > skip && !sink(&released[skip..]) {
                return Ok(());
            }
            if count < bytes.len() {
                let status = match stream.decoder.exited(cancelled) {
                    Ok(Some(status)) => status,
                    Ok(None) => return Ok(()),
                    Err(error) => return Err(self.error(error)),
                };
                let reaped = stream.decoder.reap();
                if let Some(error) = &reaped.read_error {
                    return Err(self.read_failure(error));
                }
                if !status.success() {
                    return Err(self.error(&reaped.text));
                }
                self.length.store(stream.at, Ordering::Release);
                self.exact.store(true, Ordering::Release);
                return Ok(());
            }
        }
    }
}

impl PcmSession for EntrySession {
    fn channels(&self) -> usize {
        self.channels
    }
    fn length(&self) -> u64 {
        self.length.load(Ordering::Acquire)
    }
    fn handle(&self) -> SessionHandle {
        SessionHandle {
            length: Some(self.length.clone()),
            exact: Some(self.exact.clone()),
        }
    }
    fn prepare(&mut self, cancelled: &AtomicBool) -> Result<(), OutputError> {
        if cancelled.load(Ordering::Acquire) {
            return Err(self.error("cancelled"));
        }
        drop(self.parked.take());
        let mut stream = self.stream(cancelled)?;
        let mut first = vec![0; CHUNK_FRAMES * self.channels * 4];
        let mut count = 0;
        while count < first.len() {
            let read = stream
                .stdout
                .read(&mut first[count..])
                .map_err(|error| self.error(error))?;
            if read == 0 {
                break;
            }
            count += read;
        }
        if count == 0 {
            match stream.decoder.exited(cancelled) {
                Ok(Some(_)) => (),
                Ok(None) => return Err(self.error("cancelled")),
                Err(error) => return Err(self.error(error)),
            }
            let reaped = stream.decoder.reap();
            if let Some(error) = &reaped.read_error {
                return Err(self.read_failure(error));
            }
            return Err(self.error(&reaped.text));
        }
        first.truncate(count);
        stream.carry = first;
        // Exempt from generation cuts until the first render; a revocation still kills it.
        stream.decoder.pipe.set_prepared(true);
        self.parked = Some(stream);
        Ok(())
    }
    fn render(
        &mut self,
        start: u64,
        cancelled: &AtomicBool,
        sink: &mut dyn FnMut(&[f32]) -> bool,
    ) -> Result<(), OutputError> {
        self.decode(start, cancelled, sink)
            .map_err(|error| match error {
                OutputError::SourceChanged { .. } => error,
                other => OutputError::Session(other.to_string()),
            })
    }
}

#[cfg(test)]
#[path = "entry_session_tests.rs"]
mod tests;
