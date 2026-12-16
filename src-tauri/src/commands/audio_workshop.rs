//! Commandes de l'atelier audio : gestes purs, publication tout ou rien et
//! reprise. Aucun état de recette côté Rust : la recette vit dans le projet.
//!
//! Ordre d'appel d'une validation : `audio_workshop_publish` → sauvegarde
//! durable du projet (champ et recette) → `audio_workshop_confirm_assigned`,
//! ou `audio_workshop_roll_back` si l'affectation échoue. À l'ouverture d'un
//! projet : `audio_workshop_recover`.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, State};

use crate::services::audio_workshop::gestures::blocks::{self, Clip, DropPosition};
use crate::services::audio_workshop::gestures::fades::{self, Fade};
use crate::services::audio_workshop::gestures::time::{self, Placement};
use crate::services::audio_workshop::gestures::{self, GestureError};
use crate::services::audio_workshop::publish::{
    publish, recover_publications_except, ProjectState, PublishError, PublishKind, PublishRequest,
    Published, Recovery,
};
use crate::services::audio_workshop::recipe::{Recipe, RecipeError, Source};
use crate::services::project_files::{self, ProjectMediaDestination};
use crate::support::paths::{path_for_frontend, path_key};
use crate::support::user_message::{codes, UserMessage};

/// Dossier médias des sons produits (celui des autres retouches audio).
const OUTPUT_CATEGORY: &str = "fichiers-importes";

// ---------------------------------------------------------------- Gestes

#[derive(Debug, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase", deny_unknown_fields)]
pub enum PlacementArg {
    Insert { at: u64 },
    Overwrite { at: u64 },
    Append {},
    Drop { at: u64 },
}

impl From<PlacementArg> for Placement {
    fn from(arg: PlacementArg) -> Self {
        match arg {
            PlacementArg::Insert { at } => Self::Insert(at),
            PlacementArg::Overwrite { at } => Self::Overwrite(at),
            PlacementArg::Append {} => Self::Append,
            PlacementArg::Drop { at } => Self::Drop(at),
        }
    }
}

#[derive(Debug, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase", deny_unknown_fields)]
pub enum DropArg {
    Exact { at: u64 },
    Free { at: u64 },
    Overwrite { at: u64 },
}

impl From<DropArg> for DropPosition {
    fn from(arg: DropArg) -> Self {
        match arg {
            DropArg::Exact { at } => Self::Exact(at),
            DropArg::Free { at } => Self::Free(at),
            DropArg::Overwrite { at } => Self::Overwrite(at),
        }
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum FadeSide {
    In,
    Out,
}

impl From<FadeSide> for Fade {
    fn from(side: FadeSide) -> Self {
        match side {
            FadeSide::In => Self::In,
            FadeSide::Out => Self::Out,
        }
    }
}

/// Un geste de l'atelier : chaque variante appelle la fonction du même nom de
/// `services::audio_workshop::gestures`, sans règle propre.
#[derive(Debug, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum Gesture {
    Place {
        track: String,
        id: String,
        source: Source,
        source_in: u64,
        source_out: u64,
        placement: PlacementArg,
    },
    CutRange {
        start: u64,
        stop: u64,
    },
    Extract {
        start: u64,
        stop: u64,
    },
    PasteBlock {
        track: String,
        id: String,
        clip: Clip,
        placement: PlacementArg,
    },
    InsertPasteGroup {
        at: u64,
        entries: Vec<blocks::PasteEntry>,
    },
    SplitAt {
        track: String,
        at: u64,
    },
    DeleteBlock {
        track: String,
        id: String,
    },
    MoveBlock {
        track: String,
        id: String,
        destination: String,
        at: u64,
    },
    MoveBlocks {
        ids: Vec<String>,
        delta: i64,
    },
    DragBlock {
        track: String,
        id: String,
        destination: String,
        drop: DropArg,
    },
    CloseGap {
        track: String,
        at: u64,
    },
    TrimStart {
        track: String,
        id: String,
        at: u64,
    },
    TrimEnd {
        track: String,
        id: String,
        at: u64,
    },
    SetBlockGain {
        track: String,
        id: String,
        gain_db: f64,
    },
    SetFade {
        track: String,
        block: String,
        side: FadeSide,
        #[serde(deserialize_with = "Option::deserialize")]
        duration: Option<u64>,
    },
    SetCrossfade {
        track: String,
        right_block: String,
        duration: u64,
    },
    AddTrack {
        id: String,
    },
    RemoveTrack {
        id: String,
    },
    SetFollowTime {
        id: String,
        follow_time: bool,
    },
    SetTrackGain {
        id: String,
        gain_db: f64,
    },
    AddMarker {
        at: u64,
    },
    RemoveMarker {
        at: u64,
    },
    /// Lecture : le bloc copié, sans toucher à la recette.
    CopyBlock {
        track: String,
        id: String,
    },
    /// Lecture : durée maximale (trames) du fondu enchaîné d'un bloc.
    CrossfadeMax {
        track: String,
        right_block: String,
    },
}

#[derive(Debug, Default, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct GestureOutcome {
    #[serde(skip_serializing_if = "Option::is_none")]
    recipe: Option<Recipe>,
    #[serde(skip_serializing_if = "Option::is_none")]
    clip: Option<Clip>,
    #[serde(skip_serializing_if = "Option::is_none")]
    frames: Option<u64>,
}

