//! Les entrées de l'oracle : témoins générés, sons du corpus, projets et packs
//! réels. Le manifeste `inputs.json` est écrit par l'étape `setup` et relu par
//! toutes les autres, pour que chaque capture parte des mêmes fichiers.

use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

use serde_json::{json, Value};

use super::config::Config;
use super::record::sha256_file;
use super::routes;
use super::witnesses;
use crate::support::ffmpeg::apply_no_window;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Kind {
    Sound,
    Project,
    Pack,
}

impl Kind {
    fn name(self) -> &'static str {
        match self {
            Kind::Sound => "sound",
            Kind::Project => "project",
            Kind::Pack => "pack",
        }
    }
}

#[derive(Clone, Debug)]
pub(crate) struct Input {
    pub(crate) id: String,
    /// `temoin`, `corpus`, `projet` ou `pack`.
    pub(crate) family: String,
    pub(crate) kind: Kind,
    pub(crate) path: PathBuf,
    /// Deuxième son d'un projet à deux entrées (ordre du premier refus).
    pub(crate) second: Option<PathBuf>,
    /// Son du corpus qui passe les six réglages (les témoins les passent tous).
    pub(crate) wide: bool,
}

/// Nombre de sons du corpus qui passent les six réglages.
const WIDE_COUNT: usize = 8;

/// Les trois entrées de la fumée : titre court, MP3 copiable, stéréo 48 kHz.
pub(crate) const SMOKE_IDS: [&str; 3] = [
    "t:short-350ms-edges",
    "t:mp3-mono-44k-conforming",
    "t:wav-stereo-48k",
];

/// Lecture des flux par ffmpeg (stderr de `-i` sans sortie).
pub(crate) fn probe(ffmpeg: &Path, path: &Path) -> Value {
    let mut command = Command::new(ffmpeg);
    apply_no_window(&mut command);
    let output = command
        .args(["-hide_banner", "-nostats", "-i"])
        .arg(path)
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .output();
    let Ok(output) = output else {
        return json!({"streams": [], "duration": null});
    };
    let text = String::from_utf8_lossy(&output.stderr);
    let mut streams = Vec::new();
    let mut duration = Value::Null;
    for line in text.lines() {
        let line = line.trim();
        if let Some(rest) = line.strip_prefix("Duration: ") {
            let clock = rest.split(',').next().unwrap_or("");
            let parts: Vec<f64> = clock.split(':').filter_map(|p| p.parse().ok()).collect();
            if parts.len() == 3 {
                duration = json!(parts[0] * 3600.0 + parts[1] * 60.0 + parts[2]);
            }
        }
        if let Some(at) = line.find("Audio: ") {
            let fields: Vec<&str> = line[at + 7..].split(',').map(str::trim).collect();
            let rate = fields
                .get(1)
                .and_then(|f| f.strip_suffix(" Hz"))
                .and_then(|f| f.parse::<u64>().ok());
            streams.push(json!({
                "codec": fields.first().and_then(|f| f.split_whitespace().next()),
                "rate": rate, "channels": fields.get(2),
            }));
        }
    }
    json!({"streams": streams, "duration": duration})
}

fn relative(root: &Path, path: &Path) -> String {
    path.strip_prefix(root)
        .unwrap_or(path)
        .to_string_lossy()
        .replace('\\', "/")
}

/// Les sons du corpus : la liste fournie, rien d'autre. Un son de la liste
/// introuvable arrête la séance au lieu d'être omis.
fn corpus_sounds(config: &Config, corpus: &Path) -> Result<Vec<PathBuf>, String> {
    let list = config
        .sample
        .as_ref()
        .ok_or("SOUND_ORACLE_SAMPLE absent : la liste des sons du corpus est imposée")?;
    let text = std::fs::read_to_string(list).map_err(|e| format!("{} : {e}", list.display()))?;
    let value: Value = serde_json::from_str(&text).map_err(|e| e.to_string())?;
    let mut out = Vec::new();
    let mut missing = Vec::new();
    for item in value.as_array().cloned().unwrap_or_default() {
        let Some(name) = item.as_str().or_else(|| item["file"].as_str()) else {
            continue;
        };
        let path = corpus.join(name.replace('\\', "/"));
        if path.is_file() {
            out.push(path);
        } else {
            missing.push(name.to_string());
        }
    }
    if !missing.is_empty() {
        return Err(format!(
            "sons de la liste introuvables : {}",
            missing.join(", ")
        ));
    }
    Ok(out)
}

