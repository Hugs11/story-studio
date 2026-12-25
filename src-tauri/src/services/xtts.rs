use serde::{Deserialize, Serialize};

// ── Structures publiques ─────────────────────────────────────────────────────

#[derive(Deserialize)]
pub struct XttsSettings {
    pub enabled: bool,
    #[serde(rename = "serverUrl")]
    pub server_url: String,
    #[serde(rename = "xttsDir")]
    pub xtts_dir: String,
    #[serde(rename = "autoStart")]
    pub auto_start: bool,
    #[serde(rename = "forceCpu", default)]
    pub force_cpu: bool,
    pub language: String,
}

#[derive(Deserialize)]
pub struct XttsGenerateRequest {
    pub text: String,
    pub language: Option<String>,
    pub speaker: Option<String>,
    pub voice: Option<String>,
    #[serde(rename = "workspaceDir", default)]
    pub workspace_dir: Option<String>,
    #[serde(rename = "projectDestination", default)]
    pub project_destination: Option<crate::services::project_files::ProjectMediaDestination>,
    #[serde(rename = "filenameHint")]
    pub filename_hint: Option<String>,
}

#[derive(Serialize)]
pub struct XttsStatus {
    pub device: Option<String>,
    pub model: Option<String>,
    pub voices: Vec<String>,
}

// ── Sous-modules ─────────────────────────────────────────────────────────────

mod client;
mod generation;
mod lifecycle;
mod output;

pub use generation::{generate_audio_sync, get_status_sync};

#[cfg(test)]
mod tests {
    use super::output::{generated_dir, output_filename, safe_output_filename};
    use super::{generate_audio_sync, get_status_sync, XttsGenerateRequest, XttsSettings};
    use std::fs;
    use std::path::{Path, PathBuf};

    #[test]
    fn output_filename_accepts_plain_filename() {
        let generated = output_filename(Some("Narration finale")).unwrap();
        assert!(generated.starts_with("Narration_finale--"));
        assert!(generated.ends_with(".wav"));
    }

    /// Un nom produit doit rester un fichier simple posé dans le dossier de
    /// sortie : ni séparateur, ni `..`, ni `:` (flux NTFS / lecteur), ni
    /// caractère de contrôle.
    fn assert_plain_output_name(generated: &str) {
        let dir = Path::new("voix-generees");
        assert!(generated.ends_with(".wav"), "{generated:?}");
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
            let generated = output_filename(Some(title))
                .unwrap_or_else(|error| panic!("{title:?} refusé : {error}"));
            assert_plain_output_name(&generated);
        }
        let generated = output_filename(Some("Le loup... et la lune")).unwrap();
        assert!(generated.starts_with("Le_loup_et_la_lune--"), "{generated}");
        let generated = output_filename(Some("Jour / Nuit")).unwrap();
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
            let generated = output_filename(Some(hint))
                .unwrap_or_else(|error| panic!("{hint:?} refusé : {error}"));
            assert_plain_output_name(&generated);
        }
        let long_title = "Il était une fois ".repeat(40);
        let generated = output_filename(Some(&long_title)).unwrap();
        assert_plain_output_name(&generated);
        assert!(generated.len() <= 200, "{} octets", generated.len());
    }

    #[test]
    fn safe_output_filename_rejects_path_like_names() {
        for name in [
            "",
            "  ",
            "../x.wav",
            "a/b.wav",
            r"a\b.wav",
            "a..b.wav",
            "..",
            "x\u{0}.wav",
            "C:x.wav",
        ] {
            assert!(safe_output_filename(name).is_err(), "{name:?} accepté");
        }
        assert_eq!(
            safe_output_filename("Jour_Nuit--1.wav").unwrap(),
            "Jour_Nuit--1.wav"
        );
    }

    #[test]
    fn generated_dir_uses_the_workspace_and_never_the_project_folder() {
        let root = std::env::temp_dir().join("story_studio_xtts_output_test");
        let workspace = root.join("cache").join("session-active");
        let mut request = XttsGenerateRequest {
            text: "Bonjour".to_string(),
            language: None,
            speaker: None,
            voice: None,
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
    #[ignore = "requires the private XTTS installation configured by STORY_STUDIO_XTTS_TEST_DIR"]
    fn live_cpu_status_and_generation_use_finetuned_reference_voice() {
        let xtts_dir = std::env::var("STORY_STUDIO_XTTS_TEST_DIR")
            .expect("STORY_STUDIO_XTTS_TEST_DIR must point to the XTTS installation");
        let settings = XttsSettings {
            enabled: true,
            server_url: "http://127.0.0.1:8020".to_string(),
            xtts_dir: xtts_dir.clone(),
            auto_start: true,
            force_cpu: true,
            language: "fr".to_string(),
        };
        let emit = |message: &str| eprintln!("{message}");

        let status = get_status_sync(
            XttsSettings {
                enabled: settings.enabled,
                server_url: settings.server_url.clone(),
                xtts_dir: settings.xtts_dir.clone(),
                auto_start: settings.auto_start,
                force_cpu: settings.force_cpu,
                language: settings.language.clone(),
            },
            &emit,
        )
        .expect("XTTS CPU status");

        assert_eq!(status.device.as_deref(), Some("cpu"));
        assert_eq!(
            status.model.as_deref(),
            Some("xtts-titre-energique-finetune")
        );
        assert!(status.voices.iter().any(|voice| voice == "titre_energique"));

        let workspace = std::env::temp_dir().join(format!(
            "story_studio_xtts_live_{}_{}",
            std::process::id(),
            crate::support::ffmpeg::now_millis()
        ));
        let generated = generate_audio_sync(
            settings,
            XttsGenerateRequest {
                text: "Les histoires de Toudou mon doudou.".to_string(),
                language: Some("fr".to_string()),
                speaker: None,
                voice: Some("titre_energique".to_string()),
                workspace_dir: Some(workspace.to_string_lossy().to_string()),
                project_destination: None,
                filename_hint: Some("phase-3-xtts-cpu".to_string()),
            },
            &emit,
        )
        .expect("XTTS CPU generation");
        let generated = PathBuf::from(generated);
        assert!(generated.is_file());
        assert!(fs::metadata(&generated).expect("generated metadata").len() > 44);

        if let Some(file_name) = generated.file_name() {
            let _ = fs::remove_file(PathBuf::from(&xtts_dir).join("output").join(file_name));
        }
        fs::remove_dir_all(workspace).expect("cleanup live XTTS workspace");
    }
}
