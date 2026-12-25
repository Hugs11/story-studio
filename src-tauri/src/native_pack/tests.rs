use super::*;
use crate::domain::project::{EntryControlSettings, GlobalOptions, Project, ProjectEntry};
use crate::support::ffmpeg::now_millis;
use std::collections::HashMap;
use std::fs;
use std::io::{Cursor, Write};
use std::path::Path;

fn simple_story_controls() -> ControlSettings {
    ControlSettings::authored(false, false, true, true, false)
}

fn sample_options() -> GlobalOptions {
    GlobalOptions {
        end_node: false,
        harmonize_loudness: true,
        add_silence: false,
        silence_mode: None,
        add_silence_duration_sec: crate::domain::project::AudioEdgeSilenceDuration::uniform(1.0),
        auto_next: false,
        night_mode: false,
        end_message_autoplay: true,
    }
}

fn story(name: &str) -> ProjectEntry {
    ProjectEntry {
        entry_type: "story".to_string(),
        name: name.to_string(),
        audio: Some("story.mp3".to_string()),
        item_audio: Some("item.mp3".to_string()),
        item_image: Some("item.png".to_string()),
        zip_path: None,
        ..ProjectEntry::default()
    }
}

fn prepared_asset(role: &str, staged_asset_name: &str) -> PreparedAsset {
    PreparedAsset {
        role: role.to_string(),
        source_path: format!("source/{}", staged_asset_name),
        source_kind: "test".to_string(),
        staged_asset_name: staged_asset_name.to_string(),
        staged_asset_path: format!("stage/{}", staged_asset_name),
        transformed: false,
        deduplicated: false,
    }
}

fn write_test_png(path: &Path) {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).expect("create png parent");
    }
    let image =
        image::DynamicImage::ImageRgb8(image::RgbImage::from_pixel(4, 4, image::Rgb([32, 64, 96])));
    let mut bytes = Vec::new();
    image
        .write_to(&mut Cursor::new(&mut bytes), image::ImageFormat::Png)
        .expect("encode test png");
    fs::write(path, bytes).expect("write test png");
}

fn imported_zip_bundle(
    role: &str,
    square_one_stage_id: &str,
    root_action_id: &str,
    post_root_stage_id: &str,
    entry_stage_id: &str,
    document: StoryDocument,
) -> ImportedZipBundle {
    ImportedZipBundle {
        role: role.to_string(),
        zip_path: format!("fixtures/{}.zip", role.replace('/', "_")),
        square_one_stage_id: square_one_stage_id.to_string(),
        root_action_id: root_action_id.to_string(),
        post_root_stage_id: post_root_stage_id.to_string(),
        entry_stage_id: entry_stage_id.to_string(),
        document,
    }
}

fn report_for(
    project: CanonicalProject,
    assets: Vec<PreparedAsset>,
    imported_zips: Vec<ImportedZipBundle>,
) -> NativeAssetPreparationReport {
    NativeAssetPreparationReport {
        project,
        pack_uuid: "11111111-2222-4333-8444-555566667777".to_string(),
        stage_dir: "stage".to_string(),
        assets_dir: "stage/assets".to_string(),
        assets,
        imported_zips,
        stats: NativeAssetStats {
            requested_asset_count: 0,
            unique_asset_count: 0,
            transformed_audio_count: 0,
            imported_zip_count: 0,
        },
        notes: Vec::new(),
        warnings: Vec::new(),
        for_simulation: false,
        executor_outputs: crate::native_pack::ExecutorOutputs::none(),
    }
}

fn assert_free_document_passes_gates(
    report: &NativeAssetPreparationReport,
    document: &StoryDocument,
) {
    use crate::native_pack::observed_gates::{
        observe_document_gates, refusal_from_gates, GatePolicy,
    };

    let story_json = super::writer::serialize_story_with_pack_uuid(document, &report.pack_uuid)
        .expect("le document Libre doit pouvoir être écrit");
    let observations = observe_document_gates(
        &story_json,
        Some(report.pack_uuid.as_str()),
        GatePolicy::ENFORCED,
    );
    assert_eq!(
        refusal_from_gates(&observations),
        None,
        "les portes d'observation refusent cette forme Libre : {observations:#?}"
    );
}

fn resolve_night_return_stage<'a>(
    document: &'a StoryDocument,
    play_stage: &StageNode,
) -> &'a StageNode {
    let night_entry_action_id = play_stage
        .ok_transition
        .value()
        .map(|t| t.action_node.clone())
        .expect("play ok transition");
    let night_stage_id = document
        .action_nodes
        .iter()
        .find(|action| action.id == night_entry_action_id)
        .and_then(|action| action.option_target(0))
        .expect("night stage id")
        .to_string();
    let night_stage = document
        .stage_nodes
        .iter()
        .find(|stage| stage.uuid == night_stage_id)
        .expect("night stage");
    let return_transition = night_stage
        .ok_transition
        .value()
        .expect("night return transition");
    let return_action = document
        .action_nodes
        .iter()
        .find(|action| action.id == return_transition.action_node)
        .expect("night return action");
    let return_stage_id = return_action
        .option_target(
            return_transition
                .selection
                .fixed_index()
                .expect("sélection fixe"),
        )
        .expect("night return target")
        .to_string();
    document
        .stage_nodes
        .iter()
        .find(|stage| stage.uuid == return_stage_id)
        .expect("night return stage")
}

mod after_playback_next_story;
mod aggregated_choices;
mod aggregated_groups;
mod aggregated_included_notice;
mod auto_next_reopen;
mod combined_story;
mod compat;
mod document_builder;
mod entry_campaign;
mod fidelity;
mod graph_copy;
mod inactive_fields;
mod l07_campaign;
mod local_end_message;
mod local_end_message_reopen;
mod menu_endings;
mod names_and_assets;
mod night_mode;
mod observed_gates;
mod pack_identity;
mod port_rules;
mod preparation;
mod readiness;
mod release_corpus;
mod root_and_imports;
mod roundtrip;
mod simple_end_message;

mod recipe;
