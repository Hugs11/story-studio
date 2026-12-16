//! Réglages de séance, lus dans l'environnement : aucun chemin n'est codé en dur.

use std::path::PathBuf;

use crate::domain::project::SilenceMode;

/// Un réglage de génération audio : mode des silences de bord et harmonisation.
#[derive(Clone, Copy, Debug)]
pub(crate) struct Setting {
    pub(crate) mode: SilenceMode,
    pub(crate) harmonize: bool,
}

impl Setting {
    pub(crate) const DEFAULT: Setting = Setting {
        mode: SilenceMode::Normalize,
        harmonize: true,
    };

    /// Nom stable, utilisé dans la clé d'un enregistrement.
    pub(crate) fn name(self) -> String {
        let mode = match self.mode {
            SilenceMode::Off => "off",
            SilenceMode::Add => "add",
            SilenceMode::Normalize => "normalize",
        };
        format!("{mode}+{}", if self.harmonize { "harm" } else { "plain" })
    }
}

/// Les six combinaisons mode × harmonisation.
pub(crate) fn all_settings() -> Vec<Setting> {
    let mut out = Vec::new();
    for mode in [SilenceMode::Off, SilenceMode::Add, SilenceMode::Normalize] {
        for harmonize in [true, false] {
            out.push(Setting { mode, harmonize });
        }
    }
    out
}

pub(crate) struct Config {
    /// Dossier de sortie de l'étape (captures, manifestes).
    pub(crate) out: PathBuf,
    /// Dossier des témoins générés et dossier de travail.
    pub(crate) witnesses: PathBuf,
    pub(crate) work: PathBuf,
    /// Manifeste des entrées, écrit par l'étape `setup`.
    pub(crate) inputs_file: PathBuf,
    pub(crate) corpus: Option<PathBuf>,
    /// Liste (JSON) des sons du corpus à retenir.
    pub(crate) sample: Option<PathBuf>,
    /// Projets réels `[{name, file}]` et packs réels `[{name, file}]` (JSON).
    pub(crate) projects: Vec<(String, PathBuf)>,
    pub(crate) packs: Vec<(String, PathBuf)>,
    /// Réécritures de préfixes de chemins des projets (`de=>vers`, séparées par `;`).
    pub(crate) remap: Vec<(String, String)>,
    pub(crate) smoke: bool,
    /// Restreint les entrées à ces identifiants (mise au point seulement).
    pub(crate) only: Option<Vec<String>>,
    pub(crate) route: Option<String>,
    /// Restreint les générateurs à un seul rôle (banc d'annulation).
    pub(crate) role: Option<String>,
    /// `all` : les six réglages sur les témoins ; sinon le réglage par défaut seul.
    pub(crate) all_settings: bool,
}

fn var(name: &str) -> Option<String> {
    std::env::var(name).ok().filter(|value| !value.is_empty())
}

fn named_paths(name: &str) -> Result<Vec<(String, PathBuf)>, String> {
    let Some(text) = var(name) else {
        return Ok(Vec::new());
    };
    let list: Vec<serde_json::Value> =
        serde_json::from_str(&text).map_err(|e| format!("{name} : {e}"))?;
    Ok(list
        .iter()
        .filter_map(|item| {
            Some((
                item["name"].as_str()?.to_string(),
                PathBuf::from(item["file"].as_str()?),
            ))
        })
        .collect())
}

impl Config {
    pub(crate) fn from_env() -> Result<Config, String> {
        let out = PathBuf::from(var("SOUND_ORACLE_OUT").ok_or("SOUND_ORACLE_OUT absent")?);
        let witnesses = var("SOUND_ORACLE_WITNESSES")
            .map(PathBuf::from)
            .unwrap_or_else(|| out.join("witnesses"));
        let work = var("SOUND_ORACLE_WORK")
            .map(PathBuf::from)
            .unwrap_or_else(|| out.join("work"));
        let inputs_file = var("SOUND_ORACLE_INPUTS")
            .map(PathBuf::from)
            .unwrap_or_else(|| out.join("inputs.json"));
        let remap = var("SOUND_ORACLE_REMAP")
            .map(|text| {
                text.split(';')
                    .filter_map(|pair| pair.split_once("=>"))
                    .map(|(from, to)| (from.to_string(), to.to_string()))
                    .collect()
            })
            .unwrap_or_default();
        Ok(Config {
            out,
            witnesses,
            work,
            inputs_file,
            corpus: var("SOUND_ORACLE_CORPUS").map(PathBuf::from),
            sample: var("SOUND_ORACLE_SAMPLE").map(PathBuf::from),
            projects: named_paths("SOUND_ORACLE_PROJECTS")?,
            packs: named_paths("SOUND_ORACLE_PACKS")?,
            remap,
            smoke: var("SOUND_ORACLE_SMOKE").is_some(),
            only: var("SOUND_ORACLE_ONLY")
                .map(|text| text.split(',').map(str::to_string).collect()),
            route: var("SOUND_ORACLE_ROUTE"),
            role: var("SOUND_ORACLE_ROLE"),
            all_settings: var("SOUND_ORACLE_SETTINGS").as_deref() == Some("all"),
        })
    }
}

impl Config {
    /// Réglages d'un test non ignoré : aucun corpus, rien dans l'environnement.
    pub(crate) fn for_test(dir: &std::path::Path) -> Config {
        Config {
            out: dir.join("out"),
            witnesses: dir.join("witnesses"),
            work: dir.join("work"),
            inputs_file: dir.join("inputs.json"),
            corpus: None,
            sample: None,
            projects: Vec::new(),
            packs: Vec::new(),
            remap: Vec::new(),
            smoke: false,
            only: None,
            route: None,
            role: None,
            all_settings: false,
        }
    }
}
