//! Read-only analysis of the current source. Clipping detection can extend this
//! report later, independently of the harmonization decision.
//!
//! La pastille lit l'analyse unique d'un son : la passe A (validation, enveloppe
//! des bords, écrêtage) puis la passe B (EBU R128, mode `Level`) sur les filtres
//! d'aujourd'hui. Elle mesure le **fichier vivant** : jamais d'écriture au cache
//! partagé (`Sharing::LocalOnly`), sous une clé synthétique que lui donne
//! l'appelant (voir `commands::audio_level`).
use std::path::Path;
use std::time::{Duration, Instant};

use crate::support::user_message::{codes, UserMessage};
use serde::Serialize;

use super::analysis::{
    analyze_for_plan, loudness, AnalysisContext, AnalysisError, AnalysisRequest, Decodability,
    DownmixLaw, LoudnessMode, LoudnessOutcome, MeasureSet, Sharing,
};
use super::{
    build_edge_silence_filters_with_targets, harmonization_notice, plan_loudness_fix, EdgeMeasure,
};

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AudioLevelReport {
    // Same unmeasurable-loudness decision as generation's AUDIO_SILENT_KEPT notice.
    pub silent: bool,
    pub mono_notice: Option<&'static str>,
    // JSON has no infinity: null means that this level cannot be established.
    pub integrated_lufs: Option<f64>,
    pub true_peak_db: Option<f64>,
    pub notice: Option<&'static str>,
}

/// Same pre-filters as native_pack/assets/audio::loudness_measure_filters.
/// That module is private: reuse its underlying shared builder, with zero
/// output targets (targets affect only post_filters, never this measurement).
fn loudness_measure_filters(edges: Option<(f64, f64)>, downmix: DownmixLaw) -> Vec<String> {
    let mut filters = edges
        .map(|(leading, trailing)| {
            build_edge_silence_filters_with_targets(leading, trailing, 0.0, 0.0).pre_filters
        })
        .unwrap_or_default();
    filters.push(downmix.filter().to_string());
    filters
}

/// Le niveau est illisible : le son sera gardé tel quel à la génération, sans
/// harmonisation (même décision que `AUDIO_LEVEL_UNMEASURED_KEPT`). Aucune valeur.
fn unmeasured() -> AudioLevelReport {
    AudioLevelReport {
        silent: false,
        mono_notice: None,
        integrated_lufs: None,
        true_peak_db: None,
        notice: Some(codes::AUDIO_LEVEL_UNMEASURED_KEPT),
    }
}

fn abandoned(reason: &str) -> String {
    UserMessage::new(codes::FILES_TASK_ABANDONED)
        .param("error", reason)
        .into_transport()
}

fn not_launched() -> String {
    UserMessage::new(codes::AUDIO_ASSEMBLY_FFMPEG_START_FAILED)
        .param("error", "ffmpeg could not be launched")
        .into_transport()
}

/// Une erreur d'analyse n'est jamais un fait sur le média : aucun verdict.
fn analysis_failure(error: AnalysisError) -> String {
    match error {
        AnalysisError::NotLaunched => not_launched(),
        AnalysisError::TimedOut | AnalysisError::OutputLimit => {
            abandoned("audio measurement deadline or output limit exceeded")
        }
        AnalysisError::Interrupted
        | AnalysisError::Cancelled
        | AnalysisError::Internal
        | AnalysisError::SourceGone => abandoned("audio analysis interrupted"),
    }
}

fn tool_failed(tail: &str) -> String {
    UserMessage::new(codes::FILES_EBUR128_AUDIO_MEASUREMENT_FAILED)
        .param("toolError", tail)
        .into_transport()
}

/// `key` : clé de contenu **synthétique** de la source vivante (la pastille ne lit
/// pas le fichier entier). Elle ne s'écrit jamais au cache partagé.
#[cfg(test)]
pub(crate) fn measure_audio_level(
    ctx: &AnalysisContext,
    path: &Path,
    key: [u8; 32],
) -> Result<AudioLevelReport, String> {
    measure_audio_level_cancellable(ctx, path, key, &|| false)
}

pub(crate) fn measure_audio_level_cancellable(
    ctx: &AnalysisContext,
    path: &Path,
    key: [u8; 32],
    should_cancel: &(dyn Fn() -> bool + Sync),
) -> Result<AudioLevelReport, String> {
    // One generous 15-minute budget for both passes, including long audiobook
    // sources and slow machines; no duration probe can itself hang beforehand.
    let request = AnalysisRequest {
        source: path,
        content_sha256: key,
        stream_rank: None,
        measures: MeasureSet::WITH_ENVELOPE,
        downmix: DownmixLaw::Ordinary,
        sharing: Sharing::LocalOnly,
        deadline: Instant::now() + Duration::from_secs(900),
    };
    let analysis = analyze_for_plan(ctx, &request, should_cancel).map_err(analysis_failure)?;
    // Un son illisible ou vide n'a pas de verdict : la génération le refuse déjà
    // avec son propre message.
    if let Decodability::Rejected { permissive } = &analysis.decodability {
        return Err(tool_failed(&permissive.detail));
    }
    let edges = match analysis.edges() {
        Some(EdgeMeasure::Measured { leading, trailing }) => Some((leading, trailing)),
        Some(EdgeMeasure::AllSilence | EdgeMeasure::Unreadable) | None => None,
    };
    let filters = loudness_measure_filters(edges, analysis.downmix);
    let mut report = report_of(loudness(
        ctx,
        &analysis,
        &request,
        &filters,
        LoudnessMode::Level,
        should_cancel,
    ))?;
    report.mono_notice = analysis.mono_assessment().verdict.notice_code();
    Ok(report)
}

/// La décision de la pastille sur l'issue de la passe B : verdict, silence, niveau non mesuré
/// (avis jaune) ou erreur sans verdict.
fn report_of(outcome: LoudnessOutcome) -> Result<AudioLevelReport, String> {
    let measure = match outcome {
        LoudnessOutcome::Measured(measure) | LoudnessOutcome::Silent(measure) => measure,
        LoudnessOutcome::SummaryMissing | LoudnessOutcome::ShortRetryFailed => {
            return Ok(unmeasured())
        }
        LoudnessOutcome::ToolFailed { tail } => return Err(tool_failed(&tail)),
        LoudnessOutcome::NotLaunched => return Err(not_launched()),
        LoudnessOutcome::TimedOut | LoudnessOutcome::OutputLimit => {
            return Err(abandoned(
                "audio measurement deadline or output limit exceeded",
            ))
        }
        LoudnessOutcome::Interrupted | LoudnessOutcome::Cancelled | LoudnessOutcome::Internal => {
            return Err(abandoned("audio analysis interrupted"))
        }
    };
    let silent = measure.is_silent();
    if !(silent || measure.integrated_lufs.is_finite() && measure.true_peak_db.is_finite()) {
        // Niveau non fini sans être un silence numérique (−∞) : aucune mesure.
        return Ok(unmeasured());
    }
    let action = plan_loudness_fix(measure.integrated_lufs, measure.true_peak_db);
    let notice = harmonization_notice(measure.integrated_lufs, &action);
    Ok(AudioLevelReport {
        silent,
        mono_notice: None,
        integrated_lufs: measure
            .integrated_lufs
            .is_finite()
            .then_some(measure.integrated_lufs),
        true_peak_db: measure
            .true_peak_db
            .is_finite()
            .then_some(measure.true_peak_db),
        notice: if silent {
            None
        } else {
            notice.map(|notice| notice.code)
        },
    })
}

#[cfg(test)]
pub(super) mod legacy;
#[cfg(test)]
mod tests;
