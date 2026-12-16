//! Préparation d'un son pour les menus et le Simplifié, sur l'analyse d'un son.
//!
//! Même chaîne que le graphe, sans barrière entre ses étapes : pour chaque son,
//! instantané copié et haché en une lecture, analyse (`sound_facts`), plan pur
//! (`plan_audio`), puis exécution par `TaskExecutor` (clé de tâche = instantané et
//! plan). Deux sons de même contenu et de même plan partagent donc un instantané,
//! une analyse et un encodage ; la sortie se relit à son adresse, jamais au retour
//! de l'exécution.
//!
//! Les refus gardent les codes que l'auteur voit déjà ; seule la règle qui décide du
//! refus d'un son illisible devient celle du graphe (`classify`).

use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, OnceLock};

use crate::support::audio_norm::analysis::AnalysisContext;
use crate::support::audio_norm::HarmonizationNotice;
use crate::support::user_message::{codes, generation_cancelled, MessageLabel, UserMessage};

use super::super::{CanonicalOptions, NativeGenerationWarning};
use super::advanced::executor::{ExecutionFailure, TaskExecutor};
use super::advanced::inventory::{copy_and_hash, CopyFailure};
use super::advanced::plan::{
    facts_failure, plan_audio, AdvancedAudioOptions, AudioPlanOptions, ConversionPlan,
    ConversionTask, PlanFailure,
};
use super::advanced::probe::DEFAULT_TOOL_DEADLINE;
use super::advanced::sound_settings;
use super::advanced::workspace::AdvancedWorkspace;
use super::advanced::MediaCause;
use super::audio::{audio_level_unmeasured_warning, audio_silent_warning, harmonization_warning};
use super::sound_facts::{gather_audio_facts, SoundSource};
use crate::services::project_files::validate_existing_file_path;

/// Ce que partagent tous les sons d'une préparation.
pub(crate) struct MenuSounds<'a> {
    pub(crate) analysis: &'a AnalysisContext,
    pub(crate) workspace: &'a AdvancedWorkspace,
    pub(crate) executor: &'a TaskExecutor<'a>,
    snapshots: SnapshotMemo,
}

impl<'a> MenuSounds<'a> {
    pub(crate) fn new(
        analysis: &'a AnalysisContext,
        workspace: &'a AdvancedWorkspace,
        executor: &'a TaskExecutor<'a>,
    ) -> Self {
        Self {
            analysis,
            workspace,
            executor,
            snapshots: SnapshotMemo::default(),
        }
    }
}

/// Échec de la copie d'une source, gardé sans rôle : chaque demandeur le nomme à son tour.
#[derive(Clone)]
enum SnapshotFailure {
    Read(String),
    Write { path: String, message: String },
}

type SnapshotCell = OnceLock<Result<String, SnapshotFailure>>;

/// Un fichier source n'est copié et haché qu'une fois par préparation, quel que soit le
/// nombre de rôles qui le désignent : les autres attendent la fin de la première copie.
#[derive(Default)]
struct SnapshotMemo {
    entries: Mutex<HashMap<PathBuf, Arc<SnapshotCell>>>,
    copies: AtomicUsize,
}

pub(crate) struct SoundRequest<'a> {
    pub(crate) source_path: &'a str,
    pub(crate) role: &'a str,
    pub(crate) label: &'a MessageLabel,
    pub(crate) options: &'a CanonicalOptions,
    pub(crate) leading_silence_sec: f64,
    pub(crate) trailing_silence_sec: f64,
}

/// Un son préparé : l'adresse de sa sortie et ce qu'il faut dire à l'auteur.
pub(crate) struct PreparedSound {
    pub(crate) mono: crate::support::audio_norm::mono_compat::MonoVerdict,
    pub(crate) task_key: String,
    /// Les trames sont copiées sans ré-encodage.
    pub(crate) verbatim: bool,
    pub(crate) silent: bool,
    pub(crate) level_unmeasured: bool,
    pub(crate) notice: Option<HarmonizationNotice>,
    /// Chaîne de filtres de l'encodage (relevée par les tests de loi).
    #[cfg(test)]
    pub(crate) filters: Option<String>,
}

fn last_line(detail: &str) -> String {
    detail
        .lines()
        .rev()
        .find(|line| !line.trim().is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| UserMessage::new(codes::FFMPEG_UNKNOWN_ERROR).into_transport())
}

