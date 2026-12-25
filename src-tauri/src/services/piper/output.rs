//! Résolution sécurisée des noms et dossiers de sortie pour Piper. Même
//! discipline que `services/xtts/output.rs` : on borne strictement la sortie à
//! `voix-generees/` : l'indice de nom (souvent un titre) est assaini, jamais
//! refusé, et `safe_output_filename` garantit un nom de fichier simple.
//! Piper produit un FLAC final (WAV intermédiaire converti).

use super::PiperGenerateRequest;
use crate::services::project_files::{filename_hint_stem, media_output_dir};
use crate::support::ffmpeg::now_millis;
use crate::support::user_message;
use crate::support::user_message::codes;
use std::path::{Path, PathBuf};

pub(super) fn safe_output_filename(filename: &str) -> Result<String, String> {
    if filename.trim().is_empty()
        || filename.contains('/')
        || filename.contains('\\')
        || filename.contains(':')
        || filename.contains("..")
        || filename.chars().any(char::is_control)
    {
        return Err({
            let _msg_filename = (filename).to_string();
            user_message::UserMessage::new(codes::PIPER_OUTPUT_NAME_INVALID)
                .param(
                    "filename",
                    user_message::transport_param(_msg_filename.clone()),
                )
                .with_detail(format!(
                    "Nom de sortie Piper invalide : {_msg_filename}",
                    _msg_filename = user_message::transport_detail(&_msg_filename)
                ))
                .into_transport()
        });
    }
    let file_name = Path::new(filename)
        .file_name()
        .and_then(|value| value.to_str())
        .ok_or_else(|| {
            let _msg_filename = (filename).to_string();
            user_message::UserMessage::new(codes::PIPER_OUTPUT_NAME_INVALID)
                .param(
                    "filename",
                    user_message::transport_param(_msg_filename.clone()),
                )
                .with_detail(format!(
                    "Nom de sortie Piper invalide : {_msg_filename}",
                    _msg_filename = user_message::transport_detail(&_msg_filename)
                ))
                .into_transport()
        })?;
    if file_name != filename {
        return Err({
            let _msg_filename = (filename).to_string();
            user_message::UserMessage::new(codes::PIPER_OUTPUT_NAME_INVALID)
                .param(
                    "filename",
                    user_message::transport_param(_msg_filename.clone()),
                )
                .with_detail(format!(
                    "Nom de sortie Piper invalide : {_msg_filename}",
                    _msg_filename = user_message::transport_detail(&_msg_filename)
                ))
                .into_transport()
        });
    }
    Ok(file_name.to_string())
}

/// Nom de fichier final, dérivé de l'indice assaini + timestamp. `ext` permet
/// d'obtenir le nom du WAV intermédiaire avec la même base.
pub(super) fn output_filename(filename_hint: Option<&str>, ext: &str) -> Result<String, String> {
    let base = filename_hint_stem(filename_hint, "tts");
    safe_output_filename(&format!("{base}--{}.{ext}", now_millis()))
}

pub(super) fn generated_dir(request: &PiperGenerateRequest) -> Result<PathBuf, String> {
    media_output_dir(
        request.workspace_dir.as_deref(),
        "voix-generees",
        request.project_destination.as_ref(),
        codes::PIPER_WORKSPACE_LOCATION_REQUIRED_TRANSPORT,
    )
}
