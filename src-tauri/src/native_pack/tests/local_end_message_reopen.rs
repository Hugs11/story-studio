//! Réouverture d'une histoire importée (`nativeStageId`) à laquelle l'auteur a ajouté une fin
//! personnelle (audio de fin ou scénario de fin) et réglée sur « Rester » : le pack généré par
//! la chaîne des menus se rouvre comme l'app le fait (recette, sinon import classique), dans
//! l'éditeur par menus, avec sa fin, et sa regénération lit de la même façon.

use std::path::{Path, PathBuf};

use serde_json::{json, Value};

use super::recipe::{pair, reopening_wav, zip_bytes, TestDir};
use super::*;
use crate::services::pack_reader::{
    classify_pack_editability, import_pack_as_free_project, unpack_zip_to_entries,
};

/// Ce que l'app voit en rouvrant une archive.
struct Reopened {
    /// Éditeur d'ouverture : `menus` si l'éditeur par menus l'ouvre, sinon `graphe`.
    open: &'static str,
    recipe: bool,
    project: Project,
}

/// Comme l'app : l'éditeur d'ouverture est décidé par `classify_pack_editability` ; l'éditeur
/// par menus déballe l'archive (recette `storystudio-recipe.json`, sinon import classique).
fn reopen_like_the_app(zip: &Path, dir: &Path) -> Reopened {
    let zip = zip.to_str().expect("chemin UTF-8");
    let verdict = classify_pack_editability(zip).expect("analyse d'éditabilité");
    let open = if verdict.authoring_editable {
        "menus"
    } else {
        "graphe"
    };
    let recipe = verdict.authoring_editable
        && unpack_zip_to_entries(zip, &dir.join("entries").to_string_lossy())
            .expect("déballage par menus")["recipeReopened"]
            == true;
    let mut project = import_pack_as_free_project(zip, &dir.join("project").to_string_lossy())
        .expect("projet par menus");
    // Comme l'app (`schema.js`) : une identité neuve si le pack n'en porte pas.
    if project.pack_uuid.trim().is_empty() {
        project.pack_uuid = uuid::Uuid::new_v4().to_string();
    }
    Reopened {
        open,
        recipe,
        project,
    }
}

fn generate(project: &Project, out: &Path) -> PathBuf {
    let generated =
        generate_native_pack_v1_with_cancel(project, &out.to_string_lossy(), &|_| {}, &|| false)
            .expect("génération par menus");
    PathBuf::from(generated.zip_path)
}

/// `story.json` où chaque média devient sa seule présence (les noms dépendent du réencodage) :
/// reste la structure, les contrôles, les transitions et quels Écrans portent un son ou une
/// image, ce que la Lunii lit.
fn playback(zip: &Path) -> Value {
    let mut story: Value = serde_json::from_slice(&zip_bytes(zip, "story.json")).unwrap();
    for stage in story["stageNodes"].as_array_mut().unwrap() {
        stage["audio"] = json!(stage["audio"].is_string());
        stage["image"] = json!(stage["image"].is_string());
    }
    story
}

fn play_stage_controls(zip: &Path, label: &str) -> Value {
    let story: Value = serde_json::from_slice(&zip_bytes(zip, "story.json")).unwrap();
    story["stageNodes"]
        .as_array()
        .unwrap()
        .iter()
        .find(|stage| stage["name"] == label)
        .unwrap_or_else(|| panic!("écran {label} absent"))["controlSettings"]
        .clone()
}

/// Type de fin personnelle d'une histoire rouverte et son média, présent sur le disque.
fn local_end(entry: &ProjectEntry) -> Option<(&'static str, bool)> {
    let exists = |path: Option<&str>| {
        path.is_some_and(|path| std::fs::metadata(path).is_ok_and(|meta| meta.len() > 0))
    };
    let prompt = entry
        .after_playback_prompt_audio
        .as_deref()
        .filter(|audio| !audio.trim().is_empty());
    match (prompt, entry.after_playback_sequence.as_slice()) {
        (Some(audio), []) => Some(("invite", exists(Some(audio)))),
        (None, [step]) => Some(("séquence", exists(step.audio.as_deref()))),
        (None, []) => None,
        _ => Some(("autre", false)),
    }
}

fn first_story<'a>(entries: &'a [ProjectEntry], name: &str) -> Option<&'a ProjectEntry> {
    entries.iter().find_map(|entry| {
        if entry.entry_type == "story" && entry.name == name {
            Some(entry)
        } else {
            first_story(&entry.children, name)
        }
    })
}

fn marked_project(dir: &Path, sequence: bool) -> Project {
    let sound = |name: &str, frequency: f64| {
        let path = dir.join(name);
        std::fs::write(&path, reopening_wav(frequency)).unwrap();
        path
    };
    let image = dir.join("image.png");
    write_test_png(&image);
    let end = sound("fin.wav", 660.0);
    let mut a = json!({
        "id": "a", "type": "story", "name": "a", "nativeStageId": "native-a",
        "audio": sound("a.wav", 440.0), "itemAudio": sound("a-t.wav", 330.0), "itemImage": image,
        "controlSettings": {"autoplay": false, "wheel": false, "pause": true, "ok": true, "home": true},
    });
    if sequence {
        a["afterPlaybackSequence"] = json!([{
            "id": "a-e1", "name": "a-e1", "audio": end,
            "controlSettings": {"autoplay": true, "ok": true, "home": true, "pause": false, "wheel": false},
        }]);
    } else {
        a["afterPlaybackPromptAudio"] = json!(end);
    }
    serde_json::from_value(json!({
        "name": "Fin personnelle importée", "projectType": "pack",
        "packUuid": "11111111-2222-4333-8444-555566667777",
        "rootAudio": sound("root.wav", 220.0), "rootImage": image,
        "globalOptions": {"autoNext": false, "nightMode": false,
            "silenceMode": "off", "harmonizeLoudness": false},
        "rootEntries": [a, {
            "id": "b", "type": "story", "name": "b",
            "audio": sound("b.wav", 550.0), "itemAudio": sound("b-t.wav", 770.0), "itemImage": image,
        }],
    }))
    .unwrap()
}

