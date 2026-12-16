//! Passe B : mêmes `f64` au bit que les trois mesures d'aujourd'hui, issue
//! typée, nombre de lancements, cache.

use super::super::loudness_pass;
use super::*;
use crate::support::audio_norm::{
    measure_loudness_ebur128, measure_loudness_for_generation, DEVICE_DOWNMIX_FILTER,
};

fn downmix_only() -> Vec<String> {
    vec![DEVICE_DOWNMIX_FILTER.to_string()]
}

fn trimmed() -> Vec<String> {
    vec![
        "atrim=start=0.05".to_string(),
        "asetpts=PTS-STARTPTS".to_string(),
        DEVICE_DOWNMIX_FILTER.to_string(),
    ]
}

fn measure_of(
    ctx: &AnalysisContext,
    path: &Path,
    filters: &[String],
    mode: LoudnessMode,
) -> LoudnessOutcome {
    let wanted = request(path, MeasureSet::BASE);
    let analysis = analyze(ctx, &wanted, &never).expect("analyse");
    loudness(ctx, &analysis, &wanted, filters, mode, &never)
}

fn bits(measure: &LoudnessMeasure) -> [u64; 3] {
    [
        measure.integrated_lufs.to_bits(),
        measure.true_peak_db.to_bits(),
        measure.loudness_range_lu.to_bits(),
    ]
}

/// Un refus d'aujourd'hui et l'issue typée qui lui répond : un cas, un résultat.
/// `ToolFailed` ⇔ `FILES_EBUR128_AUDIO_MEASUREMENT_FAILED` ; `SummaryMissing` ⇔
/// `AUDIO_EBUR128_MEASURE_INCOMPLETE`, et en mode strict un silence numérique
/// (que la lecture d'aujourd'hui rejette comme résumé incomplet) aussi.
fn assert_error_matches(id: &str, error: &str, ours: &LoudnessOutcome, strict: bool) {
    let failed = error.contains("FILES_EBUR128_AUDIO_MEASUREMENT_FAILED");
    let incomplete = error.contains("AUDIO_EBUR128_MEASURE_INCOMPLETE");
    assert!(
        failed ^ incomplete,
        "{id} : code d'erreur inattendu : {error}"
    );
    match ours {
        LoudnessOutcome::ToolFailed { .. } => {
            assert!(failed, "{id} : ToolFailed pour {error}")
        }
        LoudnessOutcome::SummaryMissing => {
            assert!(incomplete, "{id} : SummaryMissing pour {error}")
        }
        LoudnessOutcome::Silent(_) if strict => {
            assert!(incomplete, "{id} : Silent pour {error}")
        }
        other => panic!("{id} : {other:?} pour {error}"),
    }
}

#[test]
fn generation_mode_equals_measure_loudness_for_generation_on_every_witness() {
    let ffmpeg = ffmpeg();
    let mut measured = 0;
    let mut silent = 0;
    for (id, path) in all_witnesses() {
        for filters in [downmix_only(), trimmed()] {
            let today = measure_loudness_for_generation(&ffmpeg, &path, &filters);
            let ctx = AnalysisContext::new(ffmpeg.clone());
            let ours = measure_of(&ctx, &path, &filters, LoudnessMode::Generation);
            match (&today, &ours) {
                (Ok(a), LoudnessOutcome::Measured(b)) => {
                    assert_eq!(bits(a), bits(b), "{id}");
                    measured += 1;
                }
                (Ok(a), LoudnessOutcome::Silent(b)) => {
                    assert_eq!(bits(a), bits(b), "{id}");
                    silent += 1;
                }
                (Err(error), ours) => assert_error_matches(&id, error, ours, false),
                other => panic!("{id} : {other:?}"),
            }
        }
    }
    assert!(measured > 20, "trop peu de mesures comparées : {measured}");
    assert!(silent >= 1, "le silence numérique doit être couvert");
}

#[test]
fn strict_mode_is_measured_exactly_when_the_checker_measures() {
    let ffmpeg = ffmpeg();
    let mut compared = 0;
    for (id, path) in all_witnesses() {
        let today = measure_loudness_ebur128(&ffmpeg, &path, &downmix_only());
        let ctx = AnalysisContext::new(ffmpeg.clone());
        let ours = measure_of(&ctx, &path, &downmix_only(), LoudnessMode::Strict);
        match (&today, &ours) {
            (Ok(a), LoudnessOutcome::Measured(b)) => {
                assert_eq!(bits(a), bits(b), "{id}");
                compared += 1;
            }
            (Err(error), ours) => assert_error_matches(&id, error, ours, true),
            other => panic!("{id} : {other:?}"),
        }
    }
    assert!(compared > 20);
}

