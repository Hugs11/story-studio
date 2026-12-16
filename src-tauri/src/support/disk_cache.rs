//! Stockage commun aux caches audio : temporaire puis renommage, purge par taille et âge.
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
const MAX_AGE: Duration = Duration::from_secs(30 * 24 * 3600);
const LEFTOVER_AGE: Duration = Duration::from_secs(3600);
static NEXT_TEMPORARY: AtomicU64 = AtomicU64::new(0);

pub(crate) fn write_atomic(path: &Path, bytes: &[u8]) -> bool {
    let temporary = path.with_extension(format!(
        "tmp{}-{}",
        std::process::id(),
        NEXT_TEMPORARY.fetch_add(1, Ordering::Relaxed)
    ));
    if fs::write(&temporary, bytes).is_err() || fs::rename(&temporary, path).is_err() {
        let _ = fs::remove_file(&temporary);
        return false;
    }
    true
}

/// Supprime les entrées trop anciennes et les écritures abandonnées, puis
/// les entrées les moins récemment utilisées jusqu'à tenir dans la borne.
pub(crate) fn purge(dir: &Path, extension: &str, max_total_bytes: u64) {
    let Ok(entries) = fs::read_dir(dir) else {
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
        let is_entry = path.extension().is_some_and(|ext| ext == extension);
        if (is_entry && age > MAX_AGE) || (!is_entry && age > LEFTOVER_AGE) {
            let _ = fs::remove_file(&path);
        } else if is_entry {
            kept.push((modified, metadata.len(), path));
        }
    }
    let mut total: u64 = kept.iter().map(|(_, len, _)| len).sum();
    kept.sort_by_key(|(modified, _, _)| *modified);
    for (_, len, path) in kept {
        if total <= max_total_bytes {
            break;
        }
        if fs::remove_file(&path).is_ok() {
            total -= len;
        }
    }
}
