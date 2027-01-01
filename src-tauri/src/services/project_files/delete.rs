use crate::support::user_message;
use crate::support::user_message::codes;
use std::ffi::OsStr;
use std::fs;
use std::path::{Path, PathBuf};

use super::project_storage::{direct_directory, is_link, owns_folder};
use super::{is_original_backup, ProjectMediaDestination, AUDIO_EDIT_DIR};

pub enum MediaDeletionScope {
    Session,
    Project(ProjectMediaDestination),
}

impl MediaDeletionScope {
    fn directory(&self, root: &Path, category: &str) -> Option<PathBuf> {
        let parent = direct_directory(&root.join(category), root).ok()?;
        match self {
            Self::Session => Some(parent),
            Self::Project(destination) => {
                let name = super::resolve_project_media_folder(
                    root.to_str()?,
                    &destination.folder,
                    &destination.work_id,
                    category,
                    false,
                )
                .ok()?;
                let folder = parent.join(name);
                owns_folder(&folder, &parent, &destination.work_id).then_some(folder)
            }
        }
    }

    pub fn permitted_paths(&self, workspace: &str, paths: Vec<String>) -> Vec<String> {
        let Ok(root) = fs::canonicalize(workspace) else {
            return vec![];
        };
        let mut directories = std::collections::HashMap::new();
        paths
            .into_iter()
            .filter(|path| {
                let Ok(target) = fs::canonicalize(path) else {
                    return false;
                };
                let Some(category) = media_category(&root, Path::new(path), &target) else {
                    return false;
                };
                directories
                    .entry(category)
                    .or_insert_with(|| self.directory(&root, category))
                    .as_ref()
                    .is_some_and(|folder| target.starts_with(folder))
            })
            .collect()
    }
}

// Reject links below the workspace, including a link pointing back into this project.
fn media_category(root: &Path, path: &Path, target: &Path) -> Option<&'static str> {
    if !path.is_absolute()
        || !target.is_file()
        || path
            .components()
            .any(|c| c == std::path::Component::ParentDir)
    {
        return None;
    }
    let relative = target.strip_prefix(root).ok()?;
    let mut current = path;
    for _ in relative.components() {
        if is_link(&fs::symlink_metadata(current).ok()?) {
            return None;
        }
        current = current.parent()?;
    }
    if fs::canonicalize(current).ok()? != root {
        return None;
    }
    let category = relative.iter().next()?.to_str()?;
    DELETABLE_WORKSPACE_DIRS
        .into_iter()
        .find(|name| *name == category)
}

pub fn delete_project_media_file(
    path: &str,
    workspace: &str,
    preserve: &[String],
    scope: &MediaDeletionScope,
) -> Result<(), String> {
    delete_workspace_media_file_with_cascade(path, workspace, preserve, true, Some(scope))
}

/// Sous-dossiers du workspace dans lesquels la suppression disque est autorisée.
/// `zips-extraits` est volontairement exclu : il contient des extractions de packs
/// importés que l'utilisateur ne doit pas pouvoir purger via la médiathèque.
pub(crate) const DELETABLE_WORKSPACE_DIRS: [&str; 4] = [
    "fichiers-importes",
    "enregistrements",
    "voix-generees",
    "images-generees",
];

pub(crate) const IMAGE_EDIT_DIR: &str = ".story-studio-image-edits";

pub fn delete_workspace_media_file(
    path: &str,
    workspace_dir: &str,
    preserve_paths: &[String],
) -> Result<(), String> {
    delete_workspace_media_file_with_cascade(path, workspace_dir, preserve_paths, true, None)
}

/// Retire une sortie abandonnée : aucune sauvegarde, aucun sidecar ni voisin
/// ne lui appartient implicitement. Partage les gardes de la suppression média.
pub fn delete_workspace_media_file_only(path: &str, workspace_dir: &str) -> Result<(), String> {
    delete_workspace_media_file_with_cascade(path, workspace_dir, &[], false, None)
}

