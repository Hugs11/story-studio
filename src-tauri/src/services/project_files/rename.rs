use super::project_storage::{atomic_write, remap_sidecar, ProjectFolderMove};
use crate::support::paths::{path_for_frontend, path_key};
use crate::support::user_message::{codes, UserMessage};
use std::{
    collections::{HashMap, HashSet},
    fs,
    path::{Path, PathBuf},
};

fn failure(error: impl std::fmt::Display) -> UserMessage {
    UserMessage::new(codes::FILES_MEDIA_RENAME_FAILED).with_detail(error.to_string())
}

fn check_destination(source: &Path, target: &Path) -> Result<(), UserMessage> {
    if target.try_exists().map_err(failure)? {
        // Case-only spelling aliases on an insensitive filesystem resolve to the same path.
        let case_only = source.file_name().unwrap().to_string_lossy().to_lowercase()
            == target.file_name().unwrap().to_string_lossy().to_lowercase();
        if !case_only
            || fs::canonicalize(source).map_err(failure)?
                != fs::canonicalize(target).map_err(failure)?
        {
            return Err(UserMessage::new(codes::FILES_MEDIA_RENAME_COLLISION));
        }
    }
    Ok(())
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RenamePublication {
    path: PathBuf,
    temporary: Option<PathBuf>,
    expected: String,
    target: String,
}

impl RenamePublication {
    fn publish(&self, target: &Path) -> Result<(), UserMessage> {
        if path_key(&self.target) != path_key(&path_for_frontend(target))
            || !self.path.is_absolute()
            || self.path == target
            || super::project_storage::is_link(&fs::symlink_metadata(&self.path).map_err(failure)?)
            || fs::read(&self.path).map_err(failure)? != self.expected.as_bytes()
        {
            return Err(failure("Project changed during rename"));
        }
        if let Some(tmp) = &self.temporary {
            fs::rename(tmp, &self.path).map_err(failure)?;
        }
        Ok(())
    }
}

#[cfg(test)]
fn rename_with_sidecars_using(
    source: &Path,
    target: &Path,
    related: &[String],
    write: impl Fn(&Path, &[u8]) -> Result<(), String>,
) -> Result<(), UserMessage> {
    rename_with_sidecars(source, target, related, write, None)
}

// Keep re-editing metadata with its media and repoint dependencies in the open
// library's adjacent sidecar directories. No search for other projects.
fn rename_with_sidecars(
    source: &Path,
    target: &Path,
    related: &[String],
    write: impl Fn(&Path, &[u8]) -> Result<(), String>,
    publication: Option<&RenamePublication>,
) -> Result<(), UserMessage> {
    let parent = source.parent().unwrap();
    let legacy_dir = parent.join(".story-studio-audio-edits");
    let used_paths: HashSet<String> = related.iter().map(|path| path_key(path)).collect();
    let mut companions = Vec::new();
    for dir in [parent, legacy_dir.as_path()] {
        if !dir.try_exists().map_err(failure)? {
            continue;
        }
        if super::project_storage::is_link(&fs::symlink_metadata(dir).map_err(failure)?) {
            return Err(failure("Linked original backup directory"));
        }
        for entry in fs::read_dir(dir).map_err(failure)? {
            let path = entry.map_err(failure)?.path();
            let name = path.file_name().unwrap().to_string_lossy();
            if !super::audio::edit::is_expected_audio_original_path(source, &path) {
                continue;
            }
            if used_paths.contains(&path_key(&path.to_string_lossy())) {
                return Err(UserMessage::new(codes::FILES_MEDIA_RENAME_COMPANION_USED));
            }
            let metadata = fs::symlink_metadata(&path).map_err(failure)?;
            if !metadata.is_file() || super::project_storage::is_link(&metadata) {
                return Err(failure("Irregular original backup"));
            }
            let suffix = if dir == parent {
                &name[source.file_stem().unwrap().len()..]
            } else {
                &name[source.file_name().unwrap().len()..]
            };
            let new_base = if dir == parent {
                target.file_stem()
            } else {
                target.file_name()
            }
            .unwrap();
            let destination = dir.join(format!("{}{suffix}", new_base.to_string_lossy()));
            check_destination(&path, &destination)?;
            companions.push((path, destination));
        }
    }
    let dirs: HashMap<String, PathBuf> = related
        .iter()
        .map(Path::new)
        .filter(|path| path.is_absolute())
        .chain(std::iter::once(source))
        .filter_map(Path::parent)
        .flat_map(|parent| {
            [
                parent.join(".story-studio-image-edits"),
                parent.join(".story-studio-audio-edits"),
            ]
        })
        .map(|path| (path_key(&path.to_string_lossy()), path))
        .collect();
    let mut mapping = vec![ProjectFolderMove {
        from: path_for_frontend(source),
        to: path_for_frontend(target),
    }];
    mapping.extend(companions.iter().map(|(from, to)| ProjectFolderMove {
        from: path_for_frontend(from),
        to: path_for_frontend(to),
    }));
    let old_name = format!(
        "{}.edit.json",
        source.file_name().unwrap().to_string_lossy()
    );
    let new_name = format!(
        "{}.edit.json",
        target.file_name().unwrap().to_string_lossy()
    );
    let mut prepared = Vec::new();
    for dir in dirs.into_values() {
        if !dir.try_exists().map_err(failure)? {
            continue;
        }
        if super::project_storage::is_link(&fs::symlink_metadata(&dir).map_err(failure)?) {
            return Err(failure("Linked sidecar directory"));
        }
        for entry in fs::read_dir(&dir).map_err(failure)? {
            let entry = entry.map_err(failure)?;
            let path = entry.path();
            if !entry.file_name().to_string_lossy().ends_with(".edit.json") {
                continue;
            }
            let own = path_key(&dir.parent().unwrap().to_string_lossy())
                == path_key(&source.parent().unwrap().to_string_lossy())
                && path_key(&entry.file_name().to_string_lossy()) == path_key(&old_name);
            let read = (|| {
                let metadata = fs::symlink_metadata(&path).map_err(failure)?;
                if !metadata.is_file() || super::project_storage::is_link(&metadata) {
                    return Err(failure("Irregular sidecar"));
                }
                let bytes = fs::read(&path).map_err(failure)?;
                let value: serde_json::Value = serde_json::from_slice(&bytes).map_err(failure)?;
                Ok((bytes, value))
            })();
            let (bytes, mut value) = match read {
                Ok(value) => value,
                Err(error) if own => return Err(error),
                Err(error) => {
                    log::warn!(target: "files", "Skipping unreadable sidecar {}: {error:?}", path.display());
                    continue;
                }
            };
            let before = value.clone();
            remap_sidecar(&mut value, &mapping);
            let destination = if own {
                let destination = dir.join(&new_name);
                check_destination(&path, &destination)?;
                destination
            } else {
                path.clone()
            };
            if before != value || destination != path {
                prepared.push((
                    path,
                    destination,
                    bytes,
                    serde_json::to_vec_pretty(&value).map_err(failure)?,
                ));
            }
        }
    }
    fs::rename(source, target).map_err(failure)?;
    let mut done = Vec::new();
    let mut moved = Vec::new();
    let result = (|| {
        for (from, to) in &companions {
            fs::rename(from, to).map_err(failure)?;
            moved.push((from, to));
        }
        for (path, destination, bytes, rewritten) in &prepared {
            if path != destination {
                fs::rename(path, destination).map_err(failure)?;
            }
            done.push((path, destination, bytes));
            write(destination, rewritten).map_err(failure)?;
        }
        if let Some(project) = publication {
            project.publish(target)?;
        }
        Ok::<_, UserMessage>(())
    })();
    if let Err(error) = result {
        let mut rollback_errors = Vec::new();
        for (path, destination, bytes) in done.into_iter().rev() {
            if let Err(error) = atomic_write(destination, bytes) {
                rollback_errors.push(error);
            }
            if path != destination {
                if let Err(error) = fs::rename(destination, path) {
                    rollback_errors.push(error.to_string());
                }
            }
        }
        for (from, to) in moved.into_iter().rev() {
            if let Err(error) = fs::rename(to, from) {
                rollback_errors.push(error.to_string());
            }
        }
        if let Err(error) = fs::rename(target, source) {
            rollback_errors.push(error.to_string());
        }
        return if rollback_errors.is_empty() {
            Err(error)
        } else {
            Err(failure(format!(
                "{error:?}; rollback: {}",
                rollback_errors.join("; ")
            )))
        };
    }
    Ok(())
}

/// Common filename rules for Windows, macOS and Linux, regardless of the host.
fn valid_stem(name: &str) -> bool {
    let reserved = name.split('.').next().unwrap_or("").to_ascii_uppercase();
    !name.trim().is_empty()
        && !name.starts_with('.')
        && !super::audio::edit::is_original_backup(&format!("{}.flac", name.to_lowercase()))
        && !name.ends_with([' ', '.'])
        && !name
            .chars()
            .any(|c| c.is_control() || "<>:\"/\\|?*".contains(c))
        && !matches!(
            reserved.as_str(),
            "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$"
        )
        && !(reserved.chars().count() == 4
            && (reserved.starts_with("COM") || reserved.starts_with("LPT"))
            && matches!(reserved.chars().last(), Some('1'..='9' | '¹' | '²' | '³')))
}

#[cfg(test)]
pub fn rename_media_file(
    path: &str,
    name: &str,
    related_paths: &[String],
) -> Result<String, UserMessage> {
    rename_media_with_project(path, name, related_paths, None)
}

pub fn rename_media_with_project(
    path: &str,
    name: &str,
    related_paths: &[String],
    publication: Option<&RenamePublication>,
) -> Result<String, UserMessage> {
    validate_media_rename_name(path, name)?;
    let source = Path::new(path);
    let metadata = fs::symlink_metadata(source).map_err(failure)?;
    if !source.is_absolute() || !metadata.is_file() || super::project_storage::is_link(&metadata) {
        return Err(UserMessage::new(codes::FILES_MEDIA_RENAME_FAILED));
    }
    let target = rename_target(source, name);
    if source == target {
        return Ok(path_for_frontend(source));
    }
    check_destination(source, &target)?;
    rename_with_sidecars(source, &target, related_paths, atomic_write, publication)?;
    Ok(path_for_frontend(&target))
}

pub fn validate_media_rename_name(path: &str, name: &str) -> Result<(), UserMessage> {
    if !valid_stem(name) {
        return Err(UserMessage::new(codes::FILES_MEDIA_RENAME_INVALID));
    }
    // Leave room for the edit sidecar and numbered original backup companions.
    if rename_target(Path::new(path), name)
        .file_name()
        .unwrap()
        .to_string_lossy()
        .len()
        > 220
    {
        return Err(UserMessage::new(codes::FILES_MEDIA_RENAME_TOO_LONG));
    }
    Ok(())
}

fn rename_target(source: &Path, name: &str) -> PathBuf {
    let filename = match source.extension() {
        Some(extension) => format!("{name}.{}", extension.to_string_lossy()),
        None => name.to_owned(),
    };
    source.with_file_name(filename)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn failed_project_publication_restores_media() {
        let dir = std::env::temp_dir().join(format!("ss-rename-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let source = dir.join("sound.flac");
        let target = dir.join("new.flac");
        let original = dir.join("sound.original.flac");
        fs::write(&source, b"cut").unwrap();
        fs::write(&original, b"source").unwrap();
        let mut publication = RenamePublication {
            path: dir.join("test.mbah"),
            temporary: Some(dir.join("test.mbah.tmp-1")),
            expected: "saved".into(),
            target: path_for_frontend(&target),
        };
        fs::write(&publication.path, b"external").unwrap();
        let rename = |project: &RenamePublication| {
            rename_media_with_project(source.to_str().unwrap(), "new", &[], Some(project))
        };
        let tmp = publication.temporary.clone().unwrap();
        fs::write(&tmp, b"updated").unwrap();
        assert!(rename(&publication).is_err());
        assert_eq!(fs::read(&publication.path).unwrap(), b"external");
        assert_eq!(fs::read(&source).unwrap(), b"cut");
        publication.expected = "external".into();
        fs::remove_file(&tmp).unwrap();
        assert!(rename(&publication).is_err());
        assert_eq!(fs::read(&source).unwrap(), b"cut");
        assert_eq!(fs::read(&original).unwrap(), b"source");
        assert!(!target.exists());
        assert_eq!(fs::read(&publication.path).unwrap(), b"external");
        fs::write(tmp, b"updated").unwrap();
        rename(&publication).unwrap();
        assert_eq!(fs::read(&publication.path).unwrap(), b"updated");
        assert_eq!(fs::read(&target).unwrap(), b"cut");
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn referenced_original_companions_refuse_before_any_disk_change() {
        let dir = std::env::temp_dir().join(format!("ss-rename-{}", uuid::Uuid::new_v4()));
        let edits = dir.join(".story-studio-audio-edits");
        fs::create_dir_all(&edits).unwrap();
        let source = dir.join("rec.flac");
        let target = dir.join("histoire.flac");
        let own = edits.join("rec.flac.edit.json");
        let companions = [
            dir.join("rec.original.flac"),
            dir.join("rec.original-2.mp3"),
            edits.join("rec.flac.original.wav"),
        ];
        fs::write(&source, b"cut").unwrap();
        let json =
            serde_json::json!({ "original_path": path_for_frontend(&companions[0]) }).to_string();
        fs::write(&own, &json).unwrap();
        for companion in &companions {
            fs::write(companion, b"original").unwrap();
        }
        for companion in &companions {
            let error = rename_with_sidecars_using(
                &source,
                &target,
                &[path_for_frontend(companion)],
                |_, _| panic!("sidecar write before refusal"),
            )
            .unwrap_err();
            assert_eq!(error.code, "FILES_MEDIA_RENAME_COMPANION_USED");
            assert_eq!(fs::read(&source).unwrap(), b"cut");
            assert_eq!(fs::read(&own).unwrap(), json.as_bytes());
            for original in &companions {
                assert_eq!(fs::read(original).unwrap(), b"original");
            }
            assert!(!target.exists());
            assert_eq!(fs::read_dir(&dir).unwrap().count(), 4);
            assert_eq!(fs::read_dir(&edits).unwrap().count(), 2);
        }
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn different_extension_original_follows_renamed_cut_and_sidecar() {
        let dir = std::env::temp_dir().join(format!("ss-rename-{}", uuid::Uuid::new_v4()));
        let edits = dir.join(".story-studio-audio-edits");
        fs::create_dir_all(&edits).unwrap();
        let source = dir.join("x_edit_1.flac");
        let original = dir.join("x_edit_1.original.mp3");
        let next_original = dir.join("histoire.original.mp3");
        let own = edits.join("x_edit_1.flac.edit.json");
        fs::write(&source, b"cut flac").unwrap();
        fs::write(&original, b"original mp3").unwrap();
        fs::write(
            &own,
            serde_json::json!({ "original_path": path_for_frontend(&original) }).to_string(),
        )
        .unwrap();
        let next = rename_media_file(source.to_str().unwrap(), "histoire", &[]).unwrap();
        assert_eq!(fs::read(&next).unwrap(), b"cut flac");
        assert_eq!(fs::read(&next_original).unwrap(), b"original mp3");
        assert!(!original.exists());
        assert!(!own.exists());
        assert!(super::super::audio::edit::is_expected_audio_original_path(
            Path::new(&next),
            &next_original
        ));
        let value: serde_json::Value =
            serde_json::from_slice(&fs::read(edits.join("histoire.flac.edit.json")).unwrap())
                .unwrap();
        assert_eq!(
            value["original_path"],
            path_for_frontend(&next_original).replace('\\', "/")
        );
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn length_limit_counts_utf8_bytes_and_extension() {
        assert!(validate_media_rename_name("sound.flac", &"é".repeat(107)).is_ok());
        assert_eq!(
            validate_media_rename_name("sound.flac", &"é".repeat(108))
                .unwrap_err()
                .code,
            codes::FILES_MEDIA_RENAME_TOO_LONG
        );
        assert_eq!(
            validate_media_rename_name("sound.flac", &"x".repeat(216))
                .unwrap_err()
                .code,
            codes::FILES_MEDIA_RENAME_TOO_LONG
        );
    }

    #[test]
    fn originals_collisions_and_midway_failure_restore_every_companion() {
        use std::cell::Cell;
        let dir = std::env::temp_dir().join(format!("ss-rename-{}", uuid::Uuid::new_v4()));
        let edits = dir.join(".story-studio-audio-edits");
        fs::create_dir_all(&edits).unwrap();
        let source = dir.join("rec.flac");
        let target = dir.join("histoire.flac");
        let backup = dir.join("rec.original-2.flac");
        let next_backup = dir.join("histoire.original-2.flac");
        let legacy = edits.join("rec.flac.original.wav");
        let next_legacy = edits.join("histoire.flac.original.wav");
        let own = edits.join("rec.flac.edit.json");
        let other = edits.join("other.flac.edit.json");
        fs::write(&source, b"cut").unwrap();
        fs::write(&backup, b"original").unwrap();
        fs::write(&legacy, b"legacy").unwrap();
        let json = serde_json::json!({ "original_path": path_for_frontend(&backup) }).to_string();
        fs::write(&own, &json).unwrap();
        fs::write(&other, &json).unwrap();
        for collision in [&next_backup, &next_legacy] {
            fs::write(collision, b"occupied").unwrap();
            assert!(rename_media_file(source.to_str().unwrap(), "histoire", &[]).is_err());
            assert_eq!(fs::read(collision).unwrap(), b"occupied");
            assert_eq!(fs::read(&source).unwrap(), b"cut");
            assert_eq!(fs::read(&backup).unwrap(), b"original");
            assert_eq!(fs::read(&legacy).unwrap(), b"legacy");
            assert_eq!(fs::read(&own).unwrap(), json.as_bytes());
            fs::remove_file(collision).unwrap();
        }
        let writes = Cell::new(0);
        assert!(
            rename_with_sidecars_using(&source, &target, &[], |path, bytes| {
                assert!(next_backup.exists() && next_legacy.exists());
                writes.set(writes.get() + 1);
                if writes.get() == 2 {
                    return Err("injected write failure".into());
                }
                atomic_write(path, bytes)
            })
            .is_err()
        );
        assert_eq!(writes.get(), 2);
        for (path, bytes) in [
            (&source, b"cut".as_slice()),
            (&backup, b"original"),
            (&legacy, b"legacy"),
            (&own, json.as_bytes()),
            (&other, json.as_bytes()),
        ] {
            assert_eq!(fs::read(path).unwrap(), bytes);
        }
        for path in [
            &target,
            &next_backup,
            &next_legacy,
            &edits.join("histoire.flac.edit.json"),
        ] {
            assert!(!path.exists());
        }
        rename_media_file(source.to_str().unwrap(), "histoire", &[]).unwrap();
        assert!(super::super::audio::edit::is_expected_audio_original_path(
            &target,
            &next_backup
        ));
        assert!(super::super::audio::edit::is_expected_audio_original_path(
            &target,
            &next_legacy
        ));
        for path in [&other, &edits.join("histoire.flac.edit.json")] {
            let value: serde_json::Value =
                serde_json::from_slice(&fs::read(path).unwrap()).unwrap();
            assert_eq!(
                value["original_path"],
                path_for_frontend(&next_backup).replace('\\', "/")
            );
        }
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn unreadable_unrelated_sidecar_is_ignored_but_own_sidecar_refuses() {
        let dir = std::env::temp_dir().join(format!("ss-rename-{}", uuid::Uuid::new_v4()));
        let edits = dir.join(".story-studio-audio-edits");
        fs::create_dir_all(&edits).unwrap();
        let source = dir.join("rec.flac");
        fs::write(&source, b"audio").unwrap();
        fs::write(edits.join("other.flac.edit.json"), b"{broken").unwrap();
        let own = edits.join("rec.flac.edit.json");
        fs::write(&own, b"{broken").unwrap();
        assert!(rename_media_file(source.to_str().unwrap(), "histoire", &[]).is_err());
        assert!(source.exists());
        fs::remove_file(&own).unwrap();
        let next = rename_media_file(source.to_str().unwrap(), "histoire", &[]).unwrap();
        assert_eq!(fs::read(next).unwrap(), b"audio");
        assert_eq!(
            fs::read(edits.join("other.flac.edit.json")).unwrap(),
            b"{broken"
        );
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn rejects_names_on_all_platforms() {
        for name in [
            "",
            " ",
            ".",
            "..",
            "a/xyz",
            "a\\b",
            "a:b",
            "a?",
            "a*",
            "a<",
            "a>",
            "a|",
            "a\"",
            "a\n",
            "a.",
            "a ",
            "CON",
            "nul.txt",
            "COM1",
            "LPT9",
            "COM¹",
            ".secret",
            "x.original",
            "x.original-2",
            "x.ORIGINAL",
        ] {
            assert!(!valid_stem(name), "{name:?}");
        }
        for name in ["histoire maman partie 1", "été", "COM10", "a.b"] {
            assert!(valid_stem(name), "{name:?}");
        }
    }

    #[test]
    fn rename_collision_case_and_missing() {
        let dir = std::env::temp_dir().join(format!("ss-rename-{}", uuid::Uuid::new_v4()));
        fs::create_dir(&dir).unwrap();
        let source = dir.join("rec_0779.FLAC");
        fs::write(&source, b"audio").unwrap();
        let renamed =
            rename_media_file(source.to_str().unwrap(), "histoire maman partie 1", &[]).unwrap();
        assert_eq!(fs::read(&renamed).unwrap(), b"audio");
        assert!(!source.exists());
        let taken = dir.join("pris.FLAC");
        fs::write(&taken, b"other").unwrap();
        assert!(rename_media_file(&renamed, "pris", &[]).is_err());
        assert_eq!(fs::read(&taken).unwrap(), b"other");
        for invalid in ["", "a:b", "NUL"] {
            assert!(rename_media_file(&renamed, invalid, &[]).is_err());
            assert_eq!(fs::read(&renamed).unwrap(), b"audio");
        }
        let cased = rename_media_file(&renamed, "Histoire maman partie 1", &[]).unwrap();
        assert_eq!(fs::read(&cased).unwrap(), b"audio");
        assert!(fs::read_dir(&dir)
            .unwrap()
            .any(|e| e.unwrap().file_name() == "Histoire maman partie 1.FLAC"));
        assert!(rename_media_file(source.to_str().unwrap(), "absent", &[]).is_err());
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn sidecars_follow_name_and_dependencies_and_refuse_collision_before_disk_changes() {
        let dir = std::env::temp_dir().join(format!("ss-rename-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(dir.join(".story-studio-image-edits")).unwrap();
        let source = dir.join("image.png");
        fs::write(&source, b"image").unwrap();
        let sidecar = dir.join(".story-studio-image-edits/image.png.edit.json");
        fs::write(
            &sidecar,
            serde_json::json!({"version": 1, "sourcePath": path_for_frontend(&source)}).to_string(),
        )
        .unwrap();
        let target_sidecar = dir.join(".story-studio-image-edits/nouveau.png.edit.json");
        fs::write(&target_sidecar, b"occupied").unwrap();
        assert!(rename_media_file(source.to_str().unwrap(), "nouveau", &[]).is_err());
        assert!(source.exists());
        assert!(sidecar.exists());
        fs::remove_file(&target_sidecar).unwrap();
        let renamed = rename_media_file(source.to_str().unwrap(), "nouveau", &[]).unwrap();
        assert!(!sidecar.exists());
        let metadata: serde_json::Value =
            serde_json::from_slice(&fs::read(&target_sidecar).unwrap()).unwrap();
        assert_eq!(metadata["sourcePath"], renamed.replace('\\', "/"));
        // A source referenced by a sidecar in another known library directory follows too.
        fs::create_dir_all(dir.join("other/.story-studio-audio-edits")).unwrap();
        let other = dir.join("other/.story-studio-audio-edits/edited.flac.edit.json");
        fs::write(
            &other,
            serde_json::json!({"original_path": renamed}).to_string(),
        )
        .unwrap();
        let next = rename_media_file(
            &renamed,
            "Nouveau",
            &[path_for_frontend(dir.join("other/edited.flac"))],
        )
        .unwrap();
        let metadata: serde_json::Value =
            serde_json::from_slice(&fs::read(&other).unwrap()).unwrap();
        assert_eq!(metadata["original_path"], next.replace('\\', "/"));
        fs::remove_dir_all(dir).unwrap();
    }
}
