use crate::services::project_files;
use crate::support::lunii_zip_validator::{validate_lunii_zip, LuniiZipValidationReport};
use crate::support::user_message;
use crate::support::user_message::codes;
use crate::support::user_message::UserMessage;

#[tauri::command]
pub fn validate_media_rename_name(path: String, name: String) -> Result<(), UserMessage> {
    project_files::validate_media_rename_name(&path, &name)
}

#[tauri::command]
pub fn rename_media_file(
    path: String,
    name: String,
    related_paths: Vec<String>,
    publication: Option<project_files::RenamePublication>,
) -> Result<String, UserMessage> {
    project_files::rename_media_with_project(&path, &name, &related_paths, publication.as_ref())
}

pub mod media {
    use super::*;
    use crate::services::project_files::{MediaDeletionScope, ProjectMediaDestination};
    use crate::support::temp;
    use std::path::Path;

    fn scope(
        app: &tauri::AppHandle,
        workspace: &str,
        project: Option<ProjectMediaDestination>,
    ) -> Result<MediaDeletionScope, String> {
        let sessions = temp::app_cache_subdir(app, temp::SESSION_WORKSPACES_DIR)?;
        if temp::is_session_workspace_dir(&sessions, Path::new(workspace))? {
            return Ok(MediaDeletionScope::Session);
        }
        project.map(MediaDeletionScope::Project).ok_or_else(|| {
            UserMessage::new(codes::FILES_FOREIGN_UNRESERVED_MEDIA_TARGET).into_transport()
        })
    }

    #[tauri::command(async)]
    pub fn deletable_project_media(
        app: tauri::AppHandle,
        paths: Vec<String>,
        workspace_dir: String,
        project: Option<ProjectMediaDestination>,
    ) -> Vec<String> {
        let Ok(scope) = scope(&app, &workspace_dir, project) else {
            return vec![];
        };
        scope.permitted_paths(&workspace_dir, paths)
    }

    #[tauri::command]
    pub fn delete_workspace_media_file(
        app: tauri::AppHandle,
        path: String,
        workspace_dir: String,
        project: Option<ProjectMediaDestination>,
        preserve_paths: Option<Vec<String>>,
        cascade: Option<bool>,
    ) -> Result<(), UserMessage> {
        if cascade == Some(false) && project.is_none() {
            return super::delete_workspace_media_file(
                path,
                workspace_dir,
                preserve_paths,
                cascade,
            );
        }
        user_message::user_message_result(|| {
            let scope = scope(&app, &workspace_dir, project)?;
            project_files::delete_project_media_file(
                &path,
                &workspace_dir,
                preserve_paths.as_deref().unwrap_or_default(),
                &scope,
            )
        })
    }
}

pub fn delete_workspace_media_file(
    path: String,
    workspace_dir: String,
    preserve_paths: Option<Vec<String>>,
    cascade: Option<bool>,
) -> Result<(), UserMessage> {
    crate::support::user_message::user_message_result(|| {
        log::info!(target: "files", "delete_workspace_media_file: '{}'", path);
        // La médiathèque conserve sa cascade historique ; un producteur qui
        // abandonne sa propre sortie ne possède que ce fichier précis.
        let result = if cascade == Some(false) {
            project_files::delete_workspace_media_file_only(&path, &workspace_dir)
        } else {
            project_files::delete_workspace_media_file(
                &path,
                &workspace_dir,
                preserve_paths.as_deref().unwrap_or(&[]),
            )
        };
        result
        .inspect_err(|err| log::error!(target: "files", "delete_workspace_media_file failed for '{}': {}", path, err))
    })
}

#[tauri::command]
pub fn extract_audio_embedded_image(
    app: tauri::AppHandle,
    audio_path: String,
) -> Result<Option<String>, UserMessage> {
    crate::support::user_message::user_message_result(|| {
        let output_dir =
            crate::support::temp::app_cache_subdir(&app, crate::support::temp::TEMP_IMAGES_DIR)?;
        project_files::extract_audio_embedded_image(&audio_path, &output_dir)
    })
}

