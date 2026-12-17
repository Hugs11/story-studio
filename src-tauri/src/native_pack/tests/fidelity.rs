use super::*;

/// Import réel d'un message partagé partiel : les histoires directes ne le
/// jouaient pas. Le juge doit empêcher leur régénération infidèle par menus.
#[test]
fn c3_import_message_partiel_avec_histoires_directes_reste_graphe() {
    use crate::services::pack_reader::{
        classify_pack_editability, unpack_zip_to_entries, unpack_zip_to_entries_unchecked,
    };
    use crate::support::user_message::{codes, MessageTransportAssertions};
    use serde_json::json;

    let base = std::env::temp_dir().join(format!("c3_import_partiel_{}", now_millis()));
    let transition = |action, index| json!({"actionNode": action, "optionIndex": index});
    let stage = |id: &str, wheel, autoplay, ok_action, home_action, home_index| {
        json!({
            "uuid": id, "name": id, "type": "stage", "squareOne": id == "cover",
            "audio": format!("{id}.mp3"),
            "image": if matches!(id, "cover" | "ta" | "tb" | "mq") { Some("cover.png") } else { None },
            "controlSettings": {
                "wheel": wheel, "ok": true, "home": id != "cover",
                "pause": false, "autoplay": autoplay,
            },
            "okTransition": transition(ok_action, 0),
            "homeTransition": if matches!(id, "cover" | "ta" | "tb" | "mq") { serde_json::Value::Null }
                else { transition(home_action, home_index) },
        })
    };
    let source = json!({
        "title": "C3 message partiel", "version": 1, "description": "", "format": "v1",
        "nightModeAvailable": false,
        "stageNodes": [
            stage("cover", true, false, "choices", "choices", 0),
            stage("ta", true, false, "play-a", "choices", 0),
            stage("tb", true, false, "play-b", "choices", 1),
            stage("reading-a", false, true, "end", "choices", 0),
            stage("reading-b", false, true, "end", "choices", 1),
            stage("nightStage", false, true, "choices", "choices", 0),
            stage("mq", true, false, "sub-choices", "choices", 2),
            stage("d1", true, true, "back-sub", "choices", 2),
            stage("d2", true, true, "back-sub", "choices", 2),
        ],
        "actionNodes": [
            {"id": "choices", "options": ["ta", "tb", "mq"]},
            {"id": "play-a", "options": ["reading-a"]},
            {"id": "play-b", "options": ["reading-b"]},
            {"id": "end", "options": ["nightStage"]},
            {"id": "sub-choices", "options": ["d1", "d2"]},
            {"id": "back-sub", "options": ["mq"]},
        ],
    });
    let original: StoryDocument = serde_json::from_value(source.clone()).expect("source");
    validate_document_for_studio_compat(&original).expect("ports source valides");
    let zip = write_synthetic_pack(
        &base,
        &source,
        &[
            "cover.mp3",
            "cover.png",
            "ta.mp3",
            "tb.mp3",
            "reading-a.mp3",
            "reading-b.mp3",
            "nightStage.mp3",
            "mq.mp3",
            "d1.mp3",
            "d2.mp3",
        ],
    );
    let imported =
        unpack_zip_to_entries_unchecked(&zip, base.join("imported").to_str().expect("chemin"))
            .expect("import réel");
    assert_eq!(imported["usesGraphProjection"], true);
    assert!(imported["nightModeAudio"]
        .as_str()
        .expect("message importé")
        .ends_with("nightStage.mp3"));
    let project = fidelity_project(&imported, "C3 message partiel");
    let directs = project
        .root_entries
        .iter()
        .chain(&project.shared_entries)
        .flat_map(|entry| std::iter::once(entry).chain(entry.children.iter()))
        .filter(|entry| matches!(entry.native_stage_id.as_deref(), Some("d1" | "d2")))
        .collect::<Vec<_>>();
    assert_eq!(directs.len(), 2);
    for direct in directs {
        assert_eq!(direct.entry_type, "story");
        assert!(direct.item_audio.is_none() && direct.item_image.is_none());
        assert_eq!(direct.return_after_play.as_deref(), Some("menu:mq"));
    }

    let verdict = classify_pack_editability(&zip).expect("juge d'import");
    assert!(!verdict.authoring_editable, "{verdict:?}");
    assert!(verdict.read_only_inspectable && verdict.uses_graph_projection);
    assert!(!verdict.round_trip_faithful, "{verdict:?}");
    assert!(
        verdict
            .reason
            .contains_any_code(&[codes::VALIDATION_AUTHORING_SHARED_UNSUPPORTED]),
        "{verdict:?}"
    );
    let error = unpack_zip_to_entries(&zip, base.join("menus").to_str().expect("chemin"))
        .expect_err("le chemin public doit refuser l'éditeur par menus");
    assert!(error.contains_any_code(&[codes::IMPORT_AUTHORING_EDITING_REFUSED]));
    std::fs::remove_dir_all(base).expect("nettoyage");
}

