use serde::{Deserialize, Serialize};

#[derive(Deserialize, Serialize, Clone, Copy, Debug, PartialEq, Eq, Default)]
#[serde(rename_all = "lowercase")]
pub(crate) enum SilenceMode {
    Off,
    Add,
    #[default]
    Normalize,
}

#[derive(Deserialize, Serialize)]
pub(crate) struct GlobalOptions {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) ritual: Option<BedtimeRitual>,
    /// Nœud « Message de fin » présent dans l'éditeur ; lu seulement par la recette.
    #[serde(rename = "endNode", default)]
    pub(crate) end_node: bool,
    #[serde(rename = "addSilence", default)]
    pub(crate) add_silence: bool,
    #[serde(rename = "silenceMode", default)]
    pub(crate) silence_mode: Option<SilenceMode>,
    #[serde(
        rename = "addSilenceDurationSec",
        default = "default_add_silence_duration_sec"
    )]
    pub(crate) add_silence_duration_sec: AudioEdgeSilenceDuration,
    #[serde(rename = "autoNext")]
    pub(crate) auto_next: bool,
    #[serde(rename = "nightMode")]
    pub(crate) night_mode: bool,
    // Absent des anciens projets : conserver l'autoplay historique du bridge de fin.
    #[serde(rename = "endMessageAutoplay", default = "default_true")]
    pub(crate) end_message_autoplay: bool,
    // Harmonisation du volume (-14 LUFS) à la génération. Absent des anciens
    // projets → `true` (comportement historique : volume toujours harmonisé).
    #[serde(rename = "harmonizeLoudness", default = "default_true")]
    pub(crate) harmonize_loudness: bool,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct BedtimeRitual {
    pub(crate) enabled: bool,
    pub(crate) count: usize,
    pub(crate) source_menu_id: Option<String>,
    pub(crate) title: String,
    pub(crate) message: String,
    pub(crate) title_audio: Option<String>,
    pub(crate) title_image: Option<String>,
    pub(crate) message_audio: Option<String>,
    pub(crate) message_image: Option<String>,
}

impl GlobalOptions {
    pub(crate) fn silence_mode(&self) -> SilenceMode {
        self.silence_mode.unwrap_or(match self.add_silence {
            true => SilenceMode::Add,
            false => SilenceMode::Off,
        })
    }

    pub(crate) fn leading_silence_duration_sec(&self) -> f64 {
        self.add_silence_duration_sec.leading()
    }

    pub(crate) fn trailing_silence_duration_sec(&self) -> f64 {
        self.add_silence_duration_sec.trailing()
    }
}

#[derive(Deserialize, Serialize, Clone, Copy, Debug)]
#[serde(untagged)]
pub(crate) enum AudioEdgeSilenceDuration {
    Uniform(f64),
    Split { start: f64, end: f64 },
}

impl AudioEdgeSilenceDuration {
    pub(crate) const fn uniform(seconds: f64) -> Self {
        Self::Uniform(seconds)
    }

    pub(crate) fn leading(self) -> f64 {
        match self {
            Self::Uniform(seconds) => seconds,
            Self::Split { start, .. } => start,
        }
    }

    pub(crate) fn trailing(self) -> f64 {
        match self {
            Self::Uniform(seconds) => seconds,
            Self::Split { end, .. } => end,
        }
    }
}

fn default_add_silence_duration_sec() -> AudioEdgeSilenceDuration {
    // Aligné sur la cible du vérificateur de pack (0.4 s) et sur le défaut
    // frontend PACK_AUDIO_EDGE_SILENCE_SECONDS. Repli pour les projets dont le
    // JSON ne porte pas encore le champ.
    AudioEdgeSilenceDuration::uniform(0.4)
}

fn default_true() -> bool {
    true
}

/// Lit la présence du drapeau `importedContinuation` : `None` si le champ est
/// absent (projet antérieur au drapeau), sinon s'il porte une valeur non nulle,
/// comme `!!entry.importedContinuation` côté JS.
fn deserialize_flag_presence<'de, D>(deserializer: D) -> Result<Option<bool>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    let value = Option::<serde::de::IgnoredAny>::deserialize(deserializer)?;
    Ok(Some(value.is_some()))
}

#[derive(Deserialize, Serialize, Clone, Debug, Default)]
pub(crate) struct EntryControlSettings {
    pub(crate) autoplay: Option<bool>,
    pub(crate) wheel: Option<bool>,
    pub(crate) pause: Option<bool>,
    pub(crate) ok: Option<bool>,
    pub(crate) home: Option<bool>,
}

