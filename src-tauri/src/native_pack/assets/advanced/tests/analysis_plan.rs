//! Le graphe sur l'analyse d'un son. Plan pur sur faits synthétiques,
//! compte de lancements, annulation de l'exécuteur, causes d'inventaire.
//!
//! Les causes attendues viennent de `classify` (la table d'aujourd'hui, jamais
//! recopiée ici) et des témoins de l'oracle des sons.

use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use super::*;
use crate::domain::project::SilenceMode;
use crate::native_pack::assets::advanced::executor::{ExecutionFailure, TaskExecutor};
use crate::native_pack::assets::advanced::plan::{
    facts_failure, plan_audio, AudioPlanOptions, ConversionPlan, ConversionTask, PlanFailure,
};
use crate::native_pack::assets::advanced::probe::{classify, InvocationOutcome, ToolOperation};
use crate::native_pack::assets::advanced::report::Transformation;
use crate::native_pack::assets::advanced::workspace::AdvancedWorkspace;
use crate::native_pack::assets::sound_facts::{AudioFacts, FactsError, LevelFact};
use crate::sound_oracle::witnesses::shared_set;
use crate::support::audio_norm::analysis::{AnalysisContext, Decodability, RawIssue};
use crate::support::audio_norm::{EdgeMeasure, LoudnessMeasure};
use crate::support::tool_run::ToolOutcome;

const DEADLINE: Duration = Duration::from_secs(120);

fn witness(id: &str) -> PathBuf {
    let item = shared_set()
        .iter()
        .find(|item| item.id == id)
        .unwrap_or_else(|| panic!("témoin inconnu : {id}"));
    assert!(item.failure.is_none(), "témoin {id} non reproduit");
    item.path.clone()
}

fn issue(outcome: ToolOutcome, produced_data: bool) -> RawIssue {
    RawIssue {
        outcome,
        produced_data,
        detail: "détail".to_string(),
    }
}

fn options(mode: SilenceMode, harmonize: bool) -> AudioPlanOptions {
    AudioPlanOptions::ordinary(&AdvancedAudioOptions {
        silence_mode: mode,
        harmonize_loudness: harmonize,
        ..AdvancedAudioOptions::default()
    })
}

fn measure(integrated: f64, peak: f64) -> LoudnessMeasure {
    LoudnessMeasure {
        integrated_lufs: integrated,
        true_peak_db: peak,
        loudness_range_lu: 5.0,
    }
}

fn facts(
    snapshot: PathBuf,
    decodability: Decodability,
    level: LevelFact,
    has_mpeg_header: bool,
) -> AudioFacts {
    AudioFacts {
        downmix: crate::support::audio_norm::analysis::DownmixLaw::Ordinary,
        mono: crate::support::audio_norm::mono_compat::MonoVerdict::Unknown,
        snapshot,
        decodability,
        edges: EdgeMeasure::Measured {
            leading: 0.4,
            trailing: 0.4,
        },
        level,
        has_mpeg_header,
    }
}

const MODES: [SilenceMode; 3] = [SilenceMode::Off, SilenceMode::Add, SilenceMode::Normalize];

// ------------------------------------------------------------- plan pur

#[test]
fn a_rejected_sound_is_refused_with_the_cause_of_its_validation() {
    let snapshot = witness("mp3-mono-44k-conforming");
    for (outcome, produced) in [
        (ToolOutcome::Failed, false),
        (ToolOutcome::Failed, true),
        (ToolOutcome::Succeeded, false),
    ] {
        let wanted = classify(
            ToolOperation::Validation,
            &match outcome {
                ToolOutcome::Succeeded => InvocationOutcome::Succeeded,
                _ => InvocationOutcome::Failed,
            },
            produced,
        )
        .expect("une validation en échec a une cause");
        for mode in MODES {
            for harmonize in [false, true] {
                let failure = plan_audio(
                    &facts(
                        snapshot.clone(),
                        Decodability::Rejected {
                            permissive: issue(outcome, produced),
                        },
                        LevelFact::NotRequested,
                        true,
                    ),
                    &options(mode, harmonize),
                )
                .expect_err("un son rejeté ne se planifie pas");
                assert_eq!(failure.cause, wanted);
                assert_eq!(failure.detail, "détail");
            }
        }
    }
}