#[test]
fn level_mode_equals_measure_loudness_for_level() {
    use super::super::super::level::legacy::measure_loudness_for_level;
    let ffmpeg = ffmpeg();
    for id in [
        "wav-mono-44k",
        "silence-total",
        "short-350ms-bare",
        "lufs-m20.0",
    ] {
        let path = witness(id);
        let deadline = std::time::Instant::now() + Duration::from_secs(120);
        let today = measure_loudness_for_level(&ffmpeg, &path, &downmix_only(), deadline)
            .unwrap_or_else(|error| panic!("{id} : {error}"));
        let ours = measure_of(
            &AnalysisContext::new(ffmpeg.clone()),
            &path,
            &downmix_only(),
            LoudnessMode::Level,
        );
        match ours {
            LoudnessOutcome::Measured(b) | LoudnessOutcome::Silent(b) => {
                assert_eq!(bits(&today), bits(&b), "{id}");
            }
            other => panic!("{id} : {other:?}"),
        }
    }
}

#[test]
fn short_sounds_get_the_block_correction_of_today() {
    let ffmpeg = ffmpeg();
    for id in ["short-350ms-edges", "short-350ms-bare"] {
        let path = witness(id);
        let today = measure_loudness_for_generation(&ffmpeg, &path, &downmix_only()).unwrap();
        let ctx = AnalysisContext::new(ffmpeg.clone());
        match measure_of(&ctx, &path, &downmix_only(), LoudnessMode::Generation) {
            LoudnessOutcome::Measured(b) => assert_eq!(bits(&today), bits(&b), "{id}"),
            other => panic!("{id} : {other:?}"),
        }
        // Analyse (1) + mesure (1) + reprise du son court (1).
        assert_eq!(ctx.launch_count(), 3, "{id}");
    }
}

#[test]
fn launches_add_one_for_the_measure() {
    let ctx = AnalysisContext::new(ffmpeg());
    let path = witness("wav-mono-44k");
    measure_of(&ctx, &path, &downmix_only(), LoudnessMode::Generation);
    assert_eq!(ctx.launch_count(), 2, "analyse + mesure");
}

#[test]
fn measure_silence_and_tool_failure_are_told_apart() {
    let ctx = AnalysisContext::new(ffmpeg());
    assert!(matches!(
        measure_of(
            &ctx,
            &witness("wav-mono-44k"),
            &downmix_only(),
            LoudnessMode::Generation
        ),
        LoudnessOutcome::Measured(_)
    ));
    assert!(matches!(
        measure_of(
            &ctx,
            &witness("silence-total"),
            &downmix_only(),
            LoudnessMode::Generation
        ),
        LoudnessOutcome::Silent(_)
    ));
    assert!(matches!(
        measure_of(
            &ctx,
            &witness("random-bytes"),
            &downmix_only(),
            LoudnessMode::Generation
        ),
        LoudnessOutcome::ToolFailed { .. }
    ));
}

#[test]
fn a_missing_ffmpeg_and_a_cancellation_are_typed() {
    let dir = scratch("loudness-typed");
    let path = sine_wav(&dir, "short.wav", 0.5);
    let missing = AnalysisContext::new(dir.join("absent-ffmpeg.exe"));
    let analysis_ctx = AnalysisContext::new(ffmpeg());
    let wanted = request(&path, MeasureSet::BASE);
    let analysis = analyze(&analysis_ctx, &wanted, &never).unwrap();
    assert_eq!(
        loudness(
            &missing,
            &analysis,
            &wanted,
            &downmix_only(),
            LoudnessMode::Generation,
            &never
        ),
        LoudnessOutcome::NotLaunched
    );
    assert_eq!(
        loudness(
            &analysis_ctx,
            &analysis,
            &wanted,
            &downmix_only(),
            LoudnessMode::Generation,
            &|| true
        ),
        LoudnessOutcome::Cancelled
    );
}