fn delete_workspace_media_file_with_cascade(
    path: &str,
    workspace_dir: &str,
    preserve_paths: &[String],
    cascade: bool,
    scope: Option<&MediaDeletionScope>,
) -> Result<(), String> {
    let workspace_dir = workspace_dir.trim();
    if workspace_dir.is_empty() {
        return Err(
            user_message::UserMessage::new(codes::FILES_DELETE_WORKSPACE_REQUIRED)
                .with_detail("Workspace non défini : suppression disque refusée.".to_string())
                .into_transport(),
        );
    }
    let path_trimmed = path.trim();
    if path_trimmed.is_empty() {
        return Err(
            user_message::UserMessage::new(codes::FILES_FILE_PATH_DELETE_EMPTY)
                .with_detail("Chemin du fichier à supprimer vide.".to_string())
                .into_transport(),
        );
    }

    let workspace_canonical = fs::canonicalize(workspace_dir).map_err(|e| {
        let _msg_error = (e).to_string();
        user_message::UserMessage::new(codes::FILES_WORKSPACE_NOT_FOUND_INACCESSIBLE)
            .param("error", user_message::transport_param(_msg_error.clone()))
            .with_detail(format!(
                "Workspace introuvable ou inaccessible : {_msg_error}",
                _msg_error = user_message::transport_detail(&_msg_error)
            ))
            .into_transport()
    })?;
    let target_canonical = fs::canonicalize(path_trimmed).map_err(|e| {
        let _msg_error = (e).to_string();
        user_message::UserMessage::new(codes::FILES_DELETE_TARGET_MISSING)
            .param("error", user_message::transport_param(_msg_error.clone()))
            .with_detail(format!(
                "Fichier à supprimer introuvable ou inaccessible : {_msg_error}",
                _msg_error = user_message::transport_detail(&_msg_error)
            ))
            .into_transport()
    })?;

    let metadata = fs::metadata(&target_canonical).map_err(|e| {
        let _msg_error = (e).to_string();
        user_message::UserMessage::new(codes::FILES_DELETE_FILE_INACCESSIBLE)
            .param("error", user_message::transport_param(_msg_error.clone()))
            .with_detail(format!(
                "Fichier à supprimer inaccessible : {_msg_error}",
                _msg_error = user_message::transport_detail(&_msg_error)
            ))
            .into_transport()
    })?;
    if !metadata.is_file() {
        return Err({
            let _msg_target_canonical = (target_canonical.display()).to_string();
            user_message::UserMessage::new(
                codes::FILES_DELETE_TARGET_IRREGULAR,
            )
                .param(
                    "targetCanonical",
                    user_message::transport_param(_msg_target_canonical.clone()),
                )
                .with_detail(format!(
                    "Suppression refusée : la cible n'est pas un fichier ({_msg_target_canonical}).",
                    _msg_target_canonical =
                    user_message::transport_detail(&_msg_target_canonical)
                ))
                .into_transport()
        });
    }

    let allowed = match scope {
        Some(scope) => media_category(&workspace_canonical, Path::new(path), &target_canonical)
            .and_then(|category| scope.directory(&workspace_canonical, category))
            .filter(|directory| target_canonical.starts_with(directory) && path == path_trimmed),
        None => DELETABLE_WORKSPACE_DIRS.iter().find_map(|name| {
            let dir =
                direct_directory(&workspace_canonical.join(name), &workspace_canonical).ok()?;
            target_canonical.starts_with(&dir).then_some(dir)
        }),
    };
    if let Some(managed_canonical) = allowed {
        fs::remove_file(&target_canonical).map_err(|e| {
            let _msg_error = (e).to_string();
            user_message::UserMessage::new(codes::FILES_DELETION_IMPOSSIBLE)
                .param("error", user_message::transport_param(_msg_error.clone()))
                .with_detail(format!(
                    "Suppression impossible : {_msg_error}",
                    _msg_error = user_message::transport_detail(&_msg_error)
                ))
                .into_transport()
        })?;
        if cascade {
            cascade_delete_audio_edit_artifacts(
                &target_canonical,
                &managed_canonical,
                preserve_paths,
            );
            cascade_delete_image_edit_artifacts(&target_canonical, &managed_canonical);
        }
        return Ok(());
    }

    Err({
        let managed_directory_names = (DELETABLE_WORKSPACE_DIRS.join(", workspace/")).to_string();
        let _msg_target_canonical = (target_canonical.display()).to_string();
        user_message::UserMessage::new(
            codes::FILES_DELETE_PATH_OUTSIDE,
        )
            .param("managedDirectories", user_message::transport_param(managed_directory_names.clone()))
            .param(
                "targetCanonical",
                user_message::transport_param(_msg_target_canonical.clone()),
            )
            .with_detail(format!(
                "Suppression disque refusée : le fichier doit être sous workspace/{managed_directory_names} (reçu : {_msg_target_canonical}).",
                _msg_target_canonical = user_message::transport_detail(&_msg_target_canonical),
                managed_directory_names = user_message::transport_detail(&managed_directory_names),
            ))
            .into_transport()
    })
}

