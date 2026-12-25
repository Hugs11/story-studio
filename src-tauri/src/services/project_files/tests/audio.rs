use super::*;
use crate::support::user_message::codes;
use crate::support::user_message::MessageTransportAssertions as _;

#[test]
fn rename_keeps_original_restorable_and_safe_from_old_name_deletion() {
    let workspace = temp_workspace_with_dirs("rename_cut");
    let source = workspace.join("enregistrements/rec.flac");
    let mut command = std::process::Command::new(get_ffmpeg_path().expect("FFmpeg required"));
    crate::support::ffmpeg::apply_no_window(&mut command);
    let generated = command
        .args([
            "-y",
            "-f",
            "lavfi",
            "-i",
            "sine=frequency=440:duration=1",
            "-c:a",
            "flac",
        ])
        .arg(&source)
        .output()
        .unwrap();
    assert!(
        generated.status.success(),
        "{}",
        String::from_utf8_lossy(&generated.stderr)
    );
    let original = fs::read(&source).unwrap();
    let workspace_str = workspace.to_str().unwrap();
    let backup_before = source.with_file_name("rec.original.flac");
    fs::copy(&source, &backup_before).unwrap();
    write_audio_edit_sidecar(
        &source,
        &AudioEditSidecar {
            original_path: backup_before.to_string_lossy().into_owned(),
            ..Default::default()
        },
    )
    .unwrap();
    fs::write(&source, b"edited audio").unwrap();
    let next = rename_media_file(source.to_str().unwrap(), "histoire", &[]).unwrap();
    let backup = source.with_file_name("histoire.original.flac");
    assert_eq!(fs::read(&backup).unwrap(), original);
    assert!(!backup_before.exists());
    let sidecar = read_audio_edit_sidecar(Path::new(&next)).unwrap();
    assert_eq!(
        fs::canonicalize(sidecar.original_path).unwrap(),
        fs::canonicalize(&backup).unwrap()
    );
    fs::write(&source, b"new homonym").unwrap();
    delete_workspace_media_file(source.to_str().unwrap(), workspace_str, &[]).unwrap();
    assert_eq!(fs::read(&backup).unwrap(), original);
    let restored = restore_audio_original(&next, None, Some(workspace_str), false).unwrap();
    assert!(!restored.path_changed);
    assert_eq!(fs::read(&next).unwrap(), original);
    assert!(!backup.exists());
    fs::remove_dir_all(workspace).unwrap();
}

#[test]
fn audio_assembly_filename_forces_flac_and_rejects_paths() {
    // L'assemblage produit un fichier de travail FLAC (sans perte) : l'encodage
    // MP3 n'a plus lieu qu'à la génération du pack.
    assert_eq!(
        validate_audio_assembly_filename("histoire_complete").unwrap(),
        "histoire_complete.flac"
    );
    assert_eq!(
        validate_audio_assembly_filename("histoire_complete.mp3").unwrap(),
        "histoire_complete.flac"
    );
    let err = validate_audio_assembly_filename("../histoire.mp3").unwrap_err();
    assert!(err.contains_any_code(&[codes::FILES_INVALID_FINAL_FILE_NAME]));
    let err = validate_audio_assembly_filename("histoire:complete.mp3").unwrap_err();
    assert!(err.contains_any_code(&[codes::FILES_FINAL_NAME_CHARS_INVALID]));
}

#[test]
fn audio_assembly_unique_path_never_overwrites() {
    let project_dir = temp_project_dir("assembly_unique");
    fs::create_dir_all(&project_dir).expect("create temp project dir");
    let existing = project_dir.join("histoire.mp3");
    fs::write(&existing, b"audio").expect("write existing file");

    let next = unique_audio_assembly_path(&project_dir, "histoire.mp3").unwrap();
    assert_ne!(next, existing);
    assert_eq!(
        next.file_name()
            .and_then(OsStr::to_str)
            .unwrap()
            .split('.')
            .next()
            .unwrap(),
        next.file_stem().and_then(OsStr::to_str).unwrap()
    );
    assert!(next
        .file_name()
        .and_then(OsStr::to_str)
        .unwrap()
        .starts_with("histoire--"));

    fs::remove_dir_all(project_dir).expect("cleanup temp project dir");
}