#[tauri::command]
pub async fn audio_original_available(
    input_path: String,
    save_path: Option<String>,
    workspace_dir: Option<String>,
) -> bool {
    tauri::async_runtime::spawn_blocking(move || {
        project_files::audio_original_available(
            &input_path,
            save_path.as_deref(),
            workspace_dir.as_deref(),
        )
    })
    .await
    .unwrap_or(false)
}

#[tauri::command]
pub async fn restore_audio_original(
    input_path: String,
    preserve_input: bool,
    save_path: Option<String>,
    workspace_dir: Option<String>,
) -> Result<project_files::TrimAudioResult, UserMessage> {
    let result: Result<_, String> = async {
    log::info!(target: "files", "restore_audio_original: '{}'", input_path);
    tauri::async_runtime::spawn_blocking(move || {
        project_files::restore_audio_original(&input_path, save_path.as_deref(), workspace_dir.as_deref(), preserve_input)
            .inspect_err(|err| log::error!(target: "files", "restore_audio_original failed for '{}': {}", input_path, err))
    })
    .await
    .map_err(|e| {
            let _msg_error = (e).to_string();
            UserMessage::new(
                codes::FILES_TASK_ABANDONED,
            )
                .param("error", user_message::transport_param(_msg_error.clone()))
                .with_detail(format!(
                    "Tâche abandonnée : {_msg_error}",
                    _msg_error = user_message::transport_detail(&_msg_error),
                ))
                .into_transport()
            })?
}.await;
    result.map_err(UserMessage::from)
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ScanEntry {
    #[serde(rename = "type")]
    pub entry_type: &'static str,
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub children: Vec<ScanEntry>,
    /// Vidéos laissées de côté dans tout le dossier ; renseigné sur la racine seulement.
    #[serde(skip_serializing_if = "is_zero")]
    pub skipped_videos: usize,
}

fn is_zero(count: &usize) -> bool {
    *count == 0
}

const ARCHIVE_EXTENSIONS: &[&str] = &["zip", "7z"];
const IMAGE_EXTENSIONS: &[&str] = &["png", "jpg", "jpeg", "webp", "bmp", "gif"];

// Keep in sync with compareMediaNames. Digit runs may exceed any integer type.
fn compare_names(left: &str, right: &str) -> std::cmp::Ordering {
    fn number(s: &str) -> (&str, &str) {
        let end = s.find(|c: char| !c.is_ascii_digit()).unwrap_or(s.len());
        s.split_at(end)
    }

    fn folded(name: &str) -> String {
        use unicode_normalization::{char::is_combining_mark, UnicodeNormalization};
        name.nfd()
            .filter(|&c| !is_combining_mark(c))
            .collect::<String>()
            .to_lowercase()
            .replace('œ', "oe")
            .replace('æ', "ae")
    }

    let (a, b) = (folded(left), folded(right));
    let (mut a, mut b) = (a.as_str(), b.as_str());
    while let (Some(x), Some(y)) = (a.chars().next(), b.chars().next()) {
        if x.is_ascii_digit() && y.is_ascii_digit() {
            let (n, rest_a) = number(a);
            let (m, rest_b) = number(b);
            let (v, w) = (n.trim_start_matches('0'), m.trim_start_matches('0'));
            let order = v.len().cmp(&w.len()).then_with(|| v.cmp(w));
            if !order.is_eq() {
                return order;
            }
            (a, b) = (rest_a, rest_b);
        } else if x == y {
            (a, b) = (&a[x.len_utf8()..], &b[y.len_utf8()..]);
        } else {
            return x.cmp(&y);
        }
    }
    a.len().cmp(&b.len()).then_with(|| left.cmp(right))
}

fn sorted_entries(read_dir: std::fs::ReadDir) -> Vec<(String, std::path::PathBuf)> {
    let mut entries: Vec<_> = read_dir
        .flatten()
        .map(|e| (e.file_name().to_string_lossy().into_owned(), e.path()))
        .collect();
    entries
        .sort_by(|(a, path_a), (b, path_b)| compare_names(a, b).then_with(|| path_a.cmp(path_b)));
    entries
}

fn scan_dir_recursive(
    dir: &std::path::Path,
    skipped_videos: &mut usize,
) -> Result<Vec<ScanEntry>, String> {
    let read_dir = std::fs::read_dir(dir).map_err(|e| {
        let _msg_dir = (dir.display()).to_string();
        let _msg_error = (e).to_string();
        UserMessage::new(codes::FILES_PATH_READ_FAILED)
            .param("dir", user_message::transport_param(_msg_dir.clone()))
            .param("error", user_message::transport_param(_msg_error.clone()))
            .with_detail(format!(
                "Impossible de lire {_msg_dir} : {_msg_error}",
                _msg_dir = user_message::transport_detail(&_msg_dir),
                _msg_error = user_message::transport_detail(&_msg_error)
            ))
            .into_transport()
    })?;

    let mut entries = Vec::new();
    for (name, path) in sorted_entries(read_dir) {
        if path.is_dir() {
            let children = scan_dir_recursive(&path, skipped_videos)?;
            if !children.is_empty() {
                entries.push(ScanEntry {
                    entry_type: "folder",
                    name,
                    path: None,
                    children,
                    skipped_videos: 0,
                });
            }
        } else {
            // Ignorer les backups visibles d'édition audio (`{stem}.original{-N}.{ext}`)
            if project_files::is_original_backup(&name) || project_files::is_take_work_name(&name) {
                continue;
            }
            let ext = path
                .extension()
                .and_then(|e| e.to_str())
                .unwrap_or("")
                .to_lowercase();
            let entry_type = if crate::support::media_formats::is_folder_audio_extension(&ext) {
                "audio"
            } else if ARCHIVE_EXTENSIONS.contains(&ext.as_str()) {
                "zip"
            } else {
                if crate::support::media_formats::is_video_container_path(&path) {
                    *skipped_videos += 1;
                }
                continue;
            };
            entries.push(ScanEntry {
                entry_type,
                name,
                path: Some(crate::support::paths::path_for_frontend(&path)),
                children: Vec::new(),
                skipped_videos: 0,
            });
        }
    }
    Ok(entries)
}

#[tauri::command]
pub fn scan_import_folder(
    folder_path: String,
    proposed_folder_name: Option<String>,
) -> Result<ScanEntry, UserMessage> {
    crate::support::user_message::user_message_result(|| {
        log::info!(target: "files", "scan_import_folder: '{}'", folder_path);
        let root = std::path::PathBuf::from(&folder_path);
        if !root.is_dir() {
            log::warn!(target: "files", "scan_import_folder: missing path '{}'", folder_path);
            return Err({
                let _msg_folder_path = (folder_path).to_string();
                UserMessage::new(codes::FILES_FOLDER_NOT_FOUND)
                    .param(
                        "folderPath",
                        user_message::transport_param(_msg_folder_path.clone()),
                    )
                    .with_detail(format!(
                        "Dossier introuvable : {_msg_folder_path}",
                        _msg_folder_path = user_message::transport_detail(&_msg_folder_path)
                    ))
                    .into_transport()
            });
        }
        let name = proposed_import_folder_name(&root, proposed_folder_name.as_deref());
        let mut skipped_videos = 0;
        let children = scan_dir_recursive(&root, &mut skipped_videos)
        .inspect_err(|err| log::error!(target: "files", "scan_import_folder failed for '{}': {}", folder_path, err))?;
        Ok(ScanEntry {
            entry_type: "folder",
            name,
            path: None,
            children,
            skipped_videos,
        })
    })
}

fn collect_media_files_recursive(dir: &std::path::Path, out: &mut Vec<String>) {
    let Ok(read_dir) = std::fs::read_dir(dir) else {
        return;
    };
    for (name, path) in sorted_entries(read_dir) {
        if path.is_dir() {
            collect_media_files_recursive(&path, out);
        } else {
            // Ignorer les backups visibles d'édition audio (`{stem}.original{-N}.{ext}`)
            if project_files::is_original_backup(&name) {
                continue;
            }
            let ext = path
                .extension()
                .and_then(|e| e.to_str())
                .unwrap_or("")
                .to_lowercase();
            if crate::support::media_formats::is_folder_audio_extension(&ext)
                || IMAGE_EXTENSIONS.contains(&ext.as_str())
                || ARCHIVE_EXTENSIONS.contains(&ext.as_str())
            {
                out.push(crate::support::paths::path_for_frontend(&path));
            }
        }
    }
}

#[tauri::command]
pub fn list_folder_media_files(folder_path: String) -> Result<Vec<String>, UserMessage> {
    crate::support::user_message::user_message_result(|| {
        let root = std::path::PathBuf::from(&folder_path);
        if !root.is_dir() {
            return Err({
                let _msg_folder_path = (folder_path).to_string();
                UserMessage::new(codes::FILES_FOLDER_NOT_FOUND)
                    .param(
                        "folderPath",
                        user_message::transport_param(_msg_folder_path.clone()),
                    )
                    .with_detail(format!(
                        "Dossier introuvable : {_msg_folder_path}",
                        _msg_folder_path = user_message::transport_detail(&_msg_folder_path)
                    ))
                    .into_transport()
            });
        }
        let mut files = Vec::new();
        collect_media_files_recursive(&root, &mut files);
        Ok(files)
    })
}

#[tauri::command]
pub fn validate_lunii_zip_cmd(zip_path: String) -> LuniiZipValidationReport {
    log::info!(target: "lunii_validator", "validate_lunii_zip_cmd: '{}'", zip_path);
    match project_files::validate_existing_pack_path(&zip_path) {
        Ok(canonical) => validate_lunii_zip(&canonical.to_string_lossy()),
        Err(e) => {
            log::warn!(target: "lunii_validator", "validate path rejected '{}': {}", zip_path, e);
            LuniiZipValidationReport {
                zip_path,
                valid: false,
                issues: vec![crate::support::lunii_zip_validator::ValidationIssue {
                    severity: "error".to_string(),
                    code: "INVALID_PATH".to_string(),
                    message: e,
                }],
            }
        }
    }
}

#[tauri::command]
pub fn resolve_project_folder(
    root: String,
    folder: String,
    work_id: String,
    create: bool,
    category: Option<String>,
) -> Result<String, UserMessage> {
    let result: Result<_, String> = match category {
        Some(category) => {
            project_files::resolve_project_media_folder(&root, &folder, &work_id, &category, create)
        }
        _ => project_files::resolve_project_folder(&root, &folder, &work_id, create),
    };
    result.map_err(UserMessage::from)
}

#[tauri::command]
pub fn rename_project_folder(
    root: String,
    old: String,
    new: String,
    work_id: String,
    original_folders: Option<std::collections::HashMap<String, String>>,
) -> Result<Vec<project_files::ProjectFolderMove>, UserMessage> {
    let result: Result<_, String> = match original_folders {
        Some(folders) => {
            project_files::restore_project_folder(&root, &old, &new, &work_id, &folders)
        }
        None => project_files::rename_project_folder(&root, &old, &new, &work_id),
    };
    result.map_err(UserMessage::from)
}

#[tauri::command]
pub fn copy_project_media<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    source_path: String,
    root: String,
    category: String,
    project_destination: Option<project_files::ProjectMediaDestination>,
    session_root: Option<String>,
) -> Result<project_files::ProjectMediaCopy, UserMessage> {
    crate::support::user_message::user_message_result(|| {
        project_files::copy_project_media(
            &source_path,
            &root,
            &category,
            project_destination.as_ref(),
            session_root.as_deref(),
        )
    })
    .inspect(|copied| {
        crate::services::catalogue::open::import_metadata::remember_copy(
            &app,
            &source_path,
            &copied.path,
        );
    })
}