#[test]
fn a_recovered_sound_is_never_copied_a_clean_conforming_one_is() {
    let snapshot = witness("mp3-mono-44k-conforming");
    for mode in [SilenceMode::Off, SilenceMode::Add] {
        let clean = plan_audio(
            &facts(
                snapshot.clone(),
                Decodability::Clean,
                LevelFact::NotRequested,
                true,
            ),
            &options(mode, false),
        )
        .unwrap();
        let recovered = plan_audio(
            &facts(
                snapshot.clone(),
                Decodability::Recovered {
                    permissive: issue(ToolOutcome::Succeeded, true),
                },
                LevelFact::NotRequested,
                true,
            ),
            &options(mode, false),
        )
        .unwrap();
        assert!(
            matches!(recovered.plan, ConversionPlan::AudioEncode { .. }),
            "{mode:?} : un MP3 abîmé ne se copie jamais"
        );
        if mode == SilenceMode::Off {
            assert!(matches!(clean.plan, ConversionPlan::AudioVerbatim { .. }));
        }
    }
}

#[test]
fn without_an_mpeg_header_a_clean_sound_is_converted() {
    let planned = plan_audio(
        &facts(
            witness("mp3-mono-44k-conforming"),
            Decodability::Clean,
            LevelFact::NotRequested,
            false,
        ),
        &options(SilenceMode::Off, false),
    )
    .unwrap();
    assert!(matches!(planned.plan, ConversionPlan::AudioEncode { .. }));
}

#[test]
fn the_level_fact_decides_the_gain_the_silence_and_the_refusal() {
    let snapshot = witness("mp3-mono-44k-conforming");
    let plan_with = |level: LevelFact, harmonize: bool, mode: SilenceMode| {
        plan_audio(
            &facts(snapshot.clone(), Decodability::Clean, level, true),
            &options(mode, harmonize),
        )
    };
    for mode in MODES {
        // Une mesure ordinaire dans la bande morte : pas de gain, pas d'avis.
        let steady = plan_with(LevelFact::Measured(measure(-14.0, -3.0)), true, mode).unwrap();
        assert!(!steady.level_unmeasured);
        // Trop bas : un gain, donc un encodage, et l'avis d'harmonisation.
        let quiet = plan_with(LevelFact::Measured(measure(-30.0, -10.0)), true, mode).unwrap();
        match &quiet.plan {
            ConversionPlan::AudioEncode {
                silent,
                applied,
                notice,
                ..
            } => {
                assert!(!silent);
                // Un gain ordinaire n'a pas d'avis : il est réservé au quasi-muet et à la forte limitation.
                assert!(notice.is_none());
                assert!(applied
                    .iter()
                    .any(|step| matches!(step, super::super::plan::PlanStep::Gain)));
            }
            other => panic!("{mode:?} : encodage attendu, obtenu {other:?}"),
        }
        assert!(!quiet.level_unmeasured);
        // Silence numérique : gardé sans gain, signalé silencieux, pas « non mesuré ».
        let silent = plan_with(
            LevelFact::Measured(measure(f64::NEG_INFINITY, f64::NEG_INFINITY)),
            true,
            mode,
        )
        .unwrap();
        assert!(!silent.level_unmeasured);
        assert!(matches!(
            silent.plan,
            ConversionPlan::AudioVerbatim { silent: true }
                | ConversionPlan::AudioEncode { silent: true, .. }
        ));
        // L'outil en échec : un refus, dans les deux éditeurs.
        let failure = plan_with(LevelFact::ToolFailed("boom".to_string()), true, mode)
            .expect_err("l'outil en échec refuse");
        assert_eq!(failure.cause, MediaCause::ProcessingFailed);
        assert_eq!(failure.detail, "boom");
        // Sans harmonisation, le niveau n'est pas lu : l'échec n'y change rien.
        assert!(plan_with(LevelFact::ToolFailed("boom".to_string()), false, mode).is_ok());
    }
}

