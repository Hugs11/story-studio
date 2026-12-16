//! Analyse d'un son : un seul décodage pour la validation, l'écrêtage, les
//! informations de flux et l'enveloppe des bords (passe A), puis une passe EBU
//! R128 séparée seulement si un niveau est demandé (passe B).
//!
//! Les résultats se gardent dans un cache mémoire à tâches partagées : un même
//! contenu n'est jamais analysé deux fois en même temps, un demandeur qui annule
//! s'en détache, et la tâche n'est annulée que si plus personne ne l'attend.

mod cache;
mod context;
mod envelope;
mod loudness_pass;
mod mono_pcm;
mod mono_source;
mod pass_a;
mod session;
mod stream_info;
mod tasks;
mod types;

// Source intégrale obtenue par git show aa0fcbae, sans adaptation.
#[cfg(test)]
#[path = "tests/reference/pass_a_aa0fcbae.rs"]
mod pass_a_reference;

#[cfg(test)]
mod tests;

use std::sync::Arc;

#[allow(unused_imports)]
pub(crate) use cache::DISK_CACHE_DIR;
#[allow(unused_imports)]
pub(crate) use context::{AnalysisContext, FfmpegIdentity};
#[allow(unused_imports)]
pub(crate) use envelope::CompactEnvelope;
pub(crate) use session::SoundAnalysisState;
#[cfg(test)]
pub(crate) use stream_info::{parse_audio_stream, parse_duration};
// Interface destinée aux consommateurs à venir : certains types ne sont pas encore
// nommés hors de ce module.
#[allow(unused_imports)]
pub(crate) use types::{
    AnalysisError, AnalysisRequest, ClipStats, Decodability, DownmixLaw, LoudnessMeasure,
    LoudnessMode, LoudnessOutcome, MeasureSet, MonoSums, RawIssue, Sharing, SoundAnalysis,
    StreamInfo, ANALYSIS_VERSION,
};

use tasks::{TaskKey, TaskValue, WorkOutput};

/// Décide la loi sur la source native, puis refait les mesures sous cette loi
/// avant que les consommateurs ne décident bords ou gain. Les deux passes ont
/// des clés distinctes ; la branche native conserve le verdict d'origine.
pub(crate) fn analyze_for_plan(
    ctx: &AnalysisContext,
    req: &AnalysisRequest,
    should_cancel: &(dyn Fn() -> bool + Sync),
) -> Result<Arc<SoundAnalysis>, AnalysisError> {
    let analysis = analyze(ctx, req, should_cancel)?;
    let downmix = DownmixLaw::for_verdict(analysis.mono_assessment().verdict);
    if downmix == DownmixLaw::PolarityFold && analysis.downmix != downmix {
        analyze(ctx, &AnalysisRequest { downmix, ..*req }, should_cancel)
    } else {
        Ok(analysis)
    }
}

/// Analyse d'un son, servie par le cache de session quand l'entrée couvre les
/// mesures demandées.
pub(crate) fn analyze(
    ctx: &AnalysisContext,
    req: &AnalysisRequest,
    should_cancel: &(dyn Fn() -> bool + Sync),
) -> Result<Arc<SoundAnalysis>, AnalysisError> {
    if should_cancel() {
        return Err(AnalysisError::Cancelled);
    }
    let mut required = req.measures;
    required.mono_sums |= ctx.mono_enabled;
    let job = pass_a::Job {
        ffmpeg: ctx.ffmpeg.clone(),
        source: req.source.to_path_buf(),
        stream_rank: req.stream_rank,
        downmix: req.downmix,
        launches: ctx.launches.clone(),
        decode_started: ctx.decode_started.clone(),
        #[cfg(test)]
        input_options: ctx.input_options.clone(),
    };
    let key = TaskKey::Analysis(ctx.analysis_key(req.content_sha256, req.stream_rank, req.downmix));
    let disk = ctx.disk.clone();
    let disk_key = key.clone();
    let write = req.sharing == Sharing::Shared;
    // Shared exige déjà un instantané immuable haché par l'appelant.
    let immutable = req.sharing == Sharing::Shared;
    #[cfg(test)]
    let reference = ctx.reference_pass_a;
    let value = ctx.engine.acquire(
        key,
        required,
        req.sharing,
        req.deadline,
        should_cancel,
        move |measures, cancel| {
            cache::through_disk(disk.as_ref(), &disk_key, write, measures, |measures| {
                #[cfg(test)]
                if reference {
                    let job = pass_a_reference::Job {
                        ffmpeg: job.ffmpeg,
                        source: job.source,
                        stream_rank: job.stream_rank,
                        downmix: job.downmix,
                        launches: job.launches,
                        decode_started: job.decode_started,
                        input_options: job.input_options,
                    };
                    return pass_a_reference::compute(&job, measures, cancel).map(|analysis| {
                        WorkOutput { value: TaskValue::Analysis(Arc::new(analysis)), cacheable: true }
                    });
                }
                let proven_mono = measures.mono_sums
                    && mono_source::can_skip_native(&job.source, job.stream_rank, immutable);
                pass_a::compute_native(&job, measures, cancel, !proven_mono).map(|analysis| {
                    let cacheable = !measures.mono_sums || analysis.mono.is_some()
                        || analysis.stream.as_ref().and_then(|s| s.channel_count) == Some(1);
                    if !cacheable {
                        log::info!(target: "audio_norm", "mono PCM unavailable: Unknown, no notice");
                    }
                    WorkOutput { value: TaskValue::Analysis(Arc::new(analysis)), cacheable }
                })
            })
        },
    )?;
    match value {
        TaskValue::Analysis(analysis) => Ok(analysis),
        TaskValue::Loudness(_) => Err(AnalysisError::Internal),
    }
}