/// Type réel de chaque chemin (suit les liens symboliques), pour trier un dépôt
/// par ce que le système de fichiers dit et non par l'extension : un dossier
/// nommé `x.mp3` reste un dossier. Un chemin illisible vaut « autre ».
#[tauri::command]
pub async fn path_kinds(paths: Vec<String>) -> Result<Vec<&'static str>, UserMessage> {
    // Un `stat` sur un montage réseau mort bloquerait le fil principal.
    tauri::async_runtime::spawn_blocking(move || kinds_of(&paths))
        .await
        .map_err(|e| UserMessage::from(e.to_string()))
}

fn kinds_of(paths: &[String]) -> Vec<&'static str> {
    paths
        .iter()
        .map(|path| path_kind(std::path::Path::new(path)))
        .collect()
}

#[tauri::command]
pub async fn audio_workshop_relink_fingerprints(
    paths: Vec<String>,
    sizes: Vec<u64>,
) -> Result<std::collections::HashMap<String, String>, UserMessage> {
    tauri::async_runtime::spawn_blocking(move || {
        crate::services::audio_workshop::source::fingerprints_for_relink(paths, &sizes)
    })
    .await
    .map_err(|error| UserMessage::from(error.to_string()))
}

#[tauri::command]
pub async fn audio_workshop_inspect_source(
    id: String,
    path: String,
    stream: u32,
    request_id: Option<String>,
) -> Result<crate::services::audio_workshop::recipe::Source, UserMessage> {
    tauri::async_runtime::spawn_blocking(move || {
        use crate::services::audio_workshop::recipe::Source;
        with_source_request(request_id, |stop| {
            let ffmpeg = crate::support::ffmpeg::get_ffmpeg_path().map_err(UserMessage::from)?;
            Source::inspect(id, std::path::Path::new(&path), stream, &ffmpeg, stop)
                .map_err(|error| error.user_message())
        })
    })
    .await
    .map_err(|error| UserMessage::from(error.to_string()))?
}