/// Nom stable (liste fermée) du refus, pour que l'interface choisisse son texte.
fn gesture_reason(error: &GestureError) -> &'static str {
    match error {
        GestureError::InvalidRecipe(_) => "invalidRecipe",
        GestureError::UnknownTrack => "unknownTrack",
        GestureError::UnknownBlock => "unknownBlock",
        GestureError::NoBlockAtCursor => "noBlockAtCursor",
        GestureError::EmptySelection => "emptySelection",
        GestureError::InvalidRange => "invalidRange",
        GestureError::FrameOverflow => "frameOverflow",
        GestureError::TrackLimit => "trackLimit",
        GestureError::LastTrack => "lastTrack",
        GestureError::FadeOnCrossfade => "fadeOnCrossfade",
        GestureError::NoGap => "noGap",
        GestureError::NoAdjacentBlock => "noAdjacentBlock",
        GestureError::NoMarker => "noMarker",
        GestureError::SourceConflict => "sourceConflict",
    }
}

fn refused(reason: &'static str, detail: String) -> UserMessage {
    UserMessage::new(codes::AUDIO_WORKSHOP_GESTURE_REFUSED)
        .param("reason", reason)
        .with_detail(detail)
}

fn refused_by(error: GestureError) -> UserMessage {
    let reason = gesture_reason(&error);
    refused(reason, format!("{error:?}"))
}

fn recipe_error(error: RecipeError) -> UserMessage {
    refused("invalidRecipe", error.to_string())
}