#[derive(Deserialize, Serialize, Clone, Default)]
pub(crate) struct AfterPlaybackSequenceStep {
    #[serde(default)]
    pub(crate) id: String,
    #[serde(default)]
    pub(crate) name: String,
    pub(crate) audio: Option<String>,
    pub(crate) image: Option<String>,
    #[serde(rename = "controlSettings", default)]
    pub(crate) control_settings: Option<EntryControlSettings>,
    #[serde(rename = "okTarget", default)]
    pub(crate) ok_target: Option<String>,
    #[serde(rename = "okChoiceTargets", default)]
    pub(crate) ok_choice_targets: Vec<String>,
    #[serde(rename = "homeTarget", default)]
    pub(crate) home_target: Option<String>,
    #[serde(rename = "homeFollowsOk", default)]
    pub(crate) home_follows_ok: bool,
    #[serde(rename = "homeNone", default)]
    pub(crate) home_none: bool,
}

#[derive(Deserialize, Serialize, Clone, Default)]
pub(crate) struct ProjectEntry {
    #[serde(rename = "treeColor", default)]
    pub(crate) tree_color: Option<String>,
    #[serde(default)]
    pub(crate) id: String,
    #[serde(rename = "type")]
    pub(crate) entry_type: String,
    #[serde(default)]
    pub(crate) name: String,
    #[serde(rename = "nativeStageId", default)]
    pub(crate) native_stage_id: Option<String>,
    pub(crate) audio: Option<String>,
    pub(crate) image: Option<String>,
    #[serde(rename = "itemAudio")]
    pub(crate) item_audio: Option<String>,
    #[serde(rename = "itemImage")]
    pub(crate) item_image: Option<String>,
    #[serde(rename = "silentTitleStage", default)]
    pub(crate) silent_title_stage: bool,
    #[serde(rename = "zipPath")]
    pub(crate) zip_path: Option<String>,
    // Import envelope retained for the nested-pack output policy.
    #[serde(rename = "packUuid", default)]
    pub(crate) pack_uuid: String,
    #[serde(rename = "officialProvenance", default)]
    pub(crate) official_provenance: crate::domain::official_provenance::OfficialProvenance,
    #[serde(
        rename = "officialOriginUuid",
        default,
        skip_serializing_if = "Option::is_none"
    )]
    pub(crate) official_origin_uuid: Option<String>,
    #[serde(
        rename = "containsOfficialContent",
        default,
        skip_serializing_if = "std::ops::Not::not"
    )]
    pub(crate) contains_official_content: bool,
    #[serde(rename = "autoBlackImage", default)]
    pub(crate) auto_black_image: bool,
    /// Dossier de continuation importé (« Suite apres … ») : le drapeau que lit
    /// le JS. `None` quand le projet ne porte pas encore le champ.
    #[serde(
        rename = "importedContinuation",
        alias = "_importedContinuation",
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_flag_presence"
    )]
    pub(crate) imported_continuation: Option<bool>,
    #[serde(rename = "controlSettings", default)]
    pub(crate) control_settings: Option<EntryControlSettings>,
    #[serde(rename = "returnAfterPlay", default)]
    pub(crate) return_after_play: Option<String>,
    #[serde(rename = "returnOnHome", default)]
    pub(crate) return_on_home: Option<String>,
    #[serde(rename = "returnOnHomeNone", default)]
    pub(crate) return_on_home_none: bool,
    #[serde(rename = "titleReturnOnHome", default)]
    pub(crate) title_return_on_home: Option<String>,
    #[serde(rename = "titleReturnOnHomeNone", default)]
    pub(crate) title_return_on_home_none: bool,
    #[serde(rename = "titleControlSettings", default)]
    pub(crate) title_control_settings: Option<EntryControlSettings>,
    #[serde(rename = "afterPlaybackPromptAudio", default)]
    pub(crate) after_playback_prompt_audio: Option<String>,
    #[serde(rename = "afterPlaybackPromptControlSettings", default)]
    pub(crate) after_playback_prompt_control_settings: Option<EntryControlSettings>,
    #[serde(rename = "afterPlaybackPromptOkTarget", default)]
    pub(crate) after_playback_prompt_ok_target: Option<String>,
    #[serde(rename = "afterPlaybackPromptHomeTarget", default)]
    pub(crate) after_playback_prompt_home_target: Option<String>,
    #[serde(rename = "afterPlaybackPromptHomeNone", default)]
    pub(crate) after_playback_prompt_home_none: bool,
    #[serde(rename = "afterPlaybackSequence", default)]
    pub(crate) after_playback_sequence: Vec<AfterPlaybackSequenceStep>,
    #[serde(rename = "afterPlaybackHomeStep", default)]
    pub(crate) after_playback_home_step: Option<AfterPlaybackSequenceStep>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub(crate) children: Vec<ProjectEntry>,
}