/// `quickKey` courant d'un son, pour revérifier une inspection anticipée avant de la poser.
#[tauri::command]
pub async fn audio_workshop_source_quick_key(
    path: String,
    request_id: Option<String>,
) -> Result<crate::services::audio_workshop::source::QuickKey, UserMessage> {
    tauri::async_runtime::spawn_blocking(move || {
        with_source_request(request_id, |_| {
            crate::services::audio_workshop::source::current_quick_key(std::path::Path::new(&path))
                .map_err(|error| error.user_message())
        })
    })
    .await
    .map_err(|error| UserMessage::from(error.to_string()))?
}

#[tauri::command]
pub async fn audio_workshop_check_source(
    source: crate::services::audio_workshop::recipe::Source,
    request_id: Option<String>,
) -> Result<serde_json::Value, UserMessage> {
    tauri::async_runtime::spawn_blocking(move || {
        with_source_request(request_id, |stop| {
            let ffmpeg = crate::support::ffmpeg::get_ffmpeg_path().map_err(UserMessage::from)?;
            let status = source
                .check(std::path::Path::new(&source.path), &ffmpeg, stop)
                .map_err(|error| error.user_message())?;
            Ok(serde_json::json!({ "status": status, "userMessage": status.user_message(&source.path) }))
        })
    })
    .await
    .map_err(|error| UserMessage::from(error.to_string()))?
}

