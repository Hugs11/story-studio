//! Cache disque des analyses (passe A) et des mesures EBU (passe B), sous le
//! cache mémoire : un fichier par clé, dans un dossier de cache de
//! l'application (jamais dans le dossier d'un projet).
//!
//! - Clé : celle du cache mémoire, l'identité de ffmpeg (chemin, taille, date)
//!   remplacée par le SHA-256 du binaire (relu seulement si cette identité
//!   change), plus la version de l'application : une autre version repart à
//!   froid, ce qui couvre le code hors du module d'analyse qui détermine aussi
//!   le résultat. Le jeu de mesures est noté dans l'entrée : une demande plus
//!   large recalcule l'union et remplace l'entrée, comme en mémoire.
//! - Entrée : en-tête (magie, version du format, clé, longueur, somme de
//!   contrôle) puis la valeur ; lue entière avant usage. Tronquée, corrompue ou
//!   d'un autre format : ignorée, puis recalculée et réécrite.
//! - Écriture dans un temporaire du même dossier puis renommage ; seul un
//!   résultat complet d'une tâche partagée s'écrit (la pastille, `LocalOnly`,
//!   lit sans jamais écrire). Une passe A refusée ou récupérée peut venir d'un
//!   échec passager de ffmpeg (fichier verrouillé, processus tué) : elle reste
//!   dans le cache mémoire de la session mais ne s'écrit jamais sur disque.
//! - Purge par âge et par taille comme le cache des pics
//!   (`support/audio_peaks/cache.rs`). Une suppression refusée (fichier ouvert)
//!   est sautée et reprise à la purge suivante.

pub(super) mod codec;

use sha2::{Digest, Sha256};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, PoisonError};
use std::time::SystemTime;

use super::context::{AnalysisKey, FfmpegIdentity};
use super::tasks::{TaskKey, TaskValue, WorkOutput, WorkResult};
use super::types::{Decodability, LoudnessMode, MeasureSet};

/// Sous-dossier du cache de l'application.
pub(crate) const DISK_CACHE_DIR: &str = "sound-analyses";

const MAGIC: &[u8; 4] = b"SSAN";
/// Version du format des fichiers : à incrémenter quand l'écriture d'une valeur
/// change (`codec.rs`). La version de l'analyse, elle, est dans la clé.
const FORMAT_VERSION: u32 = 2;
/// Magie, format, clé, longueur de la valeur, somme de contrôle de la valeur.
const HEADER_LEN: usize = 4 + 4 + 32 + 8 + 32;
/// Taille maximale du dossier ; au-delà, les entrées les moins récemment
/// utilisées sont supprimées.
const DEFAULT_MAX_TOTAL_BYTES: u64 = 64 * 1024 * 1024;
/// Version de l'application, dans la clé de chaque entrée.
pub(super) const APP_VERSION: &str = env!("CARGO_PKG_VERSION");
pub(super) const ENTRY_EXTENSION: &str = "analysis";

pub(crate) struct DiskCache {
    dir: PathBuf,
    max_total_bytes: u64,
    ffmpeg: PathBuf,
    /// Version de l'application dans la clé (`APP_VERSION` ; fixée par les tests).
    app_version: &'static str,
    /// SHA-256 du binaire ffmpeg et l'identité (chemin, taille, date) sous
    /// laquelle il a été lu : un binaire remplacé au même chemin est relu.
    /// `None` (outil illisible) : pas de cache disque.
    ffmpeg_sha256: Mutex<Option<(FfmpegIdentity, Option<[u8; 32]>)>>,
}

impl DiskCache {
    pub(super) fn new(dir: PathBuf, ffmpeg: PathBuf) -> Self {
        Self::with_limit(dir, ffmpeg, DEFAULT_MAX_TOTAL_BYTES)
    }