/// Oracle écrit à la main, indépendant du builder : les titres passent par le
/// message global, les histoires directes retournent au sous-menu sans le jouer.
#[test]
fn c3_message_partiel_projetable_en_arbre_reste_non_fidele() {
    use serde_json::json;

    for pause in [false, true] {
        let controls = |wheel, autoplay, ok, home| json!({"wheel": wheel, "autoplay": autoplay, "ok": ok, "home": home, "pause": false});
        let transition = |action, index| json!({"actionNode": action, "optionIndex": index});
        let stage = |id: &str, image, controls, ok, home| {
            json!({
                "uuid": id, "name": id, "type": "stage", "squareOne": id == "cover",
                "audio": format!("{id}.mp3"), "image": image,
                "controlSettings": controls, "okTransition": ok, "homeTransition": home,
            })
        };
        let play_controls =
            json!({"wheel": false, "autoplay": true, "ok": false, "home": true, "pause": pause});
        let source = json!({
            "title": "C3 arbre mixte", "version": 1, "description": "", "format": "v1",
            "nightModeAvailable": false,
            "stageNodes": [
                stage("cover", Some("cover.png"), controls(true, false, true, false), transition("choices", 0), json!(null)),
                stage("ta", Some("ta.png"), controls(true, false, true, true), transition("play-a", 0), transition("choices", 0)),
                stage("tb", Some("tb.png"), controls(true, false, true, true), transition("play-b", 0), transition("choices", 0)),
                stage("reading-a", None, play_controls.clone(), transition("end", 0), transition("choices", 0)),
                stage("reading-b", None, play_controls.clone(), transition("end", 0), transition("choices", 0)),
                stage("nightStage", None, controls(false, true, true, true), transition("sub-choices", 0), json!(null)),
                stage("mq", Some("mq.png"), controls(true, false, true, true), transition("sub-choices", 0), json!(null)),
                stage("d1", None, play_controls.clone(), transition("sub-choices", 0), transition("sub-choices", 0)),
                stage("d2", None, play_controls.clone(), transition("sub-choices", 0), transition("sub-choices", 0)),
            ],
            "actionNodes": [
                {"id": "choices", "options": ["mq"]},
                {"id": "play-a", "options": ["reading-a"]},
                {"id": "play-b", "options": ["reading-b"]},
                {"id": "end", "options": ["nightStage"]},
                {"id": "sub-choices", "options": ["ta", "tb", "d1", "d2"]},
            ],
        });
        let original: StoryDocument = serde_json::from_value(source.clone()).expect("oracle");
        validate_document_for_studio_compat(&original).expect("oracle valide");
        let titled = |id: &str, title: &str| {
            json!({
                "id": id, "type": "story", "name": id, "audio": format!("{id}.mp3"),
                "itemAudio": format!("{title}.mp3"), "itemImage": format!("{title}.png"),
                "controlSettings": play_controls,
            })
        };
        let direct = |id: &str| {
            json!({
                "id": id, "type": "story", "name": id, "audio": format!("{id}.mp3"),
                "nativeStageId": id, "controlSettings": play_controls,
                "returnAfterPlay": "story:reading-a", "returnOnHome": "story:reading-a",
            })
        };
        let mut project = fidelity_project(
            &json!({
                "rootAudio": "cover.mp3", "rootImage": "cover.png",
                "entries": [{
                    "id": "mq", "type": "menu", "name": "mq", "audio": "mq.mp3", "image": "mq.png",
                    "children": [titled("reading-a", "ta"), titled("reading-b", "tb"), direct("d1"), direct("d2")],
                }],
                "nativeGraph": {"preserveForRoundTrip": true, "document": source},
            }),
            "C3 arbre mixte",
        );
        project.night_mode_audio = Some("nightStage.mp3".to_string());
        // Retour sur le premier choix du sous-menu (la même liste de quatre
        // options pour les histoires directes et le message de fin).
        project.night_mode_return = Some("story:reading-a".to_string());
        let canonical = canonicalize_project(&project);
        let verdict =
            crate::native_pack::fidelity_judge::canonical_roundtrip_is_faithful(&canonical)
                .expect("juge de fidélité");
        assert_eq!(
            verdict.generated_stage_count,
            original.stage_nodes.len(),
            "{verdict:?}"
        );
        assert_eq!(verdict.oracle_stage_count, original.stage_nodes.len());
        assert_eq!(verdict.invalid_transition_count, 0, "{verdict:?}");
        assert_eq!(verdict.asset_presence_gap_count, 0, "{verdict:?}");
        assert!(!verdict.faithful, "{verdict:?}");
        assert_eq!(verdict.gaps.len(), 7, "{verdict:?}");
        assert!(
            verdict
                .topology_gap_kinds
                .iter()
                .any(|gap| !gap.is_end_home_or_night()),
            "{verdict:?}"
        );
    }
}

/// Un message global peut venir de l'import lui-même, même sans mode nuit.
/// Source indépendante du builder : deux histoires avec titre partagent un message
/// puis reviennent à la première histoire. Aucun réglage n'est retouché après l'import.
#[test]
fn c3_import_avec_message_global_sans_mode_nuit_reste_fidele() {
    use serde_json::json;
    for night_mode in [false, true] {
        let base = std::env::temp_dir().join(format!("c3_import_{}_{}", night_mode, now_millis()));
        let controls = |wheel, autoplay| {
            json!({
            "wheel": wheel, "ok": true, "home": autoplay, "pause": false, "autoplay": autoplay,
            })
        };
        let stage = |id, audio, wheel, autoplay, action| {
            json!({
                "uuid": id, "name": id, "type": "stage", "squareOne": id == "cover",
                "audio": audio, "image": if id == "cover" { Some("cover.png") } else { None },
                "controlSettings": if id == "a" || id == "b" {
                    json!({"wheel": true, "ok": true, "home": true, "pause": false, "autoplay": false})
                } else { controls(wheel, autoplay) },
                "homeTransition": null, "okTransition": {"actionNode": action, "optionIndex": 0},
            })
        };
        let source = json!({
            "title": "C3 import", "version": 1, "description": "", "format": "v1",
            "nightModeAvailable": night_mode,
            "stageNodes": [
                stage("cover", "root.mp3", true, false, "choices"),
                stage("a", "a-title.mp3", true, false, "play-a"),
                stage("b", "b-title.mp3", true, false, "play-b"),
                stage("reading-a", "a.mp3", false, true, "end"),
                stage("reading-b", "b.mp3", false, true, "end"),
                stage("nightStage", "fin.mp3", false, true, "end-return"),
            ],
            "actionNodes": [
                {"id": "choices", "options": ["a", "b"]},
                {"id": "end", "options": ["nightStage"]},
                {"id": "play-a", "options": ["reading-a"]},
                {"id": "play-b", "options": ["reading-b"]},
                {"id": "end-return", "options": ["a"]},
            ],
        });
        let zip = write_synthetic_pack(
            &base,
            &source,
            &[
                "root.mp3",
                "cover.png",
                "a-title.mp3",
                "b-title.mp3",
                "a.mp3",
                "b.mp3",
                "fin.mp3",
            ],
        );
        let imported = crate::services::pack_reader::unpack_zip_to_entries_unchecked(
            &zip,
            base.join("imported").to_str().expect("chemin"),
        )
        .expect("import");
        assert!(imported["nightModeAudio"].as_str().is_some());
        assert_eq!(imported["nightMode"], night_mode);
        let mut project = fidelity_project(&imported, "C3 import");
        // Comme project_from_imported_entries, conserver le message même sans mode nuit.
        project.night_mode_audio = imported["nightModeAudio"].as_str().map(str::to_string);
        project.night_mode_return = imported["nightModeReturn"].as_str().map(str::to_string);
        project.night_mode_home_return =
            imported["nightModeHomeReturn"].as_str().map(str::to_string);
        let canonical = canonicalize_project(&project);
        let assets = fidelity_fake_assets(&canonical);
        let generated =
            build_story_document(&report_for(canonical, assets, vec![])).expect("régénération");
        let original: StoryDocument = serde_json::from_value(source).expect("source");
        assert_fidelity_stage_shapes(&original, &generated, "C3 import non retouché");
        // Le builder réutilise la liste des titres pour le retour (indice fixe 0),
        // là où la source emploie une Action dédiée. Comparer les Écrans atteints
        // et leurs contrôles, pas ce partage interne des Actions.
        validate_document_for_studio_compat(&generated).expect("ports valides");
        assert_graph_chain_fidelity(&zip, "C3 import non retouché");
        let _ = std::fs::remove_dir_all(base);
    }
}

// Optional external-pack fidelity harness. It is driven only by LUNII_FIDELITY_* env vars.
// ── Fidelity tests (structure navigation) ─────────────────────────────────

fn rewrite_fidelity_nav(target: Option<String>, promoted_id: &str) -> Option<String> {
    let t = target?;
    if t.is_empty() {
        return None;
    }
    if t == format!("menu:{}", promoted_id) {
        Some("root".to_string())
    } else {
        Some(t)
    }
}

