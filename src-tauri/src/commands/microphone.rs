//! Commandes de la capture micro native. Les opérations qui attendent (autorisation
//! système, finalisation FLAC) tournent sur un fil de travail, jamais sur le fil
//! principal.
use crate::services::microphone::recovery::{RecoveryNotice, RecoveryState, RECOVERED_DIR};
use crate::services::microphone::{
    MicrophoneEvent, MicrophoneRecorder, StartRequest, Started, StoppedTake,
};
use crate::services::project_files::ProjectMediaDestination;
use crate::support::user_message::{codes, UserMessage};
use std::path::PathBuf;
use std::sync::Arc;
use tauri::ipc::Channel;
use tauri::{AppHandle, Manager, State};

type Recorder<'a> = State<'a, Arc<MicrophoneRecorder>>;

fn join_error(error: tauri::Error) -> UserMessage {
    UserMessage::new(codes::UNEXPECTED_ERROR).with_detail(error.to_string())
}

/// Démarre une prise : le son du micro par défaut va dans le journal de la destination.
/// `on_event` reçoit la progression (durée exacte en échantillons) et l'interruption
/// éventuelle. Une prise précédente est abandonnée.
#[tauri::command]
pub async fn microphone_start(
    recorder: Recorder<'_>,
    workspace_dir: Option<String>,
    project_destination: Option<ProjectMediaDestination>,
    on_event: Channel<MicrophoneEvent>,
) -> Result<Started, UserMessage> {
    let recorder = recorder.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        recorder
            .start(
                StartRequest {
                    workspace_dir,
                    project_destination,
                },
                move |event| {
                    let _ = on_event.send(event);
                },
            )
            .inspect_err(
                |error| log::warn!(target: "recording", "microphone_start failed: {error}"),
            )
    })
    .await
    .map_err(join_error)?
    .map_err(UserMessage::from)
}

/// Arrête la prise et publie son FLAC sous un nom provisoire (celui de l'aperçu).
#[tauri::command]
pub async fn microphone_stop(recorder: Recorder<'_>) -> Result<StoppedTake, UserMessage> {
    let recorder = recorder.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        recorder
            .stop()
            .inspect_err(|error| log::warn!(target: "recording", "microphone_stop failed: {error}"))
    })
    .await
    .map_err(join_error)?
    .map_err(UserMessage::from)
}

/// Met la prise en cours en pause (`paused`) ou la reprend, dans le même enregistrement.
#[tauri::command]
pub async fn microphone_set_paused(
    recorder: Recorder<'_>,
    paused: bool,
) -> Result<(), UserMessage> {
    let recorder = recorder.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        recorder.set_paused(paused).inspect_err(
            |error| log::warn!(target: "recording", "microphone_set_paused failed: {error}"),
        )
    })
    .await
    .map_err(join_error)?
    .map_err(UserMessage::from)
}

/// Annule la prise en cours (son journal disparaît) ou la prise en attente de nom
/// (son FLAC disparaît). Sans effet s'il n'y a rien.
#[tauri::command]
pub async fn microphone_cancel(recorder: Recorder<'_>) -> Result<(), UserMessage> {
    let recorder = recorder.inner().clone();
    tauri::async_runtime::spawn_blocking(move || recorder.cancel())
        .await
        .map_err(join_error)
}

/// Donne son nom définitif à la prise en attente, sans écraser de fichier existant.
#[tauri::command]
pub async fn microphone_commit(
    recorder: Recorder<'_>,
    file_name: String,
) -> Result<String, UserMessage> {
    let recorder = recorder.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        recorder.commit(&file_name).inspect_err(
            |error| log::warn!(target: "recording", "microphone_commit failed: {error}"),
        )
    })
    .await
    .map_err(join_error)?
    .map_err(UserMessage::from)
}

/// Vérifie l'accès au micro avant le décompte (invite du système à la première utilisation).
#[tauri::command]
pub async fn microphone_prepare(recorder: Recorder<'_>) -> Result<(), UserMessage> {
    let recorder = recorder.inner().clone();
    tauri::async_runtime::spawn_blocking(move || recorder.prepare())
        .await
        .map_err(join_error)?
        .map_err(UserMessage::from)
}

/// Compte rendu des enregistrements récupérés au lancement, rendu une seule fois.
#[tauri::command]
pub async fn microphone_recovery_notice(
    app: AppHandle,
    recorder: Recorder<'_>,
    recovery: State<'_, RecoveryState>,
    workspace_dir: Option<String>,
) -> Result<RecoveryNotice, UserMessage> {
    let recovery = recovery.inner().clone();
    let recorder = recorder.inner().clone();
    let durable_dir = app
        .path()
        .app_data_dir()
        .map_err(|error| UserMessage::new(codes::UNEXPECTED_ERROR).with_detail(error.to_string()))?
        .join(RECOVERED_DIR);
    tauri::async_runtime::spawn_blocking(move || {
        let workspace = workspace_dir
            .as_deref()
            .map(str::trim)
            .filter(|dir| !dir.is_empty())
            .map(PathBuf::from);
        let live = recorder.pending_path();
        crate::services::microphone::recovery::take_notice(
            &recovery,
            workspace.as_deref(),
            &durable_dir,
            live.as_deref(),
        )
    })
    .await
    .map_err(join_error)
}
