#[tauri::command]
pub(crate) fn audio_source_request() -> String {
    crate::support::source_requests::begin()
}

#[tauri::command]
pub(crate) async fn audio_source_cancel(request_id: String) -> bool {
    tauri::async_runtime::spawn_blocking(move || {
        crate::support::source_requests::cancel(&request_id)
    })
    .await
    .unwrap_or(false)
}
