//! Fabrication des entrées stables des routes : projets au format du projet
//! (JSON de `.mbah`), charge d'un graphe, ZIP de pack. Rien ici ne dépend de
//! structures internes du moteur : ce sont les formats que l'application lit.

use std::io::Write;
use std::path::{Path, PathBuf};

use serde_json::{json, Value};

use crate::sound_oracle::config::Setting;

pub(crate) const PACK_UUID: &str = "11111111-2222-4333-8444-555566667777";

/// Image de 320 × 240, identique d'une séance à l'autre.
pub(crate) fn write_png(path: &Path) {
    let image = image::RgbImage::from_fn(320, 240, |x, y| {
        image::Rgb([(x * 255 / 320) as u8, (y * 255 / 240) as u8, 90])
    });
    image.save(path).expect("écrire l'image de témoin");
}

fn global_options(setting: Setting) -> Value {
    json!({
        "silenceMode": serde_json::to_value(setting.mode).unwrap_or(Value::Null),
        "harmonizeLoudness": setting.harmonize,
        "autoNext": false, "nightMode": false, "endMessageAutoplay": true, "endNode": false,
    })
}

fn text(path: &Path) -> String {
    path.to_string_lossy().to_string()
}

/// Projet par menus (`pack`) ou Simplifié (`simple`) : `sounds` donne une
/// histoire par son, qui sert à la fois de titre et d'histoire ; `root` est
/// l'accueil du pack.
pub(crate) fn menus_project(
    kind: &str,
    setting: Setting,
    root: &Path,
    sounds: &[&Path],
    image: &Path,
) -> Value {
    let entries: Vec<Value> = sounds
        .iter()
        .enumerate()
        .map(|(index, sound)| {
            json!({
                "id": format!("story-{index}"), "type": "story", "name": format!("Histoire {index}"),
                "audio": text(sound), "itemAudio": text(sound),
                "itemImage": text(image), "image": text(image),
            })
        })
        .collect();
    json!({
        "name": "Oracle", "projectType": kind, "packUuid": PACK_UUID,
        "packVersion": 1, "packDescription": "",
        "rootAudio": text(root), "rootImage": text(image), "thumbnailImage": text(image),
        "nightModeAudio": null, "nightModeReturn": null, "nightModeHomeReturn": null,
        "globalOptions": global_options(setting),
        "rootEntries": entries,
    })
}

/// Le son éprouvé dans un seul rôle (menu, titre ou histoire), le son de
/// remplissage dans les deux autres.
pub(crate) fn role_project(
    kind: &str,
    setting: Setting,
    filler: &Path,
    sound: &Path,
    role: &str,
    image: &Path,
) -> Value {
    let pick = |wanted: &str| if role == wanted { sound } else { filler };
    let mut project = menus_project(kind, setting, pick("menu"), &[filler], image);
    project["rootEntries"][0]["audio"] = text(pick("story")).into();
    project["rootEntries"][0]["itemAudio"] = text(pick("title")).into();
    project
}

/// Deux histoires dont les sons sont éprouvés dans l'ordre : l'accueil et les
/// titres sont le son de remplissage.
pub(crate) fn pair_project(
    kind: &str,
    setting: Setting,
    filler: &Path,
    first: &Path,
    second: &Path,
    image: &Path,
) -> Value {
    let mut project = menus_project(kind, setting, filler, &[first, second], image);
    for index in 0..2 {
        project["rootEntries"][index]["itemAudio"] = text(filler).into();
    }
    project
}

/// Projet agrégé : un pack ZIP existant inclus tel quel.
pub(crate) fn aggregate_project(setting: Setting, root: &Path, zip: &Path, image: &Path) -> Value {
    json!({
        "name": "Oracle agrégé", "projectType": "pack", "packUuid": "aaaaaaaa-2222-4333-8444-555566667777",
        "packVersion": 1, "packDescription": "",
        "rootAudio": text(root), "rootImage": text(image), "thumbnailImage": text(image),
        "nightModeAudio": null, "nightModeReturn": null, "nightModeHomeReturn": null,
        "globalOptions": global_options(setting),
        "rootEntries": [{"id": "zip-0", "type": "zip", "name": "Inclus", "zipPath": text(zip)}],
    })
}

