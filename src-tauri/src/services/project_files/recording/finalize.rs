//! Finalisation d'une prise : journal -> traitement optionnel -> FLAC 16 bits
//! mono (ffmpeg embarqué, PCM sur l'entrée standard) -> vérification ->
//! publication sans écrasement -> suppression du journal.
use crate::support::ffmpeg::{apply_no_window, get_ffmpeg_path};
use crate::support::user_message::codes;
use sha2::{Digest, Sha256};
use std::fs;
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

use super::journal::{
    failure, flac_budget, journal_unreadable, no_space_to_finish, read_marker, verify_failed,
    write_marker, FreeSpaceProbe, HeaderProblem, JournalReader, PublishMarker, JOURNAL_PREFIX,
};
use super::resample::{self, pcm_bytes, scale_ceil, walk_journal};
use crate::services::catalogue::files::publish::sync_directory;
use crate::services::project_files::audio::pipeline::compact_ffmpeg_error;
use crate::services::project_files::audio::unique_audio_assembly_path;
use crate::support::user_message;
use std::fs::{File, OpenOptions};

const PUBLISH_ATTEMPTS: usize = 8;
/// Suffixe du FLAC en cours de production, à côté de son journal.
pub(super) const PART_SUFFIX: &str = ".flac.part";

/// Primitive de publication : renomme `part` en `target` sans jamais remplacer.
pub(crate) type Publisher<'a> = &'a dyn Fn(&Path, &Path) -> Result<(), user_message::UserMessage>;

#[cfg(test)]
thread_local! {
    /// Simule un arrêt entre la publication et la suppression du journal.
    pub(crate) static KEEP_JOURNAL: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}

/// Étape de traitement entre le journal et le FLAC. L'entrée est convertie à
/// la fréquence demandée au besoin. `finish` vide l'éventuel retard du filtre.
pub(crate) trait PcmProcessor {
    fn sample_rate(&self, source_rate: u32) -> u32 {
        source_rate
    }
    fn process(&mut self, input: &[i16], output: &mut Vec<i16>) -> io::Result<()>;
    fn finish(&mut self, _output: &mut Vec<i16>) -> io::Result<()> {
        Ok(())
    }
}

#[cfg(test)]
pub(crate) struct Identity;

#[cfg(test)]
impl PcmProcessor for Identity {
    fn process(&mut self, input: &[i16], output: &mut Vec<i16>) -> io::Result<()> {
        output.extend_from_slice(input);
        Ok(())
    }
}

#[derive(Debug)]
pub(crate) struct FinalizedTake {
    pub path: PathBuf,
    pub samples: u64,
    pub sample_rate: u32,
}

fn empty_recording() -> String {
    user_message::UserMessage::new(codes::FILES_EMPTY_RECORDING)
        .with_detail("Enregistrement vide.".to_string())
        .into_transport()
}

fn part_path(journal: &Path) -> PathBuf {
    let stem = journal
        .file_stem()
        .map(|stem| stem.to_string_lossy().into_owned())
        .unwrap_or_default();
    journal.with_file_name(format!("{stem}{PART_SUFFIX}"))
}

pub(super) fn is_part_name(name: &str) -> bool {
    name.starts_with(JOURNAL_PREFIX) && name.ends_with(PART_SUFFIX)
}

pub(super) fn part_journal_path(part: &Path) -> Option<PathBuf> {
    let name = part.file_name()?.to_str()?;
    let stem = name.strip_suffix(PART_SUFFIX)?;
    Some(part.with_file_name(format!("{stem}.ssrec")))
}

pub(crate) struct Fed {
    samples: u64,
    sample_rate: u32,
    digest: [u8; 32],
}

struct PcmSink<W: Write> {
    out: W,
    hasher: Sha256,
    samples: u64,
    bytes: Vec<u8>,
}

impl<W: Write> PcmSink<W> {
    fn push(&mut self, samples: &[i16]) -> io::Result<()> {
        pcm_bytes(samples, &mut self.bytes);
        self.hasher.update(&self.bytes);
        self.samples += samples.len() as u64;
        self.out.write_all(&self.bytes)
    }
}

fn sha256_file(path: &Path) -> io::Result<[u8; 32]> {
    let mut file = File::open(path)?;
    let mut hasher = Sha256::new();
    let mut buffer = vec![0_u8; 64 * 1024];
    loop {
        let read = file.read(&mut buffer)?;
        if read == 0 {
            return Ok(hasher.finalize().into());
        }
        hasher.update(&buffer[..read]);
    }
}