/// Avant le passage du graphe par l'analyse, un résumé absent ou un niveau non fini gardait le
/// son sans gain **et sans avis** ; désormais l'avis est posé. Aucun témoin réel
/// n'atteint ces cas : ils se prouvent sur issues synthétiques de la passe B.
#[test]
fn an_unreadable_or_non_finite_level_keeps_the_sound_without_gain_and_flags_it() {
    let snapshot = witness("mp3-mono-44k-conforming");
    let unreadable = [
        LevelFact::SummaryMissing,
        // +∞ n'est pas un silence (`is_silent` ne lit que −∞) : le niveau est incorrigible.
        LevelFact::Measured(measure(f64::INFINITY, -3.0)),
        LevelFact::Measured(measure(-20.0, f64::INFINITY)),
        LevelFact::Measured(measure(f64::NAN, -3.0)),
    ];
    for mode in MODES {
        for level in &unreadable {
            let planned = plan_audio(
                &facts(snapshot.clone(), Decodability::Clean, level.clone(), true),
                &options(mode, true),
            )
            .unwrap_or_else(|failure| panic!("{mode:?} {level:?} : refus {failure:?}"));
            assert!(
                planned.level_unmeasured,
                "{mode:?} {level:?} : l'avis manque"
            );
            match planned.plan {
                ConversionPlan::AudioVerbatim { silent } => assert!(!silent),
                ConversionPlan::AudioEncode {
                    silent,
                    notice,
                    applied,
                    ..
                } => {
                    assert!(!silent);
                    assert!(notice.is_none());
                    assert!(!applied
                        .iter()
                        .any(|step| matches!(step, super::super::plan::PlanStep::Gain)));
                }
                other => panic!("plan audio attendu : {other:?}"),
            }
        }
    }
}

#[test]
fn the_unmeasured_level_warning_is_the_plain_yellow_notice() {
    use crate::native_pack::assets::audio::audio_level_unmeasured_warning;
    let warning = audio_level_unmeasured_warning(
        "a.wav".to_string(),
        crate::support::user_message::MessageLabel::data("Titre"),
    );
    assert_eq!(warning.code, "AUDIO_LEVEL_UNMEASURED_KEPT");
    assert_eq!(warning.role, "a.wav");
    assert_eq!(warning.initial_integrated_lufs, None);
    assert_eq!(warning.final_integrated_lufs, None);
    assert_eq!(warning.gain_db, 0.0);
    let message = warning.message.to_string();
    assert!(message.contains("AUDIO_LEVEL_UNMEASURED_KEPT"), "{message}");
}

#[test]
fn the_analysis_errors_map_to_todays_causes() {
    let cause = |error| facts_failure(error).map(|failure: PlanFailure| failure.cause);
    assert_eq!(
        cause(FactsError::NotLaunched),
        Some(MediaCause::ToolUnavailable)
    );
    assert_eq!(
        cause(FactsError::Interrupted),
        Some(MediaCause::ToolInterrupted)
    );
    assert_eq!(
        cause(FactsError::Internal),
        Some(MediaCause::ProcessingFailed)
    );
    assert_eq!(cause(FactsError::Cancelled), None);
}

// ------------------------------------------------------ compte de lancements

fn two_refs_same_sound(
    scratch: &Scratch,
    name: &str,
    bytes: &[u8],
) -> (StoryDocument, Vec<AdvancedMediaBinding>) {
    let source = scratch.write_source("src", name, bytes);
    let stages = [
        stage(ENTRY, true, Some("a.wav"), None),
        stage(SECOND, false, Some("b.wav"), None),
    ]
    .join(",");
    (
        document_with(&stages, ""),
        vec![binding("a.wav", &source), binding("b.wav", &source)],
    )
}

fn launches_for(
    scratch: &Scratch,
    document: &StoryDocument,
    bindings: &[AdvancedMediaBinding],
    ffmpeg: &Path,
    options: &AdvancedAudioOptions,
) -> u64 {
    let ctx = AnalysisContext::new(ffmpeg.to_path_buf());
    prepare_advanced_assets(
        document,
        bindings,
        &scratch.workspace(),
        ffmpeg,
        &ctx,
        options,
    )
    .expect("préparation");
    ctx.launch_count()
}

#[test]
fn the_graph_costs_one_analysis_launch_without_a_level_and_two_with_one() {
    let Some(ffmpeg) = ffmpeg_or_skip("launch_count") else {
        return;
    };
    let wav = wav_bytes(&tone(440.0, 0.6, 0.5));
    let cases = [
        (SilenceMode::Off, false, 1_u64),
        (SilenceMode::Add, false, 1),
        (SilenceMode::Normalize, false, 1),
        (SilenceMode::Off, true, 2),
        (SilenceMode::Normalize, true, 2),
    ];
    for (mode, harmonize, expected) in cases {
        let scratch = Scratch::new("launch-count");
        let (document, bindings) = two_refs_same_sound(&scratch, "tone.wav", &wav);
        let launches = launches_for(
            &scratch,
            &document,
            &bindings,
            &ffmpeg,
            &AdvancedAudioOptions {
                silence_mode: mode,
                harmonize_loudness: harmonize,
                ..AdvancedAudioOptions::default()
            },
        );
        assert_eq!(
            launches, expected,
            "{mode:?} harmonisation={harmonize} : deux références au même contenu = une analyse"
        );
    }
}