pub(crate) fn apply_gesture(
    recipe: &serde_json::Value,
    gesture: Gesture,
) -> Result<GestureOutcome, UserMessage> {
    let recipe = Recipe::from_value(recipe).map_err(recipe_error)?;
    let recipe = &recipe;
    let edited = |result: Result<Recipe, GestureError>| {
        result
            .map(|recipe| GestureOutcome {
                recipe: Some(recipe),
                ..GestureOutcome::default()
            })
            .map_err(refused_by)
    };
    match gesture {
        Gesture::Place {
            track,
            id,
            source,
            source_in,
            source_out,
            placement,
        } => edited(time::place(
            recipe,
            &track,
            &id,
            &source,
            source_in,
            source_out,
            placement.into(),
        )),
        Gesture::CutRange { start, stop } => edited(time::cut_range(recipe, start, stop)),
        Gesture::Extract { start, stop } => edited(time::extract(recipe, start, stop)),
        Gesture::PasteBlock {
            track,
            id,
            clip,
            placement,
        } => edited(blocks::paste_block(
            recipe,
            &track,
            &id,
            &clip,
            placement.into(),
        )),
        Gesture::InsertPasteGroup { at, entries } => {
            edited(blocks::insert_paste_group(recipe, at, &entries))
        }
        Gesture::SplitAt { track, at } => edited(blocks::split_at(recipe, &track, at)),
        Gesture::DeleteBlock { track, id } => edited(blocks::delete_block(recipe, &track, &id)),
        Gesture::MoveBlock {
            track,
            id,
            destination,
            at,
        } => edited(blocks::move_block(recipe, &track, &id, &destination, at)),
        Gesture::MoveBlocks { ids, delta } => {
            let ids: Vec<&str> = ids.iter().map(String::as_str).collect();
            edited(blocks::move_blocks(recipe, &ids, delta))
        }
        Gesture::DragBlock {
            track,
            id,
            destination,
            drop,
        } => edited(blocks::drag_block(
            recipe,
            &track,
            &id,
            &destination,
            drop.into(),
        )),
        Gesture::CloseGap { track, at } => edited(blocks::close_gap(recipe, &track, at)),
        Gesture::TrimStart { track, id, at } => edited(blocks::trim_start(recipe, &track, &id, at)),
        Gesture::TrimEnd { track, id, at } => edited(blocks::trim_end(recipe, &track, &id, at)),
        Gesture::SetBlockGain { track, id, gain_db } => {
            edited(blocks::set_block_gain(recipe, &track, &id, gain_db))
        }
        Gesture::SetFade {
            track,
            block,
            side,
            duration,
        } => edited(fades::set_fade(
            recipe,
            &track,
            &block,
            side.into(),
            duration,
        )),
        Gesture::SetCrossfade {
            track,
            right_block,
            duration,
        } => edited(fades::set_crossfade(recipe, &track, &right_block, duration)),
        Gesture::AddTrack { id } => edited(gestures::add_track(recipe, &id)),
        Gesture::RemoveTrack { id } => edited(gestures::remove_track(recipe, &id)),
        Gesture::SetFollowTime { id, follow_time } => {
            edited(gestures::set_follow_time(recipe, &id, follow_time))
        }
        Gesture::SetTrackGain { id, gain_db } => {
            edited(gestures::set_track_gain(recipe, &id, gain_db))
        }
        Gesture::AddMarker { at } => edited(gestures::add_marker(recipe, at)),
        Gesture::RemoveMarker { at } => edited(gestures::remove_marker(recipe, at)),
        Gesture::CopyBlock { track, id } => blocks::copy_block(recipe, &track, &id)
            .map(|clip| GestureOutcome {
                clip: Some(clip),
                ..GestureOutcome::default()
            })
            .map_err(refused_by),
        Gesture::CrossfadeMax { track, right_block } => {
            fades::crossfade_max(recipe, &track, &right_block)
                .map(|frames| GestureOutcome {
                    frames: Some(frames),
                    ..GestureOutcome::default()
                })
                .map_err(refused_by)
        }
    }
}

#[tauri::command]
pub fn audio_workshop_apply_gesture(
    recipe: serde_json::Value,
    gesture: Gesture,
) -> Result<GestureOutcome, UserMessage> {
    apply_gesture(&recipe, gesture)
}

// ----------------------------------------------------------- Publication

/// Publications validées en attente de `confirm_assigned` / `roll_back`, et
/// identifiants des publications en cours.
#[derive(Default)]
pub struct AudioWorkshopState {
    pending: Mutex<HashMap<String, Published>>,
    running: Mutex<HashSet<String>>,
}

