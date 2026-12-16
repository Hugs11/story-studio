use sha2::{Digest, Sha256};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use super::Peaks;

const MAGIC: &[u8; 4] = b"SSPC";
/// En-tête du fichier de cache : magie, empreinte du chemin, taille, date.
const HEADER_LEN: usize = 4 + 32 + 8 + 8;
/// Taille maximale du dossier ; au-delà, les entrées les moins récemment
/// utilisées sont supprimées.
const DEFAULT_MAX_TOTAL_BYTES: u64 = 64 * 1024 * 1024;
/// Une entrée inutilisée depuis ce délai est supprimée.
const MAX_AGE: Duration = Duration::from_secs(30 * 24 * 3600);
/// Un fichier temporaire d'écriture abandonné est supprimé après ce délai.
const LEFTOVER_AGE: Duration = Duration::from_secs(3600);
const ENTRY_EXTENSION: &str = "peaks";
static NEXT_TEMPORARY: AtomicU64 = AtomicU64::new(0);

/// Empreinte d'un fichier source : chemin + taille + date de modification.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub(crate) struct SourceStamp {
    pub path: PathBuf,
    pub size: u64,
    pub modified_ns: u64,
}

impl SourceStamp {
    pub(crate) fn of(path: &Path) -> std::io::Result<Self> {
        let metadata = fs::metadata(path)?;
        if !metadata.is_file() {
            return Err(std::io::Error::other("expected a regular file"));
        }
        let modified_ns = metadata
            .modified()?
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos() as u64)
            .unwrap_or(0);
        Ok(Self {
            path: path.to_path_buf(),
            size: metadata.len(),
            modified_ns,
        })
    }

    fn path_digest(&self) -> [u8; 32] {
        Sha256::digest(self.path.to_string_lossy().as_bytes()).into()
    }

    fn header(&self) -> Vec<u8> {
        let mut header = Vec::with_capacity(HEADER_LEN);
        header.extend_from_slice(MAGIC);
        header.extend_from_slice(&self.path_digest());
        header.extend_from_slice(&self.size.to_le_bytes());
        header.extend_from_slice(&self.modified_ns.to_le_bytes());
        header
    }
}

/// Cache disque des pics, un fichier par source, dans un dossier de cache de
/// l'application (jamais dans le dossier d'un projet).
pub(crate) struct PeaksCache {
    dir: PathBuf,
    max_total_bytes: u64,
}

impl PeaksCache {
    pub(crate) fn new(dir: PathBuf) -> Self {
        Self::with_limit(dir, DEFAULT_MAX_TOTAL_BYTES)
    }

    pub(crate) fn with_limit(dir: PathBuf, max_total_bytes: u64) -> Self {
        Self {
            dir,
            max_total_bytes,
        }
    }

    fn entry_path(&self, stamp: &SourceStamp) -> PathBuf {
        let name: String = stamp.path_digest()[..16]
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect();
        self.dir.join(format!("{name}.{ENTRY_EXTENSION}"))
    }

    /// Octets encodés des pics si une entrée valide existe pour cette empreinte.
    pub(crate) fn load(&self, stamp: &SourceStamp) -> Option<Vec<u8>> {
        let path = self.entry_path(stamp);
        let bytes = fs::read(&path).ok()?;
        if bytes.len() < HEADER_LEN || bytes[..HEADER_LEN] != stamp.header()[..] {
            return None;
        }
        let payload = bytes[HEADER_LEN..].to_vec();
        if !Peaks::is_valid(&payload) {
            return None;
        }
        // Marque l'entrée comme récemment utilisée pour la purge.
        if let Ok(file) = fs::OpenOptions::new().write(true).open(&path) {
            let _ = file.set_modified(SystemTime::now());
        }
        Some(payload)
    }

    /// Écrit l'entrée (fichier temporaire puis renommage) puis purge le dossier.
    /// Meilleur effort : un échec d'écriture ne remet pas en cause le résultat.
    pub(crate) fn store(&self, stamp: &SourceStamp, payload: &[u8]) {
        if fs::create_dir_all(&self.dir).is_err() {
            return;
        }
        let path = self.entry_path(stamp);
        let temporary = path.with_extension(format!(
            "tmp{}-{}",
            std::process::id(),
            NEXT_TEMPORARY.fetch_add(1, Ordering::Relaxed)
        ));
        let mut bytes = stamp.header();
        bytes.extend_from_slice(payload);
        if fs::write(&temporary, bytes).is_err() || fs::rename(&temporary, &path).is_err() {
            let _ = fs::remove_file(&temporary);
            return;
        }
        self.purge();
    }

    /// Supprime les entrées trop anciennes et les écritures abandonnées, puis
    /// les entrées les moins récemment utilisées jusqu'à tenir dans la borne.
    pub(crate) fn purge(&self) {
        let Ok(entries) = fs::read_dir(&self.dir) else {
            return;
        };
        let now = SystemTime::now();
        let mut kept: Vec<(SystemTime, u64, PathBuf)> = Vec::new();
        for entry in entries.flatten() {
            let path = entry.path();
            let Ok(metadata) = entry.metadata() else {
                continue;
            };
            if !metadata.is_file() {
                continue;
            }
            let modified = metadata.modified().unwrap_or(UNIX_EPOCH);
            let age = now.duration_since(modified).unwrap_or_default();
            let is_entry = path.extension().is_some_and(|ext| ext == ENTRY_EXTENSION);
            if (is_entry && age > MAX_AGE) || (!is_entry && age > LEFTOVER_AGE) {
                let _ = fs::remove_file(&path);
            } else if is_entry {
                kept.push((modified, metadata.len(), path));
            }
        }
        let mut total: u64 = kept.iter().map(|(_, len, _)| len).sum();
        kept.sort_by_key(|(modified, _, _)| *modified);
        for (_, len, path) in kept {
            if total <= self.max_total_bytes {
                break;
            }
            if fs::remove_file(&path).is_ok() {
                total -= len;
            }
        }
    }
}