/// Les sons du corpus qui passent les six réglages : au plus `WIDE_COUNT`, choisis
/// pour couvrir les extensions, puis les fréquences, puis les autres formats.
fn wide_selection(sounds: &[(PathBuf, Value)]) -> std::collections::BTreeSet<PathBuf> {
    let key = |path: &Path, probe: &Value, level: u8| {
        let stream = &probe["streams"][0];
        let extension = path
            .extension()
            .and_then(|e| e.to_str())
            .unwrap_or("")
            .to_ascii_lowercase();
        match level {
            0 => extension,
            1 => format!("{}", stream["rate"]),
            _ => format!(
                "{extension}|{}|{}|{}",
                stream["codec"], stream["rate"], stream["channels"]
            ),
        }
    };
    let mut chosen = std::collections::BTreeSet::new();
    for level in 0..3u8 {
        let mut seen: std::collections::BTreeSet<String> = chosen
            .iter()
            .filter_map(|path: &PathBuf| sounds.iter().find(|(p, _)| p == path))
            .map(|(path, probe)| key(path, probe, level))
            .collect();
        for (path, probe) in sounds {
            if chosen.len() >= WIDE_COUNT {
                return chosen;
            }
            if seen.insert(key(path, probe, level)) {
                chosen.insert(path.clone());
            }
        }
    }
    chosen
}

fn entry_json(root: &str, base: &Path, input: &Input, probe: Option<Value>) -> Value {
    let size = std::fs::metadata(&input.path).map(|m| m.len()).ok();
    let digest = sha256_file(&input.path).ok();
    let streams = probe.unwrap_or(Value::Null);
    json!({
        "id": input.id, "family": input.family, "kind": input.kind.name(),
        "root": root, "rel": relative(base, &input.path),
        "path": input.path.to_string_lossy(),
        "second": input.second.as_ref().map(|p| p.to_string_lossy().to_string()),
        "size": size, "sha256": digest, "probe": streams, "wide": input.wide,
    })
}

