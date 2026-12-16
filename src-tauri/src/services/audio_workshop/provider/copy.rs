//! Copie de travail : WAV PCM f32 44,1 kHz produit par le décodage v1 depuis
//! l'origine (même commande que le rendu), écrit progressivement dans le cache.
//!
//! Format : en-tête WAV de 44 octets dont les tailles sont celles du fichier
//! final (la longueur utile est connue d'avance), les trames, puis un chunk
//! `ssck` (longueur + condensé d'échantillons répartis). Un fichier n'est publié
//! sous son nom définitif qu'une fois ses `length` trames écrites et ce chunk
//! posé ; avant cela il porte le suffixe `.partial` et n'est jamais relu comme
//! complet.
//!
//! Limite assumée : la relecture d'une copie complète vérifie la taille exacte,
//! l'en-tête et le condensé de 18 blocs répartis, pas chaque octet. Une copie
//! corrompue ailleurs à taille constante n'est pas détectée à l'ouverture.

use std::fs::{self, File, OpenOptions};
use std::io::{self, Read, Seek, SeekFrom, Write};
use std::path::Path;
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};

use sha2::{Digest, Sha256};

use super::super::profile::{v1_channels, v1_decoder_command};
use super::super::recipe::Source;
use super::super::render::{KillSwitch, Process, RenderStage};
use super::super::source::sha256_file_until;
use super::{ProviderError, PCM_BYTES, RATE};

const HEADER_LEN: u64 = 44;
/// Chunk de fin : identifiant (4) + taille (4) + longueur (8) + condensé (32).
const TRAILER_LEN: u64 = 48;
const SAMPLE_BLOCK: u64 = 64 * 1024;
const SAMPLE_BLOCKS: u64 = 16;
const READ_CHUNK: usize = 256 * 1024;
/// Combien de temps une lecture attend une fenêtre en cours de production.
pub(super) const WAIT_MAX: Duration = Duration::from_millis(250);
/// Au-delà de cette avance sur la production, l'attente est inutile : repli direct.
pub(super) const WAIT_AHEAD_FRAMES: u64 = 4 * RATE;

pub(super) fn data_bytes(length: u64, channels: usize) -> u64 {
    length * (channels * PCM_BYTES) as u64
}

/// Taille exacte du fichier complet.
pub(super) fn file_size(length: u64, channels: usize) -> u64 {
    HEADER_LEN + data_bytes(length, channels) + TRAILER_LEN
}

/// Les copies de 4 Gio ou plus (tailles WAV sur 32 bits) ne sont pas produites :
/// le cache les refuse et le direct sert.
pub(super) fn fits_wav(length: u64, channels: usize) -> bool {
    file_size(length, channels) <= u64::from(u32::MAX)
}

fn header(length: u64, channels: usize) -> Vec<u8> {
    let frame_bytes = (channels * PCM_BYTES) as u32;
    let mut out = Vec::with_capacity(HEADER_LEN as usize);
    out.extend_from_slice(b"RIFF");
    out.extend_from_slice(&((file_size(length, channels) - 8) as u32).to_le_bytes());
    out.extend_from_slice(b"WAVEfmt ");
    out.extend_from_slice(&16u32.to_le_bytes());
    out.extend_from_slice(&3u16.to_le_bytes()); // IEEE float
    out.extend_from_slice(&(channels as u16).to_le_bytes());
    out.extend_from_slice(&(RATE as u32).to_le_bytes());
    out.extend_from_slice(&(RATE as u32 * frame_bytes).to_le_bytes());
    out.extend_from_slice(&(frame_bytes as u16).to_le_bytes());
    out.extend_from_slice(&32u16.to_le_bytes());
    out.extend_from_slice(b"data");
    out.extend_from_slice(&(data_bytes(length, channels) as u32).to_le_bytes());
    out
}