/// Finalise un journal déjà ouvert et verrouillé. Le journal n'est supprimé
/// qu'après publication ; toute erreur le laisse intact (sauf s'il ne contient
/// aucun son).
pub(super) fn finalize_locked(
    mut file: File,
    journal: &Path,
    processor: &mut dyn PcmProcessor,
    free_space: &FreeSpaceProbe,
    publisher: Publisher<'_>,
) -> Result<FinalizedTake, String> {
    let dir = journal.parent().ok_or_else(journal_unreadable)?;
    let part = part_path(journal);

    // Un bloc de fin dont la cible existe avec la même empreinte : la publication
    // a eu lieu avant l'arrêt, il ne reste qu'à retirer le journal.
    if let Some(marker) = read_marker(&mut file)
        .map_err(|error| failure(codes::AUDIO_RECORDING_JOURNAL_FAILED, error))?
    {
        let target = dir.join(&marker.file_name);
        let plain_name = Path::new(&marker.file_name)
            .file_name()
            .and_then(|n| n.to_str())
            == Some(marker.file_name.as_str());
        if plain_name && target.is_file() && sha256_file(&target).ok() == Some(marker.digest) {
            let (sample_rate, samples) = flac_stream_info(&target)?;
            drop(file);
            let _ = fs::remove_file(&part);
            let _ = fs::remove_file(journal);
            return Ok(FinalizedTake {
                path: target,
                samples,
                sample_rate,
            });
        }
    }

    let mut reader = match JournalReader::from_file(file)
        .map_err(|error| failure(codes::AUDIO_RECORDING_JOURNAL_FAILED, error))?
    {
        Ok(reader) => reader,
        Err(HeaderProblem::Incomplete) => {
            // Le lecteur a été consommé : le fichier est fermé avant la suppression.
            let _ = fs::remove_file(journal);
            return Err(empty_recording());
        }
        Err(HeaderProblem::Unrecognized) => return Err(journal_unreadable()),
    };
    let header = reader.header.clone();
    let mut block = Vec::new();
    if !reader
        .next_block(&mut block)
        .map_err(|error| failure(codes::AUDIO_RECORDING_JOURNAL_FAILED, error))?
    {
        drop(reader);
        let _ = fs::remove_file(journal);
        return Err(empty_recording());
    }

    // Le FLAC coexiste avec le journal : il faut de quoi l'écrire en entier.
    let output_rate = processor.sample_rate(header.sample_rate);
    let journal_bytes = fs::metadata(journal).map(|meta| meta.len()).unwrap_or(0);
    if let Ok(free) = free_space(dir) {
        let pcm_bytes = scale_ceil(journal_bytes, header.sample_rate, output_rate);
        if free < flac_budget(pcm_bytes) {
            return Err(no_space_to_finish());
        }
    }

    let ffmpeg = get_ffmpeg_path()?;
    let _ = fs::remove_file(&part);
    let encoded =
        encode(&ffmpeg, &part, output_rate, &mut reader, block, processor).and_then(|fed| {
            verify(&ffmpeg, &part, &fed)?;
            Ok(fed)
        });
    let valid_len = reader.valid_len();
    let mut file = reader.into_file();
    let published = encoded.and_then(|fed| {
        let digest = seal(&part)?;
        let path = publish(
            &mut file,
            valid_len,
            &part,
            dir,
            &header.file_name,
            digest,
            publisher,
        )?;
        Ok(FinalizedTake {
            path,
            samples: fed.samples,
            sample_rate: fed.sample_rate,
        })
    });
    let published = match published {
        Ok(path) => path,
        Err(error) => {
            let _ = fs::remove_file(&part);
            return Err(error);
        }
    };
    #[cfg(test)]
    if KEEP_JOURNAL.with(|keep| keep.get()) {
        return Ok(published);
    }
    // Le FLAC est publié : fichier fermé (verrou rendu) avant la suppression. Un
    // journal qui y résiste est sans conséquence : la récupération reconnaîtra la
    // cible par son empreinte au lieu de la republier.
    drop(file);
    let _ = fs::remove_file(journal);
    Ok(published)
}

/// Rend le FLAC durable avant toute publication : sans cette barrière, un arrêt
/// du système après le renommage et la suppression du journal (métadonnées
/// déjà validées) peut laisser un fichier vide. L'ouverture en écriture est
/// nécessaire pour `FlushFileBuffers` sous Windows. Non testable : seul un
/// arrêt brutal du système montrerait la différence.
fn seal(part: &Path) -> Result<[u8; 32], String> {
    OpenOptions::new()
        .write(true)
        .open(part)
        .and_then(|file| file.sync_all())
        .map_err(encode_error)?;
    sha256_file(part).map_err(encode_error)
}

fn encode_error(error: impl std::fmt::Display) -> String {
    failure(codes::AUDIO_RECORDING_ENCODE_FAILED, error)
}