#[test]
fn two_distinct_contents_cost_two_analyses() {
    let Some(ffmpeg) = ffmpeg_or_skip("launch_count_two") else {
        return;
    };
    let scratch = Scratch::new("launch-count-two");
    let first = scratch.write_source("src", "a.wav", &wav_bytes(&tone(440.0, 0.4, 0.5)));
    let second = scratch.write_source("src", "b.wav", &wav_bytes(&tone(660.0, 0.4, 0.5)));
    let stages = [
        stage(ENTRY, true, Some("a.wav"), None),
        stage(SECOND, false, Some("b.wav"), None),
    ]
    .join(",");
    let launches = launches_for(
        &scratch,
        &document_with(&stages, ""),
        &[binding("a.wav", &first), binding("b.wav", &second)],
        &ffmpeg,
        &AdvancedAudioOptions::default(),
    );
    assert_eq!(launches, 2);
}

#[test]
fn a_damaged_mp3_costs_one_more_launch_and_is_encoded_never_copied() {
    let Some(ffmpeg) = ffmpeg_or_skip("damaged") else {
        return;
    };
    let scratch = Scratch::new("damaged");
    let bytes = std::fs::read(witness("mp3-damaged-middle")).expect("témoin");
    let source = scratch.write_source("src", "a.mp3", &bytes);
    let document = document_with(&stage(ENTRY, true, Some("a.mp3"), None), "");
    let ctx = AnalysisContext::new(ffmpeg.clone());
    let preparation = prepare_advanced_assets(
        &document,
        &[binding("a.mp3", &source)],
        &scratch.workspace(),
        &ffmpeg,
        &ctx,
        &AdvancedAudioOptions::default(),
    )
    .expect("un MP3 abîmé est accepté");
    assert_eq!(ctx.launch_count(), 2, "stricte puis permissive");
    assert_eq!(
        preparation.assets[0].transformation,
        Transformation::Reencoded
    );
}

#[test]
fn a_conforming_mp3_is_copied_after_one_analysis() {
    let Some(ffmpeg) = ffmpeg_or_skip("conforming") else {
        return;
    };
    let scratch = Scratch::new("conforming");
    let bytes = std::fs::read(witness("mp3-mono-44k-conforming")).expect("témoin");
    let source = scratch.write_source("src", "a.mp3", &bytes);
    let document = document_with(&stage(ENTRY, true, Some("a.mp3"), None), "");
    let ctx = AnalysisContext::new(ffmpeg.clone());
    let preparation = prepare_advanced_assets(
        &document,
        &[binding("a.mp3", &source)],
        &scratch.workspace(),
        &ffmpeg,
        &ctx,
        &AdvancedAudioOptions::default(),
    )
    .expect("préparation");
    assert_eq!(
        ctx.launch_count(),
        1,
        "aujourd'hui : validation puis décodage de contrôle"
    );
    assert_eq!(
        preparation.assets[0].transformation,
        Transformation::Verbatim
    );
}

// ------------------------------------------------------------- inventaire

#[test]
fn undecodable_witnesses_keep_their_causes() {
    let Some(ffmpeg) = ffmpeg_or_skip("causes") else {
        return;
    };
    for (id, wanted) in [
        ("empty-0b", MediaCause::Empty),
        ("random-bytes", MediaCause::Undecodable),
        ("truncated-header", MediaCause::Undecodable),
    ] {
        let scratch = Scratch::new("causes");
        let source =
            scratch.write_source("src", "a.bin", &std::fs::read(witness(id)).expect("témoin"));
        let document = document_with(&stage(ENTRY, true, Some("a.bin"), None), "");
        let error = prepare(&document, &[binding("a.bin", &source)], &scratch, &ffmpeg)
            .expect_err("refus attendu");
        assert_eq!(causes(&error), vec![wanted], "{id}");
    }
}