fn sample_digest(file: &mut File, data: u64) -> io::Result<[u8; 32]> {
    let mut hash = Sha256::new();
    hash.update(data.to_le_bytes());
    let spans: Vec<(u64, u64)> = if data <= SAMPLE_BLOCK * (SAMPLE_BLOCKS + 2) {
        vec![(0, data)]
    } else {
        (0..=SAMPLE_BLOCKS + 1)
            .map(|index| {
                (
                    (data - SAMPLE_BLOCK) * index / (SAMPLE_BLOCKS + 1),
                    SAMPLE_BLOCK,
                )
            })
            .collect()
    };
    let mut block = vec![0; SAMPLE_BLOCK as usize];
    for (offset, length) in spans {
        let mut remaining = length;
        file.seek(SeekFrom::Start(HEADER_LEN + offset))?;
        while remaining > 0 {
            let count = remaining.min(SAMPLE_BLOCK) as usize;
            file.read_exact(&mut block[..count])?;
            hash.update(&block[..count]);
            remaining -= count as u64;
        }
    }
    Ok(hash.finalize().into())
}

fn trailer(length: u64, digest: [u8; 32]) -> Vec<u8> {
    let mut out = Vec::with_capacity(TRAILER_LEN as usize);
    out.extend_from_slice(b"ssck");
    out.extend_from_slice(&40u32.to_le_bytes());
    out.extend_from_slice(&length.to_le_bytes());
    out.extend_from_slice(&digest);
    out
}