fn rewrite_fidelity_entry(entry: &mut ProjectEntry, promoted_id: &str) {
    entry.return_after_play = rewrite_fidelity_nav(entry.return_after_play.take(), promoted_id);
    entry.return_on_home = rewrite_fidelity_nav(entry.return_on_home.take(), promoted_id);
    entry.title_return_on_home =
        rewrite_fidelity_nav(entry.title_return_on_home.take(), promoted_id);
    entry.after_playback_prompt_ok_target =
        rewrite_fidelity_nav(entry.after_playback_prompt_ok_target.take(), promoted_id);
    entry.after_playback_prompt_home_target =
        rewrite_fidelity_nav(entry.after_playback_prompt_home_target.take(), promoted_id);
    for step in &mut entry.after_playback_sequence {
        step.ok_target = rewrite_fidelity_nav(step.ok_target.take(), promoted_id);
        step.home_target = rewrite_fidelity_nav(step.home_target.take(), promoted_id);
    }
    for child in &mut entry.children {
        rewrite_fidelity_entry(child, promoted_id);
    }
}

fn fidelity_project(extracted: &serde_json::Value, title: &str) -> Project {
    let root_audio = extracted["rootAudio"].as_str().map(str::to_string);
    let root_image = extracted["rootImage"].as_str().map(str::to_string);
    let night_mode = extracted["nightMode"].as_bool().unwrap_or(false);
    let night_mode_audio = extracted["nightModeAudio"].as_str().map(str::to_string);
    let night_mode_return = extracted["nightModeReturn"].as_str().map(str::to_string);
    let night_mode_home_return = extracted["nightModeHomeReturn"]
        .as_str()
        .map(str::to_string);
    let wrapper_id = extracted["rootId"].as_str().unwrap_or("").to_string();

    let mut entries: Vec<ProjectEntry> =
        serde_json::from_value(extracted["entries"].clone()).expect("parse extracted entries");
    for entry in &mut entries {
        rewrite_fidelity_entry(entry, &wrapper_id);
    }
    let mut shared_entries: Vec<ProjectEntry> = serde_json::from_value(
        extracted
            .get("sharedEntries")
            .cloned()
            .unwrap_or_else(|| serde_json::Value::Array(Vec::new())),
    )
    .expect("parse extracted shared entries");
    for entry in &mut shared_entries {
        rewrite_fidelity_entry(entry, &wrapper_id);
    }

    Project {
        root_name: String::new(),
        end_node_name: String::new(),
        tree_color: None,
        name: title.to_string(),
        project_type: Some("pack".to_string()),
        root_audio: root_audio.clone(),
        root_image: root_image.clone(),
        thumbnail_image: root_image,
        night_mode_audio: if night_mode { night_mode_audio } else { None },
        night_mode_return: if night_mode { night_mode_return } else { None },
        night_mode_home_return: if night_mode {
            night_mode_home_return
        } else {
            None
        },
        native_graph: extracted
            .get("nativeGraph")
            .filter(|value| !value.is_null())
            .cloned(),
        root_entries: entries,
        global_options: GlobalOptions {
            ritual: None,
            end_node: false,
            add_silence: false,
            silence_mode: None,
            harmonize_loudness: true,
            add_silence_duration_sec: crate::domain::project::AudioEdgeSilenceDuration::uniform(
                1.0,
            ),
            auto_next: false,
            night_mode,
            end_message_autoplay: extracted["endMessageAutoplay"].as_bool().unwrap_or(true),
        },
        pack_version: 1,
        pack_description: String::new(),
        official_provenance: Default::default(),
        official_origin_uuid: None,
        contains_official_content: false,
        pack_uuid: String::new(),
        shared_entries,
    }
}

fn fidelity_fake_assets(canonical: &CanonicalProject) -> Vec<PreparedAsset> {
    collect_asset_requests(canonical, 1.0, 1.0)
        .into_iter()
        .enumerate()
        .map(|(i, req)| {
            let ext = match req.source_kind {
                AssetSourceKind::Image => "bmp",
                _ => "mp3",
            };
            prepared_asset(&req.role, &format!("f{}.{}", i, ext))
        })
        .collect()
}

#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord)]
struct FidelityStageTargetShape {
    square_one: bool,
    has_audio: bool,
    has_image: bool,
    wheel: bool,
    ok: bool,
    home: bool,
    pause: bool,
    autoplay: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord)]
struct FidelityStageShape {
    square_one: bool,
    has_audio: bool,
    has_image: bool,
    wheel: bool,
    ok: bool,
    home: bool,
    pause: bool,
    autoplay: bool,
    has_ok_transition: bool,
    has_home_transition: bool,
    ok_target: Option<FidelityStageTargetShape>,
    home_target: Option<FidelityStageTargetShape>,
}

fn fidelity_target_shape(stage: &StageNode) -> FidelityStageTargetShape {
    FidelityStageTargetShape {
        square_one: stage.is_square_one(),
        has_audio: stage.audio.is_value(),
        has_image: stage.image.is_value(),
        wheel: stage.control_settings.wheel(),
        ok: stage.control_settings.ok(),
        home: stage.control_settings.home(),
        pause: stage.control_settings.pause(),
        autoplay: stage.control_settings.autoplay(),
    }
}

fn fidelity_transition_target<'a>(
    transition: Option<&Transition>,
    actions: &HashMap<&'a str, &'a ActionNode>,
    stages: &HashMap<&'a str, &'a StageNode>,
) -> Option<&'a StageNode> {
    let transition = transition?;
    // Une sélection aléatoire ne désigne pas une cible unique : la forme de
    // fidélité n'en invente pas une.
    let option_index = transition.selection.fixed_index()?;
    let action = actions.get(transition.action_node.as_str())?;
    let stage_id = action.options.get(option_index)?;
    stages.get(stage_id.as_deref()?).copied()
}

fn fidelity_stage_shapes(
    document: &StoryDocument,
) -> std::collections::BTreeMap<FidelityStageShape, usize> {
    fidelity_stage_shape_names(document)
        .into_iter()
        .map(|(shape, names)| (shape, names.len()))
        .collect()
}

fn fidelity_stage_shape_names(
    document: &StoryDocument,
) -> std::collections::BTreeMap<FidelityStageShape, Vec<String>> {
    let actions: HashMap<&str, &ActionNode> = document
        .action_nodes
        .iter()
        .map(|action| (action.id.as_str(), action))
        .collect();
    let stages: HashMap<&str, &StageNode> = document
        .stage_nodes
        .iter()
        .map(|stage| (stage.uuid.as_str(), stage))
        .collect();
    let mut shapes = std::collections::BTreeMap::new();
    for stage in &document.stage_nodes {
        let ok_target = fidelity_transition_target(stage.ok_transition.value(), &actions, &stages)
            .map(fidelity_target_shape);
        let home_target =
            fidelity_transition_target(stage.home_transition.value(), &actions, &stages)
                .map(fidelity_target_shape);
        let shape = FidelityStageShape {
            square_one: stage.is_square_one(),
            has_audio: stage.audio.is_value(),
            has_image: stage.image.is_value(),
            wheel: stage.control_settings.wheel(),
            ok: stage.control_settings.ok(),
            home: stage.control_settings.home(),
            pause: stage.control_settings.pause(),
            autoplay: stage.control_settings.autoplay(),
            has_ok_transition: stage.ok_transition.is_value(),
            has_home_transition: stage.home_transition.is_value(),
            ok_target,
            home_target,
        };
        shapes.entry(shape).or_insert_with(Vec::new).push(format!(
            "{} | ok={} | home={}",
            stage.label(),
            fidelity_transition_target(stage.ok_transition.value(), &actions, &stages)
                .map(|target| target.label())
                .unwrap_or("-"),
            fidelity_transition_target(stage.home_transition.value(), &actions, &stages)
                .map(|target| target.label())
                .unwrap_or("-")
        ));
    }
    shapes
}

