//! Menus et Simplifié sur l'analyse d'un son : ordre du premier refus, annulation
//! pendant l'analyse, dédoublonnage, avis.

use std::time::Duration;

use serde_json::json;

use super::*;
use crate::domain::project::Project;
use crate::native_pack::assets::pipeline::hooks::DELAYS;
use crate::native_pack::generate_native_pack_v1_with_cancel;
use crate::sound_oracle::witnesses::shared_set;
use crate::support::user_message::UserMessage;

fn bad_sound(scratch: &Scratch, name: &str) -> PathBuf {
    let item = shared_set()
        .iter()
        .find(|item| item.id == "random-bytes")
        .expect("témoin illisible");
    assert!(item.failure.is_none());
    scratch.write_source("src", name, &std::fs::read(&item.path).unwrap())
}

/// Un projet dont l'accueil et l'histoire portent chacun leur son.
fn two_sound_project(root_audio: &Path, story_audio: &Path, image: &Path) -> Project {
    serde_json::from_value(json!({
        "name": "Ordre", "projectType": "pack", "rootAudio": root_audio, "rootImage": image,
        "packUuid": ENTRY, "packVersion": 1,
        "rootEntries": [{"id": "story", "type": "story", "name": "Histoire", "audio": story_audio, "image": image}],
        "globalOptions": {"silenceMode": "off", "harmonizeLoudness": false, "autoNext": false, "nightMode": false},
    }))
    .unwrap()
}

fn refusal_label(project: &Project, dir: &Path) -> String {
    std::fs::create_dir_all(dir).unwrap();
    let error =
        generate_native_pack_v1_with_cancel(project, dir.to_str().unwrap(), &|_| {}, &|| false)
            .expect_err("un son illisible refuse la génération");
    let message = UserMessage::from(error);
    assert_eq!(message.code, "GENERATION_AUDIO_CONTENT_REFUSED");
    message.params["label"].to_string()
}

/// Deux sons refusés : le refus nomme **le premier dans l'entrée**, même quand le
/// second échoue bien plus tôt dans le temps. Avant, rayon rendait le plus rapide.
#[test]
fn the_refusal_names_the_first_sound_in_the_input_order() {
    let Some(_) = ffmpeg_or_skip("refusal_order") else {
        return;
    };
    let scratch = Scratch::new("refusal-order");
    let image = scratch.write_source("src", "cover.png", &png_bytes(320, 240, 4));
    let good = scratch.write_source("src", "ok.wav", &wav_bytes(&tone(440.0, 0.4, 0.5)));
    let first = bad_sound(&scratch, "first.bin");
    let second = bad_sound(&scratch, "second.bin");
    let root_label = refusal_label(
        &two_sound_project(&first, &good, &image),
        &scratch.root.join("only-root"),
    );
    let story_label = refusal_label(
        &two_sound_project(&good, &second, &image),
        &scratch.root.join("only-story"),
    );
    assert_ne!(root_label, story_label);
    // L'accueil précède l'histoire dans l'entrée : il est nommé, que ce soit lui ou
    // l'histoire qui démarre en retard.
    let project = two_sound_project(&first, &second, &image);
    for late in [&first, &second] {
        DELAYS.lock().unwrap().push((
            late.to_string_lossy().to_string(),
            Duration::from_millis(150),
        ));
        for run in 0..20 {
            let got = refusal_label(&project, &scratch.root.join(format!("both-{run}")));
            assert_eq!(
                got, root_label,
                "essai {run} : le refus nomme le premier dans l'entrée"
            );
            let _ = std::fs::remove_dir_all(scratch.root.join(format!("both-{run}")));
        }
        DELAYS.lock().unwrap().clear();
    }
}

fn one_sound_project(sound: &Path, image: &Path, stories: usize) -> Project {
    let entries: Vec<_> = (0..stories)
        .map(|index| {
            json!({"id": format!("story-{index}"), "type": "story", "name": format!("Histoire {index}"), "audio": sound, "image": image})
        })
        .collect();
    serde_json::from_value(json!({
        "name": "Doublons", "projectType": "pack", "rootAudio": sound, "rootImage": image,
        "packUuid": ENTRY, "packVersion": 1, "rootEntries": entries,
        "globalOptions": {"silenceMode": "off", "harmonizeLoudness": false, "autoNext": false, "nightMode": false},
    }))
    .unwrap()
}