/// Supprime uniquement le sidecar de l'image ciblée. Le `sourcePath` qu'il
/// contient n'est jamais suivi ni supprimé : l'original reste un média autonome.
fn cascade_delete_image_edit_artifacts(target: &Path, managed_canonical: &Path) {
    let Some(parent) = target.parent() else {
        return;
    };
    if !parent.starts_with(managed_canonical) {
        return;
    }
    let Some(file_name) = target.file_name().and_then(OsStr::to_str) else {
        return;
    };

    let dot_folder = parent.join(IMAGE_EDIT_DIR);
    if let Ok(dot_canonical) = fs::canonicalize(&dot_folder) {
        if !dot_canonical.starts_with(managed_canonical) {
            return;
        }
        let sidecar = dot_canonical.join(format!("{}.edit.json", file_name));
        let _ = fs::remove_file(sidecar);
        let _ = fs::remove_dir(dot_canonical);
    }
}

/// Après suppression d'un média édité, nettoie les artefacts liés :
/// - les sauvegardes originales siblings (`{stem}.original{-N}.{ext}`) dans le même dossier ;
/// - le sidecar JSON `.story-studio-audio-edits/{filename}.edit.json` ;
/// - les anciennes sauvegardes legacy `.story-studio-audio-edits/{filename}.original*`;
/// - le dot-folder `.story-studio-audio-edits/` s'il devient vide.
///
/// Toutes les opérations sont strictement bornées au dossier managé (`managed_canonical`)
/// pour éviter toute fuite hors du workspace. Les erreurs sont best-effort : si un artefact
/// ne peut pas être supprimé, on continue silencieusement.
fn cascade_delete_audio_edit_artifacts(
    target: &Path,
    managed_canonical: &Path,
    preserve_paths: &[String],
) {
    let Some(parent) = target.parent() else {
        return;
    };
    // Garantie supplémentaire : le parent doit être à l'intérieur du dossier managé validé.
    if !parent.starts_with(managed_canonical) {
        return;
    }
    let Some(stem) = target.file_stem().and_then(OsStr::to_str) else {
        return;
    };
    let target_ext = target.extension().and_then(OsStr::to_str).unwrap_or("");
    let Some(file_name) = target.file_name().and_then(OsStr::to_str) else {
        return;
    };
    let preserved: std::collections::HashSet<PathBuf> = preserve_paths
        .iter()
        .filter_map(|path| fs::canonicalize(path).ok())
        .collect();
    let is_preserved =
        |path: &Path| fs::canonicalize(path).is_ok_and(|canonical| preserved.contains(&canonical));

    // 1) Sauvegardes siblings `{stem}.original{-N}.{ext}` dans le même dossier.
    if let Ok(entries) = fs::read_dir(parent) {
        for entry in entries.flatten() {
            let path = entry.path();
            if !path.is_file() {
                continue;
            }
            let Some(name) = path.file_name().and_then(OsStr::to_str) else {
                continue;
            };
            if !is_original_backup(name) {
                continue;
            }
            // Vérifie que le stem du backup correspond au stem du média supprimé,
            // et que l'extension est la même (évite de supprimer un backup d'un autre fichier).
            let backup_stem = match path.file_stem().and_then(OsStr::to_str) {
                Some(value) => value,
                None => continue,
            };
            let backup_base = backup_stem
                .rsplit_once('.')
                .map(|(base, _)| base)
                .unwrap_or(backup_stem);
            let backup_ext = path.extension().and_then(OsStr::to_str).unwrap_or("");
            if backup_base == stem && backup_ext.eq_ignore_ascii_case(target_ext) {
                if is_preserved(&path) {
                    continue;
                }
                let _ = fs::remove_file(&path);
            }
        }
    }

    // 2) Sidecar `.story-studio-audio-edits/{filename}.edit.json` + sauvegardes legacy.
    let dot_folder = parent.join(AUDIO_EDIT_DIR);
    if let Ok(dot_canonical) = fs::canonicalize(&dot_folder) {
        if dot_canonical.starts_with(managed_canonical) {
            let sidecar = dot_canonical.join(format!("{}.edit.json", file_name));
            if !is_preserved(&sidecar) {
                let _ = fs::remove_file(&sidecar);
            }
            // Legacy : tout fichier `{file_name}.original*` dans le dot-folder.
            if let Ok(entries) = fs::read_dir(&dot_canonical) {
                for entry in entries.flatten() {
                    let path = entry.path();
                    if !path.is_file() {
                        continue;
                    }
                    let Some(name) = path.file_name().and_then(OsStr::to_str) else {
                        continue;
                    };
                    if name.starts_with(&format!("{}.original", file_name)) && !is_preserved(&path)
                    {
                        let _ = fs::remove_file(&path);
                    }
                }
            }
            // Nettoyage best-effort : retirer le dot-folder s'il devient vide.
            let _ = fs::remove_dir(&dot_canonical);
        }
    }
}