fn assert_fidelity_stage_shapes(
    original: &StoryDocument,
    generated: &StoryDocument,
    pack_id: &str,
) {
    let orig_shapes = fidelity_stage_shapes(original);
    let gen_shapes = fidelity_stage_shapes(generated);
    if gen_shapes != orig_shapes {
        eprintln!(
            "[{pack_id}] strict diff:\n{}",
            fidelity_stage_shape_diff(original, generated)
        );
    }
    assert_eq!(
        gen_shapes, orig_shapes,
        "[{pack_id}] formes de stages/navigation differentes",
    );
}

fn fidelity_stage_shape_diff(original: &StoryDocument, generated: &StoryDocument) -> String {
    let orig_names = fidelity_stage_shape_names(original);
    let gen_names = fidelity_stage_shape_names(generated);
    let mut keys: std::collections::BTreeSet<FidelityStageShape> =
        orig_names.keys().cloned().collect();
    keys.extend(gen_names.keys().cloned());
    let mut lines = Vec::new();
    for key in keys {
        let orig = orig_names.get(&key).map(Vec::as_slice).unwrap_or(&[]);
        let gen = gen_names.get(&key).map(Vec::as_slice).unwrap_or(&[]);
        if orig.len() == gen.len() {
            continue;
        }
        lines.push(format!(
            "generated={} original={} shape={:?}",
            gen.len(),
            orig.len(),
            key
        ));
        lines.push(format!(
            "  generated examples: {}",
            gen.iter().take(5).cloned().collect::<Vec<_>>().join(" | ")
        ));
        lines.push(format!(
            "  original examples: {}",
            orig.iter().take(5).cloned().collect::<Vec<_>>().join(" | ")
        ));
    }
    lines.join("\n")
}

#[derive(Default)]
struct FidelityProjectCounts {
    menus: usize,
    imported_continuation_menus: usize,
    stories: usize,
    story_wheel: usize,
    story_autoplay: usize,
    story_wheel_autoplay: usize,
    stories_with_sequence: usize,
    sequence_steps: usize,
    stories_with_prompt: usize,
}

fn collect_fidelity_project_counts(entries: &[ProjectEntry], counts: &mut FidelityProjectCounts) {
    for entry in entries {
        match entry.entry_type.as_str() {
            "menu" => {
                counts.menus += 1;
                if entry.id.contains("-sequence-choice-") {
                    counts.imported_continuation_menus += 1;
                }
                collect_fidelity_project_counts(&entry.children, counts);
            }
            "story" => {
                counts.stories += 1;
                let controls = entry.control_settings.as_ref();
                let wheel = controls.and_then(|c| c.wheel).unwrap_or(false);
                let autoplay = controls.and_then(|c| c.autoplay).unwrap_or(false);
                if wheel {
                    counts.story_wheel += 1;
                }
                if autoplay {
                    counts.story_autoplay += 1;
                }
                if wheel && autoplay {
                    counts.story_wheel_autoplay += 1;
                }
                if !entry.after_playback_sequence.is_empty() {
                    counts.stories_with_sequence += 1;
                    counts.sequence_steps += entry.after_playback_sequence.len();
                }
                if entry.after_playback_prompt_audio.is_some() {
                    counts.stories_with_prompt += 1;
                }
            }
            _ => collect_fidelity_project_counts(&entry.children, counts),
        }
    }
}

fn fidelity_stage_count_summary(document: &StoryDocument) -> (usize, usize, usize, usize) {
    let total = document.stage_nodes.len();
    let wheel = document
        .stage_nodes
        .iter()
        .filter(|stage| stage.control_settings.wheel())
        .count();
    let autoplay = document
        .stage_nodes
        .iter()
        .filter(|stage| stage.control_settings.autoplay())
        .count();
    let wheel_autoplay = document
        .stage_nodes
        .iter()
        .filter(|stage| stage.control_settings.wheel() && stage.control_settings.autoplay())
        .count();
    (total, wheel, autoplay, wheel_autoplay)
}

fn report_fidelity_diagnostics(
    pack_id: &str,
    orig: &StoryDocument,
    gen: &StoryDocument,
    project: &Project,
) {
    let mut project_counts = FidelityProjectCounts::default();
    collect_fidelity_project_counts(&project.root_entries, &mut project_counts);
    let (orig_total, orig_wheel, orig_auto, orig_wheel_auto) = fidelity_stage_count_summary(orig);
    let (gen_total, gen_wheel, gen_auto, gen_wheel_auto) = fidelity_stage_count_summary(gen);
    eprintln!(
        "[{pack_id}] stages original={orig_total} generated={gen_total} delta={}",
        gen_total as isize - orig_total as isize
    );
    eprintln!(
            "[{pack_id}] wheel original={orig_wheel} generated={gen_wheel}; autoplay original={orig_auto} generated={gen_auto}; wheel+autoplay original={orig_wheel_auto} generated={gen_wheel_auto}"
        );
    eprintln!(
            "[{pack_id}] project menus={} continuation_menus={} stories={} story_wheel={} story_autoplay={} story_wheel+autoplay={} stories_with_sequence={} sequence_steps={} stories_with_prompt={}",
            project_counts.menus,
            project_counts.imported_continuation_menus,
            project_counts.stories,
            project_counts.story_wheel,
            project_counts.story_autoplay,
            project_counts.story_wheel_autoplay,
            project_counts.stories_with_sequence,
            project_counts.sequence_steps,
            project_counts.stories_with_prompt
        );
    let shape_diff = fidelity_stage_shape_diff(orig, gen);
    if !shape_diff.is_empty() {
        eprintln!("[{pack_id}] strict diff:\n{shape_diff}");
    }
}