    pub(super) fn with_limit(dir: PathBuf, ffmpeg: PathBuf, max_total_bytes: u64) -> Self {
        Self {
            dir,
            max_total_bytes,
            ffmpeg,
            app_version: APP_VERSION,
            ffmpeg_sha256: Mutex::new(None),
        }
    }

    /// Le même cache, sous une autre version de l'application (tests).
    #[cfg(test)]
    pub(super) fn with_app_version(mut self, app_version: &'static str) -> Self {
        self.app_version = app_version;
        self
    }

    fn ffmpeg_sha256(&self) -> Option<[u8; 32]> {
        let identity = FfmpegIdentity::of(&self.ffmpeg);
        let mut known = self
            .ffmpeg_sha256
            .lock()
            .unwrap_or_else(PoisonError::into_inner);
        match known.as_ref() {
            Some((seen, sha)) if *seen == identity => *sha,
            _ => {
                let sha = sha256_of_file(&self.ffmpeg);
                *known = Some((identity, sha));
                sha
            }
        }
    }

    /// Le nom de l'entrée de `key`, ou `None` si ffmpeg n'a pas pu être haché.
    pub(super) fn digest(&self, key: &TaskKey) -> Option<[u8; 32]> {
        Some(entry_digest(key, &self.ffmpeg_sha256()?, self.app_version))
    }

    fn entry_path(&self, digest: &[u8; 32]) -> PathBuf {
        let name: String = digest.iter().map(|byte| format!("{byte:02x}")).collect();
        self.dir.join(format!("{name}.{ENTRY_EXTENSION}"))
    }

    /// La valeur gardée sous `digest`, si l'entrée est entière et valide.
    pub(super) fn load(&self, digest: &[u8; 32]) -> Option<TaskValue> {
        let path = self.entry_path(digest);
        let bytes = fs::read(&path).ok()?;
        let value = decode_entry(&bytes, digest)?;
        // Marque l'entrée comme récemment utilisée pour la purge.
        if let Ok(file) = fs::OpenOptions::new().write(true).open(&path) {
            let _ = file.set_modified(SystemTime::now());
        }
        Some(value)
    }

    /// Écrit l'entrée (temporaire puis renommage) puis purge le dossier.
    /// Meilleur effort : un échec d'écriture ne remet pas en cause le résultat.
    pub(super) fn store(&self, digest: &[u8; 32], value: &TaskValue) {
        let Some(bytes) = encode_entry(value, digest) else {
            return;
        };
        if bytes.len() as u64 > self.max_total_bytes || fs::create_dir_all(&self.dir).is_err() {
            return;
        }
        let path = self.entry_path(digest);
        if crate::support::disk_cache::write_atomic(&path, &bytes) {
            self.purge();
        }
    }

    pub(super) fn purge(&self) {
        crate::support::disk_cache::purge(&self.dir, ENTRY_EXTENSION, self.max_total_bytes);
    }
}

/// Le calcul d'une tâche, précédé de la lecture du disque et suivi de son
/// écriture. `write` : la tâche est née d'un demandeur `Shared`.
pub(super) fn through_disk(
    disk: Option<&Arc<DiskCache>>,
    key: &TaskKey,
    write: bool,
    measures: MeasureSet,
    compute: impl FnOnce(MeasureSet) -> WorkResult,
) -> WorkResult {
    let Some((disk, digest)) = disk.and_then(|disk| Some((disk, disk.digest(key)?))) else {
        return compute(measures);
    };
    let mut wanted = measures;
    if let Some(value) = disk.load(&digest) {
        let provides = value.provides();
        if provides.covers(measures) {
            return Ok(WorkOutput {
                value,
                cacheable: true,
            });
        }
        wanted = wanted.union(provides);
    }
    let output = compute(wanted)?;
    if write && output.cacheable && is_persistent(&output.value) {
        disk.store(&digest, &output.value);
    }
    Ok(output)
}

