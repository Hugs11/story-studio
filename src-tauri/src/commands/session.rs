use crate::support::user_message::UserMessage;
#[tauri::command]
pub fn create_session_workspace(app: tauri::AppHandle) -> Result<String, UserMessage> {
    crate::support::user_message::user_message_result(|| {
        let root = crate::support::temp::app_cache_subdir(
            &app,
            crate::support::temp::SESSION_WORKSPACES_DIR,
        )?;
        crate::support::temp::create_session_workspace(&root)
    })
}

/// Supprime une session. Attend d'abord la récupération des enregistrements du lancement :
/// une prise interrompue se finalise dans sa session avant d'en sortir, et un refus de
/// reprise pendant ce temps l'effacerait. L'attente tourne sur un fil de travail.
#[tauri::command]
pub async fn cleanup_session_workspace(
    app: tauri::AppHandle,
    recovery: tauri::State<'_, crate::services::microphone::recovery::RecoveryState>,
    path: String,
) -> Result<(), UserMessage> {
    let recovery = recovery.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        recovery.after_sessions(|| {
            crate::support::user_message::user_message_result(|| {
                let root = crate::support::temp::app_cache_subdir(
                    &app,
                    crate::support::temp::SESSION_WORKSPACES_DIR,
                )?;
                crate::support::temp::cleanup_session_workspace(&root, &path)
            })
        })
    })
    .await
    .map_err(|error| {
        UserMessage::new(crate::support::user_message::codes::UNEXPECTED_ERROR)
            .with_detail(error.to_string())
    })?
}

/// Pose le repère qui protège une session de la purge des 24 h (recette que ce build ne
/// sait pas lire). Le dossier doit être une session de Story Studio.
#[tauri::command]
pub fn retain_session_workspace(app: tauri::AppHandle, path: String) -> Result<(), UserMessage> {
    crate::support::user_message::user_message_result(|| {
        let root = crate::support::temp::app_cache_subdir(
            &app,
            crate::support::temp::SESSION_WORKSPACES_DIR,
        )?;
        crate::support::temp::retain_session_workspace(&root, &path)
    })
}

#[tauri::command]
pub fn list_session_recoveries(
    app: tauri::AppHandle,
) -> Vec<crate::support::temp::SessionRecovery> {
    crate::support::temp::app_cache_subdir(&app, crate::support::temp::SESSION_WORKSPACES_DIR)
        .map(|root| crate::support::temp::list_session_recoveries(&root))
        .unwrap_or_default()
}