const PATH_KEYS: [&str; 14] = [
    "path",
    "audio",
    "image",
    "rootImage",
    "rootAudio",
    "thumbnailImage",
    "zipPath",
    "nightModeAudio",
    "itemAudio",
    "itemImage",
    "afterPlaybackPromptAudio",
    "coverImage",
    "coverAudio",
    "okAudio",
];

fn has_audio_extension(value: &str) -> bool {
    crate::support::media_formats::is_audio_path(Path::new(value))
}

/// Un chemin du projet, retrouvé tel quel puis par réécriture de préfixe.
fn resolve(value: &str, remap: &[(String, String)]) -> Option<PathBuf> {
    let normal = value.replace("\\\\?\\", "").replace('\\', "/");
    if Path::new(&normal).exists() {
        return Some(PathBuf::from(normal));
    }
    let lower = normal.to_lowercase();
    for (from, to) in remap {
        let from = from.replace('\\', "/");
        if lower.starts_with(&from.to_lowercase()) {
            let rest = &normal[from.len()..];
            let candidate =
                format!("{}{}", to.trim_end_matches(['/', '\\']), rest).replace('\\', "/");
            if Path::new(&candidate).exists() {
                return Some(PathBuf::from(candidate));
            }
        }
    }
    None
}

struct Tally {
    found: usize,
    total: usize,
}

fn rewrite(value: &mut Value, remap: &[(String, String)], tally: &mut Tally) {
    match value {
        Value::Object(map) => {
            for (key, item) in map.iter_mut() {
                if PATH_KEYS.contains(&key.as_str()) {
                    if let Some(raw) = item.as_str().filter(|raw| !raw.is_empty()) {
                        let audio = has_audio_extension(raw);
                        let resolved = resolve(raw, remap);
                        if audio {
                            tally.total += 1;
                            tally.found += usize::from(resolved.is_some());
                        }
                        if let Some(path) = resolved {
                            *item = Value::String(text(&path));
                        }
                    }
                } else {
                    rewrite(item, remap, tally);
                }
            }
        }
        Value::Array(items) => items
            .iter_mut()
            .for_each(|item| rewrite(item, remap, tally)),
        _ => {}
    }
}

/// Un projet `.mbah` tel qu'il est enregistré, avec les chemins ramenés au corpus,
/// et le nombre de références audio retrouvées sur le nombre de références audio.
pub(crate) fn load_saved(
    file: &Path,
    remap: &[(String, String)],
) -> Result<(Value, usize, usize), String> {
    let raw = std::fs::read_to_string(file).map_err(|e| format!("{} : {e}", file.display()))?;
    let mut project: Value = serde_json::from_str(&raw).map_err(|e| e.to_string())?;
    let mut tally = Tally { found: 0, total: 0 };
    rewrite(&mut project, remap, &mut tally);
    Ok((project, tally.found, tally.total))
}

/// Un projet `.mbah` rendu au format que le moteur lit, avec les chemins
/// ramenés au corpus, et le nombre de références audio retrouvées. Seule la
/// préparation du fichier enregistré vers le JSON du générateur est reproduite ;
/// les réglages sont ceux de la séance.
pub(crate) fn from_mbah(
    file: &Path,
    remap: &[(String, String)],
    setting: Setting,
) -> Result<(Value, usize, usize), String> {
    let (mut project, found, total) = load_saved(file, remap)?;
    project["name"] = project["projectName"].clone();
    let metadata = project["packMetadata"].clone();
    // Un projet jamais exporté porte une identité vide : l'interface en attribue une
    // avant l'export, le harnais prend celle des témoins.
    project["packUuid"] = metadata["uuid"]
        .as_str()
        .map(str::trim)
        .filter(|uuid| !uuid.is_empty())
        .unwrap_or(PACK_UUID)
        .to_string()
        .into();
    project["packVersion"] = metadata["version"].as_i64().unwrap_or(1).into();
    project["packDescription"] = metadata["description"].as_str().unwrap_or("").into();
    project["globalOptions"]["silenceMode"] =
        serde_json::to_value(setting.mode).unwrap_or(Value::Null);
    project["globalOptions"]["harmonizeLoudness"] = setting.harmonize.into();
    Ok((project, found, total))
}