#[test]
fn a_missing_tool_is_unavailable_and_a_vanishing_deadline_is_interrupted() {
    let Some(ffmpeg) = ffmpeg_or_skip("tool_causes") else {
        return;
    };
    let scratch = Scratch::new("tool-causes");
    let source = scratch.write_source("src", "a.wav", &wav_bytes(&tone(440.0, 0.3, 0.5)));
    let document = document_with(&stage(ENTRY, true, Some("a.wav"), None), "");
    let bindings = [binding("a.wav", &source)];
    let absent = AnalysisContext::new(scratch.root.join("absent-ffmpeg"));
    let error = prepare_advanced_assets(
        &document,
        &bindings,
        &scratch.workspace(),
        &ffmpeg,
        &absent,
        &AdvancedAudioOptions::default(),
    )
    .expect_err("outil absent");
    assert_eq!(causes(&error), vec![MediaCause::ToolUnavailable]);

    let ctx = AnalysisContext::new(ffmpeg.clone());
    let error = prepare_advanced_assets_within(
        &document,
        &bindings,
        &scratch.workspace(),
        &ffmpeg,
        &ctx,
        &AdvancedAudioOptions::default(),
        Duration::ZERO,
    )
    .expect_err("délai nul");
    assert_eq!(causes(&error), vec![MediaCause::ToolInterrupted]);
}

// ----------------------------------------------------- exécuteur annulable

/// Un WAV mono de `minutes` minutes de silence, déposé comme instantané.
fn long_snapshot(scratch: &Scratch, workspace: &AdvancedWorkspace, minutes: usize) -> String {
    let bytes = wav_bytes(&vec![0_i16; SAMPLE_RATE as usize * 60 * minutes]);
    let sha = crate::native_pack::assets::advanced::digest::sha256_bytes(&bytes);
    std::fs::write(workspace.snapshot_path(&sha), &bytes).expect("instantané");
    let _ = scratch;
    sha
}

#[test]
fn cancelling_during_a_long_encode_kills_ffmpeg_and_publishes_nothing() {
    let Some(ffmpeg) = ffmpeg_or_skip("executor_cancel") else {
        return;
    };
    let scratch = Scratch::new("executor-cancel");
    let workspace = AdvancedWorkspace::open(&scratch.workspace()).expect("espace");
    // Un encodage lent : `arealtime` (intégré à libavfilter) le cadence au temps réel,
    // donc deux minutes de son durent deux minutes, quelle que soit la machine.
    let sha = long_snapshot(&scratch, &workspace, 2);
    let task = ConversionTask::new(
        sha,
        ConversionPlan::AudioEncode {
            mono: crate::support::audio_norm::mono_compat::MonoVerdict::Unknown,
            downmix: crate::support::audio_norm::analysis::DownmixLaw::Ordinary,
            silent: false,
            filters: "arealtime".to_string(),
            applied: Vec::new(),
            notice: None,
        },
    );
    let started = Instant::now();
    let cancel_at = Duration::from_millis(400);
    let cancelled = AtomicBool::new(false);
    let check = || {
        if started.elapsed() >= cancel_at {
            cancelled.store(true, Ordering::SeqCst);
        }
        cancelled.load(Ordering::SeqCst)
    };
    let executor = TaskExecutor::new(&workspace, &ffmpeg, DEADLINE).with_cancel(Some(&check));
    let result = executor.run(&task);
    let returned = started.elapsed();
    assert_eq!(result.unwrap_err(), ExecutionFailure::Cancelled);
    assert!(
        returned < cancel_at + Duration::from_secs(2),
        "retour trop lent après l'annulation : {returned:?}"
    );
    let pending = workspace.pending_output_path(&task.task_key());
    assert!(!pending.exists(), "aucun temporaire ne reste");
    assert!(
        !workspace.output_path(&task.task_key()).exists(),
        "rien n'est publié"
    );
}

