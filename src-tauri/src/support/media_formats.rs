//! Source unique des formats audio **lus** par le moteur.
//!
//! Un fichier dont l'extension figure ici est accepté partout où l'application
//! reçoit de l'audio (dialogue, dépôt, médiathèque, dossier scanné, découpe,
//! assemblage, sonde de durée, podcast). Ce n'est pas la liste des formats
//! **écrits** : les sorties de travail restent décidées par `project_files::audio`.
//!
//! Le miroir JS est `src/utils/mediaFormats.js` ; `scripts/mediaFormats.test.mjs`
//! vérifie que les deux listes sont identiques.

use std::path::Path;

/// Extensions audio acceptées en lecture, en minuscules et sans point.
/// `ogg` couvre Vorbis comme Opus en conteneur Ogg ; `opus` est le suffixe
/// d'un Opus en Ogg ; `webm` porte de l'audio seul (Opus ou Vorbis) ;
/// `m4a` est de l'AAC en MP4 et `aac` de l'AAC brut (ADTS).
pub(crate) const AUDIO_EXTENSIONS: &[&str] =
    &["mp3", "wav", "flac", "ogg", "opus", "m4a", "aac", "webm"];

fn normalize(ext: &str) -> String {
    ext.trim().trim_start_matches('.').to_ascii_lowercase()
}

pub(crate) fn is_audio_extension(ext: &str) -> bool {
    let ext = normalize(ext);
    AUDIO_EXTENSIONS.contains(&ext.as_str())
}

pub(crate) fn is_audio_path(path: &Path) -> bool {
    path.extension()
        .and_then(|e| e.to_str())
        .is_some_and(is_audio_extension)
}

/// Type MIME de lecture d'une extension audio (même table que `src/utils/mimeTypes.js`).
pub(crate) fn audio_mime_for_extension(ext: &str) -> Option<&'static str> {
    match normalize(ext).as_str() {
        "mp3" => Some("audio/mpeg"),
        "wav" => Some("audio/wav"),
        "flac" => Some("audio/flac"),
        "ogg" | "opus" => Some("audio/ogg"),
        "m4a" => Some("audio/mp4"),
        "aac" => Some("audio/aac"),
        "webm" => Some("audio/webm"),
        _ => None,
    }
}