/// Un fichier pour trois rôles : un instantané, une analyse, un encodage, et le même
/// son livré sous chacun.
#[test]
fn one_file_for_three_roles_costs_one_snapshot_one_analysis_one_encoding() {
    use crate::native_pack::assets::pipeline::prepare_native_pack_assets_report_with_cancel;
    use crate::support::audio_norm::analysis::AnalysisContext;
    let Some(ffmpeg) = ffmpeg_or_skip("menus_dedup") else {
        return;
    };
    let scratch = Scratch::new("menus-dedup");
    let image = scratch.write_source("src", "cover.png", &png_bytes(320, 240, 5));
    let sound = scratch.write_source("src", "tone.wav", &wav_bytes(&tone(440.0, 0.6, 0.5)));
    let ctx = AnalysisContext::new(ffmpeg);
    let report = prepare_native_pack_assets_report_with_cancel(
        &one_sound_project(&sound, &image, 2),
        &|_| {},
        &|| false,
        &ctx,
    )
    .expect("préparation");
    let workspace = PathBuf::from(&report.stage_dir).join("_analysis");
    let count = |dir: &str| std::fs::read_dir(workspace.join(dir)).unwrap().count();
    assert_eq!(count("snapshots"), 1, "un instantané pour trois rôles");
    assert_eq!(count("outputs"), 1, "un encodage");
    assert_eq!(ctx.launch_count(), 1, "une analyse");
    assert_eq!(report.stats.transformed_audio_count, 3);
    assert_eq!(report.stats.unique_asset_count, 2, "un son, une image");
    let _ = std::fs::remove_dir_all(&report.stage_dir);
}

/// Annulation pendant la passe A d'un son long : annulé, vite, aucun ffmpeg, dossier
/// de préparation effacé. Impossible avant (`Command::output`).
#[test]
fn cancelling_during_the_analysis_of_a_long_sound_is_fast_and_cleans_up() {
    use crate::native_pack::generate_native_pack_v1_with_analysis;
    use crate::support::audio_norm::analysis::AnalysisContext;
    use std::cell::RefCell;
    use std::time::Instant;
    let Some(ffmpeg) = ffmpeg_or_skip("menus_cancel") else {
        return;
    };
    let scratch = Scratch::new("menus-cancel");
    let image = scratch.write_source("src", "cover.png", &png_bytes(320, 240, 6));
    let sound = scratch.write_source("src", "long.wav", &wav_bytes(&tone(440.0, 60.0, 0.5)));
    let ctx = AnalysisContext::new(ffmpeg).with_input_options(&["-re"]);
    let out = scratch.root.join("out");
    std::fs::create_dir_all(&out).unwrap();
    let stage = RefCell::new(String::new());
    let started = Instant::now();
    let result = generate_native_pack_v1_with_analysis(
        &one_sound_project(&sound, &image, 1),
        out.to_str().unwrap(),
        &|event| {
            let message = UserMessage::from(event.to_owned());
            if message.code == crate::support::user_message::codes::GENERATION_LOG_STAGE_DIR {
                *stage.borrow_mut() = message.params["stage_dir"].as_str().unwrap().to_string();
            }
        },
        &|| ctx.launch_count() > 0,
        &ctx,
    );
    let message = UserMessage::from(result.expect_err("annulé"));
    assert_eq!(
        message.code,
        crate::support::user_message::codes::GENERATION_CANCELLED
    );
    assert!(
        started.elapsed() < Duration::from_secs(2),
        "{:?}",
        started.elapsed()
    );
    assert_eq!(ctx.cached_entries(), 0);
    let stage = stage.into_inner();
    assert!(
        !stage.is_empty() && !Path::new(&stage).exists(),
        "dossier de préparation effacé"
    );
}

/// Le drapeau partagé remis à zéro après un premier constat ne relance rien.
#[test]
fn a_cancel_seen_once_stays_raised_for_the_menus() {
    use crate::native_pack::generate_native_pack_v1_with_analysis;
    use crate::support::audio_norm::analysis::AnalysisContext;
    use std::sync::atomic::{AtomicUsize, Ordering};
    let Some(ffmpeg) = ffmpeg_or_skip("menus_sticky") else {
        return;
    };
    let scratch = Scratch::new("menus-sticky");
    let image = scratch.write_source("src", "cover.png", &png_bytes(320, 240, 7));
    let sound = scratch.write_source("src", "tone.wav", &wav_bytes(&tone(440.0, 0.5, 0.5)));
    let ctx = AnalysisContext::new(ffmpeg);
    let out = scratch.root.join("out");
    std::fs::create_dir_all(&out).unwrap();
    let calls = AtomicUsize::new(0);
    let result = generate_native_pack_v1_with_analysis(
        &one_sound_project(&sound, &image, 2),
        out.to_str().unwrap(),
        &|_| {},
        &|| calls.fetch_add(1, Ordering::SeqCst) == 4,
        &ctx,
    );
    let message = UserMessage::from(result.expect_err("annulé"));
    assert_eq!(
        message.code,
        crate::support::user_message::codes::GENERATION_CANCELLED
    );
}