// Un processus tué peut rendre une erreur d'E/S ou ffmpeg avant que le lecteur
// observe son drapeau. Le jeton reste donc l'autorité à la sortie du travail.
fn with_source_request<T>(
    request_id: Option<String>,
    work: impl FnOnce(&std::sync::atomic::AtomicBool) -> Result<T, UserMessage>,
) -> Result<T, UserMessage> {
    use crate::support::source_requests;
    use crate::support::user_message::codes;
    use std::sync::atomic::{AtomicBool, Ordering};

    let guard = request_id.map(source_requests::claim).transpose()?;
    let request = guard.as_ref().map(|guard| &guard.request);
    let _processes = request.map(|request| request.processes.install());
    let stop = AtomicBool::new(false);
    let stop = request.map_or(&stop, |request| &request.stop);
    if stop.load(Ordering::Acquire) {
        return Err(UserMessage::new(codes::FILES_TASK_ABANDONED));
    }
    let result = work(stop);
    if stop.load(Ordering::Acquire) {
        Err(UserMessage::new(codes::FILES_TASK_ABANDONED))
    } else {
        result
    }
}

#[cfg(test)]
mod source_request_tests {
    use super::*;
    use crate::support::source_requests::{self, RequestGuard};

    // Garder le jeton acquis simule une annulation arrivée alors que le
    // lecteur est encore inscrit ; le travail n'a pas encore démarré.
    fn cancelled_request() -> (String, RequestGuard) {
        let id = crate::commands::source_requests::audio_source_request();
        let guard = source_requests::claim(id.clone()).unwrap();
        tauri::async_runtime::block_on(crate::commands::source_requests::audio_source_cancel(
            id.clone(),
        ));
        (id, guard)
    }

