//! Journal de prise : écriture durable d'un PCM i16 mono par courts blocs.
//!
//! Format (petit-boutiste) : un en-tête `SSTAKE01 | fréquence u32 | canaux u16 |
//! longueur du nom u16 | nom UTF-8 | CRC32 de ce qui précède`, puis des blocs
//! `nombre d'échantillons u32 | CRC32 de la charge u32 | échantillons i16`.
//!
//! Pourquoi des blocs auto-décrits plutôt qu'un WAV dont on reconstruit les
//! tailles : un plantage laisse un fichier dont la fin peut être tronquée en
//! plein bloc, ou remplie de zéros par le système de fichiers. Le CRC par bloc
//! détecte les deux cas et la lecture s'arrête au dernier bloc complet et
//! valide ; rien n'est à réparer en place, et le journal porte lui-même le nom
//! de livraison, ce qu'un WAV ne peut pas faire.
//!
//! Un bloc de fin (`nombre d'échantillons = 0`) peut suivre les blocs : il porte le
//! nom de la cible et l'empreinte SHA-256 du FLAC prêt à être publié, écrit avant
//! chaque tentative de publication. Si l'application s'arrête entre la publication
//! et la suppression du journal, la récupération reconnaît la cible déjà publiée
//! (même empreinte) et ne republie rien.
//!
//! Un verrou exclusif sur le fichier (`File::try_lock`) marque le journal comme
//! tenu : par l'écrivain d'une prise vivante, puis par quiconque le finalise.
//!
//! Le journal vit dans le dossier d'enregistrements de destination (espace de
//! travail, dossier du projet ou session temporaire) : même volume que le FLAC
//! publié (publication par renommage, espace mesuré au bon endroit), et la
//! récupération au lancement retrouve la destination sans table à part.
use crate::support::disk_space::available_bytes;
use crate::support::paths::without_verbatim_prefix;
use crate::support::temp::{RECORDING_JOURNAL_EXTENSION, RECORDING_JOURNAL_PREFIX};
use crate::support::user_message;
use crate::support::user_message::codes;
use std::fs::{self, File, OpenOptions, TryLockError};
use std::io::{self, BufReader, Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::Arc;

use super::finalize::{finalize_locked, FinalizedTake, PcmProcessor};
use super::resample::scale_ceil;
use super::validate_take_filename;
use crate::services::project_files::{media_output_dir, ProjectMediaDestination};

pub(super) const JOURNAL_PREFIX: &str = RECORDING_JOURNAL_PREFIX;
pub(super) const JOURNAL_EXTENSION: &str = RECORDING_JOURNAL_EXTENSION;
const MAGIC: &[u8; 8] = b"SSTAKE01";
const MARKER_MAGIC: &[u8; 8] = b"SSDONE01";
const MAX_BLOCK_SAMPLES: usize = 1 << 16;
const MAX_MARKER_BYTES: u64 = 4096;
const MAX_SAMPLE_RATE: u32 = 655_350;
/// Marge laissée libre en permanence pendant la prise (autres écritures, FLAC).
const SPACE_MARGIN_BYTES: u64 = 64 * 1024 * 1024;
/// Espace exigé pour démarrer : la marge plus de quoi enregistrer un moment.
const START_RESERVE_BYTES: u64 = 128 * 1024 * 1024;

/// Mesure de l'espace libre d'un dossier (injectable pour les tests).
pub(crate) type FreeSpaceProbe = Arc<dyn Fn(&Path) -> io::Result<u64> + Send + Sync>;

pub(crate) fn system_free_space() -> FreeSpaceProbe {
    Arc::new(available_bytes)
}

/// Ouvre un journal existant et prend son verrou exclusif. `None` si une autre
/// prise ou une autre récupération le tient : on n'y touche pas.
///
/// Quelques essais rapprochés : un processus fils lancé entre `fork` et `exec`
/// (ffmpeg d'un autre travail) détient brièvement une copie du descripteur, donc
/// le verrou, d'un journal pourtant libre.
pub(super) fn open_locked(path: &Path) -> io::Result<Option<File>> {
    let file = OpenOptions::new().read(true).write(true).open(path)?;
    for attempt in 0..10 {
        match file.try_lock() {
            // Le verrou d'un fichier déjà délié (finalisé par un concurrent entre-temps)
            // s'obtient quand même : on vérifie que le journal existe toujours.
            Ok(()) => return Ok(path.is_file().then_some(file)),
            Err(TryLockError::WouldBlock) if attempt < 9 => {
                std::thread::sleep(std::time::Duration::from_millis(20));
            }
            Err(TryLockError::WouldBlock) => return Ok(None),
            Err(TryLockError::Error(error)) => return Err(error),
        }
    }
    Ok(None)
}

pub(super) fn failure(code: &str, error: impl std::fmt::Display) -> String {
    let error = error.to_string();
    user_message::UserMessage::new(code)
        .param("error", user_message::transport_param(error.clone()))
        .with_detail(user_message::transport_detail(&error))
        .into_transport()
}

fn coded(code: &str, detail: &str) -> String {
    user_message::UserMessage::new(code)
        .with_detail(detail.to_string())
        .into_transport()
}

fn no_space_to_start() -> String {
    coded(
        codes::AUDIO_RECORDING_START_NO_SPACE,
        "Pas assez d'espace disque pour démarrer l'enregistrement.",
    )
}

fn no_space_during() -> String {
    coded(
        codes::AUDIO_RECORDING_STOPPED_NO_SPACE,
        "Plus assez d'espace disque : l'enregistrement s'est arrêté.",
    )
}

pub(super) fn no_space_to_finish() -> String {
    coded(
        codes::AUDIO_RECORDING_FINISH_NO_SPACE,
        "Pas assez d'espace disque pour terminer l'enregistrement.",
    )
}

pub(super) fn journal_unreadable() -> String {
    coded(
        codes::AUDIO_RECORDING_JOURNAL_UNREADABLE,
        "Fichier de sauvegarde d'enregistrement illisible.",
    )
}

pub(super) fn verify_failed(detail: &str) -> String {
    coded(codes::AUDIO_RECORDING_VERIFY_FAILED, detail)
}

/// Octets à prévoir pour le FLAC d'un PCM de `pcm_bytes` : le pire cas d'un
/// FLAC reste proche de la taille brute, sans supposer de taux de compression.
pub(super) fn flac_budget(pcm_bytes: u64) -> u64 {
    pcm_bytes.saturating_add(pcm_bytes / 100 + 64 * 1024)
}

const CRC_TABLE: [u32; 256] = {
    let mut table = [0_u32; 256];
    let mut i = 0;
    while i < 256 {
        let mut crc = i as u32;
        let mut bit = 0;
        while bit < 8 {
            crc = if crc & 1 != 0 {
                (crc >> 1) ^ 0xEDB8_8320
            } else {
                crc >> 1
            };
            bit += 1;
        }
        table[i] = crc;
        i += 1;
    }
    table
};

fn crc32(bytes: &[u8]) -> u32 {
    let mut crc = !0_u32;
    for byte in bytes {
        crc = CRC_TABLE[((crc ^ *byte as u32) & 0xFF) as usize] ^ (crc >> 8);
    }
    !crc
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct JournalHeader {
    pub sample_rate: u32,
    pub file_name: String,
}

fn encode_header(header: &JournalHeader) -> Vec<u8> {
    let name = header.file_name.as_bytes();
    let mut bytes = Vec::with_capacity(20 + name.len());
    bytes.extend_from_slice(MAGIC);
    bytes.extend_from_slice(&header.sample_rate.to_le_bytes());
    bytes.extend_from_slice(&1_u16.to_le_bytes());
    bytes.extend_from_slice(&(name.len() as u16).to_le_bytes());
    bytes.extend_from_slice(name);
    let crc = crc32(&bytes);
    bytes.extend_from_slice(&crc.to_le_bytes());
    bytes
}

fn sync_dir(dir: &Path) {
    // Meilleur effort : la barrière de répertoire n'existe pas partout.
    let _ = crate::services::catalogue::files::publish::sync_directory(dir);
}

pub(super) fn is_journal_name(name: &str) -> bool {
    name.starts_with(JOURNAL_PREFIX) && name.ends_with(&format!(".{JOURNAL_EXTENSION}"))
}

pub(super) enum HeaderProblem {
    /// Fichier plus court que son en-tête : aucun son n'a pu y être écrit.
    Incomplete,
    /// Ce n'est pas un journal que nous reconnaissons : on n'y touche pas.
    Unrecognized,
}

pub(super) struct JournalReader {
    reader: BufReader<File>,
    pub header: JournalHeader,
    valid_len: u64,
}

impl JournalReader {
    /// Lit l'en-tête depuis le début du fichier (déjà ouvert et verrouillé).
    pub(super) fn from_file(mut file: File) -> io::Result<Result<Self, HeaderProblem>> {
        file.seek(SeekFrom::Start(0))?;
        let mut reader = BufReader::new(file);
        let mut fixed = [0_u8; 16];
        if !read_exact_or_eof(&mut reader, &mut fixed)? {
            return Ok(Err(HeaderProblem::Incomplete));
        }
        if &fixed[..8] != MAGIC {
            return Ok(Err(HeaderProblem::Unrecognized));
        }
        let sample_rate = u32::from_le_bytes(fixed[8..12].try_into().unwrap());
        let channels = u16::from_le_bytes(fixed[12..14].try_into().unwrap());
        let name_len = u16::from_le_bytes(fixed[14..16].try_into().unwrap()) as usize;
        let mut rest = vec![0_u8; name_len + 4];
        if !read_exact_or_eof(&mut reader, &mut rest)? {
            return Ok(Err(HeaderProblem::Incomplete));
        }
        let mut covered = fixed.to_vec();
        covered.extend_from_slice(&rest[..name_len]);
        let stored = u32::from_le_bytes(rest[name_len..].try_into().unwrap());
        let Ok(file_name) = String::from_utf8(rest[..name_len].to_vec()) else {
            return Ok(Err(HeaderProblem::Unrecognized));
        };
        if stored != crc32(&covered)
            || channels != 1
            || sample_rate == 0
            || sample_rate > MAX_SAMPLE_RATE
        {
            return Ok(Err(HeaderProblem::Unrecognized));
        }
        Ok(Ok(Self {
            reader,
            header: JournalHeader {
                sample_rate,
                file_name,
            },
            valid_len: (16 + name_len + 4) as u64,
        }))
    }

    /// Fin du dernier bloc valide lu : c'est là que s'écrit le bloc de fin.
    pub(super) fn valid_len(&self) -> u64 {
        self.valid_len
    }

    /// Rend le fichier (donc son verrou) une fois la lecture terminée.
    pub(super) fn into_file(self) -> File {
        self.reader.into_inner()
    }

    /// Lit le bloc suivant. `false` à la fin ou au premier bloc incomplet ou
    /// invalide (ou au bloc de fin) : tout ce qui suit est ignoré.
    pub(super) fn next_block(&mut self, samples: &mut Vec<i16>) -> io::Result<bool> {
        let mut head = [0_u8; 8];
        if !read_exact_or_eof(&mut self.reader, &mut head)? {
            return Ok(false);
        }
        let count = u32::from_le_bytes(head[..4].try_into().unwrap()) as usize;
        let expected = u32::from_le_bytes(head[4..].try_into().unwrap());
        if count == 0 || count > MAX_BLOCK_SAMPLES {
            return Ok(false);
        }
        let mut payload = vec![0_u8; count * 2];
        if !read_exact_or_eof(&mut self.reader, &mut payload)? || crc32(&payload) != expected {
            return Ok(false);
        }
        samples.clear();
        samples.extend(
            payload
                .chunks_exact(2)
                .map(|pair| i16::from_le_bytes([pair[0], pair[1]])),
        );
        self.valid_len += 8 + payload.len() as u64;
        Ok(true)
    }
}

/// Cible déjà choisie pour la publication et empreinte du FLAC correspondant.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct PublishMarker {
    pub file_name: String,
    pub digest: [u8; 32],
}

/// Écrit le bloc de fin à `valid_len` (écrase une éventuelle queue invalide ou
/// un marqueur précédent) et le synchronise.
/// Format : `0u32 | longueur u32 | charge (empreinte, nom) | CRC32 u32 | taille totale u32 | SSDONE01`.
pub(super) fn write_marker(
    file: &mut File,
    valid_len: u64,
    marker: &PublishMarker,
) -> io::Result<()> {
    let mut payload = marker.digest.to_vec();
    payload.extend_from_slice(marker.file_name.as_bytes());
    let total = (8 + payload.len() + 4 + 4 + 8) as u32;
    let mut bytes = Vec::with_capacity(total as usize);
    bytes.extend_from_slice(&0_u32.to_le_bytes());
    bytes.extend_from_slice(&(payload.len() as u32).to_le_bytes());
    bytes.extend_from_slice(&payload);
    bytes.extend_from_slice(&crc32(&payload).to_le_bytes());
    bytes.extend_from_slice(&total.to_le_bytes());
    bytes.extend_from_slice(MARKER_MAGIC);
    file.set_len(valid_len)?;
    file.seek(SeekFrom::Start(valid_len))?;
    file.write_all(&bytes)?;
    file.sync_all()
}

/// Cherche un bloc de fin valide à la fin du fichier (sans lire les blocs).
pub(super) fn read_marker(file: &mut File) -> io::Result<Option<PublishMarker>> {
    let length = file.metadata()?.len();
    if length < 12 {
        return Ok(None);
    }
    let mut tail = [0_u8; 12];
    file.seek(SeekFrom::Start(length - 12))?;
    file.read_exact(&mut tail)?;
    if &tail[4..] != MARKER_MAGIC {
        return Ok(None);
    }
    let total = u32::from_le_bytes(tail[..4].try_into().unwrap()) as u64;
    if !(8 + 32 + 4 + 4 + 8..=MAX_MARKER_BYTES).contains(&total) || total > length {
        return Ok(None);
    }
    let mut bytes = vec![0_u8; total as usize];
    file.seek(SeekFrom::Start(length - total))?;
    file.read_exact(&mut bytes)?;
    let payload_len = u32::from_le_bytes(bytes[4..8].try_into().unwrap()) as usize;
    if bytes[..4] != [0; 4] || 8 + payload_len + 4 + 4 + 8 != bytes.len() || payload_len < 32 {
        return Ok(None);
    }
    let payload = &bytes[8..8 + payload_len];
    let stored = u32::from_le_bytes(bytes[8 + payload_len..12 + payload_len].try_into().unwrap());
    if stored != crc32(payload) {
        return Ok(None);
    }
    let Ok(file_name) = String::from_utf8(payload[32..].to_vec()) else {
        return Ok(None);
    };
    Ok(Some(PublishMarker {
        file_name,
        digest: payload[..32].try_into().unwrap(),
    }))
}

/// `read_exact` qui distingue une fin de fichier (`false`) d'une vraie erreur.
fn read_exact_or_eof(reader: &mut impl Read, buffer: &mut [u8]) -> io::Result<bool> {
    let mut filled = 0;
    while filled < buffer.len() {
        match reader.read(&mut buffer[filled..]) {
            Ok(0) => return Ok(false),
            Ok(read) => filled += read,
            Err(error) if error.kind() == io::ErrorKind::Interrupted => {}
            Err(error) => return Err(error),
        }
    }
    Ok(true)
}

/// Écrivain de journal. Sans `finish` ni `cancel` (plantage, abandon), le
/// fichier reste et la récupération le finalise.
pub(crate) struct RecordingJournal {
    file: Option<File>,
    path: PathBuf,
    dir: PathBuf,
    sample_rate: u32,
    samples: u64,
    good_len: u64,
    since_sync: u64,
    since_space_check: u64,
    stopped: Option<String>,
    free_space: FreeSpaceProbe,
    scratch: Vec<u8>,
}

impl RecordingJournal {
    /// Ouvre le journal dans le dossier d'enregistrements d'une destination
    /// (espace de travail ou session, éventuellement un dossier de projet).
    pub(crate) fn open_in_destination(
        workspace_dir: Option<&str>,
        project_destination: Option<&ProjectMediaDestination>,
        file_name: &str,
        sample_rate: u32,
    ) -> Result<Self, String> {
        Self::open_in_destination_with(
            workspace_dir,
            project_destination,
            file_name,
            sample_rate,
            system_free_space(),
        )
    }

    pub(crate) fn open_in_destination_with(
        workspace_dir: Option<&str>,
        project_destination: Option<&ProjectMediaDestination>,
        file_name: &str,
        sample_rate: u32,
        free_space: FreeSpaceProbe,
    ) -> Result<Self, String> {
        validate_take_filename(file_name)?;
        let dir = media_output_dir(
            workspace_dir,
            "enregistrements",
            project_destination,
            codes::AUDIO_RECORDING_WORKSPACE_REQUIRED_TRANSPORT,
        )?;
        // Le dossier de projet a été validé sous sa forme canonique. La prise
        // doit ensuite avoir la même forme de chemin que lors du balayage.
        let dir = without_verbatim_prefix(dir);
        fs::create_dir_all(&dir)
            .map_err(|error| failure(codes::AUDIO_RECORDING_FOLDER_CREATE_FAILED, error))?;
        Self::create_with(&dir, sample_rate, file_name, free_space)
    }

    pub(super) fn create_with(
        dir: &Path,
        sample_rate: u32,
        file_name: &str,
        free_space: FreeSpaceProbe,
    ) -> Result<Self, String> {
        validate_take_filename(file_name)?;
        if sample_rate == 0 || sample_rate > MAX_SAMPLE_RATE {
            return Err(coded(
                codes::AUDIO_RECORDING_SAMPLE_RATE_INVALID,
                "Fréquence d'échantillonnage invalide.",
            ));
        }
        // Sonde illisible : on laisse démarrer, une vraie panne d'écriture
        // arrêtera la prise de toute façon.
        if let Ok(free) = free_space(dir) {
            if free < START_RESERVE_BYTES {
                return Err(no_space_to_start());
            }
        }
        let path = dir.join(format!(
            "{JOURNAL_PREFIX}{}.{JOURNAL_EXTENSION}",
            uuid::Uuid::new_v4()
        ));
        let header = JournalHeader {
            sample_rate,
            file_name: file_name.to_string(),
        };
        let bytes = encode_header(&header);
        let mut file = OpenOptions::new()
            .read(true)
            .write(true)
            .create_new(true)
            .open(&path)
            .map_err(|error| failure(codes::AUDIO_RECORDING_JOURNAL_FAILED, error))?;
        // Verrou exclusif tenu jusqu'à `finish`/`cancel` : la récupération ne
        // touche jamais à une prise vivante, quelle que soit l'écriture du chemin.
        if let Err(error) = file
            .try_lock()
            .map_err(|error| match error {
                TryLockError::Error(error) => error,
                TryLockError::WouldBlock => io::ErrorKind::WouldBlock.into(),
            })
            .and_then(|()| file.write_all(&bytes))
            .and_then(|()| file.sync_all())
        {
            drop(file);
            let _ = fs::remove_file(&path);
            return Err(failure(codes::AUDIO_RECORDING_JOURNAL_FAILED, error));
        }
        sync_dir(dir);
        Ok(Self {
            file: Some(file),
            path,
            dir: dir.to_path_buf(),
            sample_rate,
            samples: 0,
            good_len: bytes.len() as u64,
            since_sync: 0,
            since_space_check: 0,
            stopped: None,
            free_space,
            scratch: Vec::new(),
        })
    }

    #[cfg(test)]
    pub(crate) fn path(&self) -> &Path {
        &self.path
    }

    #[cfg(test)]
    pub(crate) fn read_locked_bytes_for_test(&mut self) -> io::Result<Vec<u8>> {
        let file = self.file.as_mut().expect("journal ouvert");
        let position = file.stream_position()?;
        file.rewind()?;
        let mut bytes = Vec::new();
        let read = file.read_to_end(&mut bytes);
        file.seek(SeekFrom::Start(position))?;
        read.map(|_| bytes)
    }

    pub(crate) fn sample_count(&self) -> u64 {
        self.samples
    }

    /// Message de l'arrêt (manque de place, écriture impossible) si la prise
    /// s'est arrêtée toute seule ; le préfixe écrit reste finalisable.
    #[cfg(test)]
    pub(crate) fn stopped(&self) -> Option<&str> {
        self.stopped.as_deref()
    }

    /// Ajoute un bloc. L'écriture est immédiate (survit à un plantage de
    /// l'application) ; la barrière disque (`fsync`) tombe environ une fois par
    /// seconde de son, ce qui borne la perte lors d'une coupure du système.
    pub(crate) fn append(&mut self, samples: &[i16]) -> Result<(), String> {
        if let Some(message) = &self.stopped {
            return Err(message.clone());
        }
        for chunk in samples.chunks(MAX_BLOCK_SAMPLES) {
            self.check_space(chunk.len())?;
            self.write_block(chunk)?;
        }
        Ok(())
    }

    fn check_space(&mut self, incoming: usize) -> Result<(), String> {
        if self.since_space_check != 0 && self.since_space_check < self.sample_rate as u64 {
            return Ok(());
        }
        self.since_space_check = 0;
        let Ok(free) = (self.free_space)(&self.dir) else {
            return Ok(());
        };
        // Le journal déjà écrit n'est plus libre : il reste à prévoir le bloc
        // entrant, le FLAC complet (coexistence avec le journal) et la marge.
        let total_samples = self.samples + incoming as u64;
        let flac_samples = scale_ceil(
            total_samples,
            self.sample_rate,
            self.sample_rate.max(super::denoise::RATE),
        );
        let required = flac_budget(flac_samples.saturating_mul(2))
            .saturating_add(incoming as u64 * 2 + SPACE_MARGIN_BYTES);
        if free < required {
            let message = no_space_during();
            self.stopped = Some(message.clone());
            return Err(message);
        }
        Ok(())
    }

    fn write_block(&mut self, chunk: &[i16]) -> Result<(), String> {
        self.scratch.clear();
        self.scratch.reserve(8 + chunk.len() * 2);
        self.scratch
            .extend_from_slice(&(chunk.len() as u32).to_le_bytes());
        self.scratch.extend_from_slice(&[0; 4]);
        for sample in chunk {
            self.scratch.extend_from_slice(&sample.to_le_bytes());
        }
        let crc = crc32(&self.scratch[8..]);
        self.scratch[4..8].copy_from_slice(&crc.to_le_bytes());
        let file = self.file.as_mut().expect("journal ouvert");
        // Une seule écriture par bloc : seul un plantage peut le couper.
        let mut result = file.write_all(&self.scratch);
        self.since_sync += chunk.len() as u64;
        if result.is_ok() && self.since_sync >= self.sample_rate as u64 {
            result = file.sync_data();
            self.since_sync = 0;
        }
        match result {
            Ok(()) => {
                self.good_len += self.scratch.len() as u64;
                self.samples += chunk.len() as u64;
                self.since_space_check += chunk.len() as u64;
                Ok(())
            }
            Err(error) => {
                // On revient au dernier bloc complet pour que le préfixe reste net.
                let _ = file.set_len(self.good_len);
                Err(self.stop_on(error))
            }
        }
    }

    fn stop_on(&mut self, error: io::Error) -> String {
        let message = if error.kind() == io::ErrorKind::StorageFull {
            no_space_during()
        } else {
            failure(codes::AUDIO_RECORDING_JOURNAL_FAILED, error)
        };
        self.stopped = Some(message.clone());
        message
    }

    /// Barrière disque sans attendre la prochaine seconde de son : la prise se met en
    /// pause, une coupure du système ne doit rien prendre de ce qui précède.
    pub(crate) fn sync(&mut self) -> Result<(), String> {
        if let Some(message) = &self.stopped {
            return Err(message.clone());
        }
        if self.since_sync > 0 {
            let file = self.file.as_mut().expect("journal ouvert");
            file.sync_data().map_err(|error| self.stop_on(error))?;
            self.since_sync = 0;
        }
        Ok(())
    }

    /// Termine la prise : traitement, FLAC vérifié, publication sans
    /// écrasement, puis suppression du journal. Sur erreur, le journal reste
    /// intact et la récupération pourra le finaliser.
    pub(crate) fn finish(self, processor: &mut dyn PcmProcessor) -> Result<FinalizedTake, String> {
        self.finish_with(
            processor,
            &crate::services::catalogue::files::publish::no_replace,
        )
    }

    pub(super) fn finish_with(
        mut self,
        processor: &mut dyn PcmProcessor,
        publisher: &dyn Fn(&Path, &Path) -> Result<(), user_message::UserMessage>,
    ) -> Result<FinalizedTake, String> {
        let file = self.file.take().expect("journal ouvert");
        file.sync_all()
            .map_err(|error| failure(codes::AUDIO_RECORDING_JOURNAL_FAILED, error))?;
        // Le verrou passe tel quel à la finalisation (aucune fenêtre où la
        // récupération pourrait s'en saisir).
        finalize_locked(file, &self.path, processor, &self.free_space, publisher)
    }

    /// Test : même prise, publication injectée.
    #[cfg(test)]
    pub(crate) fn finish_with_publisher_for_test(
        self,
        processor: &mut dyn PcmProcessor,
        publisher: &dyn Fn(&Path, &Path) -> Result<(), user_message::UserMessage>,
    ) -> Result<FinalizedTake, String> {
        self.finish_with(processor, publisher)
    }

    /// Test : remplace le fichier d'écriture (par `/dev/full`, pour un vrai ENOSPC).
    #[cfg(test)]
    pub(crate) fn swap_file_for_test(&mut self, file: File) {
        self.file = Some(file);
    }

    /// Annulation volontaire : le journal disparaît, rien n'est publié.
    pub(crate) fn cancel(mut self) {
        self.file = None;
        let _ = fs::remove_file(&self.path);
        sync_dir(&self.dir);
    }
}
