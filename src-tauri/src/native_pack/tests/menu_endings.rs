//! Fins réalisables depuis la fiche d'une histoire de l'éditeur par menus
//! (« Pendant l'histoire », « Après la lecture »), passées par le vrai
//! générateur : seules celles qu'il refuse méritent une ligne « À corriger »
//! (`projectValidation.js`), les autres sont normalisées en fins jouables.

use serde_json::{json, Value};

use super::*;

/// Le projet tel que l'interface l'enregistre, canonisé puis construit.
fn build(project: Value) -> Result<StoryDocument, String> {
    let project: Project = serde_json::from_value(project).expect("projet lisible");
    let canonical = canonicalize_project(&project);
    let assets = collect_asset_requests(&canonical, 1.0, 1.0)
        .into_iter()
        .enumerate()
        .map(|(index, request)| {
            let extension = match request.source_kind {
                AssetSourceKind::Image => "bmp",
                _ => "mp3",
            };
            prepared_asset(&request.role, &format!("f{index}.{extension}"))
        })
        .collect();
    build_story_document(&report_for(canonical, assets, vec![]))
}

fn refused_without_exit(project: Value) {
    let error = build(project).expect_err("une fin sans sortie est refusée");
    assert!(
        crate::support::user_message::contains_code(&error, "VALIDATION_STAGE_EXIT_UNUSABLE"),
        "{error}"
    );
}

fn pack(root_entries: Value) -> Value {
    json!({
        "name": "Essai", "projectType": "pack", "rootAudio": "r.mp3", "rootImage": "r.png",
        "rootEntries": root_entries,
        "globalOptions": {"autoNext": false, "nightMode": false}
    })
}

fn story(id: &str) -> Value {
    json!({"type": "story", "id": id, "name": id, "audio": "s.mp3",
           "itemAudio": "i.mp3", "itemImage": "i.png"})
}

/// Le bouton Accueil coupé dans « Pendant l'histoire » (`DuringPlaySection`).
fn without_home(mut story: Value) -> Value {
    let controls = story["controlSettings"]
        .as_object()
        .cloned()
        .unwrap_or_default();
    story["controlSettings"] = Value::Object(controls);
    story["controlSettings"]["home"] = json!(false);
    story["returnOnHome"] = Value::Null;
    story["returnOnHomeNone"] = json!(true);
    story
}

/// « Rester sur l'écran » (`false`) ou « Enchaîner » (`true`), comme
/// `updateAutoContinuation` de « Après la lecture ».
fn end_mode(mut story: Value, chain: bool) -> Value {
    let controls = story["controlSettings"]
        .as_object()
        .cloned()
        .unwrap_or_default();
    story["controlSettings"] = Value::Object(controls);
    story["controlSettings"]["autoplay"] = json!(chain);
    story["controlSettings"]["ok"] = json!(!chain);
    story
}

fn folder(id: &str, children: Value) -> Value {
    json!({"type": "menu", "id": id, "name": id, "audio": "m.mp3", "image": "m.png",
           "children": children})
}

fn landing<'a>(document: &'a StoryDocument, transition: Option<&Transition>) -> Option<&'a str> {
    let transition = transition?;
    let action = document
        .action_nodes
        .iter()
        .find(|a| a.id == transition.action_node)?;
    let id = action.option_target(transition.selection.fixed_index()?)?;
    document
        .stage_nodes
        .iter()
        .find(|s| s.uuid == id)
        .map(StageNode::label)
}

fn folder_destination(destination: &str) {
    let mut menu = folder("m", json!([story("a"), story("b"), story("c")]));
    menu["returnAfterPlay"] = json!(destination);
    let document = build(pack(json!([menu, story("z")]))).expect("pack généré");
    for (id, next) in [("a", "Titre - b"), ("b", "Titre - c"), ("c", "m")] {
        let play = document
            .stage_nodes
            .iter()
            .find(|s| s.label() == format!("Histoire - {id}"))
            .unwrap();
        assert!(
            play.control_settings.autoplay(),
            "{destination}/{id}: lecture auto requise"
        );
        // Comme une destination propre à l'histoire : autoplay déclenche la
        // transition OK sans modifier le bouton OK configuré.
        assert!(!play.control_settings.ok());
        assert_eq!(
            landing(&document, play.ok_transition.value()),
            Some(if destination == "root" { "m" } else { next })
        );
        assert_eq!(
            landing(&document, play.home_transition.value()),
            Some("m"),
            "Accueil garde le retour par défaut sur le dossier"
        );
    }
    assert!(crate::native_pack::port_rules::port_violations(&document).is_empty());
}