    #[test]
    fn inspect_source_cancelled_by_its_token_is_abandoned() {
        let (id, _guard) = cancelled_request();
        let error = tauri::async_runtime::block_on(audio_workshop_inspect_source(
            "s1".into(),
            "unused.wav".into(),
            0,
            Some(id),
        ))
        .unwrap_err();
        assert_eq!(error.code, codes::FILES_TASK_ABANDONED);
    }

    #[test]
    fn check_source_cancelled_by_its_token_is_abandoned() {
        let source = serde_json::from_value(serde_json::json!({
            "id": "s1", "path": "unused.wav", "stream": 0,
            "nativeRate": 44100, "channels": 1, "nativeLength": 44100, "length": 44100,
            "identity": { "sha256": "a".repeat(64), "quickKey": {
                "size": 1, "modifiedMs": null, "createdMs": null, "edgesSha256": "b".repeat(64)
            } },
            "decode": { "ffmpeg": { "version": "test", "sha256": "c".repeat(64) },
                "decoder": "pcm_s16le", "profile": "test", "positionMarkers": [null, null, null, null] }
        })).unwrap();
        let (id, _guard) = cancelled_request();
        let error = tauri::async_runtime::block_on(audio_workshop_check_source(source, Some(id)))
            .unwrap_err();
        assert_eq!(error.code, codes::FILES_TASK_ABANDONED);
    }

    #[test]
    fn source_quick_key_cancelled_by_its_token_is_abandoned() {
        let (id, _guard) = cancelled_request();
        let error = tauri::async_runtime::block_on(audio_workshop_source_quick_key(
            "unused.wav".into(),
            Some(id),
        ))
        .unwrap_err();
        assert_eq!(error.code, codes::FILES_TASK_ABANDONED);
    }

    #[test]
    fn cancellation_during_source_work_replaces_the_observed_check_failure() {
        let id = source_requests::begin();
        let cancel_id = id.clone();
        let error = with_source_request::<()>(Some(id), |_| {
            tauri::async_runtime::block_on(crate::commands::source_requests::audio_source_cancel(
                cancel_id,
            ));
            Err(UserMessage::new(codes::AUDIO_WORKSHOP_CHECK_FAILED))
        })
        .unwrap_err();
        assert_eq!(error.code, codes::FILES_TASK_ABANDONED);
        let error = with_source_request::<()>(None, |_| {
            Err(UserMessage::new(codes::AUDIO_WORKSHOP_CHECK_FAILED))
        })
        .unwrap_err();
        assert_eq!(
            error.code,
            codes::AUDIO_WORKSHOP_CHECK_FAILED,
            "une vraie erreur reste une erreur"
        );
    }
}

fn path_kind(path: &std::path::Path) -> &'static str {
    match std::fs::metadata(path) {
        Ok(meta) if meta.is_dir() => "folder",
        Ok(meta) if meta.is_file() => "file",
        _ => "other",
    }
}

#[cfg(test)]
mod path_kind_tests {
    #[test]
    fn path_kind_follows_the_filesystem_not_the_extension() {
        let dir = std::env::temp_dir().join(format!("ss_path_kind_{}", std::process::id()));
        let folder = dir.join("Histoire.mp3");
        std::fs::create_dir_all(&folder).expect("create folder named like audio");
        let file = dir.join("Vrai.zip");
        std::fs::write(&file, b"x").expect("write file");
        let kinds = super::kinds_of(&[
            folder.to_string_lossy().into_owned(),
            file.to_string_lossy().into_owned(),
            dir.join("absent").to_string_lossy().into_owned(),
        ]);
        assert_eq!(kinds, vec!["folder", "file", "other"]);
        std::fs::remove_dir_all(dir).expect("cleanup");
    }
}

// Nom proposé uniquement à la racine sans nom ; les noms des fichiers restent auteur.
fn proposed_import_folder_name(root: &std::path::Path, proposed: Option<&str>) -> String {
    root.file_name()
        .and_then(|name| name.to_str())
        .unwrap_or(proposed.unwrap_or("Dossier importé"))
        .to_string()
}

