use super::*;

pub(crate) fn is_in_trim_dir(
    file_path: &str,
    workspace_dir: Option<&str>,
    save_path: Option<&str>,
) -> Result<bool, String> {
    let target = fs::canonicalize(file_path).map_err(|e| {
        let _msg_error = (e).to_string();
        user_message::UserMessage::new(codes::FILES_FILE_INACCESSIBLE)
            .param("error", user_message::transport_param(_msg_error.clone()))
            .with_detail(format!(
                "Fichier inaccessible : {_msg_error}",
                _msg_error = user_message::transport_detail(&_msg_error)
            ))
            .into_transport()
    })?;

    let mut bases: Vec<PathBuf> = Vec::new();
    if let Some(ws) = workspace_dir.filter(|s| !s.trim().is_empty()) {
        if let Ok(dir) = absolute_path(ws, codes::FILES_WORKSPACE_LOCATION_TRANSPORT) {
            bases.push(dir);
        }
    }
    if let Some(sp) = save_path.filter(|s| !s.trim().is_empty()) {
        if let Ok(dir) = project_dir_from_save_path(sp) {
            bases.push(dir);
        }
    }

    for base in bases {
        for dir_name in TRIM_IN_PLACE_DIRS {
            let dir = base.join(dir_name);
            if !dir.exists() {
                continue;
            }
            if let Ok(canonical) = fs::canonicalize(&dir) {
                if target.starts_with(&canonical) {
                    return Ok(true);
                }
            }
        }
    }
    Ok(false)
}