/// Une valeur qui peut s'écrire sur disque : toute passe B gardable, et une
/// passe A seulement propre (un refus ou une récupération peut être passager).
fn is_persistent(value: &TaskValue) -> bool {
    match value {
        TaskValue::Analysis(analysis) => matches!(analysis.decodability, Decodability::Clean),
        TaskValue::Loudness(_) => true,
    }
}

/// Le nom d'une entrée : tout ce qui détermine le résultat. Chaque énumération
/// est écrite par une correspondance exhaustive : une variante ajoutée oblige à
/// lui donner sa propre étiquette.
pub(super) fn entry_digest(key: &TaskKey, ffmpeg_sha256: &[u8; 32], app_version: &str) -> [u8; 32] {
    let mut hasher = Sha256::new();
    hasher.update(b"story-studio/sound-analysis\0");
    hasher.update(FORMAT_VERSION.to_le_bytes());
    hasher.update((app_version.len() as u64).to_le_bytes());
    hasher.update(app_version.as_bytes());
    let analysis = |hasher: &mut Sha256, key: &AnalysisKey| {
        hasher.update(key.content_sha256);
        hasher.update(key.stream_rank.to_le_bytes());
        hasher.update(key.version.to_le_bytes());
        hasher.update(ffmpeg_sha256);
        hasher.update([codec::downmix_tag(key.downmix)]);
    };
    match key {
        TaskKey::Analysis(key) => {
            hasher.update([1]);
            analysis(&mut hasher, key);
        }
        TaskKey::Loudness(key) => {
            hasher.update([2]);
            analysis(&mut hasher, &key.analysis);
            hasher.update((key.filters.len() as u64).to_le_bytes());
            hasher.update(key.filters.as_bytes());
            hasher.update([match key.mode {
                LoudnessMode::Generation => 0,
                LoudnessMode::Strict => 1,
                LoudnessMode::Level => 2,
            }]);
        }
    }
    hasher.finalize().into()
}

fn encode_entry(value: &TaskValue, digest: &[u8; 32]) -> Option<Vec<u8>> {
    let payload = codec::encode(value)?;
    let mut bytes = Vec::with_capacity(HEADER_LEN + payload.len());
    bytes.extend_from_slice(MAGIC);
    bytes.extend_from_slice(&FORMAT_VERSION.to_le_bytes());
    bytes.extend_from_slice(digest);
    bytes.extend_from_slice(&(payload.len() as u64).to_le_bytes());
    bytes.extend_from_slice(&Sha256::digest(&payload));
    bytes.extend_from_slice(&payload);
    Some(bytes)
}

/// La valeur d'une entrée lue entière, si son en-tête, sa longueur et sa somme
/// de contrôle sont ceux attendus.
pub(super) fn decode_entry(bytes: &[u8], digest: &[u8; 32]) -> Option<TaskValue> {
    if bytes.len() < HEADER_LEN {
        return None;
    }
    let (header, payload) = bytes.split_at(HEADER_LEN);
    let mut header = codec::Reader::new(header);
    let mut magic = [0_u8; 4];
    for byte in &mut magic {
        *byte = header.u8()?;
    }
    if &magic != MAGIC || header.u32()? != FORMAT_VERSION {
        return None;
    }
    let mut stored_key = [0_u8; 32];
    for byte in &mut stored_key {
        *byte = header.u8()?;
    }
    if &stored_key != digest || header.u64()? != payload.len() as u64 {
        return None;
    }
    let mut checksum = [0_u8; 32];
    for byte in &mut checksum {
        *byte = header.u8()?;
    }
    if checksum != <[u8; 32]>::from(Sha256::digest(payload)) {
        return None;
    }
    codec::decode(payload)
}

fn sha256_of_file(path: &Path) -> Option<[u8; 32]> {
    let mut file = fs::File::open(path).ok()?;
    if !file.metadata().ok()?.is_file() {
        return None;
    }
    let mut hasher = Sha256::new();
    std::io::copy(&mut file, &mut hasher).ok()?;
    Some(hasher.finalize().into())
}