fn assert_fidelity(zip_path: Option<String>, pack_id: &str) {
    let Some(zip_path) = zip_path else {
        return;
    };

    let tmp = std::env::temp_dir().join(format!("fidelity_{}_{}", pack_id, now_millis()));
    std::fs::create_dir_all(&tmp).expect("create tmp dir");

    let orig_str = crate::services::pack_reader::load_pack_zip(&zip_path)
        .unwrap_or_else(|e| panic!("[{pack_id}] load_pack_zip: {e}"));
    let orig: StoryDocument = serde_json::from_str(&orig_str)
        .unwrap_or_else(|e| panic!("[{pack_id}] parse orig story.json: {e}"));

    let extracted = crate::services::pack_reader::unpack_zip_to_entries_unchecked(
        &zip_path,
        tmp.to_str().unwrap(),
    )
    .unwrap_or_else(|e| panic!("[{pack_id}] unpack_zip_to_entries: {e}"));

    let pack_title = if orig.title.as_str_or("").trim().is_empty() {
        "Pack importé".to_string()
    } else {
        orig.title.as_str_or("").to_string()
    };
    let project = fidelity_project(&extracted, &pack_title);
    if std::env::var_os("LUNII_FIDELITY_DUMP_PROJECT").is_some() {
        eprintln!(
            "[{pack_id}] extracted project:\n{}",
            serde_json::to_string_pretty(&extracted).unwrap_or_default()
        );
    }
    let canonical = canonicalize_project(&project);
    let assets = fidelity_fake_assets(&canonical);
    let report = report_for(canonical, assets, vec![]);

    let gen = build_story_document(&report)
        .unwrap_or_else(|e| panic!("[{pack_id}] build_story_document: {e}"));
    if let Some(dump_dir) = std::env::var_os("LUNII_FIDELITY_DUMP_DOCS") {
        let dump_dir = std::path::PathBuf::from(dump_dir);
        std::fs::create_dir_all(&dump_dir).expect("create fidelity dump dir");
        std::fs::write(
            dump_dir.join(format!("{pack_id}.original.story.json")),
            serde_json::to_string_pretty(&orig).unwrap_or_default(),
        )
        .expect("write original story dump");
        std::fs::write(
            dump_dir.join(format!("{pack_id}.generated.story.json")),
            serde_json::to_string_pretty(&gen).unwrap_or_default(),
        )
        .expect("write generated story dump");
        std::fs::write(
            dump_dir.join(format!("{pack_id}.project.json")),
            serde_json::to_string_pretty(&extracted).unwrap_or_default(),
        )
        .expect("write project dump");
    }

    let orig_stages = orig.stage_nodes.len();
    let gen_stages = gen.stage_nodes.len();
    let orig_wheel = orig
        .stage_nodes
        .iter()
        .filter(|s| s.control_settings.wheel())
        .count();
    let gen_wheel = gen
        .stage_nodes
        .iter()
        .filter(|s| s.control_settings.wheel())
        .count();
    let orig_auto = orig
        .stage_nodes
        .iter()
        .filter(|s| s.control_settings.autoplay())
        .count();
    let gen_auto = gen
        .stage_nodes
        .iter()
        .filter(|s| s.control_settings.autoplay())
        .count();

    if std::env::var_os("LUNII_FIDELITY_REPORT").is_some() {
        report_fidelity_diagnostics(pack_id, &orig, &gen, &project);
    }

    assert!(
        gen.stage_nodes.iter().any(|s| s.is_square_one()),
        "[{pack_id}] squareOne stage manquant",
    );
    assert_eq!(
        gen_stages, orig_stages,
        "[{pack_id}] stages : généré={gen_stages} original={orig_stages}",
    );
    assert_eq!(
        gen_wheel, orig_wheel,
        "[{pack_id}] wheel stages : généré={gen_wheel} original={orig_wheel}",
    );
    assert_eq!(
        gen_auto, orig_auto,
        "[{pack_id}] autoplay stages : généré={gen_auto} original={orig_auto}",
    );
    assert_eq!(
        gen.night_mode_available.is_true(),
        orig.night_mode_available.is_true(),
        "[{pack_id}] nightModeAvailable : généré={} original={}",
        gen.night_mode_available.is_true(),
        orig.night_mode_available.is_true(),
    );
    validate_document_for_studio_compat(&gen)
        .unwrap_or_else(|e| panic!("[{pack_id}] validation STUdio : {e}"));
    if std::env::var_os("LUNII_FIDELITY_STRICT").is_some() {
        assert_fidelity_stage_shapes(&orig, &gen, pack_id);
    } else if fidelity_stage_shapes(&orig) != fidelity_stage_shapes(&gen) {
        eprintln!(
                "[{pack_id}] strict navigation probe differs; set LUNII_FIDELITY_STRICT=1 to fail on it"
            );
    }

    let _ = std::fs::remove_dir_all(&tmp);
}

/// Structural-only fidelity: verifies generation succeeds and produces a
/// STUdio-compatible document. Does NOT compare stage counts against the
/// original because some packs use a model that differs structurally from
/// our editable projection (wheel+auto merged stages, shared nodes).
fn assert_fidelity_structural(zip_path: Option<String>, pack_id: &str) {
    let Some(zip_path) = zip_path else {
        return;
    };

    let tmp = std::env::temp_dir().join(format!("fidelity_{}_{}", pack_id, now_millis()));
    std::fs::create_dir_all(&tmp).expect("create tmp dir");

    let orig_str = crate::services::pack_reader::load_pack_zip(&zip_path)
        .unwrap_or_else(|e| panic!("[{pack_id}] load_pack_zip: {e}"));
    let orig: StoryDocument = serde_json::from_str(&orig_str)
        .unwrap_or_else(|e| panic!("[{pack_id}] parse orig story.json: {e}"));

    let extracted = crate::services::pack_reader::unpack_zip_to_entries_unchecked(
        &zip_path,
        tmp.to_str().unwrap(),
    )
    .unwrap_or_else(|e| panic!("[{pack_id}] unpack_zip_to_entries: {e}"));

    let pack_title = if orig.title.as_str_or("").trim().is_empty() {
        "Pack importé".to_string()
    } else {
        orig.title.as_str_or("").to_string()
    };
    let project = fidelity_project(&extracted, &pack_title);
    let canonical = canonicalize_project(&project);
    let assets = fidelity_fake_assets(&canonical);
    let report = report_for(canonical, assets, vec![]);

    let gen = build_story_document(&report)
        .unwrap_or_else(|e| panic!("[{pack_id}] build_story_document: {e}"));

    if std::env::var_os("LUNII_FIDELITY_REPORT").is_some() {
        report_fidelity_diagnostics(pack_id, &orig, &gen, &project);
    }

    assert!(
        gen.stage_nodes.iter().any(|s| s.is_square_one()),
        "[{pack_id}] squareOne stage manquant",
    );
    assert_eq!(
        gen.night_mode_available.is_true(),
        orig.night_mode_available.is_true(),
        "[{pack_id}] nightModeAvailable : généré={} original={}",
        gen.night_mode_available.is_true(),
        orig.night_mode_available.is_true(),
    );
    validate_document_for_studio_compat(&gen)
        .unwrap_or_else(|e| panic!("[{pack_id}] validation STUdio : {e}"));

    let _ = std::fs::remove_dir_all(&tmp);
}

fn fidelity_pack_id(path: &std::path::Path) -> String {
    path.file_stem()
        .and_then(|stem| stem.to_str())
        .filter(|stem| !stem.trim().is_empty())
        .unwrap_or("PACK")
        .to_string()
}

fn fidelity_pack_paths_from_env() -> Vec<(String, String)> {
    let mut packs = Vec::new();

    if let Some(path) = std::env::var_os("LUNII_FIDELITY_PACK") {
        let path = std::path::PathBuf::from(path);
        let pack_id =
            std::env::var("LUNII_FIDELITY_PACK_ID").unwrap_or_else(|_| fidelity_pack_id(&path));
        packs.push((pack_id, path.to_string_lossy().to_string()));
    }

    if let Some(dir) = std::env::var_os("LUNII_FIDELITY_PACK_DIR") {
        let dir = std::path::PathBuf::from(dir);
        if !dir.exists() {
            eprintln!("[FIDELITY] SKIP - dossier absent : {}", dir.display());
        } else {
            let mut paths: Vec<_> = std::fs::read_dir(&dir)
                .unwrap_or_else(|e| {
                    panic!("[FIDELITY] lecture dossier packs {} : {e}", dir.display())
                })
                .filter_map(Result::ok)
                .map(|entry| entry.path())
                .filter(|path| {
                    path.extension()
                        .and_then(|ext| ext.to_str())
                        .map(|ext| matches!(ext.to_ascii_lowercase().as_str(), "zip" | "7z"))
                        .unwrap_or(false)
                })
                .collect();
            paths.sort();
            packs.extend(paths.into_iter().map(|path| {
                let pack_id = fidelity_pack_id(&path);
                (pack_id, path.to_string_lossy().to_string())
            }));
        }
    }

    packs
}