fn prepare_failed(role: &str, detail: &str) -> String {
    UserMessage::new(codes::GENERATION_AUDIO_PREPARE_FAILED)
        .param("role", role.to_string())
        .param("summary", last_line(detail))
        .with_detail(detail.to_string())
        .into_transport()
}

fn read_failed(reason: &str) -> String {
    UserMessage::new(codes::GENERATION_AUDIO_VERBATIM_READ_FAILED)
        .param("reason", reason.to_string())
        .with_detail(reason.to_string())
        .into_transport()
}

/// La source ne se lit pas : même message que le staging des autres médias.
fn source_unreadable(role: &str, reason: &str) -> String {
    UserMessage::new(codes::FILES_NAMED_FILE_READ_FAILED)
        .param("role", role.to_string())
        .param("reason", reason.to_string())
        .with_detail(reason.to_string())
        .into_transport()
}

/// Notre espace de travail ne s'écrit pas : même message que le staging des autres médias.
fn workspace_write_failed(path: &Path, reason: &str) -> String {
    UserMessage::new(codes::GENERATION_PREPARED_ASSET_WRITE_FAILED)
        .param("staged_path", path.display().to_string())
        .param("reason", reason.to_string())
        .with_detail(reason.to_string())
        .into_transport()
}

fn is_transported(message: &str) -> bool {
    serde_json::from_str::<UserMessage>(message).is_ok()
}

fn ffmpeg_missing() -> String {
    UserMessage::new(codes::GENERATION_AUDIO_FFMPEG_MISSING).into_transport()
}

/// Copie la source dans l'espace de travail à une adresse dérivée de son contenu.
/// Deux sons au même contenu partagent le même instantané, même lancés ensemble ; un même
/// fichier désigné par plusieurs rôles n'est copié et haché qu'une fois.
fn snapshot_memoized(
    memo: &SnapshotMemo,
    workspace: &AdvancedWorkspace,
    source: &Path,
    role: &str,
) -> Result<String, String> {
    let key = fs::canonicalize(source).unwrap_or_else(|_| source.to_path_buf());
    let cell = memo
        .entries
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .entry(key)
        .or_default()
        .clone();
    cell.get_or_init(|| {
        memo.copies.fetch_add(1, Ordering::SeqCst);
        copy_into_snapshots(workspace, source)
    })
    .clone()
    .map_err(|failure| match failure {
        SnapshotFailure::Read(message) => source_unreadable(role, &message),
        SnapshotFailure::Write { path, message } => {
            workspace_write_failed(Path::new(&path), &message)
        }
    })
}

fn copy_into_snapshots(
    workspace: &AdvancedWorkspace,
    source: &Path,
) -> Result<String, SnapshotFailure> {
    let dir = workspace.snapshots_dir();
    fs::create_dir_all(&dir).map_err(|error| SnapshotFailure::Write {
        path: dir.display().to_string(),
        message: error.to_string(),
    })?;
    let staging = dir.join(format!("staging-{}", uuid::Uuid::new_v4()));
    let (sha, _) = match copy_and_hash(source, &staging) {
        Ok(done) => done,
        Err(failure) => {
            let _ = fs::remove_file(&staging);
            return Err(match failure {
                CopyFailure::Read(message) => SnapshotFailure::Read(message),
                CopyFailure::Write(error) => SnapshotFailure::Write {
                    path: error.path,
                    message: error.message,
                },
            });
        }
    };
    let target = workspace.snapshot_path(&sha);
    if target.exists() {
        let _ = fs::remove_file(&staging);
    } else if let Err(error) = fs::rename(&staging, &target) {
        // Le renommage échoue, par exemple, quand un autre son de même contenu a posé
        // l'instantané et que ffmpeg le tient ouvert : l'instantané est alors le même.
        let _ = fs::remove_file(&staging);
        if !target.exists() {
            return Err(SnapshotFailure::Write {
                path: target.display().to_string(),
                message: error.to_string(),
            });
        }
    }
    Ok(sha)
}