/// Un son refusé plus tôt dans l'entrée et une annulation : l'annulation prime, quel
/// que soit le moment où le son refusé a fini.
#[test]
fn a_cancel_wins_over_a_refusal_already_rendered() {
    use crate::support::user_message::codes;
    use std::sync::atomic::{AtomicBool, Ordering};
    let Some(_) = ffmpeg_or_skip("cancel_vs_refusal") else {
        return;
    };
    let scratch = Scratch::new("cancel-vs-refusal");
    let image = scratch.write_source("src", "cover.png", &png_bytes(320, 240, 8));
    let good = scratch.write_source("src", "ok.wav", &wav_bytes(&tone(440.0, 0.4, 0.5)));
    let first = bad_sound(&scratch, "first.bin");
    let project = two_sound_project(&first, &good, &image);
    for run in 0..10 {
        let cancelled = AtomicBool::new(false);
        let out = scratch.root.join(format!("run-{run}"));
        std::fs::create_dir_all(&out).unwrap();
        // L'annulation est demandée dès que le refus est annoncé.
        let result = crate::native_pack::generate_native_pack_v1_with_cancel(
            &project,
            out.to_str().unwrap(),
            &|event| {
                if UserMessage::from(event.to_owned()).code == codes::GENERATION_LOG_ASSET_FAILED {
                    cancelled.store(true, Ordering::SeqCst);
                }
            },
            &|| cancelled.load(Ordering::SeqCst),
        );
        let message = UserMessage::from(result.expect_err("refusé ou annulé"));
        assert_eq!(message.code, codes::GENERATION_CANCELLED, "essai {run}");
    }
}

fn prepared_report(
    mut project: Project,
    ctx: &crate::support::audio_norm::analysis::AnalysisContext,
    harmonize: bool,
) -> crate::native_pack::NativeAssetPreparationReport {
    project.global_options.harmonize_loudness = harmonize;
    crate::native_pack::assets::pipeline::prepare_native_pack_assets_report_with_cancel(
        &project,
        &|_| {},
        &|| false,
        ctx,
    )
    .expect("préparation")
}

/// Deux contenus distincts : deux instantanés, deux encodages, deux analyses.
#[test]
fn two_distinct_contents_make_two_tasks() {
    use crate::support::audio_norm::analysis::AnalysisContext;
    let Some(ffmpeg) = ffmpeg_or_skip("menus_two_tasks") else {
        return;
    };
    let scratch = Scratch::new("menus-two-tasks");
    let image = scratch.write_source("src", "cover.png", &png_bytes(320, 240, 9));
    let first = scratch.write_source("src", "a.wav", &wav_bytes(&tone(440.0, 0.6, 0.5)));
    let second = scratch.write_source("src", "b.wav", &wav_bytes(&tone(660.0, 0.6, 0.5)));
    let ctx = AnalysisContext::new(ffmpeg);
    let report = prepared_report(two_sound_project(&first, &second, &image), &ctx, false);
    let workspace = PathBuf::from(&report.stage_dir).join("_analysis");
    let count = |dir: &str| std::fs::read_dir(workspace.join(dir)).unwrap().count();
    assert_eq!(count("snapshots"), 2);
    assert_eq!(count("outputs"), 2);
    assert_eq!(ctx.launch_count(), 2, "une analyse par contenu");
    let _ = std::fs::remove_dir_all(&report.stage_dir);
}