#[test]
#[ignore = "requires LUNII_FIDELITY_PACK or LUNII_FIDELITY_PACK_DIR"]
fn fidelity_external_packs_from_env() {
    let packs = fidelity_pack_paths_from_env();
    assert!(
        !packs.is_empty(),
        "define LUNII_FIDELITY_PACK or LUNII_FIDELITY_PACK_DIR with at least one archive"
    );

    let structural_only = std::env::var_os("LUNII_FIDELITY_STRUCTURAL").is_some();
    for (pack_id, path) in packs {
        // L'aiguillage de l'app : un pack que le juge refuse pour le Libre
        // s'ouvre dans le Graphe. Forcer ici la chaîne Libre mesurait un refus
        // que l'auteur ne rencontre jamais.
        let editability = crate::services::pack_reader::classify_pack_editability(&path)
            .unwrap_or_else(|error| panic!("[{pack_id}] classement : {error}"));
        if !editability.authoring_editable {
            eprintln!("[{pack_id}] chaîne Graphe : {}", editability.reason);
            assert_graph_chain_fidelity(&path, &pack_id);
        } else if structural_only {
            assert_fidelity_structural(Some(path), &pack_id);
        } else {
            assert_fidelity(Some(path), &pack_id);
        }
    }
}

/// La chaîne Graphe, telle que l'app l'emprunte : acquisition du document,
/// puis préparation d'export. Le Graphe garde la structure d'origine ; la copie
/// préparée doit donc avoir ses Écrans, son entrée et son mode nuit.
fn assert_graph_chain_fidelity(zip_path: &str, pack_id: &str) {
    let tmp = std::env::temp_dir().join(format!("fidelity_graph_{}_{}", pack_id, now_millis()));
    let orig_str = crate::services::pack_reader::load_pack_zip(zip_path)
        .unwrap_or_else(|e| panic!("[{pack_id}] load_pack_zip: {e}"));
    let orig: StoryDocument = serde_json::from_str(&orig_str)
        .unwrap_or_else(|e| panic!("[{pack_id}] parse orig story.json: {e}"));
    let acquired = crate::services::pack_reader::import_pack_as_advanced_document(
        zip_path,
        tmp.to_str().expect("tmp utf8"),
    )
    .unwrap_or_else(|e| panic!("[{pack_id}] acquisition Graphe : {e}"));
    let decoded = crate::native_pack::persistence::decode_authoring_payload(&acquired.payload)
        .unwrap_or_else(|e| panic!("[{pack_id}] payload Graphe : {e:?}"));
    let prepared = crate::native_pack::preparation::prepare_graph_document_for_export(&decoded)
        .unwrap_or_else(|e| panic!("[{pack_id}] préparation Graphe : {e:?}"));
    let generated = &prepared.document;

    assert_eq!(
        generated.stage_nodes.len(),
        orig.stage_nodes.len(),
        "[{pack_id}] Écrans : Graphe={} original={}",
        generated.stage_nodes.len(),
        orig.stage_nodes.len(),
    );
    assert!(
        generated.stage_nodes.iter().any(|s| s.is_square_one()),
        "[{pack_id}] squareOne stage manquant",
    );
    assert_eq!(
        generated.night_mode_available.is_true(),
        orig.night_mode_available.is_true(),
        "[{pack_id}] nightModeAvailable : Graphe={} original={}",
        generated.night_mode_available.is_true(),
        orig.night_mode_available.is_true(),
    );
    // Pas de `validate_document_for_studio_compat` ici : cette garde protège le
    // document que la chaîne Libre **génère**. Le Graphe reprend le document
    // d'origine, dont certains packs Lunii portent déjà un Écran à retours OK et
    // Maison confondus, et que STUdio relit sans erreur. La porte du Graphe est
    // la préparation ci-dessus ; la relecture STUdio est prouvée dans l'app.

    let _ = std::fs::remove_dir_all(&tmp);
}

// ── Classement des packs réels par le juge de fidélité ───
//
// Passe chaque pack au juge canonique et CONSIGNE qui passe / qui échoue + pourquoi.
// Piloté par env (`STORY_STUDIO_BASELINE_DIR`), aucun nom de pack en dur : on scanne
// les sous-dossiers `<pack>/story.json` (la disposition réelle des packs d'audit).
// `#[ignore]` : packs hors repo. Lancer explicitement :
//   $env:STORY_STUDIO_BASELINE_DIR="C:\chemin\packs"; cargo test --manifest-path \
//   src-tauri/Cargo.toml classify_external_packs_with_judge -- --ignored --nocapture

/// Sous-dossiers `<dir>/<pack>/story.json` trouvés sous `STORY_STUDIO_BASELINE_DIR`.
fn baseline_story_packs_from_env() -> Vec<(String, std::path::PathBuf)> {
    let Some(dir) = std::env::var_os("STORY_STUDIO_BASELINE_DIR") else {
        return Vec::new();
    };
    let dir = std::path::PathBuf::from(dir);
    let Ok(read) = std::fs::read_dir(&dir) else {
        eprintln!("[CLASSEMENT] SKIP - dossier illisible : {}", dir.display());
        return Vec::new();
    };
    let mut subdirs: Vec<std::path::PathBuf> = read
        .filter_map(Result::ok)
        .map(|entry| entry.path())
        .filter(|path| path.is_dir())
        .collect();
    subdirs.sort();
    subdirs
        .into_iter()
        .filter_map(|sub| {
            let story = sub.join("story.json");
            story.is_file().then(|| {
                let id = sub
                    .file_name()
                    .and_then(|name| name.to_str())
                    .unwrap_or("PACK")
                    .to_string();
                (id, story)
            })
        })
        .collect()
}

/// Tous les noms d'assets (audio/image) référencés par les stages du document.
fn referenced_asset_names(doc: &serde_json::Value) -> Vec<String> {
    let mut names = std::collections::BTreeSet::new();
    if let Some(stages) = doc.get("stageNodes").and_then(|v| v.as_array()) {
        for stage in stages {
            for key in ["audio", "image"] {
                if let Some(name) = stage.get(key).and_then(|v| v.as_str()) {
                    if !name.trim().is_empty() {
                        names.insert(name.to_string());
                    }
                }
            }
        }
    }
    names.into_iter().collect()
}

