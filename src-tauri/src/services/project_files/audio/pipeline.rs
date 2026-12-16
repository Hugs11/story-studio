use crate::support::user_message;
use crate::support::user_message::codes;
use std::ffi::OsStr;
use std::path::{Path, PathBuf};

use super::WORKING_AUDIO_EXTENSION;
use crate::support::ffmpeg::now_millis;

pub(crate) fn validate_audio_assembly_filename(output_file_name: &str) -> Result<String, String> {
    let trimmed = output_file_name.trim();
    let path = Path::new(trimmed);
    let file_name = path.file_name().and_then(OsStr::to_str).ok_or_else(|| {
        user_message::UserMessage::new(codes::FILES_INVALID_FINAL_FILE_NAME)
            .with_detail("Nom du fichier final invalide.".to_string())
            .into_transport()
    })?;
    if file_name != trimmed || file_name.is_empty() || file_name == "." || file_name == ".." {
        return Err(
            user_message::UserMessage::new(codes::FILES_INVALID_FINAL_FILE_NAME)
                .with_detail("Nom du fichier final invalide.".to_string())
                .into_transport(),
        );
    }
    if file_name.chars().any(|c| {
        c.is_control() || matches!(c, '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|')
    }) {
        return Err(
            user_message::UserMessage::new(codes::FILES_FINAL_NAME_CHARS_INVALID)
                .with_detail("Nom du fichier final contient des caractères interdits.".to_string())
                .into_transport(),
        );
    }

    let stem = path
        .file_stem()
        .and_then(OsStr::to_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .ok_or_else(|| {
            user_message::UserMessage::new(codes::FILES_INVALID_FINAL_FILE_NAME)
                .with_detail("Nom du fichier final invalide.".to_string())
                .into_transport()
        })?;
    Ok(format!("{}.{}", stem, WORKING_AUDIO_EXTENSION))
}

pub(crate) fn unique_audio_assembly_path(
    target_dir: &Path,
    file_name: &str,
) -> Result<PathBuf, String> {
    let path = Path::new(file_name);
    let stem = path
        .file_stem()
        .and_then(OsStr::to_str)
        .filter(|value| !value.is_empty())
        .unwrap_or("audio_assemble");
    let ext = path
        .extension()
        .and_then(OsStr::to_str)
        .filter(|value| !value.is_empty())
        .unwrap_or(WORKING_AUDIO_EXTENSION);

    let first = target_dir.join(file_name);
    if !first.exists() {
        return Ok(first);
    }

    let stamp = now_millis();
    for index in 0..1000 {
        let suffix = if index == 0 {
            format!("--{}", stamp)
        } else {
            format!("--{}-{}", stamp, index)
        };
        let candidate = target_dir.join(format!("{}{}.{}", stem, suffix, ext));
        if !candidate.exists() {
            return Ok(candidate);
        }
    }
    Err(
        user_message::UserMessage::new(codes::FILES_AVAILABLE_NAME_EXHAUSTED)
            .with_detail("Impossible de trouver un nom de fichier disponible.".to_string())
            .into_transport(),
    )
}

pub(crate) fn compact_ffmpeg_error(stderr: &[u8]) -> String {
    let text = String::from_utf8_lossy(stderr);
    let lines: Vec<&str> = text
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .collect();
    if lines.is_empty() {
        return user_message::UserMessage::new(codes::FILES_UNKNOWN_FFMPEG_ERROR)
            .with_detail("Erreur FFmpeg inconnue.".to_string())
            .into_transport();
    }
    let start = lines.len().saturating_sub(10);
    lines[start..].join("\n")
}