#[test]
fn a_cancelled_task_releases_its_claim() {
    let Some(ffmpeg) = ffmpeg_or_skip("executor_claim") else {
        return;
    };
    let scratch = Scratch::new("executor-claim");
    let workspace = AdvancedWorkspace::open(&scratch.workspace()).expect("espace");
    let bytes = wav_bytes(&tone(440.0, 0.3, 0.5));
    let sha = crate::native_pack::assets::advanced::digest::sha256_bytes(&bytes);
    std::fs::write(workspace.snapshot_path(&sha), &bytes).expect("instantané");
    let task = ConversionTask::new(
        sha,
        ConversionPlan::AudioEncode {
            mono: crate::support::audio_norm::mono_compat::MonoVerdict::Unknown,
            downmix: crate::support::audio_norm::analysis::DownmixLaw::Ordinary,
            silent: false,
            filters: "aresample=44100".to_string(),
            applied: Vec::new(),
            notice: None,
        },
    );
    let stop = AtomicBool::new(true);
    let check = || stop.load(Ordering::SeqCst);
    let executor = TaskExecutor::new(&workspace, &ffmpeg, DEADLINE).with_cancel(Some(&check));
    assert_eq!(
        executor.run(&task).unwrap_err(),
        ExecutionFailure::Cancelled
    );
    stop.store(false, Ordering::SeqCst);
    executor.run(&task).expect("la reprise refait la tâche");
    assert!(workspace.output_path(&task.task_key()).is_file());
}

#[test]
fn an_export_cancelled_before_any_launch_starts_nothing() {
    let Some(ffmpeg) = ffmpeg_or_skip("analysis_cancel") else {
        return;
    };
    let scratch = Scratch::new("analysis-cancel");
    let (document, bindings) =
        two_refs_same_sound(&scratch, "tone.wav", &wav_bytes(&tone(440.0, 0.5, 0.5)));
    let ctx = AnalysisContext::new(ffmpeg.clone());
    let result = prepare_advanced_assets_cancellable(
        &document,
        &bindings,
        &scratch.workspace(),
        &ffmpeg,
        &ctx,
        &AdvancedAudioOptions::default(),
        &|| true,
    );
    assert!(matches!(result, Ok(None)));
    assert_eq!(ctx.launch_count(), 0, "annulé avant tout lancement");
}

#[test]
fn a_signal_raised_after_the_first_launch_stops_the_preparation_without_a_refusal() {
    let Some(ffmpeg) = ffmpeg_or_skip("cancel_after_launch") else {
        return;
    };
    let scratch = Scratch::new("cancel-after-launch");
    let (document, bindings) =
        two_refs_same_sound(&scratch, "tone.wav", &wav_bytes(&tone(440.0, 60.0, 0.5)));
    // `-re` : l'analyse dure autant que le son (60 s) ; elle ne peut pas finir avant
    // le signal, donc l'arrêt passe bien par un ffmpeg tué.
    let ctx = AnalysisContext::new(ffmpeg.clone()).with_input_options(&["-re"]);
    let started = Instant::now();
    let result = prepare_advanced_assets_cancellable(
        &document,
        &bindings,
        &scratch.workspace(),
        &ffmpeg,
        &ctx,
        &AdvancedAudioOptions::default(),
        &|| ctx.launch_count() > 0,
    );
    assert!(
        matches!(result, Ok(None)),
        "l'annulation en pleine analyse n'est jamais un refus : {result:?}"
    );
    assert!(ctx.launch_count() >= 1);
    assert!(
        started.elapsed() < Duration::from_secs(2),
        "{:?}",
        started.elapsed()
    );
    assert_eq!(ctx.cached_entries(), 0, "aucune analyse n'a été gardée");
}

#[test]
fn an_export_cancelled_during_the_analysis_is_export_cancelled_and_leaves_no_workspace() {
    use crate::native_pack::advanced_export::{export_advanced_pack_within, AdvancedExportError};
    use crate::native_pack::graph_copy::graph_copy_of_project;
    let Some(ffmpeg) = ffmpeg_or_skip("export_cancel_analysis") else {
        return;
    };
    let scratch = Scratch::new("export-cancel-analysis");
    let wav = scratch.write_source("src", "tone.wav", &wav_bytes(&tone(440.0, 60.0, 0.5)));
    let image = scratch.write_source("src", "cover.png", &png_bytes(320, 240, 3));
    let project = super::pack_audio::project(&wav, &image, true);
    let graph = graph_copy_of_project(&project).expect("copie graphe");
    let out = scratch.root.join("out");
    std::fs::create_dir_all(&out).unwrap();
    let workspace = scratch.root.join("export-workspace");
    let ctx = AnalysisContext::new(ffmpeg).with_input_options(&["-re"]);
    let started = Instant::now();
    let result = export_advanced_pack_within(
        &graph.payload,
        &graph.media_bindings,
        &out,
        &AdvancedAudioOptions::default(),
        None,
        &|_| {},
        &|| ctx.launch_count() > 0,
        &ctx,
        workspace.clone(),
    );
    assert!(
        matches!(result, Err(AdvancedExportError::ExportCancelled)),
        "{result:?}"
    );
    assert!(
        started.elapsed() < Duration::from_secs(2),
        "{:?}",
        started.elapsed()
    );
    assert_eq!(ctx.cached_entries(), 0, "aucune analyse n'a été gardée");
    assert!(!workspace.exists(), "l'espace de travail est effacé");
    assert_eq!(
        std::fs::read_dir(&out).unwrap().count(),
        0,
        "rien n'est publié"
    );
}