#[test]
fn folder_destination_next_story_advances_default_stories() {
    folder_destination("next_story");
}

#[test]
fn folder_destination_root_advances_default_stories() {
    folder_destination("root");
}

#[test]
fn folder_destination_preserves_explicit_story_settings() {
    let mut stay = end_mode(story("a"), false);
    stay["returnOnHome"] = json!("story:c");
    let auto = end_mode(story("b"), true);
    let mut own = story("c");
    own["returnAfterPlay"] = json!("story:a");
    let mut menu = folder("m", json!([stay, auto, own]));
    menu["returnAfterPlay"] = json!("next_story");
    let document = build(pack(json!([menu, story("z")]))).expect("pack généré");
    for (id, autoplay, ok_target, home_target) in [
        ("a", false, "Titre - b", "Titre - c"),
        ("b", true, "Titre - c", "Titre - c"),
        ("c", true, "Titre - a", "m"),
    ] {
        let play = document
            .stage_nodes
            .iter()
            .find(|s| s.label() == format!("Histoire - {id}"))
            .unwrap();
        assert_eq!(play.control_settings.autoplay(), autoplay);
        assert_eq!(play.control_settings.ok(), id == "a");
        assert_eq!(
            landing(&document, play.ok_transition.value()),
            Some(ok_target)
        );
        assert_eq!(
            landing(&document, play.home_transition.value()),
            Some(home_target)
        );
    }
}

#[test]
fn a_root_story_without_home_and_without_end_mode_is_refused() {
    // Réglages de fin par défaut (ni OK ni lecture automatique) : sans Accueil,
    // l'écran de lecture n'a plus aucune sortie.
    refused_without_exit(pack(json!([without_home(story("a"))])));
    refused_without_exit(pack(json!([without_home(story("a")), story("b")])));
    // Contre-épreuves : Accueil actif, ou un mode de fin choisi.
    assert!(build(pack(json!([story("a"), story("b")]))).is_ok());
    for chain in [false, true] {
        let ending = end_mode(without_home(story("a")), chain);
        assert!(build(pack(json!([ending, story("b")]))).is_ok());
    }
}

#[test]
fn a_folder_story_without_home_uses_its_folder_return() {
    // Sans destination de dossier, le générateur force la lecture automatique.
    assert!(build(pack(json!([folder(
        "m",
        json!([without_home(story("a")), story("b")])
    )])))
    .is_ok());
    // Une destination de dossier donne aussi une sortie automatique sans Accueil.
    let mut with_return = folder("m", json!([without_home(story("a")), story("b")]));
    with_return["returnAfterPlay"] = json!("root");
    assert!(build(pack(json!([with_return.clone(), story("c")]))).is_ok());
    with_return["children"][0] = end_mode(with_return["children"][0].clone(), false);
    assert!(build(pack(json!([with_return, story("c")]))).is_ok());
}

/// Même fixture que `scripts/generatedNavigation.test.mjs` : les deux côtés rendent le même
/// verdict (refus de génération) et les mêmes réglages sur l'écran de lecture de « a ».
#[test]
fn shared_fixture_gives_the_same_verdict_as_the_js_mirror() {
    let fixtures: Value = serde_json::from_str(include_str!(
        "../../../../scripts/fixtures/menu-endings.json"
    ))
    .expect("fixture lisible");
    for case in fixtures["cases"].as_array().expect("cas") {
        let name = case["name"].as_str().unwrap();
        let result = build(case["project"].clone());
        if case["refused"].as_bool().unwrap() {
            let error = result
                .err()
                .unwrap_or_else(|| panic!("{name} : refus attendu"));
            assert!(
                crate::support::user_message::contains_code(
                    &error,
                    "VALIDATION_STAGE_EXIT_UNUSABLE"
                ),
                "{name} : {error}"
            );
            continue;
        }
        let document = result.unwrap_or_else(|error| panic!("{name} : {error}"));
        let play = document
            .stage_nodes
            .iter()
            .find(|s| s.label() == "Histoire - a")
            .unwrap_or_else(|| panic!("{name} : écran de lecture introuvable"));
        if let Some(menu) = case.get("menu") {
            let id = menu["id"].as_str().unwrap();
            let stage = document
                .stage_nodes
                .iter()
                .find(|s| s.label() == id)
                .unwrap_or_else(|| panic!("{name} : écran du menu introuvable"));
            assert_eq!(
                stage.control_settings.wheel(),
                menu["wheel"].as_bool().unwrap(),
                "{name} : menu wheel"
            );
            assert_eq!(
                stage.control_settings.autoplay(),
                menu["autoplay"].as_bool().unwrap(),
                "{name} : menu autoplay"
            );
        }
        let expected = &case["play"];
        assert_eq!(
            play.control_settings.ok(),
            expected["ok"].as_bool().unwrap(),
            "{name} : ok"
        );
        assert_eq!(
            play.control_settings.autoplay(),
            expected["autoplay"].as_bool().unwrap(),
            "{name} : autoplay"
        );
        assert_eq!(
            play.control_settings.home(),
            expected["home"].as_bool().unwrap(),
            "{name} : home"
        );
    }
}