#[cfg(test)]
mod proposed_names_tests {
    #[test]
    fn natural_names_have_a_total_order() {
        let large = format!("é{}", "9".repeat(80));
        let larger = format!("é1{}", "0".repeat(80));
        let names = [
            "0",
            "00",
            "1",
            "02",
            "2",
            "10",
            "A2",
            "a2",
            "a10",
            "Cœur",
            "Cygne",
            "É2",
            "é2",
            "é10",
            &large,
            &larger,
            "Eau",
            "E\u{301}cole 2",
            "École 2",
            "École 10",
            "Éle\u{301}phant",
            "Fable",
            "Œuf",
            "Ours",
            "Zèbre",
        ];
        for (i, a) in names.iter().enumerate() {
            for (j, b) in names.iter().enumerate() {
                assert_eq!(super::compare_names(a, b), i.cmp(&j));
            }
        }
    }

    #[test]
    fn folder_scans_order_nested_tracks_naturally() {
        let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        for album in ["10", "2", "1"] {
            std::fs::create_dir_all(dir.join(album)).unwrap();
            for track in ["p10.mp3", "p02.mp3", "p2.mp3", "p1.mp3"] {
                std::fs::write(dir.join(album).join(track), b"x").unwrap();
            }
        }
        let path = dir.to_string_lossy().into_owned();
        let tree = super::scan_import_folder(path.clone(), None).unwrap();
        let files = super::list_folder_media_files(path).unwrap();
        std::fs::remove_dir_all(&dir).unwrap();
        let mut expected = Vec::new();
        for (album, entry) in ["1", "2", "10"].iter().zip(&tree.children) {
            assert_eq!(entry.name, *album);
            let tracks = ["p1.mp3", "p02.mp3", "p2.mp3", "p10.mp3"];
            assert!(entry.children.iter().map(|e| e.name.as_str()).eq(tracks));
            for track in tracks {
                expected.push(crate::support::paths::path_for_frontend(
                    dir.join(album).join(track),
                ));
            }
        }
        assert_eq!(files, expected);
    }

    #[test]
    fn a_folder_gives_its_sounds_but_not_the_videos_next_to_them() {
        let dir = std::env::temp_dir().join(format!("dossier-sons-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir(&dir).unwrap();
        for name in [
            "a.mp3",
            "b.WMA",
            "c.3gp",
            "photo.MOV",
            "vacances.mp4",
            "d.jpg",
        ] {
            std::fs::write(dir.join(name), b"x").unwrap();
        }
        // Un sous-dossier de vidéos seules n'entre pas dans l'arbre, mais ses vidéos comptent.
        std::fs::create_dir(dir.join("films")).unwrap();
        std::fs::write(dir.join("films").join("ete.mp4"), b"x").unwrap();
        let path = dir.to_string_lossy().into_owned();
        let tree = super::scan_import_folder(path.clone(), None).unwrap();
        assert_eq!(tree.skipped_videos, 3, "sous-dossier compris");
        assert_eq!(serde_json::to_value(&tree).unwrap()["skippedVideos"], 3);
        let scanned: Vec<_> = tree.children.into_iter().map(|entry| entry.name).collect();
        let listed = super::list_folder_media_files(path).unwrap();
        std::fs::remove_dir_all(&dir).unwrap();
        assert_eq!(scanned, ["a.mp3", "b.WMA", "c.3gp"]);
        assert_eq!(listed.len(), 4);
        assert!(listed
            .iter()
            .all(|p| !p.ends_with(".MOV") && !p.ends_with(".mp4")));
    }

    #[test]
    fn proposed_folder_names_preserve_authored_names_and_default_french() {
        let unnamed = std::path::Path::new(std::path::MAIN_SEPARATOR_STR);
        assert_eq!(
            super::proposed_import_folder_name(unnamed, None),
            "Dossier importé"
        );
        assert_eq!(
            super::proposed_import_folder_name(unnamed, Some("Imported folder")),
            "Imported folder"
        );
        assert_eq!(
            super::proposed_import_folder_name(unnamed, Some("Cartella importata")),
            "Cartella importata"
        );
        assert_eq!(
            super::proposed_import_folder_name(
                std::path::Path::new("Auteur"),
                Some("Imported folder")
            ),
            "Auteur"
        );
    }
}