/// Passe B : niveau EBU R128 du son une fois les filtres de mesure appliqués.
/// `measure_filters` : la chaîne exacte de l'appelant (bords retirés,
/// rabattement…), qui entre telle quelle dans la clé.
pub(crate) fn loudness(
    ctx: &AnalysisContext,
    analysis: &SoundAnalysis,
    req: &AnalysisRequest,
    measure_filters: &[String],
    mode: LoudnessMode,
    should_cancel: &(dyn Fn() -> bool + Sync),
) -> LoudnessOutcome {
    if should_cancel() {
        return LoudnessOutcome::Cancelled;
    }
    let job = loudness_pass::Job {
        #[cfg(test)]
        probe: ctx.loudness_probe.clone(),
        ffmpeg: ctx.ffmpeg.clone(),
        source: req.source.to_path_buf(),
        stream_rank: req.stream_rank,
        filters: measure_filters.to_vec(),
        launches: ctx.launches.clone(),
        #[cfg(test)]
        input_options: ctx.input_options.clone(),
    };
    let key = TaskKey::Loudness(loudness_pass::LoudnessKey {
        analysis: ctx.analysis_key(req.content_sha256, req.stream_rank, analysis.downmix),
        filters: measure_filters.join(","),
        mode,
    });
    let disk = ctx.disk.clone();
    let disk_key = key.clone();
    let write = req.sharing == Sharing::Shared;
    let result = ctx.engine.acquire(
        key,
        MeasureSet::BASE,
        req.sharing,
        req.deadline,
        should_cancel,
        move |measures, cancel| {
            cache::through_disk(disk.as_ref(), &disk_key, write, measures, |_| {
                let outcome = loudness_pass::compute(&job, cancel);
                // Source disparue pendant la mesure (instantané effacé par une autre
                // opération) : un échec n'est pas un fait sur le média.
                if !job.source.exists()
                    && !matches!(
                        outcome,
                        LoudnessOutcome::Measured(_) | LoudnessOutcome::Silent(_)
                    )
                {
                    return Err(AnalysisError::SourceGone);
                }
                let cacheable = loudness_pass::is_cacheable(&outcome);
                Ok(WorkOutput {
                    value: TaskValue::Loudness(outcome),
                    cacheable,
                })
            })
        },
    );
    match result {
        Ok(TaskValue::Loudness(outcome)) => outcome,
        Ok(TaskValue::Analysis(_)) | Err(AnalysisError::Internal) => LoudnessOutcome::Internal,
        Err(AnalysisError::NotLaunched) => LoudnessOutcome::NotLaunched,
        Err(AnalysisError::TimedOut) => LoudnessOutcome::TimedOut,
        Err(AnalysisError::Interrupted) => LoudnessOutcome::Interrupted,
        Err(AnalysisError::Cancelled) => LoudnessOutcome::Cancelled,
        Err(AnalysisError::OutputLimit) => LoudnessOutcome::OutputLimit,
        Err(AnalysisError::SourceGone) => LoudnessOutcome::Internal,
    }
}
