//! Reuses the existing asset inventory, conversion plans and bundled FFmpeg.
//! Device image plans use the same inventory, executor and output oracle.
use super::{check, failure, PrepStep, Result};
use crate::native_pack::{
    advanced_export::AdvancedExportError, persistence::AdvancedMediaBinding,
    prepare_storyteller_assets_from_generation, ExecutorOutputs, MediaCause, MediaKind,
    StoryDocument,
};
use crate::support::audio_norm::analysis::AnalysisContext;
use crate::support::user_message::{codes, UserMessage};
use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    sync::atomic::AtomicBool,
};

#[cfg(test)]
pub(super) fn prepare(
    document: &StoryDocument,
    bindings: &[AdvancedMediaBinding],
    analysis: &AnalysisContext,
    owned: &Path,
    cancel: &AtomicBool,
    on_step: &mut dyn FnMut(PrepStep),
) -> Result<(HashMap<String, PathBuf>, Vec<UserMessage>)> {
    prepare_from_generation(
        document,
        bindings,
        analysis,
        &ExecutorOutputs::none(),
        owned,
        cancel,
        on_step,
    )
}

/// Same preparation for a document whose sounds the executor of this generation just wrote:
/// those in `outputs` are copied without a control decode (see `ExecutorOutputs`).
pub(super) fn prepare_from_generation(
    document: &StoryDocument,
    bindings: &[AdvancedMediaBinding],
    analysis: &AnalysisContext,
    outputs: &ExecutorOutputs,
    owned: &Path,
    cancel: &AtomicBool,
    on_step: &mut dyn FnMut(PrepStep),
) -> Result<(HashMap<String, PathBuf>, Vec<UserMessage>)> {
    check(cancel)?;
    if document
        .stage_nodes
        .iter()
        .all(|s| s.image.value().is_none() && s.audio.value().is_none_or(|r| r.is_empty()))
    {
        return Ok((HashMap::new(), Vec::new()));
    }
    let ffmpeg = crate::support::ffmpeg::get_ffmpeg_path().map_err(UserMessage::from)?;
    let prepared = prepare_storyteller_assets_from_generation(
        document,
        bindings,
        &owned.join("assets"),
        &ffmpeg,
        analysis,
        outputs,
        Some(cancel),
        // Sounds win when both kinds are re-encoded: one label, the heavier work.
        &mut |notice| {
            on_step(if notice.audio {
                PrepStep::ConvertingSounds
            } else {
                PrepStep::ConvertingImages
            })
        },
    );
    // Priorité à l'annulation, y compris si une tâche en cours a échoué.
    check(cancel)?;
    let prepared = prepared
        .map_err(|e| {
            let detail = format!("{e:?}");
            preparation_refusal(document, &e.into()).unwrap_or_else(|| failure(detail))
        })?
        .ok_or_else(|| UserMessage::new(codes::GENERATION_CANCELLED))?;
    let mut paths = HashMap::new();
    for destination in prepared.destinations {
        check(cancel)?;
        let entry = prepared
            .archive_entries
            .iter()
            .find(|e| e.archive_name == destination.archive_name)
            .ok_or_else(|| failure("missing converted media"))?;
        paths.insert(destination.asset_ref, entry.output_path.clone());
    }
    let notices = prepared
        .audio_warnings
        .into_iter()
        .map(|warning| UserMessage::from(warning.message))
        .collect();
    Ok((paths, notices))
}

/// Describe the unavailable content with an author label where possible.
/// Access and tool failures retain their existing diagnostics.
pub(super) fn preparation_refusal(
    document: &StoryDocument,
    error: &AdvancedExportError,
) -> Option<UserMessage> {
    let AdvancedExportError::MediaUnavailable { entries } = error else {
        return None;
    };
    let entry = entries.iter().find(|entry| {
        matches!(
            entry.cause,
            MediaCause::Undecodable | MediaCause::ValidationFailed | MediaCause::Empty
        )
    })?;
    let screen = entry.stage_ids.iter().find_map(|id| {
        document
            .stage_nodes
            .iter()
            .find(|stage| &stage.uuid == id)
            .and_then(|stage| stage.name.value())
            .map(|name| name.trim())
            .filter(|name| !name.is_empty())
    });
    let image = entry.kind == MediaKind::Image;
    Some(match (image, screen) {
        (true, Some(screen)) => {
            UserMessage::new(codes::STORYTELLER_IMAGE_UNREADABLE).param("screen", screen)
        }
        (true, None) => UserMessage::new(codes::STORYTELLER_IMAGE_UNREADABLE_UNNAMED),
        (false, Some(screen)) => {
            UserMessage::new(codes::STORYTELLER_SOUND_UNREADABLE).param("screen", screen)
        }
        (false, None) => UserMessage::new(codes::STORYTELLER_SOUND_UNREADABLE_UNNAMED),
    })
}