// ------------------------------------------------- avis : du plan jusqu'au bilan

fn media_item(
    asset_ref: &str,
) -> crate::native_pack::assets::advanced::inventory::InventoriedMedia {
    crate::native_pack::assets::advanced::inventory::InventoriedMedia {
        asset_ref: asset_ref.to_string(),
        kind: MediaKind::Audio,
        source_path: format!("{asset_ref}.wav"),
        source_bytes: 1,
        snapshot_sha256: format!("sha-{asset_ref}"),
        detected_source_format: "wav".to_string(),
        mpeg_header: None,
        image_facts: None,
        from_executor: false,
    }
}

fn encode_plan(silent: bool, with_notice: bool) -> ConversionPlan {
    ConversionPlan::AudioEncode {
        mono: crate::support::audio_norm::mono_compat::MonoVerdict::Unknown,
        downmix: crate::support::audio_norm::analysis::DownmixLaw::Ordinary,
        silent,
        filters: "volume=1".to_string(),
        applied: Vec::new(),
        notice: with_notice.then(|| crate::support::audio_norm::HarmonizationNotice {
            code: crate::support::audio_norm::NOTICE_NEAR_MUTE_BOOST,
            initial_integrated_lufs: -50.0,
            gain_db: 30.0,
            expected_limiting_db: 0.0,
        }),
    }
}

/// Priorité d'un avis par média : silence, puis volume non mesurable, puis
/// harmonisation ; rien quand aucun ne s'applique. Le câblage de l'ensemble par
/// `asset_ref` est celui de la préparation.
#[test]
fn the_warning_priority_is_silence_then_unmeasured_then_harmonization() {
    use crate::native_pack::assets::advanced::executor::ExecutedConversion;
    use std::collections::{BTreeMap, BTreeSet};
    let stages = [
        stage(ENTRY, true, Some("silent.wav"), None),
        stage(SECOND, false, Some("unmeasured.wav"), None),
        stage(THIRD, false, Some("plain.wav"), None),
    ]
    .join(",");
    let document = document_with(&stages, "");
    let destinations =
        crate::native_pack::assets::advanced::inventory::media_destinations(&document);
    let refs = ["silent.wav", "unmeasured.wav", "plain.wav"];
    let media: Vec<_> = refs.iter().map(|asset| media_item(asset)).collect();
    // Le silencieux porte aussi l'ensemble « non mesurable » : le silence prime.
    let plans = [
        encode_plan(true, false),
        encode_plan(false, true),
        encode_plan(false, false),
    ];
    let mut tasks = BTreeMap::new();
    let mut registry = BTreeMap::new();
    for (asset, plan) in refs.iter().zip(plans) {
        let task = ConversionTask::new(format!("sha-{asset}"), plan);
        registry.insert(
            task.task_key(),
            ExecutedConversion {
                task_key: task.task_key(),
                output_path: PathBuf::from("absent-output"),
                output_sha256: String::new(),
                output_bytes: 0,
            },
        );
        tasks.insert(asset.to_string(), task);
    }
    let unmeasured: BTreeSet<String> = ["silent.wav", "unmeasured.wav"]
        .iter()
        .map(|asset| asset.to_string())
        .collect();
    let warnings = crate::native_pack::assets::advanced::harmonization_warnings(
        &document,
        &AnalysisContext::new(PathBuf::new()),
        &|| false,
        &media,
        &destinations,
        &tasks,
        &registry,
        &unmeasured,
    );
    let codes: Vec<(&str, &str)> = warnings
        .iter()
        .map(|warning| (warning.role.as_str(), warning.code.as_str()))
        .collect();
    assert_eq!(
        codes,
        vec![
            ("silent.wav", "AUDIO_SILENT_KEPT"),
            ("unmeasured.wav", "AUDIO_LEVEL_UNMEASURED_KEPT"),
        ],
        "le son sans avis ne rend rien ; le volume non mesurable prime sur l'harmonisation"
    );
}

