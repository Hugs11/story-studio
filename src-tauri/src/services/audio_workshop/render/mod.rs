//! Rendu bloquant du profil v1. Le propriétaire du chemin de sortie gère
//! la suppression en cas d'erreur et la publication après succès.

mod ffmpeg;
pub(crate) mod mix;

#[cfg(test)]
pub(in super::super) mod ffmpeg_tests;
#[cfg(test)]
mod measure_tests;
#[cfg(test)]
mod mix_tests;

use std::collections::HashMap;
use std::fs::File;
use std::io;
use std::path::{Path, PathBuf};
use std::process::ExitStatus;
use std::sync::atomic::{AtomicBool, Ordering};

use super::provider::{ProviderError, WorkCache, WorkProvider};
use super::recipe::{Recipe, RecipeError, Source};
use super::source::{FfmpegIdentity, SourceStatus};
use crate::support::user_message::{codes, UserMessage};
pub(super) use ffmpeg::{measure_source, Process, SourceMeasurement};
use ffmpeg::{DecoderProvider, Encoder};
pub(crate) use ffmpeg::{KillSwitch, Reaped};
use mix::{FrameProvider, Mixer};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum RenderStage {
    Decode,
    Encode,
}

// Les détails sous `allow` ne sont lus que par `Debug` (détail des erreurs de la sortie audio,
// journal du cache de travail), une lecture que le compilateur ne compte pas.
#[derive(Debug)]
pub(crate) enum RenderError {
    InvalidRecipe(#[allow(dead_code)] RecipeError),
    EmptyOutput,
    Cancelled,
    UnresolvedSource(#[allow(dead_code)] String),
    SourceCheck {
        path: String,
        status: SourceStatus,
    },
    #[allow(dead_code)]
    DecodeOrder {
        block_id: String,
        /// Prochaine trame attendue, ou `None` si le bloc a été clôturé.
        expected: Option<u64>,
        actual: u64,
    },
    Io {
        #[allow(dead_code)]
        stage: RenderStage,
        error: io::Error,
    },
    Ffmpeg {
        stage: RenderStage,
        status: ExitStatus,
        stderr: String,
    },
}

impl RenderError {
    pub(crate) fn user_message(&self) -> UserMessage {
        if let Self::SourceCheck { path, status } = self {
            if let Some(message) = status.user_message(path) {
                return message;
            }
        }
        let message = UserMessage::new(codes::AUDIO_WORKSHOP_CHECK_FAILED);
        match self {
            Self::Io { error, .. } => Self::with_io_detail(message, error),
            Self::Ffmpeg {
                stage,
                status,
                stderr,
            } => {
                log::warn!("Atelier audio FFmpeg {stage:?} ({status}) : {stderr}");
                message
            }
            _ => message,
        }
    }

    pub(crate) fn with_io_detail(message: UserMessage, error: &io::Error) -> UserMessage {
        let code = match error.kind() {
            io::ErrorKind::NotFound => codes::AUDIO_WORKSHOP_FILE_NOT_FOUND,
            io::ErrorKind::PermissionDenied => codes::AUDIO_WORKSHOP_ACCESS_DENIED,
            _ => return message,
        };
        message.with_detail(UserMessage::new(code).into_transport())
    }
}

#[derive(Debug, Default, PartialEq, Eq)]
pub(crate) struct RenderReport {
    pub frames_written: u64,
    pub channels: usize,
    pub clipped_samples: u64,
}

pub(super) fn check_cancelled(cancelled: &AtomicBool) -> Result<(), RenderError> {
    if cancelled.load(Ordering::Relaxed) {
        Err(RenderError::Cancelled)
    } else {
        Ok(())
    }
}

impl From<ProviderError> for RenderError {
    fn from(error: ProviderError) -> Self {
        let other = |message: String| Self::Io {
            stage: RenderStage::Decode,
            error: io::Error::other(message),
        };
        match error {
            ProviderError::Cancelled => Self::Cancelled,
            ProviderError::UnresolvedSource(id) => Self::UnresolvedSource(id),
            ProviderError::SourceChanged(path) => Self::SourceCheck {
                path,
                status: SourceStatus::SourceChanged,
            },
            ProviderError::Io(error) => Self::Io {
                stage: RenderStage::Decode,
                error,
            },
            ProviderError::Decode(error) => error,
            other_error @ (ProviderError::OutOfRange { .. } | ProviderError::NotReady) => {
                other(format!("{other_error:?}"))
            }
        }
    }
}

/// Appeler depuis un fil de travail. `output` doit être disponible à la
/// création. L'appelant retire la sortie provisoire en cas d'erreur ou d'annulation.
/// Les sources sont décodées depuis leur original.
pub(super) fn render_recipe<'a>(
    recipe: &Recipe,
    ffmpeg: &Path,
    resolve_source: impl FnMut(&Source) -> Option<PathBuf>,
    output: impl Into<RenderOutput<'a>>,
    cancelled: &AtomicBool,
) -> Result<RenderReport, RenderError> {
    let paths = verify_sources(recipe, ffmpeg, resolve_source, cancelled)?;
    let report = render_verified_recipe(
        recipe,
        ffmpeg,
        |source| paths.get(source.id.as_str()).cloned(),
        output,
        cancelled,
    )?;
    recheck_sources(recipe, &paths, cancelled)?;
    Ok(report)
}

/// Même rendu, lu depuis la copie de travail de `cache` quand elle sert la
/// fenêtre (sinon décodage direct). Mêmes garanties que depuis les originaux :
/// identité forte (SHA-256) vérifiée avant et après, puisque la copie est
/// identifiée par l'empreinte de sa source ; les trames de la copie égalent au
/// bit près celles du tube direct (preuve : tests du fournisseur et du publieur).
pub(super) fn render_recipe_from_work_copy<'a>(
    recipe: &Recipe,
    ffmpeg: &Path,
    resolve_source: impl FnMut(&Source) -> Option<PathBuf>,
    cache: &WorkCache,
    output: impl Into<RenderOutput<'a>>,
    cancelled: &AtomicBool,
) -> Result<RenderReport, RenderError> {
    let paths = verify_sources(recipe, ffmpeg, resolve_source, cancelled)?;
    let provider = WorkProvider::new(
        cache,
        ffmpeg,
        |source: &Source| paths.get(source.id.as_str()).cloned(),
        cancelled,
    );
    let report = render_with_provider(recipe, ffmpeg, provider, output.into(), cancelled)?;
    recheck_sources(recipe, &paths, cancelled)?;
    Ok(report)
}

