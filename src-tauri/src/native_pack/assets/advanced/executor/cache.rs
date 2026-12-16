//! MP3 produits : même enveloppe et même stockage atomique que le cache d'analyses.
//! Une lecture possède ses octets et ferme le fichier avant toute publication :
//! une éviction concurrente ne peut ni tronquer la sortie ni retenir un handle Windows.
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::SystemTime;

use sha2::{Digest, Sha256};

use super::super::plan::{ConversionPlan, ConversionTask};
use crate::support::audio_norm::analysis::FfmpegIdentity;
use crate::support::disk_cache;

pub(crate) const DISK_CACHE_DIR: &str = "produced-mp3";
// Seul interrupteur du lot : false retire toutes les lectures et écritures.
const ENABLED: bool = true;
const MAX_BYTES: u64 = 1024 * 1024 * 1024;
const MAGIC: &[u8; 4] = b"SSMP";
const FORMAT: u32 = 1;
const HEADER: usize = 80;
const EXECUTOR_VERSION: &str = "mp3-executor-v1";
static ROOT: OnceLock<PathBuf> = OnceLock::new();
// Une lecture du binaire par session, renouvelée si son identité change.
// Les exécuteurs neufs d'une régénération partagent ce mémo.
static FFMPEG_SHA: Mutex<Option<(FfmpegIdentity, Option<String>)>> = Mutex::new(None);

pub(crate) fn initialize(root: PathBuf) {
    if ENABLED {
        disk_cache::purge(&root, "mp3cache", MAX_BYTES);
        let _ = ROOT.set(root);
    }
}

pub(super) struct Mp3Cache {
    pub(super) root: PathBuf,
}

impl Mp3Cache {
    pub(super) fn configured() -> Option<Self> {
        if !ENABLED {
            return None;
        }
        #[cfg(test)]
        if let Some(root) = TEST_ROOT.with(|root| root.borrow().clone()) {
            return root.map(Self::new);
        }
        ROOT.get().cloned().map(Self::new)
    }

    pub(super) fn new(root: PathBuf) -> Self {
        Self { root }
    }

    pub(super) fn key(&self, task: &ConversionTask, ffmpeg: &Path) -> Option<[u8; 32]> {
        let ConversionPlan::AudioEncode { filters, .. } = task.plan() else {
            return None;
        };
        let identity = FfmpegIdentity::of(ffmpeg);
        let mut known = FFMPEG_SHA.lock().unwrap_or_else(|p| p.into_inner());
        if known.as_ref().is_none_or(|(seen, _)| *seen != identity) {
            *known = Some((
                identity,
                super::sha256_file(ffmpeg).ok().map(|(sha, _)| sha),
            ));
        }
        Some(key(
            task,
            known.as_ref()?.1.as_ref()?,
            env!("CARGO_PKG_VERSION"),
            filters,
        ))
    }

    pub(super) fn path(&self, key: &[u8; 32]) -> PathBuf {
        let name: String = key.iter().map(|b| format!("{b:02x}")).collect();
        self.root.join(format!("{name}.mp3cache"))
    }

    pub(super) fn load(&self, key: &[u8; 32]) -> Option<Vec<u8>> {
        let path = self.path(key);
        let len = fs::metadata(&path).ok()?.len();
        if len <= HEADER as u64 || len > MAX_BYTES {
            let _ = fs::remove_file(path);
            return None;
        }
        let mut bytes = fs::read(&path).ok()?;
        let valid = bytes.len() >= HEADER
            && &bytes[..4] == MAGIC
            && bytes[4..8] == FORMAT.to_le_bytes()
            && bytes[8..40] == key[..]
            && bytes[40..48] == ((bytes.len() - HEADER) as u64).to_le_bytes()
            && bytes[48..80] == Sha256::digest(&bytes[HEADER..])[..];
        if !valid {
            let _ = fs::remove_file(path);
            return None;
        }
        if let Ok(file) = fs::OpenOptions::new().write(true).open(path) {
            let _ = file.set_modified(SystemTime::now());
        }
        bytes.drain(..HEADER);
        Some(bytes)
    }

    pub(super) fn store(&self, key: &[u8; 32], output: &Path) {
        let Ok(metadata) = fs::metadata(output) else {
            return;
        };
        if metadata.len() == 0 || metadata.len() > MAX_BYTES - HEADER as u64 {
            return;
        }
        let Ok(payload) = fs::read(output) else {
            return;
        };
        if payload.is_empty()
            || payload.len() as u64 + HEADER as u64 > MAX_BYTES
            || fs::create_dir_all(&self.root).is_err()
        {
            return;
        }
        let mut bytes = Vec::with_capacity(HEADER + payload.len());
        bytes.extend_from_slice(MAGIC);
        bytes.extend_from_slice(&FORMAT.to_le_bytes());
        bytes.extend_from_slice(key);
        bytes.extend_from_slice(&(payload.len() as u64).to_le_bytes());
        bytes.extend_from_slice(&Sha256::digest(&payload));
        bytes.extend_from_slice(&payload);
        if disk_cache::write_atomic(&self.path(key), &bytes) {
            disk_cache::purge(&self.root, "mp3cache", MAX_BYTES);
        }
    }
}

fn key(task: &ConversionTask, ffmpeg_sha: &str, app_version: &str, filters: &str) -> [u8; 32] {
    let mut hash = Sha256::new();
    if let ConversionPlan::AudioEncode { downmix, .. } = task.plan() {
        hash.update([match downmix {
            crate::support::audio_norm::analysis::DownmixLaw::Ordinary => 0,
            crate::support::audio_norm::analysis::DownmixLaw::PolarityFold => 1,
        }]);
    }
    // La loi ci-dessus complète le plan canonique. Les arguments réels
    // utilisent des sentinelles fixes pour exclure les chemins de la clé.
    for part in [
        "story-studio/produced-mp3",
        EXECUTOR_VERSION,
        app_version,
        task.snapshot_sha256(),
        &task.plan().encode(),
        ffmpeg_sha,
    ]
    .into_iter()
    .map(str::to_owned)
    .chain(super::mp3_encode_args(
        Path::new("SOURCE"),
        Path::new("OUTPUT"),
        filters,
    )) {
        hash.update((part.len() as u64).to_le_bytes());
        hash.update(part.as_bytes());
    }
    hash.finalize().into()
}

#[cfg(test)]
thread_local! {
    pub(in crate::native_pack) static TEST_ROOT: std::cell::RefCell<Option<Option<PathBuf>>> = const { std::cell::RefCell::new(None) };
    pub(super) static TEST_LAUNCHES: std::cell::RefCell<Option<crate::support::tool_run::LaunchCounter>> = const { std::cell::RefCell::new(None) };
}

#[cfg(test)]
mod tests;
