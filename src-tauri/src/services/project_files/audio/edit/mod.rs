use crate::support::user_message;
use crate::support::user_message::codes;
use std::ffi::OsStr;
use std::fs;
use std::path::{Path, PathBuf};

use super::super::{
    absolute_path, project_dir_from_save_path, validate_existing_file_path, MANAGED_PROJECT_DIRS,
};
use crate::support::paths::path_for_frontend;
// ── Audio trim ────────────────────────────────────────────────────────────────

#[derive(serde::Deserialize, serde::Serialize, Clone, Debug, Default)]
pub(crate) struct AudioEditSidecar {
    pub(crate) original_path: String,
    pub(crate) mode: String,
    pub(crate) start_sec: f64,
    pub(crate) end_sec: f64,
    pub(crate) fade_in_sec: f64,
    pub(crate) fade_out_sec: f64,
    pub(crate) cut_fade_sec: f64,
}

#[derive(serde::Serialize)]
pub struct TrimAudioResult {
    pub output_path: String,
    pub path_changed: bool,
    pub original_path: Option<String>,
}

/// Dossiers gérés où un trim peut écraser le fichier en place.
/// (différent de MANAGED_PROJECT_DIRS qui exclut zips-extraits)
pub(crate) const TRIM_IN_PLACE_DIRS: [&str; 4] = [
    "enregistrements",
    "voix-generees",
    "fichiers-importes",
    "zips-extraits",
];

pub(crate) const AUDIO_EDIT_DIR: &str = ".story-studio-audio-edits";

pub(crate) fn audio_edit_dir_for(path: &Path) -> Result<PathBuf, String> {
    let parent = path.parent().ok_or_else(|| {
        user_message::UserMessage::new(codes::AUDIO_FOLDER_RESOLUTION_FAILED)
            .with_detail("Impossible de déterminer le dossier audio.".to_string())
            .into_transport()
    })?;
    Ok(parent.join(AUDIO_EDIT_DIR))
}

pub(crate) fn audio_edit_file_name(path: &Path) -> Result<String, String> {
    path.file_name()
        .and_then(OsStr::to_str)
        .map(|value| value.to_string())
        .ok_or_else(|| {
            user_message::UserMessage::new(codes::FILES_INVALID_AUDIO_FILE_NAME)
                .with_detail("Nom de fichier audio invalide.".to_string())
                .into_transport()
        })
}

pub(crate) fn audio_edit_sidecar_path(path: &Path) -> Result<PathBuf, String> {
    Ok(audio_edit_dir_for(path)?.join(format!("{}.edit.json", audio_edit_file_name(path)?)))
}

pub(crate) fn is_in_managed_media_dir(
    path: &Path,
    workspace_dir: Option<&str>,
    save_path: Option<&str>,
) -> bool {
    let Ok(target) = fs::canonicalize(path) else {
        return false;
    };

    let mut bases: Vec<PathBuf> = Vec::new();
    if let Some(ws) = workspace_dir.filter(|s| !s.trim().is_empty()) {
        if let Ok(dir) = absolute_path(ws, codes::FILES_WORKSPACE_LOCATION_TRANSPORT) {
            bases.push(dir);
        }
    }
    if let Some(sp) = save_path.filter(|s| !s.trim().is_empty()) {
        if let Ok(dir) = project_dir_from_save_path(sp) {
            bases.push(dir);
        }
    }

    for base in bases {
        for dir_name in MANAGED_PROJECT_DIRS {
            let dir = base.join(dir_name);
            if !dir.exists() {
                continue;
            }
            if let Ok(canonical) = fs::canonicalize(&dir) {
                if target.starts_with(&canonical) {
                    return true;
                }
            }
        }
    }
    false
}

/// Détecte si un nom de fichier correspond à la convention de backup `{stem}.original{-N}.{ext}`.
///
/// Utilisé pour exclure ces fichiers des scans et imports.
pub fn is_original_backup(file_name: &str) -> bool {
    // On cherche un segment ".original" ou ".original-<chiffres>" juste avant l'extension finale.
    let trimmed = file_name;
    let dot = match trimmed.rfind('.') {
        Some(pos) => pos,
        None => return false,
    };
    let stem = &trimmed[..dot];
    let last_dot = match stem.rfind('.') {
        Some(pos) => pos,
        None => return false,
    };
    let candidate = &stem[last_dot + 1..];
    if candidate == "original" {
        return true;
    }
    if let Some(rest) = candidate.strip_prefix("original-") {
        return !rest.is_empty() && rest.chars().all(|c| c.is_ascii_digit());
    }
    false
}

pub(crate) fn read_audio_edit_sidecar(path: &Path) -> Option<AudioEditSidecar> {
    let sidecar_path = audio_edit_sidecar_path(path).ok()?;
    let data = fs::read_to_string(sidecar_path).ok()?;
    serde_json::from_str(&data).ok()
}

// Fixture des tests de restauration et de publication : l’écriture de production appartient à l’atelier.
#[cfg(test)]
pub(crate) fn write_audio_edit_sidecar(
    path: &Path,
    sidecar: &AudioEditSidecar,
) -> std::io::Result<()> {
    let sidecar_path = audio_edit_sidecar_path(path).map_err(std::io::Error::other)?;
    fs::create_dir_all(sidecar_path.parent().expect("sidecar parent"))?;
    fs::write(
        sidecar_path,
        serde_json::to_vec_pretty(sidecar).map_err(std::io::Error::other)?,
    )
}

pub(crate) fn is_expected_audio_original_path(input: &Path, original: &Path) -> bool {
    let Some(input_parent) = input.parent() else {
        return false;
    };
    let Some(input_file_name) = input.file_name().and_then(OsStr::to_str) else {
        return false;
    };
    let Some(input_stem) = input.file_stem().and_then(OsStr::to_str) else {
        return false;
    };

    let Ok(input_parent_canonical) = fs::canonicalize(input_parent) else {
        return false;
    };
    let Ok(original_canonical) = fs::canonicalize(original) else {
        return false;
    };

    if original_canonical.parent() == Some(input_parent_canonical.as_path()) {
        let Some(original_name) = original_canonical.file_name().and_then(OsStr::to_str) else {
            return false;
        };
        if !is_original_backup(original_name) {
            return false;
        }
        let Some(original_stem) = original_canonical.file_stem().and_then(OsStr::to_str) else {
            return false;
        };
        let original_base = original_stem
            .rsplit_once('.')
            .map(|(base, _)| base)
            .unwrap_or(original_stem);
        return original_base == input_stem;
    }

    let legacy_dir = input_parent_canonical.join(AUDIO_EDIT_DIR);
    if original_canonical.parent() == Some(legacy_dir.as_path()) {
        let Some(original_name) = original_canonical.file_name().and_then(OsStr::to_str) else {
            return false;
        };
        return original_name.starts_with(&format!("{}.original", input_file_name));
    }

    false
}

mod ffmpeg;
mod operations;
mod preview;

pub(crate) use ffmpeg::*;
pub use operations::*;
pub use preview::cleanup_old_audio_previews;
#[cfg(test)]
pub(crate) use preview::cleanup_old_audio_previews_in;
#[cfg(test)]
pub(crate) use preview::validate_managed_audio_preview_in;
pub(crate) use preview::{discard_audio_preview_in, AUDIO_PREVIEW_PREFIX};