/// Identité forte de chaque source (empreinte du contenu, compatibilité du
/// décodeur) avant tout rendu.
fn verify_sources(
    recipe: &Recipe,
    ffmpeg: &Path,
    mut resolve_source: impl FnMut(&Source) -> Option<PathBuf>,
    cancelled: &AtomicBool,
) -> Result<HashMap<String, PathBuf>, RenderError> {
    check_cancelled(cancelled)?;
    recipe.validate().map_err(RenderError::InvalidRecipe)?;
    let mut paths = HashMap::new();
    if !recipe.sources.is_empty() {
        let decoder = FfmpegIdentity::read(ffmpeg, cancelled)?;
        for source in &recipe.sources {
            let path = resolve_source(source)
                .ok_or_else(|| RenderError::UnresolvedSource(source.id.clone()))?;
            let status = source.check_with_decoder(&path, ffmpeg, &decoder, cancelled)?;
            if matches!(
                status,
                SourceStatus::SourceChanged | SourceStatus::DecodeChanged
            ) {
                return Err(RenderError::SourceCheck {
                    path: source.path.clone(),
                    status,
                });
            }
            paths.insert(source.id.clone(), path);
        }
    }
    Ok(paths)
}

/// Le fichier de sortie est encore provisoire : relever aussi un remplacement
/// de source pendant un rendu long avant que l'appelant puisse publier.
fn recheck_sources(
    recipe: &Recipe,
    paths: &HashMap<String, PathBuf>,
    cancelled: &AtomicBool,
) -> Result<(), RenderError> {
    for source in &recipe.sources {
        let path = &paths[source.id.as_str()];
        if super::source::sha256_file(path, cancelled)? != source.identity.sha256 {
            return Err(RenderError::SourceCheck {
                path: source.path.clone(),
                status: SourceStatus::SourceChanged,
            });
        }
    }
    Ok(())
}