#[test]
fn is_original_backup_matches_convention() {
    assert!(is_original_backup("song.original.mp3"));
    assert!(is_original_backup("song.original-2.mp3"));
    assert!(is_original_backup("song.original-42.flac"));
    assert!(is_original_backup(r"C:\path\to\song.original.mp3"));

    assert!(!is_original_backup("song.mp3"));
    assert!(!is_original_backup("song.originals.mp3"));
    assert!(!is_original_backup("song.original-.mp3"));
    assert!(!is_original_backup("song.original-a.mp3"));
    assert!(!is_original_backup("original.mp3"));
    assert!(!is_original_backup(""));
}

#[test]
fn restore_audio_original_supports_legacy_hidden_backup() {
    let workspace = temp_workspace_with_dirs("restore_legacy");
    let imports = workspace.join("fichiers-importes");
    let edited = imports.join("song.mp3");
    let legacy_backup = imports.join(AUDIO_EDIT_DIR).join("song.mp3.original.mp3");
    write_temp_file(&edited, b"edited");
    write_temp_file(&legacy_backup, b"original");
    write_audio_edit_sidecar(
        &edited,
        &AudioEditSidecar {
            original_path: legacy_backup.to_string_lossy().to_string(),
            mode: "trim".to_string(),
            start_sec: 0.0,
            end_sec: 1.0,
            fade_in_sec: 0.0,
            fade_out_sec: 0.0,
            cut_fade_sec: 0.0,
        },
    )
    .expect("write sidecar");
    let sidecar = audio_edit_sidecar_path(&edited).expect("sidecar path");

    restore_audio_original(
        edited.to_str().unwrap(),
        None,
        Some(workspace.to_str().unwrap()),
        false,
    )
    .expect("restore original");

    assert_eq!(fs::read(&edited).expect("read restored"), b"original");
    assert!(!legacy_backup.exists(), "legacy backup should be consumed");
    assert!(!sidecar.exists(), "sidecar should be removed");
    assert!(
        !imports.join(AUDIO_EDIT_DIR).exists(),
        "empty legacy dot folder should be cleaned"
    );

    fs::remove_dir_all(workspace).expect("cleanup");
}

#[test]
fn restore_audio_original_switches_back_to_managed_original_when_path_changed() {
    let workspace = temp_workspace_with_dirs("restore_managed_original");
    let imports = workspace.join("fichiers-importes");
    let generated = workspace.join("voix-generees");
    let original = generated.join("voice.wav");
    let edited = imports.join("voice_edit.flac");
    write_temp_file(&original, b"original");
    write_temp_file(&edited, b"edited flac");
    write_audio_edit_sidecar(
        &edited,
        &AudioEditSidecar {
            original_path: original.to_string_lossy().to_string(),
            mode: "trim".to_string(),
            start_sec: 0.0,
            end_sec: 1.0,
            fade_in_sec: 0.0,
            fade_out_sec: 0.0,
            cut_fade_sec: 0.0,
        },
    )
    .expect("write sidecar");
    let sidecar = audio_edit_sidecar_path(&edited).expect("sidecar path");

    let result = restore_audio_original(
        edited.to_str().unwrap(),
        None,
        Some(workspace.to_str().unwrap()),
        false,
    )
    .expect("restore original");

    assert_eq!(
        fs::canonicalize(PathBuf::from(&result.output_path)).expect("canonical output path"),
        fs::canonicalize(&original).expect("canonical original path")
    );
    assert!(result.path_changed);
    assert_eq!(
        fs::canonicalize(PathBuf::from(
            result.original_path.as_deref().expect("original path"),
        ))
        .expect("canonical result original path"),
        fs::canonicalize(&original).expect("canonical original path")
    );
    assert_eq!(fs::read(&original).expect("read original"), b"original");
    assert_eq!(
        fs::read(&edited).expect("read edited"),
        b"edited flac",
        "the edited FLAC should not be overwritten with bytes from the original"
    );
    assert!(!sidecar.exists(), "sidecar should be removed");

    fs::remove_dir_all(workspace).expect("cleanup");
}