/// Extension d'un fichier audio d'après son type MIME (réponse HTTP d'un flux).
pub(crate) fn audio_extension_for_mime(mime: &str) -> Option<&'static str> {
    let base = mime
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    match base.as_str() {
        "audio/mpeg" | "audio/mp3" => Some("mp3"),
        "audio/mp4" | "audio/x-m4a" | "audio/m4a" => Some("m4a"),
        "audio/aac" | "audio/x-aac" | "audio/aacp" => Some("aac"),
        "audio/ogg" | "application/ogg" | "audio/vorbis" => Some("ogg"),
        "audio/opus" => Some("opus"),
        "audio/wav" | "audio/x-wav" | "audio/wave" | "audio/vnd.wave" => Some("wav"),
        "audio/flac" | "audio/x-flac" => Some("flac"),
        "audio/webm" | "video/webm" => Some("webm"),
        _ => None,
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use crate::support::ffmpeg::{apply_no_window, get_ffmpeg_path};
    use std::path::PathBuf;
    use std::process::Command;

    /// Arguments d'encodage ffmpeg qui produisent un vrai conteneur pour chaque
    /// extension de la liste commune.
    fn encoder_args(ext: &str) -> &'static [&'static str] {
        match ext {
            "mp3" => &["-c:a", "libmp3lame"],
            "wav" => &["-c:a", "pcm_s16le"],
            "flac" => &["-c:a", "flac"],
            "ogg" => &["-c:a", "libvorbis"],
            "opus" => &["-c:a", "libopus"],
            "m4a" => &["-c:a", "aac"],
            "aac" => &["-c:a", "aac", "-f", "adts"],
            "webm" => &["-c:a", "libopus"],
            other => panic!("format sans encodeur de test : {other}"),
        }
    }

    /// Écrit un petit fichier audio réel de l'extension demandée. `None` si
    /// ffmpeg ou son encodeur manque sur la machine (le test saute alors ce
    /// format au lieu d'échouer).
    pub(crate) fn make_real_audio(dir: &Path, ext: &str, duration_sec: f64) -> Option<PathBuf> {
        let ffmpeg = get_ffmpeg_path().ok()?;
        let out = dir.join(format!("source.{ext}"));
        let mut cmd = Command::new(ffmpeg);
        apply_no_window(&mut cmd);
        cmd.args(["-v", "error", "-y", "-f", "lavfi", "-i"])
            .arg(format!("sine=frequency=440:duration={duration_sec:.3}"))
            .args(encoder_args(ext))
            .arg(&out);
        let ok = cmd.output().map(|o| o.status.success()).unwrap_or(false);
        if ok {
            Some(out)
        } else {
            let _ = std::fs::remove_file(&out);
            None
        }
    }

    #[test]
    fn common_list_is_lowercase_unique_and_covers_required_formats() {
        for required in ["mp3", "wav", "flac", "ogg", "opus", "m4a", "aac", "webm"] {
            assert!(AUDIO_EXTENSIONS.contains(&required), "{required} manque");
        }
        let mut seen = std::collections::HashSet::new();
        for ext in AUDIO_EXTENSIONS {
            assert_eq!(*ext, ext.to_ascii_lowercase());
            assert!(seen.insert(*ext), "{ext} en double");
        }
    }

    #[test]
    fn extension_tests_are_case_and_dot_insensitive() {
        assert!(is_audio_extension("M4A"));
        assert!(is_audio_extension(".Opus"));
        assert!(!is_audio_extension("png"));
        assert!(!is_audio_extension(""));
        assert!(is_audio_path(Path::new("/x/Voix.AAC")));
        assert!(!is_audio_path(Path::new("/x/noext")));
    }

    #[test]
    fn every_listed_extension_has_a_playback_mime() {
        for ext in AUDIO_EXTENSIONS {
            let mime = audio_mime_for_extension(ext).unwrap_or_else(|| panic!("{ext}"));
            assert!(mime.starts_with("audio/"), "{ext} -> {mime}");
        }
        assert_eq!(audio_mime_for_extension("png"), None);
    }

    #[test]
    fn mime_types_map_to_listed_extensions_only() {
        for mime in [
            "audio/mpeg",
            "audio/mp4",
            "audio/x-m4a",
            "audio/aac",
            "audio/ogg",
            "application/ogg",
            "audio/opus",
            "audio/wav",
            "audio/flac",
            "audio/webm",
            "video/webm",
            "audio/ogg; codecs=opus",
        ] {
            let ext = audio_extension_for_mime(mime).unwrap_or_else(|| panic!("{mime}"));
            assert!(is_audio_extension(ext), "{mime} -> {ext}");
        }
        assert_eq!(audio_extension_for_mime("image/png"), None);
    }

    #[test]
    fn every_listed_format_is_a_real_decodable_container() {
        let Ok(ffmpeg) = get_ffmpeg_path() else {
            return;
        };
        let dir = std::env::temp_dir().join(format!("ss_media_formats_{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let mut verified = 0;
        for ext in AUDIO_EXTENSIONS {
            let sub = dir.join(ext);
            std::fs::create_dir_all(&sub).unwrap();
            let Some(file) = make_real_audio(&sub, ext, 0.3) else {
                eprintln!("format {ext} : encodeur indisponible, saute");
                continue;
            };
            let mut cmd = Command::new(&ffmpeg);
            apply_no_window(&mut cmd);
            cmd.args(["-v", "error", "-i"])
                .arg(&file)
                .args(["-f", "null", "-"]);
            let out = cmd.output().unwrap();
            assert!(
                out.status.success(),
                "{ext} non décodable : {}",
                String::from_utf8_lossy(&out.stderr)
            );
            verified += 1;
        }
        let _ = std::fs::remove_dir_all(&dir);
        assert!(verified >= 3, "trop peu de formats vérifiés : {verified}");
    }
}