fn encode(
    ffmpeg: &Path,
    part: &Path,
    sample_rate: u32,
    reader: &mut JournalReader,
    first_block: Vec<i16>,
    processor: &mut dyn PcmProcessor,
) -> Result<Fed, String> {
    let mut command = Command::new(ffmpeg);
    apply_no_window(&mut command);
    // `-n` : ffmpeg ne remplace jamais un fichier existant ; `-f flac` explicite
    // le format (le nom du fichier n'a pas d'extension reconnue) ; la sortie est
    // un fichier repositionnable pour que l'en-tête STREAMINFO soit réécrit.
    command
        .args(["-hide_banner", "-loglevel", "error", "-n"])
        .args(["-f", "s16le", "-ar"])
        .arg(sample_rate.to_string())
        .args(["-ac", "1", "-i", "pipe:0"])
        .args([
            "-vn",
            "-c:a",
            "flac",
            "-sample_fmt",
            "s16",
            "-ac",
            "1",
            "-f",
            "flac",
        ])
        .arg(part)
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::piped());
    let mut child = command
        .spawn()
        .map_err(|error| failure(codes::AUDIO_ASSEMBLY_FFMPEG_START_FAILED, error))?;
    let stderr = child.stderr.take().expect("stderr capturé");
    let stderr_thread = std::thread::spawn(move || {
        let mut text = Vec::new();
        let _ = { stderr }.read_to_end(&mut text);
        text
    });
    let stdin = child.stdin.take().expect("stdin capturé");
    let mut sink = PcmSink {
        out: io::BufWriter::new(stdin),
        hasher: Sha256::new(),
        samples: 0,
        bytes: Vec::new(),
    };

    let fed = (|| -> io::Result<()> {
        let mut processed = Vec::new();
        let process = |block: &[i16]| {
            processed.clear();
            processor.process(block, &mut processed)?;
            sink.push(&processed)
        };
        if reader.header.sample_rate == sample_rate {
            walk_journal(reader, first_block, process)?;
        } else {
            resample::feed(ffmpeg, reader, first_block, sample_rate, process)?;
        }
        processed.clear();
        processor.finish(&mut processed)?;
        sink.push(&processed)?;
        sink.out.flush()
    })();
    let PcmSink {
        out,
        hasher,
        samples,
        ..
    } = sink;
    // Fermer l'entrée standard annonce la fin du flux à ffmpeg.
    drop(out);
    let status = child.wait();
    let stderr = stderr_thread.join().unwrap_or_default();
    let status = status.map_err(encode_error)?;
    if !status.success() || !stderr.is_empty() {
        return Err(encode_error(compact_ffmpeg_error(&stderr)));
    }
    fed.map_err(encode_error)?;
    if samples == 0 {
        return Err(empty_recording());
    }
    Ok(Fed {
        samples,
        sample_rate,
        digest: hasher.finalize().into(),
    })
}

/// Lit STREAMINFO, obligatoirement le premier bloc du FLAC natif. Les 64 bits
/// à l'offset 18 contiennent fréquence, canaux, profondeur et nombre de samples.
fn flac_stream_info(path: &Path) -> Result<(u32, u64), String> {
    let mut header = [0_u8; 26];
    File::open(path)
        .and_then(|mut file| file.read_exact(&mut header))
        .map_err(|error| verify_failed(&error.to_string()))?;
    if &header[..4] != b"fLaC" || header[4] & 0x7f != 0 || header[5..8] != [0, 0, 34] {
        return Err(verify_failed("missing FLAC STREAMINFO"));
    }
    let format = u64::from_be_bytes(header[18..26].try_into().unwrap());
    let sample_rate = (format >> 44) as u32;
    if sample_rate == 0 || (format >> 36) & 0xff != 15 {
        return Err(verify_failed("expected mono 16-bit FLAC"));
    }
    Ok((sample_rate, format & ((1 << 36) - 1)))
}

