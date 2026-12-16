//! Identité du contenu et contrôle de compatibilité du décodage hors lecture.

use std::collections::HashMap;
use std::fs::{self, File};
use std::io::{self, Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, MutexGuard};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use super::profile::RENDER_PROFILE_V1;
use super::recipe::Source;
use super::render::{measure_source, RenderError, RenderStage, SourceMeasurement};
use super::units::{native_to_timeline, MAX_JS_SAFE_INTEGER};
use crate::support::ffmpeg::apply_no_window;
use crate::support::user_message::{codes, UserMessage};

const EDGE_BYTES: usize = 8192;
pub(super) const POSITION_REGIONS: usize = 4;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct QuickKey {
    pub size: u64,
    pub modified_ms: Option<i64>,
    pub created_ms: Option<i64>,
    pub edges_sha256: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct SourceIdentity {
    pub sha256: String,
    pub quick_key: QuickKey,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct FfmpegIdentity {
    pub version: String,
    pub sha256: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct DecodeProvenance {
    pub ffmpeg: FfmpegIdentity,
    pub decoder: String,
    pub profile: String,
    /// Pic de chaque quart de la source, en trames à 44,1 kHz.
    pub position_markers: [Option<u64>; POSITION_REGIONS],
}

fn is_sha256(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

impl SourceIdentity {
    pub(super) fn is_valid(&self) -> bool {
        self.quick_key.size <= MAX_JS_SAFE_INTEGER
            && is_sha256(&self.sha256)
            && is_sha256(&self.quick_key.edges_sha256)
    }
}

impl DecodeProvenance {
    pub(super) fn is_valid(&self, profile: &str, length: u64) -> bool {
        self.profile == profile
            && !self.decoder.is_empty()
            && !self.ffmpeg.version.is_empty()
            && is_sha256(&self.ffmpeg.sha256)
            && self
                .position_markers
                .iter()
                .flatten()
                .all(|&marker| marker < length)
    }
}

fn io_decode(error: io::Error) -> RenderError {
    RenderError::Io {
        stage: RenderStage::Decode,
        error,
    }
}

pub(super) fn sha256_file(path: &Path, cancelled: &AtomicBool) -> Result<String, RenderError> {
    sha256_file_until(path, || cancelled.load(Ordering::Relaxed))
}

pub(super) fn sha256_file_until(
    path: &Path,
    should_stop: impl Fn() -> bool,
) -> Result<String, RenderError> {
    let mut file = File::open(path).map_err(io_decode)?;
    let mut hash = Sha256::new();
    let mut buffer = [0; 64 * 1024];
    loop {
        if should_stop() {
            return Err(RenderError::Cancelled);
        }
        let read = file.read(&mut buffer).map_err(io_decode)?;
        if read == 0 {
            return Ok(format!("{:x}", hash.finalize()));
        }
        hash.update(&buffer[..read]);
    }
}

fn timestamp_ms(time: io::Result<std::time::SystemTime>) -> Option<i64> {
    let time = time.ok()?;
    match time.duration_since(UNIX_EPOCH) {
        Ok(duration) => i64::try_from(duration.as_millis()).ok(),
        Err(error) => i64::try_from(error.duration().as_millis())
            .ok()
            .map(|ms| -ms),
    }
}

pub(crate) fn quick_key(path: &Path) -> io::Result<QuickKey> {
    let mut file = File::open(path)?;
    let metadata = file.metadata()?;
    if !metadata.is_file() {
        return Err(io::Error::other("expected a regular audio file"));
    }
    let size = metadata.len();
    let mut edge = [0; EDGE_BYTES];
    let edge_len = size.min(EDGE_BYTES as u64) as usize;
    let mut hash = Sha256::new();
    file.read_exact(&mut edge[..edge_len])?;
    hash.update(&edge[..edge_len]);
    if size > EDGE_BYTES as u64 {
        file.seek(SeekFrom::End(-(EDGE_BYTES as i64)))?;
        file.read_exact(&mut edge)?;
        hash.update(edge);
    }
    Ok(QuickKey {
        size,
        modified_ms: timestamp_ms(metadata.modified()),
        created_ms: timestamp_ms(metadata.created()),
        edges_sha256: format!("{:x}", hash.finalize()),
    })
}

/// `quick_key` courant d'une source, pour revérifier une inspection anticipée.
pub(crate) fn current_quick_key(path: &Path) -> Result<QuickKey, RenderError> {
    quick_key(path).map_err(io_decode)
}

pub(crate) fn fingerprints_for_relink(
    paths: Vec<String>,
    sizes: &[u64],
) -> std::collections::HashMap<String, String> {
    let cancelled = AtomicBool::new(false);
    paths
        .into_iter()
        .filter_map(|path| {
            let candidate = Path::new(&path);
            let metadata = fs::metadata(candidate).ok()?;
            if !candidate.is_absolute() || !metadata.is_file() || !sizes.contains(&metadata.len()) {
                return None;
            }
            let sha256 = sha256_file(candidate, &cancelled).ok()?;
            Some((path, sha256))
        })
        .collect()
}

/// Taille et date du binaire ffmpeg, sous son chemin canonique : ce qui invalide
/// le cache d'identité.
#[derive(Debug, Clone, PartialEq, Eq)]
struct ToolKey {
    size: u64,
    modified: Option<SystemTime>,
}

impl ToolKey {
    fn of(path: &Path) -> Option<(PathBuf, Self)> {
        let canonical = fs::canonicalize(path).ok()?;
        let metadata = fs::metadata(&canonical).ok()?;
        let key = Self {
            size: metadata.len(),
            modified: metadata.modified().ok(),
        };
        Some((canonical, key))
    }
}

/// Identités déjà lues dans ce processus : le SHA-256 de ffmpeg (~100 Mo) et
/// `ffmpeg -version` coûtaient 80 à 190 ms à chaque inspection et contrôle.
static IDENTITIES: Mutex<Option<HashMap<PathBuf, (ToolKey, FfmpegIdentity)>>> = Mutex::new(None);

fn identities() -> MutexGuard<'static, Option<HashMap<PathBuf, (ToolKey, FfmpegIdentity)>>> {
    IDENTITIES
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

impl FfmpegIdentity {
    /// Mémorisée pour la durée du processus, relue dès que le chemin, la taille
    /// ou la date du binaire change.
    pub(super) fn read(path: &Path, cancelled: &AtomicBool) -> Result<Self, RenderError> {
        let Some((canonical, key)) = ToolKey::of(path) else {
            return Self::read_uncached(path, cancelled);
        };
        if let Some((known, identity)) = identities().as_ref().and_then(|map| map.get(&canonical)) {
            if *known == key {
                return Ok(identity.clone());
            }
        }
        let identity = Self::read_uncached(path, cancelled)?;
        // Un binaire remplacé pendant la lecture n'est pas mémorisé.
        if ToolKey::of(path).is_some_and(|(_, after)| after == key) {
            identities()
                .get_or_insert_with(HashMap::new)
                .insert(canonical, (key, identity.clone()));
        }
        Ok(identity)
    }

    fn read_uncached(path: &Path, cancelled: &AtomicBool) -> Result<Self, RenderError> {
        let sha256 = sha256_file(path, cancelled)?;
        let mut command = Command::new(path);
        apply_no_window(&mut command);
        let output = command.arg("-version").output().map_err(io_decode)?;
        let version_output = String::from_utf8_lossy(&output.stdout);
        let version = version_output
            .split_whitespace()
            .nth(2)
            .filter(|_| output.status.success())
            .ok_or_else(|| io_decode(io::Error::other("unreadable ffmpeg version")))?;
        Ok(Self {
            version: version.into(),
            sha256,
        })
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum SourceStatus {
    Ready,
    CompatibleDecoder,
    SourceChanged,
    DecodeChanged,
}

impl SourceStatus {
    pub(crate) fn user_message(self, path: &str) -> Option<UserMessage> {
        let code = match self {
            Self::Ready | Self::CompatibleDecoder => return None,
            Self::SourceChanged => codes::AUDIO_WORKSHOP_SOURCE_CHANGED,
            Self::DecodeChanged => codes::AUDIO_WORKSHOP_DECODE_CHANGED,
        };
        Some(UserMessage::new(code).param("path", path))
    }
}

impl Source {
    /// À l'ajout dans le montage, sur un fil de travail.
    pub(crate) fn inspect(
        id: String,
        path: &Path,
        stream: u32,
        ffmpeg: &Path,
        cancelled: &AtomicBool,
    ) -> Result<Self, RenderError> {
        let quick_key = quick_key(path).map_err(io_decode)?;
        let sha256 = sha256_file(path, cancelled)?;
        let ffmpeg_identity = FfmpegIdentity::read(ffmpeg, cancelled)?;
        let measured = measure_source(path, stream, ffmpeg, &[None; POSITION_REGIONS], cancelled)?;
        if sha256_file(path, cancelled)? != sha256 {
            return Err(RenderError::SourceCheck {
                path: path.to_string_lossy().into(),
                status: SourceStatus::SourceChanged,
            });
        }
        Ok(Self {
            id,
            path: path.to_string_lossy().into(),
            stream,
            native_rate: measured.native_rate,
            channels: measured.channels,
            native_length: measured.native_length,
            length: measured.length,
            identity: SourceIdentity { sha256, quick_key },
            decode: DecodeProvenance {
                ffmpeg: ffmpeg_identity,
                decoder: measured.decoder,
                profile: RENDER_PROFILE_V1.into(),
                position_markers: measured.position_markers,
            },
        })
    }

    /// À la réouverture du montage ou avant un nouveau rendu.
    pub(crate) fn check(
        &self,
        path: &Path,
        ffmpeg: &Path,
        cancelled: &AtomicBool,
    ) -> Result<SourceStatus, RenderError> {
        let identity = FfmpegIdentity::read(ffmpeg, cancelled)?;
        self.check_with_decoder(path, ffmpeg, &identity, cancelled)
    }

    pub(super) fn check_with_decoder(
        &self,
        path: &Path,
        ffmpeg: &Path,
        identity: &FfmpegIdentity,
        cancelled: &AtomicBool,
    ) -> Result<SourceStatus, RenderError> {
        if sha256_file(path, cancelled)? != self.identity.sha256 {
            return Ok(SourceStatus::SourceChanged);
        }
        if *identity == self.decode.ffmpeg {
            return Ok(SourceStatus::Ready);
        }
        let measured = measure_source(
            path,
            self.stream,
            ffmpeg,
            &self.decode.position_markers,
            cancelled,
        )?;
        Ok(self.compare_decode(&measured))
    }

    fn compare_decode(&self, measured: &SourceMeasurement) -> SourceStatus {
        if measured.native_rate == self.native_rate
            && measured.channels == self.channels
            && measured.native_length == self.native_length
            && measured.length == self.length
            && measured.positions_match
        {
            SourceStatus::CompatibleDecoder
        } else {
            SourceStatus::DecodeChanged
        }
    }

    pub(super) fn has_consistent_length(&self) -> bool {
        native_to_timeline(self.native_length, self.native_rate) == Ok(self.length)
    }
}

#[cfg(test)]
mod identity_cache_tests {
    use super::*;
    use std::time::Duration;

    // Contrainte réelle : un exécutable factice qui répond à `-version`, le
    // script dépend du système (comme `publish/tests.rs`).
    fn fake_ffmpeg(dir: &Path, version: &str) -> PathBuf {
        #[cfg(windows)]
        {
            let path = dir.join("ffmpeg.bat");
            fs::write(
                &path,
                format!(
                    "@echo off
echo ffmpeg version {version}
"
                ),
            )
            .unwrap();
            path
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let path = dir.join("ffmpeg.sh");
            fs::write(
                &path,
                format!(
                    "#!/bin/sh
echo ffmpeg version {version}
"
                ),
            )
            .unwrap();
            fs::set_permissions(&path, fs::Permissions::from_mode(0o755)).unwrap();
            path
        }
    }

    #[test]
    fn ffmpeg_identity_is_read_once_until_the_binary_changes() {
        let dir = std::env::temp_dir().join(format!("ss-ffmpeg-identity-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let cancelled = AtomicBool::new(false);
        let path = fake_ffmpeg(&dir, "1.1");
        let first = FfmpegIdentity::read(&path, &cancelled).unwrap();
        assert_eq!(first.version, "1.1");
        let modified = fs::metadata(&path).unwrap().modified().unwrap();
        // Même taille, même date : c'est la mémoire qui répond, pas le binaire.
        fake_ffmpeg(&dir, "2.2");
        File::options()
            .write(true)
            .open(&path)
            .unwrap()
            .set_modified(modified)
            .unwrap();
        assert_eq!(FfmpegIdentity::read(&path, &cancelled).unwrap(), first);
        // Date changée : relu.
        File::options()
            .write(true)
            .open(&path)
            .unwrap()
            .set_modified(modified + Duration::from_secs(5))
            .unwrap();
        let second = FfmpegIdentity::read(&path, &cancelled).unwrap();
        assert_eq!(second.version, "2.2");
        assert_ne!(second.sha256, first.sha256);
        // Taille changée : relu.
        fake_ffmpeg(&dir, "3.33");
        assert_eq!(
            FfmpegIdentity::read(&path, &cancelled).unwrap().version,
            "3.33"
        );
        fs::remove_dir_all(&dir).unwrap();
    }
}