/// Importe un `story.json` nu (présence-fidèle), reconstruit le projet, force l'oracle
/// au story.json d'ORIGINE, puis imprime le verdict du juge + les écarts.
fn classify_story_json(story_path: &std::path::Path, pack_id: &str) {
    let Ok(raw) = std::fs::read_to_string(story_path) else {
        eprintln!("[{pack_id}] SKIP - lecture impossible");
        return;
    };
    let Ok(doc) = serde_json::from_str::<serde_json::Value>(&raw) else {
        eprintln!("[{pack_id}] SKIP - story.json invalide");
        return;
    };

    // Import présence-fidèle : un zip story.json + 1 octet par asset référencé. La
    // résolution d'assets (has_audio/has_image) doit refléter l'original, sinon tout
    // pack paraîtrait infidèle. Le juge, lui, génère avec des assets fictifs.
    let base = std::env::temp_dir().join(format!("classify_{pack_id}_{}", now_millis()));
    let names = referenced_asset_names(&doc);
    let name_refs: Vec<&str> = names.iter().map(String::as_str).collect();
    let zip_path = write_synthetic_pack(&base, &doc, &name_refs);
    let imported = match crate::services::pack_reader::unpack_zip_to_entries_unchecked(
        &zip_path,
        base.join("imported").to_str().expect("import dir utf8"),
    ) {
        Ok(imported) => imported,
        Err(error) => {
            eprintln!("[{pack_id}] ÉCHEC import : {error}");
            let _ = std::fs::remove_dir_all(&base);
            return;
        }
    };

    let title = doc
        .get("title")
        .and_then(|v| v.as_str())
        .filter(|s| !s.trim().is_empty())
        .unwrap_or("Pack importé")
        .to_string();
    let mut project = fidelity_project(&imported, &title);
    // Oracle = le story.json ORIGINAL (vérité terrain), que l'import ait conservé
    // un nativeGraph ou produit un modèle directement fidèle.
    project.native_graph = Some(serde_json::json!({
        "preserveForRoundTrip": true,
        "document": doc,
    }));
    let canonical = canonicalize_project(&project);
    if std::env::var_os("LUNII_FIDELITY_REPORT").is_some()
        || std::env::var_os("LUNII_FIDELITY_DUMP_DOCS").is_some()
        || std::env::var_os("LUNII_FIDELITY_DUMP_PROJECT").is_some()
    {
        let assets = fidelity_fake_assets(&canonical);
        let native_report = report_for(canonical.clone(), assets, vec![]);
        match build_canonical_story_document(&native_report) {
            Ok(generated) => {
                if let Ok(original) = serde_json::from_value::<StoryDocument>(doc.clone()) {
                    if std::env::var_os("LUNII_FIDELITY_REPORT").is_some() {
                        report_fidelity_diagnostics(pack_id, &original, &generated, &project);
                    }
                    if let Some(dump_dir) = std::env::var_os("LUNII_FIDELITY_DUMP_DOCS") {
                        let dump_dir = std::path::PathBuf::from(dump_dir);
                        std::fs::create_dir_all(&dump_dir).expect("create fidelity dump dir");
                        std::fs::write(
                            dump_dir.join(format!("{pack_id}.original.story.json")),
                            serde_json::to_string_pretty(&original).unwrap_or_default(),
                        )
                        .expect("write original story dump");
                        std::fs::write(
                            dump_dir.join(format!("{pack_id}.generated.story.json")),
                            serde_json::to_string_pretty(&generated).unwrap_or_default(),
                        )
                        .expect("write generated story dump");
                        std::fs::write(
                            dump_dir.join(format!("{pack_id}.project.json")),
                            serde_json::to_string_pretty(&imported).unwrap_or_default(),
                        )
                        .expect("write project dump");
                    }
                }
                if std::env::var_os("LUNII_FIDELITY_DUMP_PROJECT").is_some() {
                    eprintln!(
                        "[{pack_id}] extracted project:\n{}",
                        serde_json::to_string_pretty(&imported).unwrap_or_default()
                    );
                }
            }
            Err(error) => eprintln!("[{pack_id}] build dump impossible : {error}"),
        }
    }

    match crate::native_pack::fidelity_judge::canonical_roundtrip_is_faithful(&canonical) {
        Ok(report) => {
            eprintln!(
                "[{pack_id}] faithful={} | stages généré={} oracle={} | écarts={}",
                report.faithful,
                report.generated_stage_count,
                report.oracle_stage_count,
                report.gaps.len(),
            );
            for gap in report.gaps.iter().take(20) {
                eprintln!("    - {gap}");
            }
            if report.gaps.len() > 20 {
                eprintln!("    … (+{} autres écarts)", report.gaps.len() - 20);
            }
        }
        Err(error) => eprintln!("[{pack_id}] le juge n'a pas tourné : {error}"),
    }

    match crate::services::pack_reader::classify_pack_editability(&zip_path) {
        Ok(report) => {
            eprintln!(
                "[{pack_id}] roundTripFaithful={} | authoringEditable={} | readOnlyInspectable={} | usesGraphProjection={} | sharedEntryRatio={:.3} | hasUnmodeledWheel={} | reason={}",
                report.round_trip_faithful,
                report.authoring_editable,
                report.read_only_inspectable,
                report.uses_graph_projection,
                report.shared_entry_ratio,
                report.has_unmodeled_wheel,
                report.reason,
            );
            let lower = pack_id.to_ascii_lowercase();
            if lower.contains("editable-sample") {
                assert!(
                    report.authoring_editable,
                    "[{pack_id}] doit rester authoringEditable=true : {}",
                    report.reason
                );
                assert!(
                    !report.uses_graph_projection,
                    "[{pack_id}] ne doit pas etre detourne vers graph_import"
                );
            }
            if lower.contains("read-only-sample") {
                assert!(
                    report.round_trip_faithful,
                    "[{pack_id}] doit rester faithful"
                );
                assert!(
                    !report.authoring_editable,
                    "[{pack_id}] ne doit pas etre authoring-editable"
                );
                assert!(
                    report.read_only_inspectable,
                    "[{pack_id}] doit rester inspectable en lecture seule"
                );
            }
            if lower.contains("nonfaithful-sample") {
                assert!(
                    !report.round_trip_faithful,
                    "[{pack_id}] doit rester non faithful sans parachute"
                );
                assert!(
                    !report.authoring_editable,
                    "[{pack_id}] ne doit pas etre authoring-editable"
                );
                assert!(
                    report.read_only_inspectable,
                    "[{pack_id}] doit rester inspectable en lecture seule"
                );
                assert!(
                    report.has_unmodeled_wheel,
                    "[{pack_id}] doit signaler la roue/carrousel non modelisee"
                );
            }
        }
        Err(error) => eprintln!("[{pack_id}] classification authoring impossible : {error}"),
    }

    let _ = std::fs::remove_dir_all(&base);
}

#[test]
#[ignore = "requires STORY_STUDIO_BASELINE_DIR"]
fn classify_external_packs_with_judge() {
    let packs = baseline_story_packs_from_env();
    assert!(
        !packs.is_empty(),
        "STORY_STUDIO_BASELINE_DIR must contain at least one <pack>/story.json"
    );
    eprintln!(
        "=== CLASSEMENT JUGE DE FIDÉLITÉ ({} packs) ===",
        packs.len()
    );
    let mut panicked_packs = Vec::new();
    for (pack_id, story_path) in packs {
        // Un pack qui panique (modèle inattendu) ne doit pas masquer les autres verdicts.
        let outcome = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            classify_story_json(&story_path, &pack_id)
        }));
        if outcome.is_err() {
            eprintln!("[{pack_id}] PANIC pendant le classement (voir trace ci-dessus)");
            panicked_packs.push(pack_id);
        }
    }
    assert!(
        panicked_packs.is_empty(),
        "classification panicked for: {}",
        panicked_packs.join(", ")
    );
}

