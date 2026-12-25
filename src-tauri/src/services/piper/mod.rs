//! Backend TTS Piper : moteur de voix **zéro-config** par défaut. Le runtime
//! natif 1.6 est embarqué ; les voix seules sont téléchargées au premier usage.

use serde::{Deserialize, Serialize};

// ── Structures publiques ─────────────────────────────────────────────────────

fn default_speed() -> f32 {
    1.0
}

/// Réglages Piper, désérialisés depuis l'objet `xttsSettings` côté JS (les champs
/// non-Piper et l'ancien `piperSentenceSilence` sont ignorés).
#[derive(Deserialize)]
pub struct PiperSettings {
    #[serde(rename = "piperVoice", default)]
    pub voice: String,
    #[serde(rename = "piperSpeed", default = "default_speed")]
    pub speed: f32,
}

#[derive(Deserialize)]
pub struct PiperGenerateRequest {
    pub text: String,
    pub voice: Option<String>,
    #[serde(default)]
    pub speed: f32,
    #[serde(rename = "workspaceDir", default)]
    pub workspace_dir: Option<String>,
    #[serde(rename = "projectDestination", default)]
    pub project_destination: Option<crate::services::project_files::ProjectMediaDestination>,
    #[serde(rename = "filenameHint")]
    pub filename_hint: Option<String>,
}

#[derive(Serialize)]
pub struct PiperVoiceInfo {
    pub id: String,
    pub label: String,
    pub language: String,
    pub quality: String,
    #[serde(rename = "isDefault")]
    pub is_default: bool,
    pub installed: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PiperStatus {
    pub default_language: String,
    pub default_voice: String,
    pub binary_installed: bool,
    pub voices: Vec<PiperVoiceInfo>,
}

// ── Sous-modules ─────────────────────────────────────────────────────────────

mod catalog;
mod generation;
mod output;
mod provision;
mod runtime;

pub use generation::{ensure_sync, generate_audio_sync, list_voices_sync};

#[cfg(test)]
mod tests {
    use super::catalog::{find_voice, DEFAULT_VOICE, VOICES};
    use super::generation::{length_scale_for_speed, validate_text_for_generation};
    use super::output::{generated_dir, output_filename, safe_output_filename};
    use super::runtime::resolve_piper_runtime;
    use super::{ensure_sync, generate_audio_sync, PiperGenerateRequest, PiperSettings};
    use std::path::Path;
    use std::process::Command;
    use uuid::Uuid;

    #[test]
    fn default_voice_is_in_catalog() {
        assert!(find_voice(DEFAULT_VOICE).is_some());
    }

    #[test]
    fn catalog_voice_urls_are_official_https() {
        for voice in VOICES {
            assert!(crate::support::network::require_public_download_url(
                voice.onnx_url(),
                "Piper test",
            )
            .is_ok());
            assert!(crate::support::network::require_public_download_url(
                voice.json_url(),
                "Piper test",
            )
            .is_ok());
        }
    }

    #[test]
    fn output_filename_accepts_plain_hint() {
        let generated = output_filename(Some("Narration finale"), "flac").unwrap();
        assert!(generated.starts_with("Narration_finale--"));
        assert!(generated.ends_with(".flac"));
    }

    /// Un nom produit doit rester un fichier simple posé dans le dossier de
    /// sortie : ni séparateur, ni `..`, ni `:` (flux NTFS / lecteur), ni
    /// caractère de contrôle.
    fn assert_plain_output_name(generated: &str, ext: &str) {
        let dir = Path::new("voix-generees");
        assert!(generated.ends_with(&format!(".{ext}")), "{generated:?}");
        assert!(!generated.contains('/'), "{generated:?}");
        assert!(!generated.contains('\\'), "{generated:?}");
        assert!(!generated.contains(':'), "{generated:?}");
        assert!(!generated.contains(".."), "{generated:?}");
        assert!(!generated.chars().any(char::is_control), "{generated:?}");
        assert_eq!(
            Path::new(generated).file_name().and_then(|n| n.to_str()),
            Some(generated)
        );
        assert_eq!(dir.join(generated).parent(), Some(dir));
    }

    #[test]
    fn output_filename_accepts_titles_with_punctuation() {
        for title in ["Le loup... et la lune", "Jour / Nuit"] {
            let generated = output_filename(Some(title), "flac")
                .unwrap_or_else(|error| panic!("{title:?} refusé : {error}"));
            assert_plain_output_name(&generated, "flac");
        }
        let generated = output_filename(Some("Le loup... et la lune"), "flac").unwrap();
        assert!(generated.starts_with("Le_loup_et_la_lune--"), "{generated}");
        let generated = output_filename(Some("Jour / Nuit"), "flac").unwrap();
        assert!(generated.starts_with("Jour_Nuit--"), "{generated}");
    }

    #[test]
    fn output_filename_turns_hostile_hints_into_plain_names() {
        for hint in [
            "../../x",
            "../voice",
            r"a\b",
            r"folder\voice",
            "C:x",
            "voice..wav",
            "voice\u{0}",
            "a\u{1b}[31mb\nc",
            "..",
            "/",
            "   ",
            "CON",
        ] {
            let generated = output_filename(Some(hint), "flac")
                .unwrap_or_else(|error| panic!("{hint:?} refusé : {error}"));
            assert_plain_output_name(&generated, "flac");
        }
        let long_title = "Il était une fois ".repeat(40);
        let generated = output_filename(Some(&long_title), "flac").unwrap();
        assert_plain_output_name(&generated, "flac");
        assert!(generated.len() <= 200, "{} octets", generated.len());
    }

