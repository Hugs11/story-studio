use super::{XttsGenerateRequest, XttsSettings};
use crate::services::project_files::{filename_hint_stem, media_output_dir};
use crate::support::ffmpeg::now_millis;
use crate::support::user_message;
use crate::support::user_message::codes;
use std::path::{Path, PathBuf};

// Valide qu'un nom est un fichier seul, sans separateur, sans `:`, sans `..`,
// sans caractere de controle. Aligne sur `safe_comfyui_output_filename`.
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
            user_message::UserMessage::new(codes::XTTS_OUTPUT_NAME_INVALID)
                .param(
                    "filename",
                    user_message::transport_param(_msg_filename.clone()),
                )
                .with_detail(format!(
                    "Nom de sortie XTTS invalide : {_msg_filename}",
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
            user_message::UserMessage::new(codes::XTTS_OUTPUT_NAME_INVALID)
                .param(
                    "filename",
                    user_message::transport_param(_msg_filename.clone()),
                )
                .with_detail(format!(
                    "Nom de sortie XTTS invalide : {_msg_filename}",
                    _msg_filename = user_message::transport_detail(&_msg_filename)
                ))
                .into_transport()
        })?;
    if file_name != filename {
        return Err({
            let _msg_filename = (filename).to_string();
            user_message::UserMessage::new(codes::XTTS_OUTPUT_NAME_INVALID)
                .param(
                    "filename",
                    user_message::transport_param(_msg_filename.clone()),
                )
                .with_detail(format!(
                    "Nom de sortie XTTS invalide : {_msg_filename}",
                    _msg_filename = user_message::transport_detail(&_msg_filename)
                ))
                .into_transport()
        });
    }
    Ok(file_name.to_string())
}

/// Nom du WAV produit : l'indice (souvent un titre) est assaini, jamais
/// refusé ; `safe_output_filename` revalide le nom final assemblé.
pub(super) fn output_filename(filename_hint: Option<&str>) -> Result<String, String> {
    let base = filename_hint_stem(filename_hint, "tts");
    safe_output_filename(&format!("{base}--{}.wav", now_millis()))
}

pub(super) fn generated_dir(request: &XttsGenerateRequest) -> Result<PathBuf, String> {
    media_output_dir(
        request.workspace_dir.as_deref(),
        "voix-generees",
        request.project_destination.as_ref(),
        codes::XTTS_WORKSPACE_LOCATION_REQUIRED_TRANSPORT,
    )
}

pub(super) fn server_output_dir(settings: &XttsSettings) -> PathBuf {
    PathBuf::from(&settings.xtts_dir).join("output")
}

pub(super) fn reference_voice_exists(settings: &XttsSettings, voice: &str) -> bool {
    if voice.contains('/') || voice.contains('\\') || voice.trim().is_empty() {
        return false;
    }
    PathBuf::from(&settings.xtts_dir)
        .join("voices")
        .join(format!("{}.wav", voice))
        .is_file()
}