fn locked<T>(mutex: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    mutex
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

#[derive(Debug, Deserialize)]
#[serde(
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum PublishKindArg {
    /// `previous_field` : fichier du champ remplacé (`null` pour un son créé
    /// depuis la médiathèque) ; `shared_field` : une autre référence du projet
    /// emploie ce fichier.
    Validation {
        #[serde(deserialize_with = "Option::deserialize")]
        previous_field: Option<String>,
        shared_field: bool,
    },
    Extract,
}

pub(crate) struct PublishArgs {
    pub request_id: String,
    pub recipe: serde_json::Value,
    pub sources: HashMap<String, String>,
    pub kind: PublishKindArg,
    pub output_stem: String,
    pub project: String,
    pub previews: Vec<String>,
    pub workspace_dir: Option<String>,
    pub project_destination: Option<ProjectMediaDestination>,
}

#[derive(Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PublishOutcome {
    /// `null` pour un extrait (aucune confirmation à faire).
    publication_id: Option<String>,
    output: String,
    sha256: String,
    frames: u64,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PublishEvent {
    request_id: String,
    stage: &'static str,
}

fn publish_failure(error: PublishError) -> (UserMessage, &'static str) {
    (error.user_message(), "failed")
}

/// Nom du son produit : `<stem>.flac` dans le dossier médias du projet, jamais
/// d'écrasement (collision suffixée).
fn resolve_output(
    stem: &str,
    workspace_dir: Option<&str>,
    destination: Option<&ProjectMediaDestination>,
) -> Result<PathBuf, UserMessage> {
    let name = project_files::validate_audio_assembly_filename(&format!("{stem}.flac"))?;
    let dir = project_files::media_output_dir(
        workspace_dir,
        OUTPUT_CATEGORY,
        destination,
        codes::AUDIO_EDIT_WORKSPACE_REQUIRED_TRANSPORT,
    )?;
    std::fs::create_dir_all(&dir).map_err(|error| {
        UserMessage::new(codes::AUDIO_WORKSHOP_PUBLISH_FAILED).with_detail(error.to_string())
    })?;
    Ok(project_files::unique_audio_assembly_path(&dir, &name)?)
}

/// Réserve le requestId avant toute autre étape de publication.
pub(crate) fn register(state: &AudioWorkshopState, request_id: &str) -> Result<(), UserMessage> {
    let mut running = locked(&state.running);
    if running.contains(request_id) {
        return Err(UserMessage::new(codes::AUDIO_WORKSHOP_PUBLISH_FAILED)
            .with_detail(format!("requestId déjà en cours : {request_id}")));
    }
    running.insert(request_id.to_owned());
    Ok(())
}

pub(crate) fn unregister(state: &AudioWorkshopState, request_id: &str) {
    locked(&state.running).remove(request_id);
}

/// Désinscrit à la sortie de `run_registered`, panique du fil comprise.
struct Registration<'a>(&'a AudioWorkshopState, &'a str);

impl Drop for Registration<'_> {
    fn drop(&mut self) {
        unregister(self.0, self.1);
    }
}

/// Inscrit puis exécute la publication (bloquante : hors du fil IPC).
#[cfg(test)]
pub(crate) fn run_publish(
    state: &AudioWorkshopState,
    args: PublishArgs,
    ffmpeg: PathBuf,
    preview_root: PathBuf,
    emit: &dyn Fn(PublishEvent),
) -> Result<PublishOutcome, UserMessage> {
    register(state, &args.request_id)?;
    run_registered(state, args, ffmpeg, preview_root, emit)
}

/// Exécute une publication déjà inscrite (`register`) et la désinscrit.
pub(crate) fn run_registered(
    state: &AudioWorkshopState,
    args: PublishArgs,
    ffmpeg: PathBuf,
    preview_root: PathBuf,
    emit: &dyn Fn(PublishEvent),
) -> Result<PublishOutcome, UserMessage> {
    let request_id = args.request_id.clone();
    let _registration = Registration(state, &request_id);
    let event = |stage: &'static str| {
        emit(PublishEvent {
            request_id: request_id.clone(),
            stage,
        });
    };
    event("started");
    let result = publish_resolved(state, args, ffmpeg, preview_root);
    match result {
        Ok(outcome) => {
            event("done");
            Ok(outcome)
        }
        Err((message, stage)) => {
            event(stage);
            Err(message)
        }
    }
}