    #[test]
    fn safe_output_filename_rejects_path_like_names() {
        for name in [
            "",
            "  ",
            "../x.flac",
            "a/b.flac",
            r"a\b.flac",
            "a..b.flac",
            "..",
            "x\u{0}.flac",
            "C:x.flac",
        ] {
            assert!(safe_output_filename(name).is_err(), "{name:?} accepté");
        }
        assert_eq!(
            safe_output_filename("Jour_Nuit--1.flac").unwrap(),
            "Jour_Nuit--1.flac"
        );
    }

    #[test]
    fn generated_dir_uses_the_workspace_and_never_the_project_folder() {
        let root = std::env::temp_dir().join("story_studio_piper_output_test");
        let workspace = root.join("cache").join("session-active");
        let mut request = PiperGenerateRequest {
            text: "Bonjour".to_string(),
            voice: None,
            speed: 1.0,
            workspace_dir: Some(workspace.to_string_lossy().to_string()),
            project_destination: None,
            filename_hint: None,
        };
        assert_eq!(
            generated_dir(&request).unwrap(),
            workspace.join("voix-generees")
        );

        request.workspace_dir = None;
        assert!(generated_dir(&request).is_err());

        request.workspace_dir = Some("relative-workspace".to_string());
        assert!(generated_dir(&request).is_err());
    }

    #[test]
    fn length_scale_inverts_and_clamps_speed() {
        assert!((length_scale_for_speed(1.0) - 1.0).abs() < f32::EPSILON);
        // Vitesse plus rapide → audio plus court (length_scale < 1).
        assert!(length_scale_for_speed(2.0) < 1.0);
        // Vitesse plus lente → audio plus long (length_scale > 1).
        assert!(length_scale_for_speed(0.5) > 1.0);
        // Hors bornes : clampé.
        assert!(length_scale_for_speed(10.0) >= 0.5);
        assert!(length_scale_for_speed(0.01) <= 2.0);
    }

    #[test]
    fn text_generation_rejects_empty_and_huge_inputs() {
        assert!(validate_text_for_generation("Bonjour").is_ok());
        assert!(validate_text_for_generation("   ").is_err());
        assert!(validate_text_for_generation(&"a".repeat(5001)).is_err());
    }

    #[test]
    #[ignore = "requires network access and the prepared native FFmpeg"]
    fn live_linux_uses_embedded_runtime_and_generates_all_catalog_voices() {
        assert!(
            std::env::consts::OS == "linux" && std::env::consts::ARCH == "x86_64",
            "this external suite must run on Linux x86_64"
        );

        let root =
            std::env::temp_dir().join(format!("story_studio_piper_live_été_{}", Uuid::new_v4()));
        let home = root.join("données Piper");
        let workspace = root.join("espace de travail");
        std::fs::create_dir_all(&workspace).expect("create live Piper workspace");
        let emit = |message: &str| eprintln!("{message}");

        let runtime = resolve_piper_runtime().expect("resolve embedded Piper runtime");
        let initial_mtime = std::fs::metadata(&runtime.executable)
            .and_then(|metadata| metadata.modified())
            .expect("Piper executable mtime");
        ensure_sync(&home, DEFAULT_VOICE, &emit).expect("initial Piper voice provision");
        ensure_sync(&home, DEFAULT_VOICE, &emit).expect("idempotent Piper provision");
        assert_eq!(
            initial_mtime,
            std::fs::metadata(&runtime.executable)
                .and_then(|metadata| metadata.modified())
                .expect("Piper executable mtime after restart")
        );

        let cases = VOICES.iter().map(|voice| (voice, 1.0)).chain(
            [0.5, 1.5]
                .into_iter()
                .map(|speed| (find_voice(DEFAULT_VOICE).unwrap(), speed)),
        );
        for (voice, speed) in cases {
            let output = generate_audio_sync(
                &home,
                PiperSettings {
                    voice: voice.id.to_string(),
                    speed,
                },
                PiperGenerateRequest {
                    text: format!(
                        "Validation de la voix {} sous Linux à la vitesse {speed}.",
                        voice.label
                    ),
                    voice: Some(voice.id.to_string()),
                    speed,
                    workspace_dir: Some(workspace.to_string_lossy().to_string()),
                    project_destination: None,
                    filename_hint: Some(format!("{}-{speed}", voice.id)),
                },
                &emit,
            )
            .unwrap_or_else(|error| panic!("generate {} at {speed}: {error}", voice.id));
            let output = Path::new(&output);
            assert!(output.is_file());
            assert_eq!(output.extension().and_then(|e| e.to_str()), Some("flac"));
            assert!(std::fs::metadata(output).unwrap().len() > 0);
            let ffmpeg =
                crate::support::ffmpeg::get_ffmpeg_path().expect("resolve prepared native FFmpeg");
            let status = Command::new(ffmpeg)
                .args(["-v", "error", "-i"])
                .arg(output)
                .args(["-f", "null", "-"])
                .status()
                .expect("validate generated FLAC");
            assert!(
                status.success(),
                "{} is not a readable FLAC",
                output.display()
            );
        }

        std::fs::remove_dir_all(root).expect("clean live Piper fixture");
    }
}