/// Copie complète valide : taille exacte, en-tête, chunk de fin et condensé.
pub(super) fn verify_complete(path: &Path, length: u64, channels: usize) -> bool {
    let check = || -> io::Result<bool> {
        let mut file = File::open(path)?;
        if file.metadata()?.len() != file_size(length, channels) {
            return Ok(false);
        }
        let mut head = vec![0; HEADER_LEN as usize];
        file.read_exact(&mut head)?;
        if head != header(length, channels) {
            return Ok(false);
        }
        let data = data_bytes(length, channels);
        file.seek(SeekFrom::Start(HEADER_LEN + data))?;
        let mut tail = vec![0; TRAILER_LEN as usize];
        file.read_exact(&mut tail)?;
        let digest = sample_digest(&mut file, data)?;
        Ok(tail == trailer(length, digest))
    };
    check().unwrap_or(false)
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum State {
    Running,
    Done,
    Failed,
}

/// État partagé entre le producteur et les lecteurs d'une copie en cours.
///
/// Le dernier lecteur relâché pendant la production l'annule : ffmpeg tient la source ouverte sans
/// partage de suppression (Windows), et une copie que plus personne ne lit ne doit pas empêcher de
/// renommer ou supprimer cette source.
pub(in super::super) struct Production {
    frames: AtomicU64,
    state: Mutex<State>,
    changed: Condvar,
    /// Lecteurs vivants et annulation, sous un même verrou : le rattachement d'un nouveau lecteur
    /// et le relâchement du dernier ne peuvent pas se croiser.
    attached: Mutex<Attached>,
    pub(super) processes: KillSwitch,
}

#[derive(Default)]
struct Attached {
    readers: usize,
    cancelled: bool,
}

impl Production {
    #[cfg(test)]
    pub(crate) fn process_probe(&self) -> Box<dyn Fn() -> bool + Send> {
        self.processes.process_probe()
    }

    pub(in super::super) fn has_readers(&self) -> bool {
        self.attached
            .lock()
            .expect("lecteurs de production")
            .readers
            > 0
    }

    pub(super) fn new() -> Arc<Self> {
        Arc::new(Self {
            frames: AtomicU64::new(0),
            state: Mutex::new(State::Running),
            changed: Condvar::new(),
            attached: Mutex::new(Attached::default()),
            processes: KillSwitch::default(),
        })
    }

    /// Rattache un lecteur ; `false` si la production est déjà annulée (elle ne sera pas finie).
    fn attach(&self) -> bool {
        let mut attached = self.attached.lock().expect("lecteurs de production");
        if attached.cancelled {
            return false;
        }
        attached.readers += 1;
        true
    }

    /// Relâche un lecteur ; le dernier, tant que la production tourne, l'annule.
    fn detach(&self) {
        let mut attached = self.attached.lock().expect("lecteurs de production");
        attached.readers = attached.readers.saturating_sub(1);
        if attached.readers == 0
            && *self.state.lock().expect("état de production") == State::Running
        {
            attached.cancelled = true;
            // Une lecture de tube peut attendre ffmpeg : lever seulement le
            // booléen ne la réveille pas. Le producteur attend ensuite l'enfant.
            self.processes.close();
        }
    }

    pub(super) fn is_cancelled(&self) -> bool {
        self.attached
            .lock()
            .expect("lecteurs de production")
            .cancelled
    }

    pub(super) fn frames_done(&self) -> u64 {
        self.frames.load(Ordering::Acquire)
    }

    fn advance(&self, frames: u64) {
        self.frames.store(frames, Ordering::Release);
        // Prendre le verrou évite qu'un lecteur manque la notification entre
        // sa lecture de l'avancement et son attente.
        drop(self.state.lock().expect("état de production"));
        self.changed.notify_all();
    }

    pub(super) fn finish(&self, ok: bool) {
        *self.state.lock().expect("état de production") =
            if ok { State::Done } else { State::Failed };
        self.changed.notify_all();
    }
}

/// Produit la copie dans `partial` puis la publie sous `target`.
pub(super) fn produce(
    ffmpeg: &Path,
    path: &Path,
    source: &Source,
    partial: &Path,
    target: &Path,
    production: &Production,
    cancelled: &AtomicBool,
) -> Result<(), ProviderError> {
    let _processes = production.processes.install();
    if production.is_cancelled() {
        return Err(ProviderError::Cancelled);
    }
    let channels = v1_channels(source.channels);
    let frame_bytes = (channels * PCM_BYTES) as u64;
    let total = data_bytes(source.length, channels);
    let path = std::path::absolute(path)?;
    let mut file = OpenOptions::new()
        .create(true)
        .truncate(true)
        .read(true)
        .write(true)
        .open(partial)?;
    file.write_all(&header(source.length, channels))?;
    let mut process = Process::spawn(
        v1_decoder_command(ffmpeg, &path, source.stream, source.native_rate, channels)
            .stdin(Stdio::null())
            .stdout(Stdio::piped()),
        RenderStage::Decode,
    )?;
    let mut stdout = process.take_stdout();
    let mut buffer = vec![0; READ_CHUNK];
    let mut written = 0u64;
    while written < total {
        if cancelled.load(Ordering::Relaxed) || production.is_cancelled() {
            return Err(ProviderError::Cancelled);
        }
        let want = ((total - written) as usize).min(buffer.len());
        let count = stdout.read(&mut buffer[..want])?;
        if count == 0 {
            // Fin de flux avant la longueur utile : un décodeur en échec a
            // laissé son diagnostic.
            process.finish(cancelled)?;
            return Err(io::Error::from(io::ErrorKind::UnexpectedEof).into());
        }
        file.write_all(&buffer[..count])?;
        written += count as u64;
        production.advance(written / frame_bytes);
    }
    // Le silence ajouté pour vider swr est hors de la longueur utile.
    io::copy(&mut stdout, &mut io::sink())?;
    process.finish(cancelled)?;
    let digest = sample_digest(&mut file, total)?;
    file.seek(SeekFrom::End(0))?;
    file.write_all(&trailer(source.length, digest))?;
    file.sync_all()?;
    drop(file);
    // La copie vient du fichier actuel mais porte la clé de l'empreinte enregistrée :
    // un fichier modifié (même taille, mêmes bords) ne doit jamais être publié.
    if sha256_file_until(&path, || {
        cancelled.load(Ordering::Relaxed) || production.is_cancelled()
    })? != source.identity.sha256
    {
        return Err(ProviderError::SourceChanged(source.id.clone()));
    }
    fs::rename(partial, target)?;
    Ok(())
}

/// Lecteur d'une copie, complète ou en cours de production. Le fichier ouvert
/// reste lisible après le renommage de publication.
pub(crate) struct CopyReader {
    file: File,
    channels: usize,
    length: u64,
    production: Option<Arc<Production>>,
    attachment: Option<Arc<Attachment>>,
}

/// Détachement idempotent : la révocation de la prise n'attend pas le drop du lecteur.
pub(in super::super) struct Attachment {
    production: Arc<Production>,
    released: AtomicBool,
}

impl Attachment {
    pub(in super::super) fn release(&self) {
        if !self.released.swap(true, Ordering::AcqRel) {
            self.production.detach();
        }
    }
}

impl Drop for Attachment {
    fn drop(&mut self) {
        self.release();
    }
}

impl CopyReader {
    pub(super) fn complete(path: &Path, length: u64, channels: usize) -> io::Result<Self> {
        Ok(Self {
            file: File::open(path)?,
            channels,
            length,
            production: None,
            attachment: None,
        })
    }

    pub(super) fn in_progress(
        partial: &Path,
        length: u64,
        channels: usize,
        production: Arc<Production>,
    ) -> io::Result<Self> {
        let file = File::open(partial)?;
        if !production.attach() {
            return Err(io::Error::other("production annulée"));
        }
        let attachment = Arc::new(Attachment {
            production: production.clone(),
            released: AtomicBool::new(false),
        });
        if let Some(switch) = KillSwitch::current() {
            switch.attach(&attachment);
        }
        if attachment.released.load(Ordering::Acquire) {
            return Err(io::Error::other("prise révoquée"));
        }
        Ok(Self {
            file,
            channels,
            length,
            production: Some(production),
            attachment: Some(attachment),
        })
    }

    /// Trames lisibles maintenant, et si la production est encore en cours.
    fn progress(&self) -> (u64, State) {
        match &self.production {
            None => (self.length, State::Done),
            Some(production) => {
                // L'état d'abord : une production terminée a tout écrit.
                let state = *production.state.lock().expect("état de production");
                let frames = if state == State::Done {
                    self.length
                } else {
                    production.frames.load(Ordering::Acquire)
                };
                (frames, state)
            }
        }
    }

    /// Sert exactement `samples` depuis `first`. `NotReady` si la fenêtre n'est
    /// pas écrite et ne le sera pas assez vite (ou si la production a échoué).
    pub(crate) fn read(&mut self, first: u64, samples: &mut [f32]) -> Result<(), ProviderError> {
        if self
            .attachment
            .as_ref()
            .is_some_and(|attachment| attachment.released.load(Ordering::Acquire))
        {
            return Err(ProviderError::Cancelled);
        }
        let frames = (samples.len() / self.channels) as u64;
        let end = match first.checked_add(frames) {
            Some(end) if end <= self.length => end,
            _ => {
                return Err(ProviderError::OutOfRange {
                    first,
                    frames,
                    length: self.length,
                })
            }
        };
        let (mut done, state) = self.progress();
        if end > done && state == State::Running && end - done <= WAIT_AHEAD_FRAMES {
            done = self.wait_for(end);
        }
        if end > done {
            return Err(ProviderError::NotReady);
        }
        let frame_bytes = (self.channels * PCM_BYTES) as u64;
        self.file
            .seek(SeekFrom::Start(HEADER_LEN + first * frame_bytes))?;
        let mut bytes = vec![0; samples.len() * PCM_BYTES];
        self.file.read_exact(&mut bytes)?;
        for (sample, bytes) in samples.iter_mut().zip(bytes.chunks_exact(PCM_BYTES)) {
            *sample = f32::from_le_bytes(bytes.try_into().expect("échantillon f32"));
        }
        Ok(())
    }

    /// Attente bornée ; rend les trames lisibles à la sortie.
    fn wait_for(&self, end: u64) -> u64 {
        let production = self.production.as_ref().expect("production en cours");
        let deadline = Instant::now() + WAIT_MAX;
        let mut guard = production.state.lock().expect("état de production");
        loop {
            let done = if *guard == State::Done {
                self.length
            } else {
                production.frames.load(Ordering::Acquire)
            };
            let now = Instant::now();
            if end <= done || *guard != State::Running || now >= deadline {
                return done;
            }
            guard = production
                .changed
                .wait_timeout(guard, deadline - now)
                .expect("état de production")
                .0;
        }
    }
}