/// Écrit un `story.json` synthétique + ses assets dans un zip temporaire (round-trips de motifs).
fn write_synthetic_pack(
    dir: &std::path::Path,
    story: &serde_json::Value,
    assets: &[&str],
) -> String {
    use std::io::Write;
    std::fs::create_dir_all(dir).expect("create pack dir");
    let zip_path = dir.join("pack.zip");
    let file = std::fs::File::create(&zip_path).expect("create zip");
    let mut zip = zip::ZipWriter::new(file);
    let opts = zip::write::SimpleFileOptions::default()
        .compression_method(zip::CompressionMethod::Deflated);
    zip.start_file("story.json", opts).expect("start story");
    zip.write_all(story.to_string().as_bytes())
        .expect("write story");
    for asset in assets {
        zip.start_file(format!("assets/{asset}"), opts)
            .expect("start asset");
        zip.write_all(asset.as_bytes()).expect("write asset");
    }
    zip.finish().expect("finish zip");
    zip_path.to_string_lossy().to_string()
}

/// Type d'architecture : un **"dossier intro" piégeux** — une chaîne autoplay jouée
/// automatiquement AVANT le menu de contenu (squareOne → intro autoplay → menu → histoires).
/// Ce motif est historiquement fragile à extraire et à round-tripper. Test synthétique
/// (aucun pack réel, aucun nom de pack) : import → génération doit conserver le compte ET la
/// nature des stages — l'intro reste autoplay, le menu reste wheel.
#[test]
fn autoplay_intro_chain_before_menu_roundtrips() {
    let base = std::env::temp_dir().join(format!("fidelity_intro_{}", now_millis()));
    let cs = |wheel: bool, ok: bool, home: bool, autoplay: bool| serde_json::json!({ "wheel": wheel, "ok": ok, "home": home, "pause": false, "autoplay": autoplay });
    let story = serde_json::json!({
        "title": "Intro Folder Pattern",
        "version": 1, "description": "", "format": "v1", "nightModeAvailable": false,
        "stageNodes": [
            { "uuid": "cover", "name": "Depart", "type": "stage", "squareOne": true, "audio": "root.mp3", "image": "cover.png",
              "controlSettings": cs(true, true, false, false),
              "okTransition": {"actionNode":"root-action","optionIndex":0}, "homeTransition": null },
            { "uuid": "intro", "name": "Intro", "type": "stage", "squareOne": false, "audio": "intro.mp3", "image": null,
              "controlSettings": cs(false, false, true, true),
              "okTransition": {"actionNode":"intro-action","optionIndex":0}, "homeTransition": {"actionNode":"home-action","optionIndex":0} },
            { "uuid": "menu", "name": "Menu", "type": "stage", "squareOne": false, "audio": "menu.mp3", "image": "menu.png",
              "controlSettings": cs(true, true, true, false),
              "okTransition": {"actionNode":"menu-action","optionIndex":0}, "homeTransition": {"actionNode":"home-action","optionIndex":0} },
            { "uuid": "title-a", "name": "Histoire A", "type": "stage", "squareOne": false, "audio": "ta.mp3", "image": "ta.png",
              "controlSettings": cs(true, true, true, false),
              "okTransition": {"actionNode":"play-a-action","optionIndex":0}, "homeTransition": {"actionNode":"home-action","optionIndex":0} },
            { "uuid": "play-a", "name": "Histoire A", "type": "stage", "squareOne": false, "audio": "pa.mp3", "image": null,
              "controlSettings": cs(false, false, true, true),
              "okTransition": {"actionNode":"return-action","optionIndex":0}, "homeTransition": {"actionNode":"home-action","optionIndex":0} },
            { "uuid": "title-b", "name": "Histoire B", "type": "stage", "squareOne": false, "audio": "tb.mp3", "image": "tb.png",
              "controlSettings": cs(true, true, true, false),
              "okTransition": {"actionNode":"play-b-action","optionIndex":0}, "homeTransition": {"actionNode":"home-action","optionIndex":0} },
            { "uuid": "play-b", "name": "Histoire B", "type": "stage", "squareOne": false, "audio": "pb.mp3", "image": null,
              "controlSettings": cs(false, false, true, true),
              "okTransition": {"actionNode":"return-action","optionIndex":0}, "homeTransition": {"actionNode":"home-action","optionIndex":0} }
        ],
        "actionNodes": [
            { "id": "root-action", "name": "", "options": ["intro"] },
            { "id": "intro-action", "name": "", "options": ["menu"] },
            { "id": "menu-action", "name": "", "options": ["title-a", "title-b"] },
            { "id": "play-a-action", "name": "", "options": ["play-a"] },
            { "id": "play-b-action", "name": "", "options": ["play-b"] },
            { "id": "return-action", "name": "", "options": ["menu"] },
            { "id": "home-action", "name": "", "options": ["cover"] }
        ]
    });
    let zip_path = write_synthetic_pack(
        &base,
        &story,
        &[
            "root.mp3",
            "cover.png",
            "intro.mp3",
            "menu.mp3",
            "menu.png",
            "ta.mp3",
            "ta.png",
            "pa.mp3",
            "tb.mp3",
            "tb.png",
            "pb.mp3",
        ],
    );

    // Round-trip : import → génération. La fidélité visée est le COMPTE et la NATURE des
    // stages (le générateur réécrit légitimement certaines cibles Home, hors périmètre ici).
    let extracted = crate::services::pack_reader::unpack_zip_to_entries_unchecked(
        &zip_path,
        base.join("imported").to_str().expect("import dir utf8"),
    )
    .expect("import");
    let project = fidelity_project(&extracted, "Intro Folder Pattern");
    let canonical = canonicalize_project(&project);
    let assets = fidelity_fake_assets(&canonical);
    let report = report_for(canonical, assets, vec![]);
    let gen = build_story_document(&report).expect("generate");

    let wheel = gen
        .stage_nodes
        .iter()
        .filter(|s| s.control_settings.wheel())
        .count();
    let autoplay = gen
        .stage_nodes
        .iter()
        .filter(|s| s.control_settings.autoplay())
        .count();
    assert!(
        gen.stage_nodes.iter().any(|s| s.is_square_one()),
        "squareOne présent après round-trip",
    );
    assert_eq!(gen.stage_nodes.len(), 7, "round-trip : nombre de stages");
    assert_eq!(
        wheel, 4,
        "round-trip : le cover, le menu et les 2 titres restent wheel"
    );
    assert_eq!(
        autoplay, 3,
        "round-trip : l'intro et les 2 lectures restent autoplay"
    );
    validate_document_for_studio_compat(&gen).expect("document STUdio valide");

    let _ = std::fs::remove_dir_all(&base);
}