#[test]
fn restore_audio_original_does_not_delete_unexpected_external_original() {
    let workspace = temp_workspace_with_dirs("restore_external_guard");
    let imports = workspace.join("fichiers-importes");
    let outside = temp_project_dir("restore_external_source");
    let edited = imports.join("song.mp3");
    let external_original = outside.join("external.mp3");
    write_temp_file(&edited, b"edited");
    write_temp_file(&external_original, b"external original");
    write_audio_edit_sidecar(
        &edited,
        &AudioEditSidecar {
            original_path: external_original.to_string_lossy().to_string(),
            mode: "trim".to_string(),
            start_sec: 0.0,
            end_sec: 1.0,
            fade_in_sec: 0.0,
            fade_out_sec: 0.0,
            cut_fade_sec: 0.0,
        },
    )
    .expect("write sidecar");

    restore_audio_original(
        edited.to_str().unwrap(),
        None,
        Some(workspace.to_str().unwrap()),
        false,
    )
    .expect("restore original");

    assert_eq!(
        fs::read(&edited).expect("read restored"),
        b"external original"
    );
    assert!(
        external_original.exists(),
        "restore must not delete a sidecar path outside expected backup locations"
    );

    fs::remove_dir_all(workspace).expect("cleanup workspace");
    fs::remove_dir_all(outside).expect("cleanup outside");
}

fn isolated_preview_root(name: &str) -> PathBuf {
    let root = temp_project_dir(&format!("audio_preview_{name}"));
    fs::create_dir_all(&root).expect("create isolated preview root");
    root
}

fn managed_preview_path(root: &Path, suffix: &str) -> PathBuf {
    root.join(format!("{}{}.wav", AUDIO_PREVIEW_PREFIX, suffix))
}

#[test]
fn managed_audio_preview_recognizes_only_direct_regular_wav_files() {
    let root = isolated_preview_root("recognize");
    let preview = managed_preview_path(&root, "valid");
    write_temp_file(&preview, b"preview");

    let validated =
        validate_managed_audio_preview_in(&preview, &root).expect("validate managed preview");
    assert_eq!(
        validated.expect("existing managed preview"),
        fs::canonicalize(&preview).expect("canonical preview")
    );

    fs::remove_dir_all(root).expect("cleanup");
}

#[test]
fn managed_audio_preview_rejects_outside_similar_prefix_and_wrong_extension() {
    let root = isolated_preview_root("reject");
    let outside = temp_project_dir("audio_preview_outside");
    fs::create_dir_all(&outside).expect("create outside dir");

    let outside_preview = managed_preview_path(&outside, "outside");
    write_temp_file(&outside_preview, b"outside");
    assert!(validate_managed_audio_preview_in(&outside_preview, &root)
        .unwrap_err()
        .contains_any_code(&[codes::AUDIO_PREVIEW_PATH_OUTSIDE]));

    let similar = root.join("story_studio_audio_previews_similar.wav");
    write_temp_file(&similar, b"similar");
    assert!(validate_managed_audio_preview_in(&similar, &root).is_err());

    let wrong_extension = root.join(format!("{}wrong.mp3", AUDIO_PREVIEW_PREFIX));
    write_temp_file(&wrong_extension, b"wrong");
    assert!(validate_managed_audio_preview_in(&wrong_extension, &root).is_err());

    fs::remove_dir_all(root).expect("cleanup root");
    fs::remove_dir_all(outside).expect("cleanup outside");
}