/// Façon dont un projet enregistré porte ses réglages audio.
#[derive(Clone, Copy)]
pub(crate) enum Stored {
    /// Mode Libre : `silenceMode` en minuscules, durées de silence en texte à virgule.
    Free,
    /// Mode Libre d'un ancien enregistrement : indicateur `addSilence`, sans mode.
    FreeHistoric,
    /// Mode Avancé : le graphe d'auteur et ses liaisons médias.
    Advanced,
}

/// Un projet enregistré (`.mbah`) dont l'unique son éprouvé est l'histoire du
/// premier écran (le son de remplissage ailleurs), avec des réglages stockés qui
/// ne sont pas ceux par défaut. En mode Avancé, `graph` porte la charge d'auteur et
/// ses liaisons médias.
pub(crate) fn saved_project(
    style: Stored,
    filler: &Path,
    sound: &Path,
    image: &Path,
    graph: Option<(String, Vec<Value>)>,
) -> Value {
    let metadata = json!({"uuid": PACK_UUID, "version": 1, "description": ""});
    if let (Stored::Advanced, Some((payload, bindings))) = (style, graph) {
        return json!({
            "schemaVersion": 4, "authoringMode": "advanced", "projectType": "advanced",
            "projectName": "Oracle", "packMetadata": metadata, "rootEntries": [],
            "globalOptions": {"silenceMode": "normalize", "harmonizeLoudness": true},
            "authoring": {"payload": payload, "mediaBindings": bindings},
        });
    }
    let mut project = role_project("pack", Setting::DEFAULT, filler, sound, "story", image);
    project["projectName"] = "Oracle".into();
    project["authoringMode"] = "free".into();
    project["schemaVersion"] = 4.into();
    project["packMetadata"] = metadata;
    for key in ["name", "packUuid", "packVersion", "packDescription"] {
        project.as_object_mut().map(|map| map.remove(key));
    }
    let options = project["globalOptions"].as_object_mut().expect("options");
    options.remove("silenceMode");
    options.remove("harmonizeLoudness");
    if matches!(style, Stored::FreeHistoric) {
        options.insert("addSilence".into(), true.into());
        options.insert("harmonizeLoudness".into(), false.into());
        options.insert("leadingSilenceSec".into(), 3.into());
        options.insert("trailingSilenceSec".into(), "0,2".into());
    } else {
        options.insert("silenceMode".into(), "add".into());
        options.insert("harmonizeLoudness".into(), true.into());
        options.insert("leadingSilenceSec".into(), "0,5".into());
        options.insert("trailingSilenceSec".into(), "1,25".into());
    }
    project
}

/// Le `story.json` du pack minimal : une racine qui mène à une histoire. L'histoire
/// n'a ni OK ni lecture automatique (rien à viser) et sort par Accueil ; la racine
/// n'a pas d'Accueil. Les identifiants sont de vrais UUID. Les règles de
/// navigation du moteur refusent tout autre arrangement (OK sans destination).
fn story_json(root_audio: &str, story_audio: &str) -> Value {
    json!({
        "format": "v1", "version": 1, "title": "Pack audio",
        "stageNodes": [
            {"uuid": "5d6e7f80-9a1b-4c2d-8e3f-4a5b6c7d8e9f", "name": "Racine", "squareOne": true,
             "image": "cover.png", "audio": root_audio,
             "controlSettings": {"wheel": true, "ok": true, "home": false, "pause": false, "autoplay": false},
             "okTransition": {"actionNode": "7a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d", "optionIndex": 0}},
            {"uuid": "9c8b7a60-5d4e-4f3a-9b2c-1d0e9f8a7b6c", "name": "Histoire", "audio": story_audio,
             "controlSettings": {"wheel": false, "ok": false, "home": true, "pause": true, "autoplay": false}}
        ],
        "actionNodes": [{"id": "7a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d", "options": ["9c8b7a60-5d4e-4f3a-9b2c-1d0e9f8a7b6c"]}]
    })
}