type Failure = (UserMessage, &'static str);

fn publish_resolved(
    state: &AudioWorkshopState,
    args: PublishArgs,
    ffmpeg: PathBuf,
    preview_root: PathBuf,
) -> Result<PublishOutcome, Failure> {
    let failed = |message: UserMessage| (message, "failed");
    let recipe = Recipe::from_value(&args.recipe).map_err(|error| {
        failed(
            UserMessage::new(codes::AUDIO_WORKSHOP_PUBLISH_FAILED)
                .with_detail(format!("recette invalide : {error}")),
        )
    })?;
    let output = resolve_output(
        &args.output_stem,
        args.workspace_dir.as_deref(),
        args.project_destination.as_ref(),
    )
    .map_err(failed)?;
    let is_validation = matches!(args.kind, PublishKindArg::Validation { .. });
    let kind = match args.kind {
        PublishKindArg::Validation {
            previous_field,
            shared_field,
        } => PublishKind::Validation {
            previous_field: previous_field.map(PathBuf::from),
            shared_field,
        },
        PublishKindArg::Extract => PublishKind::Extract,
    };
    let published = publish(PublishRequest {
        recipe,
        ffmpeg,
        sources: args
            .sources
            .into_iter()
            .map(|(id, path)| (id, PathBuf::from(path)))
            .collect(),
        output,
        kind,
        project: args.project,
        previews: args.previews.into_iter().map(PathBuf::from).collect(),
        preview_root,
        work_cache: None,
    })
    .map_err(publish_failure)?;
    let mut outcome = PublishOutcome {
        publication_id: None,
        output: path_for_frontend(&published.output),
        sha256: published.sha256.clone(),
        frames: published.report.frames_written,
    };
    if is_validation {
        let id = uuid::Uuid::new_v4().simple().to_string();
        locked(&state.pending).insert(id.clone(), published);
        outcome.publication_id = Some(id);
    }
    Ok(outcome)
}

fn unknown_publication(id: &str) -> UserMessage {
    UserMessage::new(codes::AUDIO_WORKSHOP_PUBLICATION_UNKNOWN)
        .with_detail(format!("publicationId inconnu : {id}"))
}

pub(crate) fn confirm_assigned(
    state: &AudioWorkshopState,
    publication_id: &str,
) -> Result<(), UserMessage> {
    let published = locked(&state.pending)
        .remove(publication_id)
        .ok_or_else(|| unknown_publication(publication_id))?;
    published.confirm_assigned();
    Ok(())
}

pub(crate) fn roll_back(
    state: &AudioWorkshopState,
    publication_id: &str,
    depended_on: &[String],
) -> Result<(), UserMessage> {
    let published = locked(&state.pending)
        .remove(publication_id)
        .ok_or_else(|| unknown_publication(publication_id))?;
    let depended = path_set(depended_on);
    published
        .roll_back(|path| depended.contains(&key(path)))
        .map_err(|error| {
            // Le journal reste : la reprise juge cette publication à la réouverture.
            UserMessage::new(codes::AUDIO_WORKSHOP_PUBLISH_FAILED).with_detail(error.to_string())
        })
}

/// Jeton de comparaison commun (`path_key`) : casse, séparateurs et préfixe
/// `\?` ne distinguent pas deux désignations du même fichier.
fn key(path: &Path) -> String {
    path_key(&path.to_string_lossy())
}

fn path_set(paths: &[String]) -> HashSet<String> {
    paths.iter().map(|p| path_key(p)).collect()
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn audio_workshop_publish(
    app: AppHandle,
    request_id: String,
    recipe: serde_json::Value,
    sources: HashMap<String, String>,
    kind: PublishKindArg,
    output_stem: String,
    project: String,
    previews: Option<Vec<String>>,
    workspace_dir: Option<String>,
    project_destination: Option<ProjectMediaDestination>,
) -> Result<PublishOutcome, UserMessage> {
    use tauri::Manager;
    // Réserve le requestId avant la recherche de ffmpeg.
    register(&app.state::<AudioWorkshopState>(), &request_id)?;
    let prepared = crate::support::ffmpeg::get_ffmpeg_path()
        .map_err(UserMessage::from)
        .and_then(|ffmpeg| {
            crate::support::temp::app_cache_subdir(&app, crate::support::temp::AUDIO_PREVIEWS_DIR)
                .map(|root| (ffmpeg, root))
                .map_err(UserMessage::from)
        });
    let (ffmpeg, preview_root) = match prepared {
        Ok(prepared) => prepared,
        Err(error) => {
            unregister(&app.state::<AudioWorkshopState>(), &request_id);
            return Err(error);
        }
    };
    let args = PublishArgs {
        request_id,
        recipe,
        sources,
        kind,
        output_stem,
        project,
        previews: previews.unwrap_or_default(),
        workspace_dir,
        project_destination,
    };
    let worker = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let state = worker.state::<AudioWorkshopState>();
        run_registered(&state, args, ffmpeg, preview_root, &|_| {})
    })
    .await
    .map_err(|error| UserMessage::from(error.to_string()))?
}

#[tauri::command]
pub fn audio_workshop_confirm_assigned(
    state: State<'_, AudioWorkshopState>,
    publication_id: String,
) -> Result<(), UserMessage> {
    confirm_assigned(&state, &publication_id)
}

#[tauri::command]
pub async fn audio_workshop_roll_back(
    app: AppHandle,
    publication_id: String,
    depended_on: Vec<String>,
) -> Result<(), UserMessage> {
    tauri::async_runtime::spawn_blocking(move || {
        use tauri::Manager;
        let state = app.state::<AudioWorkshopState>();
        roll_back(&state, &publication_id, &depended_on)
    })
    .await
    .map_err(|error| UserMessage::from(error.to_string()))?
}