#[test]
fn managed_audio_preview_rejects_subdirectories_and_symlinks() {
    let root = isolated_preview_root("nested");
    let nested = root.join("nested");
    fs::create_dir_all(&nested).expect("create nested dir");
    let nested_preview = managed_preview_path(&nested, "nested");
    write_temp_file(&nested_preview, b"nested");
    assert!(validate_managed_audio_preview_in(&nested_preview, &root).is_err());

    let target = managed_preview_path(&root, "target");
    let link = managed_preview_path(&root, "link");
    write_temp_file(&target, b"target");
    #[cfg(windows)]
    let symlink_result = std::os::windows::fs::symlink_file(&target, &link);
    #[cfg(unix)]
    let symlink_result = std::os::unix::fs::symlink(&target, &link);
    if symlink_result.is_ok() {
        assert!(validate_managed_audio_preview_in(&link, &root)
            .unwrap_err()
            .contains_any_code(&[codes::AUDIO_PREVIEW_SYMLINK_FORBIDDEN]));
    }

    fs::remove_dir_all(root).expect("cleanup");
}

#[test]
fn discard_audio_preview_is_scoped_and_idempotent() {
    let root = isolated_preview_root("discard");
    let preview = managed_preview_path(&root, "discard");
    write_temp_file(&preview, b"preview");

    discard_audio_preview_in(&preview, &root).expect("discard managed preview");
    assert!(!preview.exists());
    discard_audio_preview_in(&preview, &root).expect("discard already absent preview");

    fs::remove_dir_all(root).expect("cleanup");
}

#[test]
fn cleanup_old_audio_previews_preserves_recent_and_foreign_files() {
    let root = isolated_preview_root("cleanup");
    let old = managed_preview_path(&root, "old");
    let recent = managed_preview_path(&root, "recent");
    let foreign = root.join("unrelated.wav");
    write_temp_file(&old, b"old");
    write_temp_file(&recent, b"recent");
    write_temp_file(&foreign, b"foreign");

    let old_time = std::time::SystemTime::now()
        .checked_sub(std::time::Duration::from_secs(48 * 3600))
        .expect("old timestamp");
    let old_file = fs::OpenOptions::new()
        .write(true)
        .open(&old)
        .expect("open old preview");
    old_file
        .set_times(fs::FileTimes::new().set_modified(old_time))
        .expect("set old timestamp");

    let report = cleanup_old_audio_previews_in(
        &root,
        std::time::Duration::from_secs(24 * 3600),
        std::time::SystemTime::now(),
    )
    .expect("cleanup old previews");

    assert_eq!(report.removed, 1);
    assert_eq!(report.errors, 0);
    assert!(!old.exists());
    assert!(recent.exists());
    assert!(foreign.exists());

    fs::remove_dir_all(root).expect("cleanup");
}

#[test]
fn restoring_duplicate_audio_preserves_other_screen_and_restoration_chain() {
    let workspace = temp_workspace_with_dirs("shared_restore");
    let workspace_str = workspace.to_str().unwrap();
    let original_screen_path = workspace
        .join("fichiers-importes/source.flac")
        .to_string_lossy()
        .into_owned();
    let duplicate_screen_path = workspace
        .join("fichiers-importes/copy.flac")
        .to_string_lossy()
        .into_owned();
    let backup = workspace.join("fichiers-importes/source.original.flac");
    let original_bytes = b"original source".to_vec();
    let before = b"first derivative".to_vec();
    fs::write(&backup, &original_bytes).unwrap();
    fs::write(&original_screen_path, &before).unwrap();
    fs::write(&duplicate_screen_path, b"second derivative").unwrap();
    let original_screen_path =
        crate::support::paths::path_for_frontend(fs::canonicalize(&original_screen_path).unwrap());
    for (path, original) in [
        (&original_screen_path, backup.to_string_lossy().into_owned()),
        (&duplicate_screen_path, original_screen_path.clone()),
    ] {
        write_audio_edit_sidecar(
            Path::new(path),
            &AudioEditSidecar {
                original_path: original,
                ..Default::default()
            },
        )
        .unwrap();
    }
    let restored_copy =
        restore_audio_original(&duplicate_screen_path, None, Some(workspace_str), false)
            .expect("restore copy to its source");
    assert_eq!(restored_copy.output_path, original_screen_path);
    assert_eq!(fs::read(&original_screen_path).unwrap(), before);
    assert!(read_audio_edit_sidecar(Path::new(&original_screen_path)).is_some());

    // Both screens now use the first edit again: restoring one must preserve
    // the other screen and its sidecar, including its ability to restore later.
    let restored = restore_audio_original(&original_screen_path, None, Some(workspace_str), true)
        .expect("restore shared audio into separate file");
    assert!(restored.path_changed);
    assert_eq!(fs::read(&restored.output_path).unwrap(), original_bytes);
    assert_eq!(fs::read(&original_screen_path).unwrap(), before);
    restore_audio_original(&original_screen_path, None, Some(workspace_str), false)
        .expect("restore remaining unshared screen");
    assert_eq!(fs::read(&original_screen_path).unwrap(), original_bytes);
    assert_eq!(fs::read(&restored.output_path).unwrap(), original_bytes);
    fs::remove_dir_all(workspace).unwrap();
}

