use super::project_storage::is_windows_device_stem;
use crate::support::user_message;
use crate::support::user_message::codes;
use std::ffi::OsStr;
use std::path::Path;

// Prise micro journalisée : stockage durable, nettoyage et finalisation en FLAC,
// récupération au lancement et sort d'une prise publiée.
mod denoise;
pub(crate) mod finalize;
pub(crate) mod journal;
mod recover;
mod resample;
pub(crate) mod take;

pub(crate) use denoise::Denoise;
#[cfg(test)]
pub(crate) use finalize::Identity;
pub(crate) use journal::RecordingJournal;
pub(crate) use recover::{recording_dirs_under, recover_orphan_recordings, RecoveryReport};
pub(crate) use take::{discard_take, move_take, rename_take};

/// Suffixe du FLAC publié à l'arrêt, tant qu'il n'a pas reçu son nom (aperçu).
const PREVIEW_SUFFIX: &str = ".apercu.flac";

/// Nom provisoire, caché et reconnaissable, de la prise qu'on écoute avant de la nommer.
pub(crate) fn preview_take_name() -> String {
    format!(
        "{}{}{PREVIEW_SUFFIX}",
        crate::support::temp::RECORDING_JOURNAL_PREFIX,
        uuid::Uuid::new_v4()
    )
}

pub(crate) fn is_preview_take_name(name: &str) -> bool {
    name.starts_with(crate::support::temp::RECORDING_JOURNAL_PREFIX)
        && name.ends_with(PREVIEW_SUFFIX)
}

/// Fichiers de travail d'une prise (journal, FLAC en cours, aperçu) : jamais des médias.
pub(crate) fn is_take_work_name(name: &str) -> bool {
    name.starts_with(crate::support::temp::RECORDING_JOURNAL_PREFIX)
}

const MAX_RECORDING_FILENAME_CHARS: usize = 180;

/// Nom d'une prise : même règles pour tout nom d'enregistrement, mais toujours un FLAC.
pub(super) fn validate_take_filename(filename: &str) -> Result<&str, String> {
    validate_filename_with_extensions(filename, &["flac"])
}

fn validate_filename_with_extensions<'a>(
    filename: &'a str,
    allowed_extensions: &[&str],
) -> Result<&'a str, String> {
    let path = Path::new(filename);
    let file_name = path.file_name().and_then(OsStr::to_str).ok_or_else(|| {
        user_message::UserMessage::new(codes::FILES_INVALID_RECORDING_NAME)
            .with_detail("Nom d'enregistrement invalide.".to_string())
            .into_transport()
    })?;
    // Win32 reconnaît aussi les noms de périphérique suivis d'espaces ou de points.
    let stem = file_name
        .split('.')
        .next()
        .unwrap_or("")
        .trim_end_matches(' ');
    if file_name != filename || file_name.trim().is_empty() || is_windows_device_stem(stem) {
        return Err(
            user_message::UserMessage::new(codes::FILES_INVALID_RECORDING_NAME)
                .with_detail("Nom d'enregistrement invalide.".to_string())
                .into_transport(),
        );
    }
    if file_name.chars().count() > MAX_RECORDING_FILENAME_CHARS {
        return Err({
            let recording_name_limit = (MAX_RECORDING_FILENAME_CHARS).to_string();
            user_message::UserMessage::new(codes::AUDIO_RECORDING_NAME_LENGTH_LIMIT)
                .param(
                    "maxFilenameLength",
                    user_message::transport_param(recording_name_limit.clone()),
                )
                .with_detail(format!(
                    "Nom d'enregistrement trop long (maximum {recording_name_limit} caracteres).",
                    recording_name_limit = user_message::transport_detail(&recording_name_limit),
                ))
                .into_transport()
        });
    }
    if file_name.chars().any(|c| {
        c.is_control() || matches!(c, '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|')
    }) {
        return Err(
            user_message::UserMessage::new(codes::AUDIO_RECORDING_NAME_CHARS_INVALID)
                .with_detail("Nom d'enregistrement contient des caracteres interdits.".to_string())
                .into_transport(),
        );
    }
    let extension = path
        .extension()
        .and_then(OsStr::to_str)
        .map(|value| value.to_ascii_lowercase());
    if !extension
        .as_deref()
        .is_some_and(|value| allowed_extensions.contains(&value))
    {
        return Err(
            user_message::UserMessage::new(codes::FILES_RECORDING_EXTENSION_NOT_SUPPORTED)
                .with_detail("Extension d'enregistrement non prise en charge.".to_string())
                .into_transport(),
        );
    }
    Ok(file_name)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::support::user_message::MessageTransportAssertions as _;

    #[test]
    fn refuses_windows_device_names_as_takes_on_every_platform() {
        let stems = ["CoN", "prN", "AuX", "nUl"]
            .map(String::from)
            .into_iter()
            .chain((1..=9).map(|digit| format!("cOM{digit}")))
            .chain((1..=9).map(|digit| format!("Lpt{digit}")));
        for stem in stems {
            for suffix in [
                "",
                " ",
                "... ",
                ".flac",
                " .FLAC",
                "..flac",
                ".prise.flac",
                ".flac .",
            ] {
                let filename = format!("{stem}{suffix}");
                let error = validate_take_filename(&filename).unwrap_err();
                assert!(
                    error.contains_any_code(&[codes::FILES_INVALID_RECORDING_NAME]),
                    "{filename:?}"
                );
            }
        }
    }

    #[test]
    fn accepts_take_names_that_only_resemble_windows_device_names() {
        for name in ["conteur.flac", "prise.con.flac", "COM0.flac", "LPT10.flac"] {
            assert_eq!(validate_take_filename(name), Ok(name));
        }
    }
}