#[test]
fn a_deadline_is_typed_and_nothing_is_cached() {
    let dir = scratch("loudness-deadline");
    let path = sine_wav(&dir, "slow.wav", 4.0);
    let ctx = slow_context();
    let mut wanted = request(&path, MeasureSet::BASE);
    let analysis = SoundAnalysis {
        decodability: Decodability::Clean,
        stream: None,
        clip: None,
        envelope: None,
        mono: None,
        measures: MeasureSet::BASE,
        downmix: DownmixLaw::Ordinary,
    };
    set_deadline_in(&mut wanted, Duration::from_millis(300));
    let outcome = loudness(
        &ctx,
        &analysis,
        &wanted,
        &downmix_only(),
        LoudnessMode::Generation,
        &never,
    );
    assert_eq!(outcome, LoudnessOutcome::TimedOut);
    assert_eq!(ctx.cached_entries(), 0);
}

#[test]
fn the_measure_is_cached_by_filters_and_mode() {
    let ctx = AnalysisContext::new(ffmpeg());
    let path = witness("wav-mono-44k");
    let first = measure_of(&ctx, &path, &downmix_only(), LoudnessMode::Generation);
    let launches = ctx.launch_count();
    let again = measure_of(&ctx, &path, &downmix_only(), LoudnessMode::Generation);
    assert_eq!(first, again);
    assert_eq!(
        ctx.launch_count(),
        launches,
        "même clé : servie par le cache"
    );
    measure_of(&ctx, &path, &trimmed(), LoudnessMode::Generation);
    assert_eq!(
        ctx.launch_count(),
        launches + 1,
        "autres filtres : nouvelle mesure"
    );
    measure_of(&ctx, &path, &downmix_only(), LoudnessMode::Strict);
    assert_eq!(
        ctx.launch_count(),
        launches + 2,
        "autre mode : nouvelle mesure"
    );
}

#[test]
fn only_complete_outcomes_are_cacheable() {
    let measure = LoudnessMeasure {
        integrated_lufs: -14.0,
        true_peak_db: -1.0,
        loudness_range_lu: 3.0,
    };
    assert!(loudness_pass::is_cacheable(&LoudnessOutcome::Measured(
        measure
    )));
    assert!(loudness_pass::is_cacheable(&LoudnessOutcome::Silent(
        measure
    )));
    assert!(loudness_pass::is_cacheable(
        &LoudnessOutcome::SummaryMissing
    ));
    for outcome in [
        LoudnessOutcome::ToolFailed {
            tail: String::new(),
        },
        LoudnessOutcome::NotLaunched,
        LoudnessOutcome::TimedOut,
        LoudnessOutcome::Cancelled,
        LoudnessOutcome::OutputLimit,
        LoudnessOutcome::Internal,
    ] {
        assert!(!loudness_pass::is_cacheable(&outcome), "{outcome:?}");
    }
}

#[test]
fn a_successful_run_without_summary_is_summary_missing_not_tool_failed() {
    use crate::support::tool_run::{ToolOutcome, ToolReport};
    let report = |outcome, stderr: &str| ToolReport {
        outcome,
        stderr: stderr.to_string(),
        stdout_bytes: 0,
    };
    // Succès sans résumé ebur128 : « mesure incomplète », jamais un échec d'outil.
    let none =
        loudness_pass::first_measure(&report(ToolOutcome::Succeeded, "size=N/A time=00:00:01\n"));
    assert!(matches!(none, Err(LoudnessOutcome::SummaryMissing)));
    // Échec du processus : l'issue d'outil, avec la queue d'erreur.
    let failed = loudness_pass::first_measure(&report(ToolOutcome::Failed, "Invalid data\n"));
    assert!(matches!(failed, Err(LoudnessOutcome::ToolFailed { .. })));
    // Un résumé complet se lit.
    let summary = "Summary:\n\n  Integrated loudness:\n    I:         -23.0 LUFS\n    Threshold: -33.0 LUFS\n\n  Loudness range:\n    LRA:         5.0 LU\n    Threshold: -43.0 LUFS\n    LRA low:   -27.0 LUFS\n    LRA high:  -22.0 LUFS\n\n  True peak:\n    Peak:       -1.0 dBFS\n";
    assert!(loudness_pass::first_measure(&report(ToolOutcome::Succeeded, summary)).is_ok());
}