/// Étape `setup` : génère les témoins, retient le corpus, écrit `inputs.json`.
pub(crate) fn setup(config: &Config, ffmpeg: &Path) -> Result<Vec<Input>, String> {
    let only: Option<Vec<&str>> = match (&config.only, config.smoke) {
        (Some(ids), _) => Some(ids.iter().filter_map(|id| id.strip_prefix("t:")).collect()),
        (None, true) => Some(
            SMOKE_IDS
                .iter()
                .filter_map(|id| id.strip_prefix("t:"))
                .collect(),
        ),
        (None, false) => None,
    };
    let generated = witnesses::generate_all(&config.witnesses, ffmpeg, only.as_deref())?;
    let mut inputs: Vec<Input> = Vec::new();
    let mut entries: Vec<Value> = Vec::new();
    let mut not_reproduced: Vec<Value> = Vec::new();
    let mut fingerprints = serde_json::Map::new();
    let sound = |id: String, family: &str, path: PathBuf| Input {
        id,
        family: family.into(),
        kind: Kind::Sound,
        path,
        second: None,
        wide: false,
    };
    for item in &generated {
        match &item.failure {
            None => {
                let input = sound(format!("t:{}", item.id), "temoin", item.path.clone());
                entries.push(entry_json(
                    "witness",
                    &config.witnesses,
                    &input,
                    Some(probe(ffmpeg, &input.path)),
                ));
                fingerprints.insert(item.id.clone(), json!(item.sha256));
                inputs.push(input);
            }
            Some(reason) => not_reproduced.push(json!({"id": item.id, "reason": reason})),
        }
    }
    let bounds = witnesses::check_level_bounds(ffmpeg, &generated)?;
    let find =
        |inputs: &[Input], id: &str| inputs.iter().find(|i| i.id == id).map(|i| i.path.clone());
    for (id, first, second) in [
        ("t:pair-refused", "t:random-bytes", "t:empty-0b"),
        ("t:pair-refused-swapped", "t:empty-0b", "t:random-bytes"),
    ] {
        if let (Some(first), Some(second)) = (find(&inputs, first), find(&inputs, second)) {
            let mut input = sound(id.into(), "temoin", first);
            input.second = Some(second);
            entries.push(entry_json("witness", &config.witnesses, &input, None));
            inputs.push(input);
        }
    }
    not_reproduced.push(json!({
        "id": "ebu-summary-absent-after-success",
        "reason": "non reproduit : exige une entrée réelle ; règle renvoyée à un test unitaire dédié"
    }));
    not_reproduced.push(json!({
        "id": "ebu-tool-failure",
        "reason": "non reproduit : exige une entrée réelle ; règle renvoyée à un test unitaire dédié"
    }));
    not_reproduced.push(json!({
        "id": "flac-from-workshop-render",
        "reason": "render_recipe est privé au service de l'atelier ; le FLAC stéréo 44,1 kHz est écrit par le harnais"
    }));

    if let Some(corpus) = &config.corpus {
        let paths = corpus_sounds(config, corpus)?;
        let probed: Vec<(PathBuf, Value)> = paths
            .into_iter()
            .map(|path| {
                let found = probe(ffmpeg, &path);
                (path, found)
            })
            .collect();
        let wide = wide_selection(&probed);
        for (path, found) in probed {
            let mut input = sound(
                format!("c:{}", relative(corpus, &path)),
                "corpus",
                path.clone(),
            );
            input.wide = wide.contains(&path);
            entries.push(entry_json("corpus", corpus, &input, Some(found)));
            inputs.push(input);
        }
    }
    for (name, file) in &config.projects {
        // Les références audio retrouvées dans le corpus : un projet dont aucune source
        // n'est là est écarté, et « La petite histoire de la musique classique » n'est
        // retenue que si toutes ses sources y sont. L'écart est écrit au manifeste.
        let (_, found, total) = routes::projects::load_saved(file, &config.remap)?;
        let whole = name.to_lowercase().contains("petite") && found < total;
        if found == 0 || whole {
            not_reproduced.push(json!({
                "id": format!("p:{name}"),
                "reason": format!("projet écarté : {found}/{total} sources audio retrouvées"),
            }));
            continue;
        }
        let mut input = sound(format!("p:{name}"), "projet", file.clone());
        input.kind = Kind::Project;
        let root = file.parent().unwrap_or(Path::new(""));
        let mut entry = entry_json("projects", root, &input, None);
        entry["sources"] = json!({"found": found, "total": total});
        entries.push(entry);
        inputs.push(input);
    }
    for (name, file) in &config.packs {
        // Un pack donné et introuvable arrête `setup` : sinon la route le traiterait
        // comme un pack illisible et l'enregistrerait comme un refus ordinaire.
        if !file.is_file() {
            return Err(format!(
                "pack « {name} » introuvable : {} (donner le chemin tel qu'il est sur le disque)",
                file.display()
            ));
        }
        let mut input = sound(format!("k:{name}"), "pack", file.clone());
        input.kind = Kind::Pack;
        let root = file.parent().unwrap_or(Path::new(""));
        entries.push(entry_json("packs", root, &input, None));
        inputs.push(input);
    }
    let manifest = json!({
        "inputs": entries, "notReproduced": not_reproduced,
        "witnessFingerprints": fingerprints, "levelBounds": bounds,
    });
    if let Some(parent) = config.inputs_file.parent() {
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    std::fs::write(
        &config.inputs_file,
        serde_json::to_string_pretty(&manifest).map_err(|e| e.to_string())?,
    )
    .map_err(|e| e.to_string())?;
    Ok(inputs)
}

/// Relit le manifeste écrit par `setup`.
pub(crate) fn load(config: &Config) -> Result<Vec<Input>, String> {
    let text = std::fs::read_to_string(&config.inputs_file)
        .map_err(|e| format!("{} : {e}", config.inputs_file.display()))?;
    let manifest: Value = serde_json::from_str(&text).map_err(|e| e.to_string())?;
    let mut inputs = Vec::new();
    for entry in manifest["inputs"].as_array().cloned().unwrap_or_default() {
        let kind = match entry["kind"].as_str() {
            Some("project") => Kind::Project,
            Some("pack") => Kind::Pack,
            _ => Kind::Sound,
        };
        inputs.push(Input {
            id: entry["id"].as_str().unwrap_or_default().to_string(),
            family: entry["family"].as_str().unwrap_or_default().to_string(),
            kind,
            path: PathBuf::from(entry["path"].as_str().unwrap_or_default()),
            second: entry["second"].as_str().map(PathBuf::from),
            wide: entry["wide"].as_bool().unwrap_or(false),
        });
    }
    if let Some(ids) = &config.only {
        inputs.retain(|input| ids.contains(&input.id));
    } else if config.smoke {
        inputs.retain(|input| SMOKE_IDS.contains(&input.id.as_str()));
    }
    Ok(inputs)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn probed(name: &str, codec: &str, rate: u64) -> (PathBuf, Value) {
        (
            PathBuf::from(name),
            json!({"streams": [{"codec": codec, "rate": rate, "channels": "stereo"}]}),
        )
    }

    #[test]
    fn wide_selection_covers_extensions_then_rates_and_stops_at_eight() {
        let sounds = vec![
            probed("a.mp3", "mp3", 44_100),
            probed("b.mp3", "mp3", 44_100),
            probed("c.wav", "pcm_s16le", 48_000),
            probed("d.wav", "pcm_s16le", 44_100),
            probed("e.ogg", "vorbis", 22_050),
            probed("f.flac", "flac", 96_000),
        ];
        let chosen = wide_selection(&sounds);
        for covered in ["a.mp3", "c.wav", "e.ogg", "f.flac", "d.wav"] {
            assert!(chosen.contains(&PathBuf::from(covered)), "{covered}");
        }
        assert!(!chosen.contains(&PathBuf::from("b.mp3")));
        let many: Vec<_> = (0..20)
            .map(|index| probed(&format!("s{index}.mp3"), "mp3", 8_000 + index))
            .collect();
        assert_eq!(wide_selection(&many).len(), WIDE_COUNT);
    }

    #[test]
    fn a_corpus_without_a_sample_list_is_refused() {
        let dir = std::env::temp_dir();
        let config = Config::for_test(&dir);
        assert!(corpus_sounds(&config, &dir).is_err());
    }
}