/// Le refus d'un plan, avec les codes que l'auteur voit déjà.
fn plan_refusal(role: &str, label: &MessageLabel, failure: PlanFailure) -> String {
    match failure.cause {
        MediaCause::Undecodable | MediaCause::ValidationFailed => {
            UserMessage::new(codes::GENERATION_AUDIO_CONTENT_REFUSED)
                .param("label", label.value())
                .with_detail(failure.detail)
                .into_transport()
        }
        MediaCause::ToolUnavailable => ffmpeg_missing(),
        // Les trames de l'instantané ne se relisent pas (décision de copie).
        MediaCause::ReadDenied => read_failed(&failure.detail),
        MediaCause::ProcessingFailed => {
            UserMessage::new(codes::GENERATION_AUDIO_LEVEL_MEASURE_FAILED)
                .param("role", role.to_string())
                .param("reason", failure.detail.clone())
                .with_detail(failure.detail)
                .into_transport()
        }
        _ => prepare_failed(role, &failure.detail),
    }
}

/// Instantané, analyse, plan, exécution : tout ce qui est parallèle pour un son.
pub(crate) fn prepare(
    tools: &MenuSounds<'_>,
    request: &SoundRequest<'_>,
    should_cancel: &(dyn Fn() -> bool + Sync),
) -> Result<PreparedSound, String> {
    let source = validate_existing_file_path(request.source_path, request.role)?;
    let sha = snapshot_memoized(&tools.snapshots, tools.workspace, &source, request.role)?;
    let snapshot_path = tools.workspace.snapshot_path(&sha);

    let plan_options = AudioPlanOptions::ordinary(&AdvancedAudioOptions {
        silence_mode: request.options.silence_mode,
        harmonize_loudness: request.options.harmonize_loudness,
        leading_silence_sec: request.leading_silence_sec,
        trailing_silence_sec: request.trailing_silence_sec,
    });
    let settings = sound_settings(tools.analysis, &plan_options, DEFAULT_TOOL_DEADLINE);
    let sound = SoundSource {
        settings: &settings,
        snapshot: &snapshot_path,
        sha256_hex: &sha,
    };
    // Les menus décident de la copie par `mpeg_audio_span`, dans la décision commune :
    // aucun en-tête n'est exigé en plus.
    let facts =
        gather_audio_facts(&sound, true, should_cancel).map_err(|error| {
            match facts_failure(error) {
                None => generation_cancelled().into_transport(),
                Some(failure) => match failure.cause {
                    MediaCause::ToolUnavailable => ffmpeg_missing(),
                    _ => prepare_failed(request.role, &failure.detail),
                },
            }
        })?;
    let planned = plan_audio(&facts, &plan_options)
        .map_err(|failure| plan_refusal(request.role, request.label, failure))?;
    let (verbatim, silent, notice) = match &planned.plan {
        ConversionPlan::AudioVerbatim { silent } => (true, *silent, None),
        ConversionPlan::AudioEncode { silent, notice, .. } => (false, *silent, notice.clone()),
        _ => (false, false, None),
    };
    #[cfg(test)]
    let filters = match &planned.plan {
        ConversionPlan::AudioEncode { filters, .. } => Some(filters.clone()),
        _ => None,
    };
    let task = ConversionTask::new(sha, planned.plan);
    tools.executor.run(&task).map_err(|failure| match failure {
        ExecutionFailure::Cancelled => generation_cancelled().into_transport(),
        ExecutionFailure::Media(failure) => match failure.cause {
            MediaCause::ToolUnavailable => ffmpeg_missing(),
            _ => prepare_failed(request.role, &failure.detail),
        },
        // Un message déjà transporté (dossier de sortie indisponible) reste tel quel.
        ExecutionFailure::Write(error) if is_transported(&error.message) => error.message,
        ExecutionFailure::Write(error) if verbatim => read_failed(&error.message),
        ExecutionFailure::Write(error) => {
            workspace_write_failed(Path::new(&error.path), &error.message)
        }
        // L'exécuteur rend ses refus d'adresse et de tâche déjà transportés.
        ExecutionFailure::Oracle(message) => message,
    })?;
    Ok(PreparedSound {
        mono: facts.mono,
        task_key: task.task_key(),
        verbatim,
        silent,
        level_unmeasured: planned.level_unmeasured,
        notice,
        #[cfg(test)]
        filters,
    })
}