#[test]
fn a_blank_return_on_home_does_not_force_a_menu_into_a_choice() {
    for blank in ["", "  "] {
        let mut menu = folder("m", json!([story("a")]));
        menu["returnOnHome"] = json!(blank);
        let document = build(pack(json!([menu]))).expect("pack généré");
        let stage = document
            .stage_nodes
            .iter()
            .find(|s| s.label() == "m")
            .expect("écran du menu");
        assert!(!stage.control_settings.wheel(), "{blank:?} : pas de roue");
        assert!(
            stage.control_settings.autoplay(),
            "{blank:?} : passage linéaire"
        );
    }
}

#[test]
fn blank_navigation_and_prompt_fields_count_as_absent() {
    // Un fichier ancien ou édité à la main peut porter des chaînes vides : elles se lisent
    // comme `null`, ainsi que le font la validation et les miroirs JS.
    for blank in ["", "  "] {
        let mut own = without_home(story("a"));
        own["returnAfterPlay"] = json!(blank);
        let document = build(pack(json!([folder("m", json!([own, story("b")]))])))
            .unwrap_or_else(|error| panic!("{blank:?} : {error}"));
        let play = document
            .stage_nodes
            .iter()
            .find(|s| s.label() == "Histoire - a")
            .unwrap();
        assert!(play.control_settings.autoplay(), "{blank:?}");
    }
    let plain = build(pack(json!([story("a")]))).expect("pack de référence");
    let mut blank_prompt = story("a");
    blank_prompt["afterPlaybackPromptAudio"] = json!(" ");
    blank_prompt["returnOnHome"] = json!("");
    let document = build(pack(json!([blank_prompt]))).expect("invite blanche ignorée");
    assert_eq!(document.stage_nodes.len(), plain.stage_nodes.len());
}

#[test]
fn end_steps_and_selection_screens_with_every_button_off_are_normalized() {
    let off =
        json!({"autoplay": false, "ok": false, "home": false, "pause": false, "wheel": false});
    let mut prompt = story("a");
    prompt["afterPlaybackPromptAudio"] = json!("p.mp3");
    prompt["afterPlaybackPromptControlSettings"] = off.clone();
    let mut sequence = story("a");
    sequence["afterPlaybackSequence"] = json!([
        {"name": "E1", "audio": "e.mp3", "controlSettings": off.clone()},
        {"name": "E2", "audio": "e.mp3", "controlSettings": off.clone()}
    ]);
    sequence["afterPlaybackHomeStep"] =
        json!({"name": "H", "audio": "h.mp3", "controlSettings": off.clone()});
    let mut selection = story("a");
    selection["titleControlSettings"] = off;
    // Une étape de fin active force la lecture automatique de l'écran de lecture :
    // elle part seule, même sans OK ni Accueil.
    for entry in [prompt.clone(), sequence.clone()] {
        assert!(build(pack(json!([without_home(entry), story("b")]))).is_ok());
    }
    for entry in [prompt, sequence, selection] {
        assert!(build(pack(json!([entry.clone(), story("b")]))).is_ok());
        assert!(build(pack(json!([entry.clone()]))).is_ok());
        assert!(build(pack(json!([folder("m", json!([entry, story("b")]))]))).is_ok());
    }
}