#[derive(Deserialize, Serialize)]
pub(crate) struct Project {
    // Intention d'auteur sans effet sur le pack, lue seulement par la recette
    // (`native_pack::recipe`) : noms de la racine et du message de fin, couleur.
    #[serde(rename = "rootName", default)]
    pub(crate) root_name: String,
    #[serde(rename = "endNodeName", default)]
    pub(crate) end_node_name: String,
    #[serde(rename = "treeColor", default)]
    pub(crate) tree_color: Option<String>,
    #[serde(default)]
    pub(crate) name: String,
    #[serde(rename = "projectType")]
    pub(crate) project_type: Option<String>,
    #[serde(rename = "rootAudio")]
    pub(crate) root_audio: Option<String>,
    #[serde(rename = "rootImage")]
    pub(crate) root_image: Option<String>,
    #[serde(rename = "thumbnailImage")]
    pub(crate) thumbnail_image: Option<String>,
    #[serde(rename = "nightModeAudio")]
    pub(crate) night_mode_audio: Option<String>,
    #[serde(rename = "nightModeReturn")]
    pub(crate) night_mode_return: Option<String>,
    #[serde(rename = "nightModeHomeReturn")]
    pub(crate) night_mode_home_return: Option<String>,
    #[serde(rename = "nativeGraph", default)]
    pub(crate) native_graph: Option<serde_json::Value>,
    #[serde(rename = "packVersion", default = "default_pack_version")]
    pub(crate) pack_version: i32,
    #[serde(rename = "packDescription", default)]
    pub(crate) pack_description: String,
    #[serde(rename = "packUuid", default)]
    pub(crate) pack_uuid: String,
    #[serde(rename = "officialProvenance", default)]
    pub(crate) official_provenance: crate::domain::official_provenance::OfficialProvenance,
    #[serde(
        rename = "officialOriginUuid",
        default,
        skip_serializing_if = "Option::is_none"
    )]
    pub(crate) official_origin_uuid: Option<String>,
    #[serde(
        rename = "containsOfficialContent",
        default,
        skip_serializing_if = "std::ops::Not::not"
    )]
    #[allow(dead_code)]
    // Untrusted JS summary retained for compatibility; derive from entries.
    pub(crate) contains_official_content: bool,
    #[serde(rename = "rootEntries", default)]
    pub(crate) root_entries: Vec<ProjectEntry>,
    #[serde(rename = "sharedEntries", default)]
    pub(crate) shared_entries: Vec<ProjectEntry>,
    #[serde(rename = "globalOptions")]
    pub(crate) global_options: GlobalOptions,
}

fn default_pack_version() -> i32 {
    1
}

#[cfg(test)]
mod tests {
    use super::{AudioEdgeSilenceDuration, GlobalOptions, ProjectEntry};

    #[test]
    fn empty_children_keep_explicit_entry_type_and_deserialize_as_empty() {
        for kind in ["story", "menu", "zip"] {
            let entry: ProjectEntry = serde_json::from_value(serde_json::json!({
                "type": kind, "children": []
            }))
            .unwrap();
            let value = serde_json::to_value(&entry).unwrap();
            assert_eq!(value["type"], kind);
            assert!(value.get("children").is_none());
            let restored: ProjectEntry = serde_json::from_value(value).unwrap();
            assert_eq!(restored.entry_type, kind);
            assert!(restored.children.is_empty());
        }
    }

    #[test]
    fn legacy_global_options_keep_end_message_autoplay() {
        let options: GlobalOptions = serde_json::from_value(serde_json::json!({
            "autoNext": false,
            "nightMode": true
        }))
        .expect("legacy global options");
        assert!(options.end_message_autoplay);
    }

    #[test]
    fn edge_silence_duration_accepts_legacy_and_split_json() {
        let legacy: AudioEdgeSilenceDuration =
            serde_json::from_value(serde_json::json!(0.4)).expect("legacy uniform duration");
        assert_eq!(legacy.leading(), 0.4);
        assert_eq!(legacy.trailing(), 0.4);

        let split: AudioEdgeSilenceDuration =
            serde_json::from_value(serde_json::json!({ "start": 0.2, "end": 0.7 }))
                .expect("split duration");
        assert_eq!(split.leading(), 0.2);
        assert_eq!(split.trailing(), 0.7);
    }
}