/// Après la carte parallèle, dans l'ordre d'entrée : l'adresse de la sortie (relue
/// là, jamais au retour de l'exécution) et l'avis à rendre.
pub(crate) fn finish(
    tools: &MenuSounds<'_>,
    prepared: &PreparedSound,
    role: &str,
    label: &MessageLabel,
    should_cancel: &(dyn Fn() -> bool + Sync),
) -> Result<(PathBuf, Vec<NativeGenerationWarning>), String> {
    let output = tools.workspace.output_path(&prepared.task_key);
    if !output.is_file() {
        return Err(UserMessage::new(codes::GENERATION_TASK_OUTPUT_MISSING)
            .param("task_key", prepared.task_key.clone())
            .into_transport());
    }
    let mono = super::audio::mono_warning(prepared.mono, role.to_string(), label.clone());
    let replaces_level = prepared.mono.replaces_level_notices();
    let keeps_limiting = prepared
        .notice
        .as_ref()
        .is_some_and(|notice| notice.code == codes::AUDIO_STRONG_LIMITING);
    let warning = if replaces_level && !keeps_limiting {
        None
    } else if prepared.silent && !replaces_level {
        Some(audio_silent_warning(role.to_string(), label.clone()))
    } else if prepared.level_unmeasured && !replaces_level {
        Some(audio_level_unmeasured_warning(
            role.to_string(),
            label.clone(),
        ))
    } else {
        prepared.notice.clone().map(|notice| {
            harmonization_warning(
                tools.analysis,
                &output,
                role.to_string(),
                label.clone(),
                notice,
                should_cancel,
            )
        })
    };
    Ok((output, mono.into_iter().chain(warning).collect()))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn code_of(message: String) -> String {
        UserMessage::from(message).code
    }

    #[test]
    fn plan_refusals_keep_todays_codes() {
        let label = MessageLabel::data("Titre");
        let refuse = |cause| {
            code_of(plan_refusal(
                "storyAudio",
                &label,
                PlanFailure {
                    cause,
                    detail: "d".to_string(),
                },
            ))
        };
        assert_eq!(
            refuse(MediaCause::Undecodable),
            codes::GENERATION_AUDIO_CONTENT_REFUSED
        );
        assert_eq!(
            refuse(MediaCause::ValidationFailed),
            codes::GENERATION_AUDIO_CONTENT_REFUSED
        );
        // Les trames de l'instantané ne se relisent pas : comme avant.
        assert_eq!(
            refuse(MediaCause::ReadDenied),
            codes::GENERATION_AUDIO_VERBATIM_READ_FAILED
        );
        assert_eq!(
            refuse(MediaCause::ToolUnavailable),
            codes::GENERATION_AUDIO_FFMPEG_MISSING
        );
        assert_eq!(
            refuse(MediaCause::ProcessingFailed),
            codes::GENERATION_AUDIO_LEVEL_MEASURE_FAILED
        );
        assert_eq!(
            refuse(MediaCause::ToolInterrupted),
            codes::GENERATION_AUDIO_PREPARE_FAILED
        );
    }

    #[test]
    fn a_source_that_cannot_be_copied_is_a_read_or_a_write_failure_not_a_verbatim_one() {
        let root = std::env::temp_dir().join(format!(
            "story_studio_menu_snapshot_{}",
            uuid::Uuid::new_v4()
        ));
        let workspace = AdvancedWorkspace::open(&root).unwrap();
        // Source absente : lecture.
        let error = snapshot_memoized(
            &SnapshotMemo::default(),
            &workspace,
            &root.join("absent.wav"),
            "storyAudio",
        )
        .unwrap_err();
        assert_eq!(code_of(error), codes::FILES_NAMED_FILE_READ_FAILED);
        // Dossier des instantanés occupé par un fichier : écriture de notre espace.
        let source = root.join("source.wav");
        fs::write(&source, b"x").unwrap();
        fs::remove_dir_all(workspace.snapshots_dir()).unwrap();
        fs::write(workspace.snapshots_dir(), b"occupe").unwrap();
        let error = snapshot_memoized(&SnapshotMemo::default(), &workspace, &source, "storyAudio")
            .unwrap_err();
        assert_eq!(
            code_of(error),
            codes::GENERATION_PREPARED_ASSET_WRITE_FAILED
        );
        let _ = fs::remove_dir_all(root);
    }

    fn prepared(key: &str, silent: bool, unmeasured: bool, with_notice: bool) -> PreparedSound {
        PreparedSound {
            mono: crate::support::audio_norm::mono_compat::MonoVerdict::Unknown,
            task_key: key.to_string(),
            verbatim: false,
            silent,
            level_unmeasured: unmeasured,
            notice: with_notice.then(|| HarmonizationNotice {
                code: "AUDIO_NEAR_MUTE_BOOST",
                initial_integrated_lufs: -70.0,
                gain_db: 56.0,
                expected_limiting_db: 0.0,
            }),
            filters: None,
        }
    }

    /// Câblage de `finish` : l'avis silence prime sur « non mesuré », qui prime sur
    /// l'harmonisation (aucun ffmpeg lancé pour les deux premiers : ils ne mesurent pas).
    #[test]
    fn finish_picks_silence_then_unmeasured_then_harmonization() {
        let root =
            std::env::temp_dir().join(format!("story_studio_menu_finish_{}", uuid::Uuid::new_v4()));
        let workspace = AdvancedWorkspace::open(&root).unwrap();
        let ffmpeg = PathBuf::from("ffmpeg-absent");
        let analysis = AnalysisContext::new(ffmpeg.clone());
        let executor = TaskExecutor::new(&workspace, &ffmpeg, DEFAULT_TOOL_DEADLINE);
        let tools = MenuSounds::new(&analysis, &workspace, &executor);
        let label = MessageLabel::data("Titre");
        let cancel = || false;
        let codes_of = |sound: &PreparedSound| -> Vec<String> {
            fs::write(workspace.output_path(&sound.task_key), b"mp3").unwrap();
            let (path, warnings) = finish(&tools, sound, "storyAudio", &label, &cancel).unwrap();
            assert_eq!(path, workspace.output_path(&sound.task_key));
            warnings.into_iter().map(|warning| warning.code).collect()
        };
        assert_eq!(
            codes_of(&prepared("k1", true, true, true)),
            ["AUDIO_SILENT_KEPT"]
        );
        assert_eq!(
            codes_of(&prepared("k2", false, true, true)),
            ["AUDIO_LEVEL_UNMEASURED_KEPT"]
        );
        assert!(codes_of(&prepared("k3", false, false, false)).is_empty());
        for verdict in [
            crate::support::audio_norm::mono_compat::MonoVerdict::Vanishes,
            crate::support::audio_norm::mono_compat::MonoVerdict::Fold,
        ] {
            let mut sound = prepared("mono", false, false, true);
            sound.mono = verdict;
            let expected = if verdict == crate::support::audio_norm::mono_compat::MonoVerdict::Fold
            {
                vec![verdict.notice_code().unwrap(), codes::AUDIO_NEAR_MUTE_BOOST]
            } else {
                vec![verdict.notice_code().unwrap()]
            };
            assert_eq!(codes_of(&sound), expected);
            sound.notice.as_mut().unwrap().code = codes::AUDIO_STRONG_LIMITING;
            assert_eq!(
                codes_of(&sound),
                [verdict.notice_code().unwrap(), codes::AUDIO_STRONG_LIMITING]
            );
        }
        // Sortie absente à son adresse : refus nommé, jamais un succès.
        let missing = finish(
            &tools,
            &prepared("k4", false, false, false),
            "storyAudio",
            &label,
            &cancel,
        )
        .unwrap_err();
        assert_eq!(code_of(missing), codes::GENERATION_TASK_OUTPUT_MISSING);
        let _ = fs::remove_dir_all(root);
    }

    /// Un fichier désigné par 106 rôles est copié et haché une seule fois.
    #[test]
    fn one_source_file_is_copied_once_whatever_the_number_of_roles() {
        let root =
            std::env::temp_dir().join(format!("story_studio_menu_memo_{}", uuid::Uuid::new_v4()));
        let workspace = AdvancedWorkspace::open(&root).unwrap();
        let source = root.join("source.wav");
        fs::write(&source, vec![7_u8; 4096]).unwrap();
        let other = root.join("other.wav");
        fs::write(&other, vec![8_u8; 4096]).unwrap();
        let memo = SnapshotMemo::default();
        let shas: Vec<String> = std::thread::scope(|scope| {
            let handles: Vec<_> = (0..106)
                .map(|index| {
                    let (memo, workspace) = (&memo, &workspace);
                    let path = if index == 105 { &other } else { &source };
                    scope.spawn(move || {
                        snapshot_memoized(memo, workspace, path, &format!("role{index}")).unwrap()
                    })
                })
                .collect();
            handles
                .into_iter()
                .map(|handle| handle.join().unwrap())
                .collect()
        });
        assert_eq!(
            memo.copies.load(Ordering::SeqCst),
            2,
            "une copie par fichier"
        );
        assert!(shas[..105].iter().all(|sha| *sha == shas[0]));
        assert_ne!(shas[0], shas[105]);
        let _ = fs::remove_dir_all(root);
    }
}