// --------------------------------------------------------------- Reprise

#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RecoveryReport {
    /// `nothingPublished`, `rolledBack`, `completed`, `extractKept`,
    /// `protectedKept` ou `damaged`.
    state: &'static str,
    /// Absent pour `nothingPublished`.
    #[serde(skip_serializing_if = "Option::is_none")]
    output: Option<String>,
}

impl From<Recovery> for RecoveryReport {
    fn from(recovery: Recovery) -> Self {
        let (state, output) = match recovery {
            Recovery::NothingPublished => ("nothingPublished", None),
            Recovery::RolledBack(path) => ("rolledBack", Some(path)),
            Recovery::Completed(path) => ("completed", Some(path)),
            Recovery::ExtractKept(path) => ("extractKept", Some(path)),
            Recovery::ProtectedKept(path) => ("protectedKept", Some(path)),
            Recovery::Damaged(path) => ("damaged", Some(path)),
        };
        Self {
            state,
            output: output.map(path_for_frontend),
        }
    }
}

#[cfg(test)]
pub(crate) fn recover(
    project: &str,
    media_dirs: &[String],
    assigned: &[String],
    depended_on: &[String],
) -> Vec<RecoveryReport> {
    recover_in(
        &AudioWorkshopState::default(),
        project,
        media_dirs,
        assigned,
        depended_on,
    )
}

/// Les validations publiées qui attendent leur confirmation (registre `pending`)
/// ne sont pas des publications interrompues : leur journal est laissé en place.
/// Garde contre la suppression à tort : un système de fichiers insensible à la
/// casse (APFS) peut désigner le même fichier par un chemin que `path_key` juge
/// différent ; l'identité du fichier tranche. Sous Windows `path_key` suffit.
fn existing_files(paths: &[String]) -> Vec<PathBuf> {
    paths
        .iter()
        .map(PathBuf::from)
        .filter(|path| path.exists())
        .collect()
}

fn is_any_of(files: &[PathBuf], path: &Path) -> bool {
    files.iter().any(|file| same_file(file, path))
}

#[cfg(unix)]
fn same_file(a: &Path, b: &Path) -> bool {
    use std::os::unix::fs::MetadataExt;
    match (std::fs::metadata(a), std::fs::metadata(b)) {
        (Ok(a), Ok(b)) => a.dev() == b.dev() && a.ino() == b.ino(),
        _ => false,
    }
}

#[cfg(not(unix))]
fn same_file(_: &Path, _: &Path) -> bool {
    false
}

pub(crate) fn recover_in(
    state: &AudioWorkshopState,
    project: &str,
    media_dirs: &[String],
    assigned: &[String],
    depended_on: &[String],
) -> Vec<RecoveryReport> {
    let assigned_keys = path_set(assigned);
    let depended_keys = path_set(depended_on);
    let assigned_files = existing_files(assigned);
    let depended_files = existing_files(depended_on);
    let dirs: Vec<PathBuf> = media_dirs.iter().map(PathBuf::from).collect();
    let waiting: HashSet<String> = locked(&state.pending)
        .values()
        .map(|published| key(&published.output))
        .collect();
    let project_state = ProjectState {
        assigned: &|path| assigned_keys.contains(&key(path)) || is_any_of(&assigned_files, path),
        depended_on: &|path| depended_keys.contains(&key(path)) || is_any_of(&depended_files, path),
    };
    recover_publications_except(project, &dirs, &project_state, &|path| {
        waiting.contains(&key(path))
    })
    .into_iter()
    .map(RecoveryReport::from)
    .collect()
}

#[tauri::command]
pub async fn audio_workshop_recover(
    app: AppHandle,
    project: String,
    media_dirs: Vec<String>,
    assigned: Vec<String>,
    depended_on: Vec<String>,
) -> Result<Vec<RecoveryReport>, UserMessage> {
    tauri::async_runtime::spawn_blocking(move || {
        use tauri::Manager;
        recover_in(
            &app.state::<AudioWorkshopState>(),
            &project,
            &media_dirs,
            &assigned,
            &depended_on,
        )
    })
    .await
    .map_err(|error| UserMessage::from(error.to_string()))
}

#[cfg(test)]
mod tests;