/// ZIP de pack minimal pour le vérificateur : une racine et une histoire, les
/// sons copiés tels quels (jamais traités).
pub(crate) fn story_pack(
    dir: &Path,
    root: &Path,
    sound: &Path,
    image: &Path,
) -> Result<PathBuf, String> {
    let extension = |path: &Path| {
        path.extension()
            .and_then(|e| e.to_str())
            .unwrap_or("bin")
            .to_ascii_lowercase()
    };
    let root_name = format!("root.{}", extension(root));
    let sound_name = format!("story.{}", extension(sound));
    let story = story_json(&root_name, &sound_name);
    let zip_path = dir.join("oracle-pack.zip");
    let file = std::fs::File::create(&zip_path).map_err(|e| e.to_string())?;
    let mut zip = zip::ZipWriter::new(file);
    let options = zip::write::SimpleFileOptions::default()
        .compression_method(zip::CompressionMethod::Deflated);
    let mut put = |name: &str, bytes: &[u8]| -> Result<(), String> {
        zip.start_file(name, options).map_err(|e| e.to_string())?;
        zip.write_all(bytes).map_err(|e| e.to_string())
    };
    put(
        "story.json",
        &serde_json::to_vec_pretty(&story).map_err(|e| e.to_string())?,
    )?;
    put(
        "assets/cover.png",
        &std::fs::read(image).map_err(|e| e.to_string())?,
    )?;
    put(
        &format!("assets/{root_name}"),
        &std::fs::read(root).map_err(|e| e.to_string())?,
    )?;
    put(
        &format!("assets/{sound_name}"),
        &std::fs::read(sound).map_err(|e| e.to_string())?,
    )?;
    zip.finish().map_err(|e| e.to_string())?;
    Ok(zip_path)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn remapped_paths_resolve_only_when_the_file_exists() {
        let dir = std::env::temp_dir().join(format!("ss_oracle_remap_{}", std::process::id()));
        std::fs::create_dir_all(dir.join("sub")).unwrap();
        std::fs::write(dir.join("sub").join("a.mp3"), b"x").unwrap();
        let remap = vec![(
            "C:\\Gone\\root".to_string(),
            dir.to_string_lossy().to_string(),
        )];
        assert!(resolve("C:\\Gone\\root\\sub\\a.mp3", &remap).is_some());
        assert!(resolve("C:\\Gone\\root\\sub\\missing.mp3", &remap).is_none());
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn menus_project_carries_the_setting_and_one_entry_per_sound() {
        let setting = Setting {
            mode: crate::domain::project::SilenceMode::Add,
            harmonize: false,
        };
        let sound = Path::new("a.mp3");
        let project = menus_project(
            "simple",
            setting,
            sound,
            &[sound, sound],
            Path::new("i.png"),
        );
        assert_eq!(project["globalOptions"]["silenceMode"], "add");
        assert_eq!(project["globalOptions"]["harmonizeLoudness"], false);
        assert_eq!(project["rootEntries"].as_array().unwrap().len(), 2);
    }

    #[test]
    fn the_minimal_pack_respects_the_navigation_rules() {
        let story = story_json("root.mp3", "story.mp3");
        let document: crate::native_pack::StoryDocument =
            serde_json::from_value(story).expect("le pack minimal est un document valide");
        let violations: Vec<&str> = crate::native_pack::port_violations(&document)
            .into_iter()
            .map(|violation| violation.code())
            .collect();
        assert!(violations.is_empty(), "{violations:?}");
    }
}
