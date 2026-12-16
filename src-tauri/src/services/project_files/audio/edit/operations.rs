use super::*;

pub fn audio_original_available(
    input_path: &str,
    save_path: Option<&str>,
    workspace_dir: Option<&str>,
) -> bool {
    let Ok(input) = validate_existing_file_path(input_path, codes::AUDIO_FILE_LABEL_TRANSPORT)
    else {
        return false;
    };
    if !is_in_trim_dir(input_path, workspace_dir, save_path).unwrap_or(false) {
        return false;
    }
    read_audio_edit_sidecar(&input).is_some_and(|sidecar| {
        validate_existing_file_path(
            &sidecar.original_path,
            codes::AUDIO_ORIGINAL_FILE_LABEL_TRANSPORT,
        )
        .is_ok()
    })
}

pub fn restore_audio_original(
    input_path: &str,
    save_path: Option<&str>,
    workspace_dir: Option<&str>,
    preserve_input: bool,
) -> Result<TrimAudioResult, String> {
    let input = validate_existing_file_path(input_path, codes::AUDIO_FILE_LABEL_TRANSPORT)?;
    if !is_in_trim_dir(input_path, workspace_dir, save_path)? {
        return Err(
            user_message::UserMessage::new(codes::AUDIO_RESTORE_MANAGED_REQUIRED)
                .with_detail(
                    "La restauration est réservée aux fichiers audio gérés par le projet."
                        .to_string(),
                )
                .into_transport(),
        );
    }
    let sidecar = read_audio_edit_sidecar(&input).ok_or_else(|| {
        user_message::UserMessage::new(codes::AUDIO_ORIGINAL_COPY_MISSING)
            .with_detail("Aucun original enregistré pour cet audio.".to_string())
            .into_transport()
    })?;
    // L'original peut être soit en sibling visible (nouvelle convention),
    // soit dans `.story-studio-audio-edits/` (legacy). Les deux cas sont gérés
    // par `validate_existing_file_path` qui canonicalise et vérifie l'existence.
    let original = validate_existing_file_path(
        &sidecar.original_path,
        codes::AUDIO_ORIGINAL_FILE_LABEL_TRANSPORT,
    )?;
    let expected_backup = is_expected_audio_original_path(&input, &original);
    // Restaurer un champ partagé ne doit ni réécrire l'autre son, ni consommer
    // sa sauvegarde et son sidecar.
    if preserve_input {
        let extension = original
            .extension()
            .and_then(OsStr::to_str)
            .unwrap_or("flac");
        let stem = input.file_stem().and_then(OsStr::to_str).unwrap_or("audio");
        let output = input.with_file_name(format!(
            "{stem}_restored_{}.{extension}",
            uuid::Uuid::new_v4()
        ));
        fs::copy(&original, &output).map_err(|e| {
            user_message::UserMessage::new(codes::AUDIO_ORIGINAL_RESTORE_FAILED)
                .param("error", user_message::transport_param(e.to_string()))
                .into_transport()
        })?;
        return Ok(TrimAudioResult {
            output_path: path_for_frontend(&output),
            path_changed: true,
            original_path: Some(path_for_frontend(&original)),
        });
    }
    let switch_to_managed_original =
        !expected_backup && is_in_managed_media_dir(&original, workspace_dir, save_path);
    let sidecar_parent = audio_edit_sidecar_path(&input)
        .ok()
        .and_then(|sidecar_path| {
            let parent = sidecar_path.parent().map(Path::to_path_buf);
            let _ = fs::remove_file(&sidecar_path);
            parent
        });
    if switch_to_managed_original {
        if let Some(parent) = sidecar_parent {
            let _ = fs::remove_dir(parent); // best-effort si vide
        }
        return Ok(TrimAudioResult {
            output_path: path_for_frontend(&original),
            path_changed: true,
            original_path: Some(path_for_frontend(&original)),
        });
    }
    fs::copy(&original, &input).map_err(|e| {
        let _msg_error = (e).to_string();
        user_message::UserMessage::new(codes::AUDIO_ORIGINAL_RESTORE_FAILED)
            .param("error", user_message::transport_param(_msg_error.clone()))
            .with_detail(format!(
                "Impossible de restaurer l'audio original : {_msg_error}",
                _msg_error = user_message::transport_detail(&_msg_error)
            ))
            .into_transport()
    })?;
    // Nettoyage du fichier original désormais redondant (best-effort), uniquement
    // si le chemin correspond bien à une sauvegarde générée par Story Studio.
    if expected_backup {
        let _ = fs::remove_file(&original);
    }
    if let Some(parent) = sidecar_parent {
        let _ = fs::remove_dir(parent); // best-effort si vide
    }
    Ok(TrimAudioResult {
        output_path: path_for_frontend(&input),
        path_changed: false,
        original_path: Some(path_for_frontend(&original)),
    })
}