/// Relit le FLAC produit : le code retour de ffmpeg ne prouve pas que le
/// fichier est complet. Même nombre d'échantillons, mêmes octets (empreinte),
/// et aucun message de décodage.
pub(crate) fn verify(ffmpeg: &Path, part: &Path, fed: &Fed) -> Result<(), String> {
    let (sample_rate, _) = flac_stream_info(part)?;
    if sample_rate != fed.sample_rate {
        return Err(verify_failed(&format!(
            "FLAC sample rate {sample_rate} Hz, expected {} Hz",
            fed.sample_rate
        )));
    }
    let mut command = Command::new(ffmpeg);
    apply_no_window(&mut command);
    command
        .args(["-hide_banner", "-loglevel", "error", "-nostdin", "-i"])
        .arg(part)
        .args(["-vn", "-f", "s16le", "-c:a", "pcm_s16le", "pipe:1"])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let mut child = command
        .spawn()
        .map_err(|error| failure(codes::AUDIO_ASSEMBLY_FFMPEG_START_FAILED, error))?;
    let stderr = child.stderr.take().expect("stderr capturé");
    let stderr_thread = std::thread::spawn(move || {
        let mut text = Vec::new();
        let _ = { stderr }.read_to_end(&mut text);
        text
    });
    let mut stdout = child.stdout.take().expect("stdout capturé");
    let mut hasher = Sha256::new();
    let mut bytes = 0_u64;
    let mut buffer = vec![0_u8; 64 * 1024];
    let read_result = loop {
        match stdout.read(&mut buffer) {
            Ok(0) => break Ok(()),
            Ok(read) => {
                hasher.update(&buffer[..read]);
                bytes += read as u64;
            }
            Err(error) if error.kind() == io::ErrorKind::Interrupted => {}
            Err(error) => break Err(error),
        }
    };
    drop(stdout);
    let status = child.wait();
    let stderr = stderr_thread.join().unwrap_or_default();
    read_result.map_err(encode_error)?;
    let status = status.map_err(encode_error)?;
    let stderr_text = String::from_utf8_lossy(&stderr);
    if !status.success() || !stderr_text.trim().is_empty() {
        return Err(encode_error(compact_ffmpeg_error(&stderr)));
    }
    if bytes != fed.samples * 2 {
        return Err(verify_failed(&format!(
            "{} samples read back, {} written",
            bytes / 2,
            fed.samples
        )));
    }
    if <[u8; 32]>::from(hasher.finalize()) != fed.digest {
        return Err(verify_failed("decoded file differs from the recording"));
    }
    Ok(())
}

/// Publie sous un nom neuf sans jamais remplacer un fichier existant : la
/// primitive native échoue si la cible existe (pas de `exists()` puis écriture).
/// Avant chaque tentative, le bloc de fin du journal annonce la cible et
/// l'empreinte, pour qu'un arrêt juste après la publication ne la duplique pas.
fn publish(
    journal: &mut File,
    valid_len: u64,
    part: &Path,
    dir: &Path,
    file_name: &str,
    digest: [u8; 32],
    publisher: Publisher<'_>,
) -> Result<PathBuf, String> {
    let mut last_error = String::new();
    for _ in 0..PUBLISH_ATTEMPTS {
        let target = unique_audio_assembly_path(dir, file_name)?;
        let marker = PublishMarker {
            file_name: target
                .file_name()
                .map(|name| name.to_string_lossy().into_owned())
                .unwrap_or_default(),
            digest,
        };
        write_marker(journal, valid_len, &marker)
            .map_err(|error| failure(codes::AUDIO_RECORDING_JOURNAL_FAILED, error))?;
        let attempt = match publisher(part, &target) {
            Err(error) if error.code == codes::CATALOG_FILE_PUBLICATION_UNAVAILABLE => {
                copy_exclusive(part, &target)
            }
            other => other.map_err(|error| {
                if error.code == codes::CATALOG_FILE_NAME_CONFLICT {
                    io::Error::from(io::ErrorKind::AlreadyExists)
                } else {
                    io::Error::other(error.detail.unwrap_or(error.code))
                }
            }),
        };
        match attempt {
            Ok(()) => return Ok(target),
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {
                last_error = error.to_string();
            }
            Err(error) => return Err(failure(codes::AUDIO_RECORDING_SAVE_FAILED, error)),
        }
    }
    Err(failure(codes::AUDIO_RECORDING_NAME_EXHAUSTED, last_error))
}

/// Dernier repli propre à l'enregistrement quand le volume n'offre ni renommage
/// exclusif ni lien dur (exFAT, certains partages) : création exclusive de la
/// cible (`O_EXCL`/`CREATE_NEW`, valable partout), copie, synchronisation, puis
/// retrait du `.part`. Une copie ratée supprime la cible partielle.
pub(super) fn copy_exclusive(part: &Path, target: &Path) -> io::Result<()> {
    let mut destination = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(target)?;
    let copied = File::open(part)
        .and_then(|mut source| io::copy(&mut source, &mut destination))
        .and_then(|_| destination.sync_all());
    drop(destination);
    if let Err(error) = copied {
        let _ = fs::remove_file(target);
        return Err(error);
    }
    if let Some(dir) = target.parent() {
        let _ = sync_directory(dir);
    }
    fs::remove_file(part)
}

#[cfg(test)]
pub(crate) fn fed_for_test(pcm: &[i16], sample_rate: u32) -> Fed {
    let mut hasher = Sha256::new();
    for sample in pcm {
        hasher.update(sample.to_le_bytes());
    }
    Fed {
        samples: pcm.len() as u64,
        sample_rate,
        digest: hasher.finalize().into(),
    }
}