/// Lancements d'un son propre, réglages par défaut : une passe A, une passe B (harmonisation),
/// puis l'encodage ; un avis d'harmonisation en ajoute deux au plus (analyse de la sortie).
#[test]
fn the_launch_count_of_a_sound_is_a_b_and_the_notice_measures_its_output() {
    use crate::support::audio_norm::analysis::AnalysisContext;
    let Some(ffmpeg) = ffmpeg_or_skip("menus_launches") else {
        return;
    };
    let scratch = Scratch::new("menus-launches");
    let image = scratch.write_source("src", "cover.png", &png_bytes(320, 240, 10));
    let plain = scratch.write_source("src", "plain.wav", &wav_bytes(&tone(440.0, 0.6, 0.5)));
    let ctx = AnalysisContext::new(ffmpeg.clone());
    let report = prepared_report(one_sound_project(&plain, &image, 1), &ctx, true);
    assert_eq!(ctx.launch_count(), 2, "passe A + passe B, sans avis");
    assert!(report.warnings.is_empty(), "{:?}", report.warnings);
    let _ = std::fs::remove_dir_all(&report.stage_dir);

    let quiet = shared_set()
        .iter()
        .find(|item| item.id == "near-silent")
        .expect("témoin quasi muet")
        .path
        .clone();
    let ctx = AnalysisContext::new(ffmpeg.clone());
    let report = prepared_report(one_sound_project(&quiet, &image, 1), &ctx, true);
    assert!(!report.warnings.is_empty(), "un avis d'harmonisation");
    // L'avis mesure la sortie : une enveloppe et une passe B, plus la reprise d'un son
    // court (3 s ici) ; un second rôle de même contenu relit le cache de session.
    let launches_of_notice = |report: &crate::native_pack::NativeAssetPreparationReport| {
        let outputs = PathBuf::from(&report.stage_dir).join("_analysis/outputs");
        let output = std::fs::read_dir(outputs)
            .unwrap()
            .next()
            .unwrap()
            .unwrap()
            .path();
        let notice_ctx = AnalysisContext::new(ffmpeg.clone());
        let warning = crate::native_pack::assets::audio::harmonization_warning(
            &notice_ctx,
            &output,
            "storyAudio".to_string(),
            crate::support::user_message::MessageLabel::data("Titre"),
            crate::support::audio_norm::HarmonizationNotice {
                code: "AUDIO_NEAR_MUTE_BOOST",
                initial_integrated_lufs: -70.0,
                gain_db: 56.0,
                expected_limiting_db: 0.0,
            },
            &|| false,
        );
        assert!(warning.final_integrated_lufs.is_some());
        notice_ctx.launch_count()
    };
    assert_eq!(
        launches_of_notice(&report),
        3,
        "enveloppe, passe B, reprise d'un son court"
    );
    let _ = std::fs::remove_dir_all(&report.stage_dir);

    // Un son de durée ordinaire : deux lancements, l'enveloppe et la passe B.
    let long_quiet = scratch.write_source(
        "src",
        "long-quiet.wav",
        &wav_bytes(&tone(440.0, 8.0, 0.0004)),
    );
    let ctx = AnalysisContext::new(ffmpeg.clone());
    let report = prepared_report(one_sound_project(&long_quiet, &image, 1), &ctx, true);
    assert!(
        !report.warnings.is_empty(),
        "un avis pour un son très faible"
    );
    assert_eq!(launches_of_notice(&report), 2, "enveloppe + passe B");
    let _ = std::fs::remove_dir_all(&report.stage_dir);
}

/// Chaque format commun entre dans le pack en MP3 mono 44,1 kHz, jamais tel quel : une vidéo
/// n'y laisse que son son.
#[test]
fn every_common_format_is_generated_as_a_conforming_mp3() {
    use crate::native_pack::assets::advanced::format::parse_mpeg_frame_header;
    use crate::support::audio_norm::analysis::AnalysisContext;
    use crate::support::media_formats::{tests as formats, AUDIO_EXTENSIONS};
    let Some(ffmpeg) = ffmpeg_or_skip("menus_every_format") else {
        return;
    };
    let scratch = Scratch::new("menus-every-format");
    let image = scratch.write_source("src", "cover.png", &png_bytes(320, 240, 11));
    let ctx = AnalysisContext::new(ffmpeg);
    let mut verified = 0;
    for ext in AUDIO_EXTENSIONS {
        let Some(sound) = formats::make_real_audio(&scratch.sources(), ext, 1.0) else {
            continue;
        };
        for harmonize in [false, true] {
            let report = prepared_report(one_sound_project(&sound, &image, 1), &ctx, harmonize);
            let assets = std::fs::read_dir(Path::new(&report.stage_dir).join("assets")).unwrap();
            let mut sounds = 0;
            for path in assets.map(|entry| entry.unwrap().path()) {
                let extension = path.extension().unwrap().to_str().unwrap().to_owned();
                assert!(
                    ["mp3", "png"].contains(&extension.as_str()),
                    "{ext} -> {extension}"
                );
                if extension == "mp3" {
                    let header = parse_mpeg_frame_header(&std::fs::read(&path).unwrap());
                    assert!(header.unwrap().is_studio_conform(), "{ext}");
                    sounds += 1;
                }
            }
            assert_eq!(sounds, 1, "{ext}");
            let _ = std::fs::remove_dir_all(&report.stage_dir);
        }
        verified += 1;
    }
    assert!(verified >= formats::PRODUCED_FORMATS_MIN, "{verified}");
}

#[test]
fn a_video_without_sound_is_refused_by_name() {
    let Some(_) = ffmpeg_or_skip("menus_mute_video") else {
        return;
    };
    let scratch = Scratch::new("menus-mute-video");
    let image = scratch.write_source("src", "cover.png", &png_bytes(320, 240, 12));
    let good = scratch.write_source("src", "ok.wav", &wav_bytes(&tone(440.0, 0.4, 0.5)));
    let mute = crate::support::media_formats::tests::make_silent_video(&scratch.sources());
    let label = refusal_label(
        &two_sound_project(&good, &mute, &image),
        &scratch.root.join("out"),
    );
    assert!(label.contains("Histoire"), "{label}");
}