#[test]
fn audio_original_available_requires_managed_audio_sidecar_and_existing_original() {
    let workspace = temp_workspace_with_dirs("original_available");
    let input = workspace.join("enregistrements/edited.flac");
    let original = workspace.join("enregistrements/edited.original.flac");
    fs::write(&input, b"edited").unwrap();
    let available = || audio_original_available(input.to_str().unwrap(), None, workspace.to_str());
    assert!(
        !available(),
        "un son jamais retouche ne propose pas Restaurer"
    );
    write_audio_edit_sidecar(
        &input,
        &AudioEditSidecar {
            original_path: original.to_string_lossy().into_owned(),
            ..Default::default()
        },
    )
    .unwrap();
    assert!(!available(), "original disparu");
    fs::write(&original, b"original").unwrap();
    assert!(available(), "son retouche restaurable");
    assert!(!audio_original_available(
        input.to_str().unwrap(),
        None,
        None
    ));
    assert_eq!(fs::read(&input).unwrap(), b"edited");
    assert_eq!(fs::read(&original).unwrap(), b"original");
    fs::remove_dir_all(workspace).unwrap();
}

/// L'image d'un son est sa pochette, jamais la première image d'une vidéo.
#[test]
fn only_an_attached_cover_is_extracted_never_a_video_frame() {
    use crate::support::media_formats::tests::{make_real_audio, make_silent_video};
    let workspace = temp_workspace_with_dirs("cover_or_video");
    let out = workspace.join("images");
    let run = |args: &[&str], name: &str| {
        let path = workspace.join(name);
        let mut command = std::process::Command::new(get_ffmpeg_path().expect("FFmpeg required"));
        crate::support::ffmpeg::apply_no_window(&mut command);
        let output = command
            .args(["-v", "error", "-y"])
            .args(args)
            .arg(&path)
            .output()
            .unwrap();
        assert!(output.status.success(), "{name}: {output:?}");
        path
    };
    let extract = |path: &Path| extract_audio_embedded_image(path.to_str().unwrap(), &out).unwrap();
    let cover = run(
        &["-f", "lavfi", "-i", "testsrc=size=64x64", "-frames:v", "1"],
        "cover.png",
    );
    let cover = cover.to_str().unwrap();
    for (name, codec) in [
        ("cover.mp3", "libmp3lame"),
        ("cover.m4b", "aac"),
        ("cover.flac", "flac"),
    ] {
        let sound = run(
            &[
                "-f",
                "lavfi",
                "-i",
                "sine=duration=1",
                "-i",
                cover,
                "-map",
                "0",
                "-map",
                "1",
                "-c:a",
                codec,
                "-c:v",
                "copy",
                "-disposition:v",
                "attached_pic",
            ],
            name,
        );
        let image = extract(&sound).unwrap_or_else(|| panic!("pochette perdue : {name}"));
        assert!(Path::new(&image).is_file(), "{name}");
    }
    for ext in ["mp4", "mov", "3gp", "mp3"] {
        let file = make_real_audio(&workspace, ext, 0.5).expect("FFmpeg required");
        assert_eq!(extract(&file), None, "{ext}");
    }
    assert_eq!(extract(&make_silent_video(&workspace)), None);
    let _ = fs::remove_dir_all(workspace);
}
