//! Passe B : mesure EBU R128, processus séparé, **inchangée** : mêmes
//! arguments, mêmes analyseurs, même reprise des sons plus courts qu'un bloc
//! (`refine_short_signal`, décision unique). Seul le lanceur change.

use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use crate::support::ffmpeg::audio_stream_specifier;
use crate::support::tool_run::{
    run, LaunchCounter, StderrPolicy, StdoutPolicy, ToolInvocation, ToolLimits, ToolOutcome,
    ToolReport, MEASUREMENT_STDERR_LIMIT,
};

use super::super::loudness::{
    compact_ffmpeg_error, ebur128_args, parse_summary, refine_short_signal,
};
use super::context::AnalysisKey;
use super::types::{LoudnessMeasure, LoudnessMode, LoudnessOutcome};

/// Clé de la passe B : celle de l'analyse (sans jeu de mesures, la passe B n'en
/// dépend pas), la chaîne exacte des filtres de mesure et le mode.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub(crate) struct LoudnessKey {
    pub(super) analysis: AnalysisKey,
    pub(super) filters: String,
    pub(super) mode: LoudnessMode,
}

pub(super) struct Job {
    #[cfg(test)]
    pub(super) probe: Option<(
        crate::support::tool_run::FirstOutput,
        crate::support::tool_run::FirstOutput,
    )>,
    pub(super) ffmpeg: PathBuf,
    pub(super) source: PathBuf,
    pub(super) stream_rank: Option<u32>,
    pub(super) filters: Vec<String>,
    pub(super) launches: LaunchCounter,
    /// Options d'entrée ajoutées avant `-i` (tests : `-re` pour un son lent).
    #[cfg(test)]
    pub(super) input_options: Vec<String>,
}

/// Seuls les résultats complets se gardent.
pub(super) fn is_cacheable(outcome: &LoudnessOutcome) -> bool {
    matches!(
        outcome,
        LoudnessOutcome::Measured(_) | LoudnessOutcome::Silent(_) | LoudnessOutcome::SummaryMissing
    )
}

/// Les arguments d'aujourd'hui visent le premier flux audio ; un rang demandé
/// remplace ce seul argument.
fn with_stream_rank(mut args: Vec<String>, stream_rank: Option<u32>) -> Vec<String> {
    if let Some(rank) = stream_rank {
        if let Some(at) = args.iter().position(|argument| argument == "-map") {
            if let Some(specifier) = args.get_mut(at + 1) {
                *specifier = audio_stream_specifier(Some(rank));
            }
        }
    }
    args
}

fn launch(job: &Job, args: Vec<String>, cancel: &AtomicBool) -> ToolReport {
    #[cfg_attr(not(test), allow(unused_mut))]
    let mut args = args;
    #[cfg(test)]
    if let Some(at) = args.iter().position(|argument| argument == "-i") {
        args.splice(at..at, job.input_options.iter().cloned());
    }
    #[cfg(test)]
    if job.probe.is_some() {
        let at = args.iter().position(|argument| argument == "-i").unwrap();
        args.insert(at, "-re".into());
    }
    let report = run(
        &ToolInvocation {
            program: job.ffmpeg.clone(),
            args,
        },
        &ToolLimits {
            // Pas d'échéance propre : voir `pass_a::run_pass`.
            deadline: Duration::MAX,
            stderr: StderrPolicy::Bounded {
                max_bytes: MEASUREMENT_STDERR_LIMIT,
            },
            stdout: StdoutPolicy::Discard,
            on_first_output: {
                #[cfg(test)]
                {
                    job.probe.as_ref().map(|(started, _)| started.clone())
                }
                #[cfg(not(test))]
                {
                    None
                }
            },
        },
        &|| cancel.load(Ordering::SeqCst),
        &job.launches,
    );
    #[cfg(test)]
    if let Some((_, reaped)) = &job.probe {
        // run ne rend la main qu'après wait et jonction des deux lecteurs.
        reaped();
    }
    report
}

/// Une issue d'outil qui n'est ni un succès ni un échec ordinaire.
fn interruption(outcome: ToolOutcome) -> Option<LoudnessOutcome> {
    match outcome {
        ToolOutcome::NotLaunched => Some(LoudnessOutcome::NotLaunched),
        ToolOutcome::Interrupted => Some(LoudnessOutcome::Interrupted),
        ToolOutcome::Internal => Some(LoudnessOutcome::Internal),
        ToolOutcome::Cancelled => Some(LoudnessOutcome::Cancelled),
        ToolOutcome::OutputLimit => Some(LoudnessOutcome::OutputLimit),
        ToolOutcome::Failed | ToolOutcome::Succeeded => None,
    }
}

fn measured_or_silent(measure: LoudnessMeasure) -> LoudnessOutcome {
    if measure.integrated_lufs.is_finite()
        && measure.true_peak_db.is_finite()
        && measure.loudness_range_lu.is_finite()
    {
        LoudnessOutcome::Measured(measure)
    } else {
        LoudnessOutcome::Silent(measure)
    }
}

/// Décision unique de la première passe : issue d'outil, échec, résumé absent
/// (`SummaryMissing`, distinct de `ToolFailed`) ou mesure lue.
pub(super) fn first_measure(report: &ToolReport) -> Result<LoudnessMeasure, LoudnessOutcome> {
    if let Some(stopped) = interruption(report.outcome) {
        return Err(stopped);
    }
    if report.outcome == ToolOutcome::Failed {
        return Err(LoudnessOutcome::ToolFailed {
            tail: compact_ffmpeg_error(report.stderr.as_bytes()),
        });
    }
    // Les trois modes d'aujourd'hui ne diffèrent que par ce que l'appelant fait
    // d'un silence numérique : la lecture accepte l'infini, l'issue le dit.
    parse_summary(&report.stderr, true).ok_or(LoudnessOutcome::SummaryMissing)
}

/// Issue de la reprise d'un son court. La première mesure est au plancher (−70 LUFS) :
/// la garder donnerait un gain d'environ +56 dB. Une reprise qui n'aboutit pas ne la
/// garde donc **jamais** : outil absent = refus (`NotLaunched`) ; annulation et panne
/// interne se propagent ; échec, sortie démesurée ou échéance = niveau non mesuré
/// (`ShortRetryFailed`, son gardé sans gain avec avis), sans entrée au cache.
pub(super) fn short_run_result(report: ToolReport) -> Result<Option<String>, LoudnessOutcome> {
    match interruption(report.outcome) {
        Some(
            stopped @ (LoudnessOutcome::NotLaunched
            | LoudnessOutcome::Cancelled
            | LoudnessOutcome::Internal),
        ) => Err(stopped),
        Some(_) => Err(LoudnessOutcome::ShortRetryFailed),
        None if report.outcome == ToolOutcome::Succeeded => Ok(Some(report.stderr)),
        None => Err(LoudnessOutcome::ShortRetryFailed),
    }
}

pub(super) fn compute(job: &Job, cancel: &AtomicBool) -> LoudnessOutcome {
    let args = with_stream_rank(ebur128_args(&job.source, &job.filters), job.stream_rank);
    let report = launch(job, args, cancel);
    let first = match first_measure(&report) {
        Ok(first) => first,
        Err(outcome) => return outcome,
    };
    let refined = refine_short_signal(first, &job.source, &job.filters, |short_args| {
        let report = launch(
            job,
            with_stream_rank(short_args.to_vec(), job.stream_rank),
            cancel,
        );
        short_run_result(report)
    });
    match refined {
        Ok(measure) => measured_or_silent(measure),
        Err(stopped) => stopped,
    }
}