#[test]
fn vanishes_adds_to_strong_limiting_in_graph_warnings() {
    use crate::native_pack::assets::advanced::executor::ExecutedConversion;
    use crate::support::audio_norm::mono_compat::MonoVerdict;
    let document = document_with(&stage(ENTRY, true, Some("sound.wav"), None), "");
    let destinations =
        crate::native_pack::assets::advanced::inventory::media_destinations(&document);
    for verdict in [MonoVerdict::Vanishes, MonoVerdict::Fold] {
        for notice_code in ["AUDIO_NEAR_MUTE_BOOST", "AUDIO_STRONG_LIMITING"] {
            let mut plan = encode_plan(false, true);
            if let ConversionPlan::AudioEncode { mono, notice, .. } = &mut plan {
                *mono = verdict;
                notice.as_mut().unwrap().code = notice_code;
            }
            let task = ConversionTask::new("sha-sound".into(), plan);
            let registry = std::collections::BTreeMap::from([(
                task.task_key(),
                ExecutedConversion {
                    task_key: task.task_key(),
                    output_path: PathBuf::from("absent-output"),
                    output_sha256: String::new(),
                    output_bytes: 0,
                },
            )]);
            let tasks = std::collections::BTreeMap::from([("sound.wav".into(), task)]);
            let warnings = super::super::harmonization_warnings(
                &document,
                &AnalysisContext::new(PathBuf::new()),
                &|| false,
                &[media_item("sound.wav")],
                &destinations,
                &tasks,
                &registry,
                &std::collections::BTreeSet::new(),
            );
            let mut expected = vec![verdict.notice_code().unwrap()];
            if verdict == MonoVerdict::Fold || notice_code == "AUDIO_STRONG_LIMITING" {
                expected.push(notice_code);
            }
            assert_eq!(
                warnings.iter().map(|w| w.code.as_str()).collect::<Vec<_>>(),
                expected
            );
        }
    }
}

/// Le drapeau partagé peut être remis à zéro par une nouvelle génération : une fois
/// levé, il reste levé pour la préparation, qui s'arrête sans perdre d'élément.
#[test]
fn a_cancel_signal_seen_once_stays_raised() {
    let Some(ffmpeg) = ffmpeg_or_skip("sticky_cancel") else {
        return;
    };
    let scratch = Scratch::new("sticky-cancel");
    let (document, bindings) =
        two_refs_same_sound(&scratch, "tone.wav", &wav_bytes(&tone(440.0, 0.5, 0.5)));
    let ctx = AnalysisContext::new(ffmpeg.clone());
    let calls = std::sync::atomic::AtomicUsize::new(0);
    // Levé à un seul appel, puis de nouveau baissé.
    let blip = || calls.fetch_add(1, Ordering::SeqCst) == 3;
    let result = prepare_advanced_assets_cancellable(
        &document,
        &bindings,
        &scratch.workspace(),
        &ffmpeg,
        &ctx,
        &AdvancedAudioOptions::default(),
        &blip,
    );
    assert!(matches!(result, Ok(None)), "{result:?}");
    assert_eq!(
        calls.load(Ordering::SeqCst),
        4,
        "après le signal, le drapeau n'est plus relu"
    );
}

/// Harmonisation coupée : même un niveau extrême ne donne ni gain, ni avis.
#[test]
fn an_extreme_level_with_harmonization_off_gives_no_gain_and_no_notice() {
    let snapshot = witness("mp3-mono-44k-conforming");
    for mode in MODES {
        let planned = plan_audio(
            &facts(
                snapshot.clone(),
                Decodability::Clean,
                LevelFact::Measured(measure(-60.0, -50.0)),
                true,
            ),
            &options(mode, false),
        )
        .unwrap();
        assert!(!planned.level_unmeasured);
        match planned.plan {
            ConversionPlan::AudioVerbatim { silent } => assert!(!silent),
            ConversionPlan::AudioEncode {
                silent,
                notice,
                applied,
                filters,
                ..
            } => {
                assert!(!silent && notice.is_none(), "{mode:?}");
                assert!(!applied
                    .iter()
                    .any(|step| matches!(step, super::super::plan::PlanStep::Gain)));
                assert!(!filters.contains("volume="), "{filters}");
            }
            other => panic!("plan audio attendu : {other:?}"),
        }
    }
}
