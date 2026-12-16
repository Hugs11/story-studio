//! Issues distinctes (interruption, panne interne) et détail d'un
//! refus filtré des lignes de mesure.

use super::*;
use crate::support::tool_run::{ToolOutcome, ToolReport};

use super::super::loudness_pass;
use super::super::pass_a;

#[test]
fn pass_a_maps_every_tool_outcome_to_a_distinct_error() {
    assert_eq!(
        pass_a::tool_error(ToolOutcome::Interrupted),
        Some(AnalysisError::Interrupted)
    );
    assert_eq!(
        pass_a::tool_error(ToolOutcome::Internal),
        Some(AnalysisError::Internal)
    );
    assert_eq!(
        pass_a::tool_error(ToolOutcome::NotLaunched),
        Some(AnalysisError::NotLaunched)
    );
    assert_eq!(
        pass_a::tool_error(ToolOutcome::Cancelled),
        Some(AnalysisError::Cancelled)
    );
    assert_eq!(
        pass_a::tool_error(ToolOutcome::OutputLimit),
        Some(AnalysisError::OutputLimit)
    );
    assert_eq!(pass_a::tool_error(ToolOutcome::Succeeded), None);
    assert_eq!(pass_a::tool_error(ToolOutcome::Failed), None);
}

#[test]
fn loudness_maps_interruption_and_internal_apart_from_the_deadline() {
    let report = |outcome| ToolReport {
        outcome,
        stderr: String::new(),
        stdout_bytes: 0,
    };
    assert_eq!(
        loudness_pass::first_measure(&report(ToolOutcome::Interrupted)).unwrap_err(),
        LoudnessOutcome::Interrupted
    );
    assert_eq!(
        loudness_pass::first_measure(&report(ToolOutcome::Internal)).unwrap_err(),
        LoudnessOutcome::Internal
    );
}

/// Un résultat « illisible » lu sur une source disparue n'est pas un fait sur le
/// média : erreur interne, rien au cache (sinon il refuserait à tort ce contenu
/// jusqu'au redémarrage).
#[test]
fn a_verdict_on_a_vanished_source_is_an_error_and_is_never_cached() {
    let dir = scratch("vanished");
    let path = sine_wav(&dir, "gone.wav", 0.3);
    let request = request(&path, MeasureSet::WITH_ENVELOPE);
    std::fs::remove_file(&path).unwrap();
    let ctx = AnalysisContext::new(ffmpeg());
    let result = analyze(&ctx, &request, &never);
    assert_eq!(result.unwrap_err(), AnalysisError::SourceGone);
    assert_eq!(ctx.cached_entries(), 0);
}

#[test]
fn the_short_sound_retry_propagates_stops_and_keeps_the_first_measure_otherwise() {
    let report = |outcome| ToolReport {
        outcome,
        stderr: "x".to_string(),
        stdout_bytes: 0,
    };
    for (outcome, wanted) in [
        (ToolOutcome::Cancelled, LoudnessOutcome::Cancelled),
        (ToolOutcome::Internal, LoudnessOutcome::Internal),
    ] {
        assert_eq!(
            loudness_pass::short_run_result(report(outcome)).unwrap_err(),
            wanted
        );
    }
    // Jamais la première mesure (plancher −70 LUFS, gain de +56 dB) : un son court
    // dont la reprise n'aboutit pas est refusé (outil absent) ou non mesuré.
    assert_eq!(
        loudness_pass::short_run_result(report(ToolOutcome::NotLaunched)).unwrap_err(),
        LoudnessOutcome::NotLaunched
    );
    for outcome in [
        ToolOutcome::OutputLimit,
        ToolOutcome::Failed,
        ToolOutcome::Interrupted,
    ] {
        assert_eq!(
            loudness_pass::short_run_result(report(outcome)).unwrap_err(),
            LoudnessOutcome::ShortRetryFailed,
            "{outcome:?}"
        );
    }
    assert!(!loudness_pass::is_cacheable(
        &LoudnessOutcome::ShortRetryFailed
    ));
    assert_eq!(
        loudness_pass::short_run_result(report(ToolOutcome::Succeeded)),
        Ok(Some("x".to_string()))
    );
}

/// Un enfant tué par un signal étranger sort de `analyze` en `Interrupted`, pas
/// en délai. Faux ffmpeg : un script qui se tue lui-même (Unix seulement).
#[cfg(unix)]
#[test]
fn a_foreign_signal_is_interrupted_not_timed_out() {
    use std::os::unix::fs::PermissionsExt;
    let dir = scratch("foreign-signal");
    let script = dir.join("fake-ffmpeg");
    std::fs::write(&script, "#!/bin/sh\nkill -9 $$\n").unwrap();
    std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).unwrap();
    let path = sine_wav(&dir, "short.wav", 0.3);
    let ctx = AnalysisContext::new(script);
    let result = analyze(&ctx, &request(&path, MeasureSet::BASE), &never);
    assert_eq!(result.unwrap_err(), AnalysisError::Interrupted);
    assert_eq!(ctx.cached_entries(), 0);
}

/// Un rappel de première sortie qui panique n'est jamais un fait sur le média :
/// ni `Clean`, ni `Rejected` ; erreur interne, rien au cache.
#[test]
fn a_panicking_reader_is_an_internal_error_never_a_fact_about_the_media() {
    let dir = scratch("panic-reader");
    let path = sine_wav(&dir, "short.wav", 0.3);
    let ctx = AnalysisContext::new(ffmpeg())
        .with_decode_started(Arc::new(|| panic!("rappel en panne (test)")));
    let started = Instant::now();
    let result = analyze(&ctx, &request(&path, MeasureSet::WITH_ENVELOPE), &never);
    assert_eq!(result.unwrap_err(), AnalysisError::Internal);
    assert_eq!(ctx.cached_entries(), 0);
    assert!(started.elapsed() < Duration::from_secs(10));
}

#[test]
fn the_detail_keeps_error_lines_and_drops_measure_and_info_lines() {
    let stderr = "\
Input #0, mp3, from 'x.mp3':
  Duration: 00:00:01.00, start: 0.000000, bitrate: 128 kb/s
  Stream #0:0: Audio: mp3, 44100 Hz, stereo, fltp, 128 kb/s
Stream mapping:
  Stream #0:0 -> #0:0 (mp3 (mp3float) -> pcm_s16le (native))
Press [q] to stop, [?] for help
[mp3float @ 000001] Header missing
[Parsed_ametadata_3 @ 000002] frame:0    pts:0       pts_time:0
[Parsed_ametadata_3 @ 000002] lavfi.astats.Overall.RMS_level=-21.09
Output #0, null, to 'pipe:':
  Metadata:
    encoder         : Lavf62.12.100
[astats@clip @ 000003] Overall
[astats@clip @ 000003] Number of samples: 13230
[Parsed_astats_2 @ 000004] Channel: 1
Error opening input file x.mp3.
";
    assert_eq!(
        pass_a::detail_of(stderr),
        "[mp3float @ 000001] Header missing\nError opening input file x.mp3."
    );
}

#[test]
fn the_detail_is_still_bounded_to_two_kib() {
    let stderr = "[mp3float @ 000001] Header missing\n".repeat(500);
    let detail = pass_a::detail_of(&stderr);
    assert!(detail.len() <= 2048);
    assert!(detail.ends_with("Header missing"));
}