/// Projet par menus, histoire marquée avec fin personnelle, réglée sur « Rester » : la fin
/// part seule, le pack se rouvre par menus avec sa fin, et se regénère à l'identique.
#[test]
fn histoire_importee_avec_fin_personnelle_se_rouvre_par_menus_a_l_identique() {
    for sequence in [false, true] {
        let dir = TestDir::new();
        let original = generate(
            &marked_project(dir.path(), sequence),
            &dir.path().join("out"),
        );
        assert_eq!(
            play_stage_controls(&original, "Histoire - a")["autoplay"],
            true,
            "fin personnelle (séquence={sequence}) : le message part seul"
        );
        let reopened = reopen_like_the_app(&original, &dir.path().join("open"));
        assert_eq!(reopened.open, "menus", "séquence={sequence}");
        assert!(
            reopened.recipe,
            "séquence={sequence} : rouvert par la recette"
        );
        let story = first_story(&reopened.project.root_entries, "a").expect("histoire a");
        let expected = if sequence { "séquence" } else { "invite" };
        assert_eq!(
            local_end(story),
            Some((expected, true)),
            "fin rouverte du même type, avec son média"
        );
        let again = generate(&reopened.project, &dir.path().join("again"));
        pair(&playback(&original), &playback(&again))
            .unwrap_or_else(|error| panic!("séquence={sequence} : lecture regénérée : {error}"));
    }
}

/// Première histoire marquée avec un écran de titre : un écran combiné (histoire importée sans
/// titre, voir `should_emit_combined_story_stage`) n'a pas d'écran « Histoire - … » distinct et
/// est exclu.
fn first_marked_story(entries: &mut [ProjectEntry]) -> Option<&mut ProjectEntry> {
    for entry in entries {
        let marked = entry
            .native_stage_id
            .as_deref()
            .is_some_and(|id| !id.trim().is_empty());
        let has_title = entry.item_audio.is_some() || entry.item_image.is_some();
        if entry.entry_type == "story" && marked && has_title {
            return Some(entry);
        }
        if let Some(found) = first_marked_story(&mut entry.children) {
            return Some(found);
        }
    }
    None
}

/// Même parcours sur un pack réel, importé par menus : audio de fin ajouté à la première
/// histoire marquée (hors écran combiné), réglée sur « Rester ». Deux variantes : le pack tel
/// qu'importé, puis sans aucun autre motif de lecture automatique (mode nuit, Auto-next,
/// destination après lecture), qui masquerait l'écart. Le chemin du
/// pack vient de l'environnement.
///
/// ```bash
/// SS_MARKED_END_PACK=/chemin/pack.zip RUST_MIN_STACK=536870912 \
/// cargo test --lib real_pack_marked_story_with_end_audio -- --ignored --nocapture
/// ```
#[test]
#[ignore = "pack réel local : SS_MARKED_END_PACK requis"]
fn real_pack_marked_story_with_end_audio_reopens_in_menus() {
    let zip = PathBuf::from(std::env::var("SS_MARKED_END_PACK").expect("SS_MARKED_END_PACK"));
    let dir = TestDir::new();
    let end = dir.path().join("fin.wav");
    std::fs::write(&end, reopening_wav(660.0)).unwrap();
    let mut failures = Vec::new();
    for keep_night_mode in [true, false] {
        let work = dir.path().join(format!("nuit-{keep_night_mode}"));
        let mut project = import_pack_as_free_project(
            zip.to_str().unwrap(),
            &work.join("import").to_string_lossy(),
        )
        .expect("import par menus");
        if project.pack_uuid.trim().is_empty() {
            project.pack_uuid = uuid::Uuid::new_v4().to_string();
        }
        if !keep_night_mode {
            project.night_mode_audio = None;
            project.global_options.night_mode = false;
            project.global_options.auto_next = false;
        }
        let story = first_marked_story(&mut project.root_entries).expect("histoire marquée");
        if !keep_night_mode {
            story.return_after_play = None;
        }
        // Nom unique : retrouver ses Écrans dans le pack et l'histoire après réouverture.
        let name = "fin-personnelle-essai".to_string();
        story.name = name.clone();
        story.after_playback_prompt_audio = Some(end.to_string_lossy().into());
        let controls = story.control_settings.get_or_insert_with(Default::default);
        controls.ok = Some(true);
        controls.autoplay = Some(false);

        let original = generate(&project, &work.join("out"));
        let play = play_stage_controls(&original, &format!("Histoire - {name}"));
        let reopened = reopen_like_the_app(&original, &work.join("open"));
        let end_present = first_story(&reopened.project.root_entries, &name).and_then(local_end);
        let again = generate(&reopened.project, &work.join("again"));
        let same = pair(&playback(&original), &playback(&again));
        println!(
            "nuit={} lecture={play} ouverture={} recette={} fin={end_present:?} regénération={same:?}",
            project.night_mode_audio.is_some(),
            reopened.open,
            reopened.recipe,
        );
        if play["autoplay"] != true
            || play["ok"] != true
            || reopened.open != "menus"
            || !reopened.recipe
            || end_present != Some(("invite", true))
            || same.is_err()
        {
            failures.push(format!("nuit gardée={keep_night_mode}"));
        }
    }
    assert!(failures.is_empty(), "{failures:?}");
}