pub(super) enum RenderOutput<'a> {
    New(&'a Path),
    Reserved(File),
}

impl<'a, P: AsRef<Path> + ?Sized> From<&'a P> for RenderOutput<'a> {
    fn from(path: &'a P) -> Self {
        Self::New(path.as_ref())
    }
}

impl From<File> for RenderOutput<'_> {
    fn from(file: File) -> Self {
        Self::Reserved(file)
    }
}

fn render_verified_recipe<'a>(
    recipe: &Recipe,
    ffmpeg: &Path,
    resolve_source: impl FnMut(&Source) -> Option<PathBuf>,
    output: impl Into<RenderOutput<'a>>,
    cancelled: &AtomicBool,
) -> Result<RenderReport, RenderError> {
    let provider = DecoderProvider::new(ffmpeg, resolve_source, cancelled);
    render_with_provider(recipe, ffmpeg, provider, output.into(), cancelled)
}

fn render_with_provider<P>(
    recipe: &Recipe,
    ffmpeg: &Path,
    mut provider: P,
    output: RenderOutput<'_>,
    cancelled: &AtomicBool,
) -> Result<RenderReport, RenderError>
where
    P: FrameProvider,
    RenderError: From<P::Error>,
{
    check_cancelled(cancelled)?;
    let mixer = Mixer::new(recipe).map_err(RenderError::InvalidRecipe)?;
    if recipe.length == 0 {
        return Err(RenderError::EmptyOutput);
    }
    let mut window = mixer.window(0..recipe.length).expect("recette validée");
    let mut encoder = Encoder::open(ffmpeg, output, mixer.channels())?;
    let mut report = RenderReport {
        channels: mixer.channels(),
        ..RenderReport::default()
    };
    let mut samples = Vec::new();
    loop {
        check_cancelled(cancelled)?;
        let Some(chunk) = window.next_chunk(&mut provider, &mut samples)? else {
            break;
        };
        check_cancelled(cancelled)?;
        encoder.write(report.frames_written, &samples, cancelled)?;
        report.frames_written += chunk.frames;
        report.clipped_samples += chunk.clipped_samples;
    }
    encoder.finish(cancelled)?;
    Ok(report)
}

#[cfg(test)]
mod message_tests {
    use super::*;

    #[test]
    fn missing_source_has_no_internal_debug_detail() {
        let error = RenderError::Io {
            stage: RenderStage::Decode,
            error: io::Error::from(io::ErrorKind::NotFound),
        };
        let message = error.user_message();
        assert_eq!(message.code, codes::AUDIO_WORKSHOP_CHECK_FAILED);
        let detail: UserMessage = serde_json::from_str(message.detail.as_deref().unwrap()).unwrap();
        assert_eq!(detail.code, codes::AUDIO_WORKSHOP_FILE_NOT_FOUND);
        assert_eq!(detail.detail, None);
    }

    #[test]
    fn io_detail_does_not_expose_internal_errors() {
        let message = RenderError::with_io_detail(
            UserMessage::new(codes::AUDIO_WORKSHOP_CHECK_FAILED),
            &io::Error::other("internal provider state"),
        );
        assert_eq!(message.detail, None);
    }

    #[test]
    fn ffmpeg_diagnostic_stays_out_of_the_notification() {
        let message = RenderError::Ffmpeg {
            stage: RenderStage::Decode,
            status: ExitStatus::default(),
            stderr: "  Invalid data found when processing input\n".into(),
        }
        .user_message();
        assert_eq!(message.code, codes::AUDIO_WORKSHOP_CHECK_FAILED);
        assert_eq!(message.detail, None);
    }
}
