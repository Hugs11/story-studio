use crate::support::user_message;
use crate::support::user_message::codes;
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{LazyLock, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};
use std::{cmp::Reverse, io::ErrorKind};

// Only workspaces created by this process may receive an assembly.
struct LiveSession {
    path: PathBuf,
    proof: String,
}
const SESSION_OWNER_FILE: &str = ".session-owner";
static LIVE_SESSIONS: LazyLock<Mutex<HashMap<String, LiveSession>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

fn write_session_owner(session: &Path, proof: &str) -> Result<(), String> {
    fs::write(session.join(SESSION_OWNER_FILE), proof)
        .map_err(|e| session_failure(codes::FILES_SESSION_FOLDER_CREATE_FAILED, e))
}

fn session_failure(code: &'static str, cause: impl std::fmt::Display) -> String {
    let cause = cause.to_string();
    user_message::UserMessage::new(code)
        .param("error", user_message::transport_param(cause.clone()))
        .with_detail(user_message::transport_detail(&cause))
        .into_transport()
}

pub(crate) fn with_live_session<T>(
    root: &Path,
    id: &str,
    action: impl FnOnce(&Path) -> Result<T, user_message::UserMessage>,
) -> Result<T, user_message::UserMessage> {
    let invalid = || user_message::UserMessage::new(codes::CATALOG_ASSEMBLY_SESSION_INVALID);
    let sessions = LIVE_SESSIONS.lock().map_err(|_| invalid())?;
    let session = sessions.get(id).ok_or_else(invalid)?;
    let path = &session.path;
    let canonical = fs::canonicalize(path).map_err(|_| invalid())?;
    let root = fs::canonicalize(root).map_err(|_| invalid())?;
    if canonical != *path || canonical.parent() != Some(root.as_path()) {
        return Err(invalid());
    }
    let marker = canonical.join(SESSION_OWNER_FILE);
    let metadata = fs::symlink_metadata(&marker).map_err(|_| invalid())?;
    if !metadata.is_file()
        || metadata.len() > 100
        || fs::read_to_string(&marker).map_err(|_| invalid())? != session.proof
    {
        return Err(invalid());
    }
    let imports = canonical.join("fichiers-importes");
    let metadata = fs::symlink_metadata(&imports).map_err(|_| invalid())?;
    if !metadata.is_dir()
        || fs::canonicalize(&imports).map_err(|_| invalid())?.parent() != Some(canonical.as_path())
    {
        return Err(invalid());
    }
    // Keep cleanup serialized with the complete transfer.
    action(&canonical)
}

use crate::support::paths::path_for_frontend;

pub const TEMP_IMAGES_DIR: &str = "story_studio_images";
pub const LEGACY_TEMP_IMAGES_DIR: &str = "luniipack_images";
pub const AUDIO_PREVIEWS_DIR: &str = "audio-previews";
/// Copies de travail PCM de l'atelier (reconstructibles, sous le cache de l'app).
pub const AUDIO_WORK_DIR: &str = "audio-work";
pub const PODCAST_MEDIA_DIR: &str = "podcast-media";
pub const YOUTUBE_MEDIA_DIR: &str = "youtube-media";
pub const SESSION_WORKSPACES_DIR: &str = "sessions";
pub const SESSION_WORKSPACE_PREFIX: &str = "story_studio_session_";
pub const SESSION_RECOVERY_FILE: &str = ".session-recovery.mbah";
/// Posé quand un projet enregistré dépend encore de fichiers de la session que
/// l'interface ne sait pas inventorier (recette de montage d'une version future) :
/// le dossier n'est jamais purgé au lancement.
pub const SESSION_RETAINED_FILE: &str = ".session-retained";
/// Nommage des journaux de prise micro (`services/project_files/recording/journal.rs`) :
/// une session qui en contient un porte un enregistrement non terminé.
pub(crate) const RECORDING_JOURNAL_PREFIX: &str = ".prise-";
pub(crate) const RECORDING_JOURNAL_EXTENSION: &str = "ssrec";

/// Vrai si `enregistrements/` (ou un de ses sous-dossiers directs) de la session
/// garde un journal de prise à récupérer.
fn session_holds_recording_journal(session: &Path) -> bool {
    let base = session.join("enregistrements");
    let mut dirs = vec![base.clone()];
    if let Ok(entries) = fs::read_dir(&base) {
        dirs.extend(
            entries
                .flatten()
                .map(|entry| entry.path())
                .filter(|path| path.is_dir()),
        );
    }
    dirs.iter().any(|dir| {
        fs::read_dir(dir).is_ok_and(|entries| {
            entries.flatten().any(|entry| {
                let name = entry.file_name();
                let name = name.to_string_lossy();
                name.starts_with(RECORDING_JOURNAL_PREFIX)
                    && name.ends_with(&format!(".{RECORDING_JOURNAL_EXTENSION}"))
            })
        })
    })
}

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionRecovery {
    pub session_dir: String,
    pub snapshot_path: String,
    pub modified_at_ms: u128,
}

const SESSION_WORKSPACE_DIRS: [&str; 7] = [
    "fichiers-importes",
    "enregistrements",
    "voix-generees",
    "images-generees",
    "zips-extraits",
    "exports",
    "sauvegardes",
];

fn now_nanos() -> u128 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos()
}

pub fn app_cache_subdir(app: &tauri::AppHandle, name: &str) -> Result<PathBuf, String> {
    use tauri::Manager;

    app.path()
        .app_cache_dir()
        .map(|path| path.join(name))
        .map_err(|error| {
            let _msg_error = (error).to_string();
            user_message::UserMessage::new(codes::FILES_APP_CACHE_INACCESSIBLE)
                .param("error", user_message::transport_param(_msg_error.clone()))
                .with_detail(format!(
                    "Dossier cache de Story Studio inaccessible : {_msg_error}",
                    _msg_error = user_message::transport_detail(&_msg_error)
                ))
                .into_transport()
        })
}

fn canonical_session_root(root: &Path) -> Result<PathBuf, String> {
    fs::create_dir_all(root).map_err(|e| {
        let _msg_error = (e).to_string();
        user_message::UserMessage::new(codes::FILES_APP_TEMP_INACCESSIBLE)
            .param("error", user_message::transport_param(_msg_error.clone()))
            .with_detail(format!(
                "Dossier temporaire de Story Studio inaccessible : {_msg_error}",
                _msg_error = user_message::transport_detail(&_msg_error)
            ))
            .into_transport()
    })?;
    fs::canonicalize(root).map_err(|e| {
        let _msg_error = (e).to_string();
        user_message::UserMessage::new(codes::FILES_APP_TEMP_INACCESSIBLE)
            .param("error", user_message::transport_param(_msg_error.clone()))
            .with_detail(format!(
                "Dossier temporaire de Story Studio inaccessible : {_msg_error}",
                _msg_error = user_message::transport_detail(&_msg_error)
            ))
            .into_transport()
    })
}

fn canonical_existing(path: &Path) -> Result<PathBuf, String> {
    fs::canonicalize(path).map_err(|e| {
        let _msg_error = (e).to_string();
        user_message::UserMessage::new(codes::FILES_TEMPORARY_PATH_INACCESSIBLE)
            .param("error", user_message::transport_param(_msg_error.clone()))
            .with_detail(format!(
                "Chemin temporaire inaccessible : {_msg_error}",
                _msg_error = user_message::transport_detail(&_msg_error)
            ))
            .into_transport()
    })
}

pub fn is_session_workspace_dir(root: &Path, path: &Path) -> Result<bool, String> {
    let root = canonical_session_root(root)?;
    let target = canonical_existing(path)?;
    let Some(name) = target.file_name().and_then(|value| value.to_str()) else {
        return Ok(false);
    };
    Ok(name.starts_with(SESSION_WORKSPACE_PREFIX) && target.starts_with(root))
}

pub fn create_session_workspace(root: &Path) -> Result<String, String> {
    let root = canonical_session_root(root)?;
    let mut session_dir = None;
    for attempt in 0..100_u8 {
        let candidate = root.join(format!(
            "{}{}_{}_{}",
            SESSION_WORKSPACE_PREFIX,
            std::process::id(),
            now_nanos(),
            attempt
        ));
        match fs::create_dir(&candidate) {
            Ok(()) => {
                session_dir = Some(candidate);
                break;
            }
            Err(error) if error.kind() == ErrorKind::AlreadyExists => continue,
            Err(error) => {
                return Err({
                    let _msg_error = (error).to_string();
                    user_message::UserMessage::new(codes::FILES_SESSION_FOLDER_CREATE_FAILED)
                        .param("error", user_message::transport_param(_msg_error.clone()))
                        .with_detail(format!(
                            "Impossible de creer le dossier de session : {_msg_error}",
                            _msg_error = user_message::transport_detail(&_msg_error),
                        ))
                        .into_transport()
                });
            }
        }
    }
    let session_dir = session_dir.ok_or_else(|| {
        user_message::UserMessage::new(codes::FILES_SESSION_NAME_EXHAUSTED)
            .with_detail("Impossible de creer un dossier de session unique.".to_string())
            .into_transport()
    })?;
    for dir_name in SESSION_WORKSPACE_DIRS {
        fs::create_dir_all(session_dir.join(dir_name)).map_err(|e| {
            let _msg_dir_name = (dir_name).to_string();
            let _msg_error = (e).to_string();
            user_message::UserMessage::new(codes::FILES_SESSION_SUBFOLDER_CREATE_FAILED)
                .param(
                    "dirName",
                    user_message::transport_param(_msg_dir_name.clone()),
                )
                .param("error", user_message::transport_param(_msg_error.clone()))
                .with_detail(format!(
                    "Impossible de creer le sous-dossier de session {_msg_dir_name} : {_msg_error}",
                    _msg_dir_name = user_message::transport_detail(&_msg_dir_name),
                    _msg_error = user_message::transport_detail(&_msg_error)
                ))
                .into_transport()
        })?;
    }

    if !is_session_workspace_dir(&root, &session_dir)? {
        return Err(
            user_message::UserMessage::new(codes::FILES_SESSION_PATH_OUTSIDE)
                .with_detail("Dossier de session hors du cache de Story Studio.".to_string())
                .into_transport(),
        );
    }

    let session_dir = canonical_existing(&session_dir)?;
    let id = path_for_frontend(&session_dir);
    let proof = uuid::Uuid::new_v4().to_string();
    write_session_owner(&session_dir, &proof)?;
    LIVE_SESSIONS
        .lock()
        .map_err(|e| session_failure(codes::FILES_SESSION_FOLDER_CREATE_FAILED, e))?
        .insert(
            id.clone(),
            LiveSession {
                path: session_dir,
                proof,
            },
        );
    Ok(id)
}

/// Pose le repère durable qui épargne un dossier de session de la purge des 24 h. Écrit
/// côté Rust : la portée fs de Tauri ne couvre pas les fichiers cachés sous Unix. Refuse
/// tout chemin qui n'est pas un dossier de session de Story Studio.
pub fn retain_session_workspace(root: &Path, path: &str) -> Result<(), String> {
    let session_dir = PathBuf::from(path);
    if !is_session_workspace_dir(root, &session_dir)? {
        return Err(
            user_message::UserMessage::new(codes::FILES_SESSION_PATH_OUTSIDE)
                .with_detail("Dossier de session hors du cache de Story Studio.".to_string())
                .into_transport(),
        );
    }
    fs::write(session_dir.join(SESSION_RETAINED_FILE), b"")
        .map_err(|error| session_failure(codes::FILES_SESSION_FOLDER_CLEAN_FAILED, error))
}

pub fn cleanup_session_workspace(root: &Path, path: &str) -> Result<(), String> {
    let mut sessions = LIVE_SESSIONS
        .lock()
        .map_err(|e| session_failure(codes::FILES_SESSION_FOLDER_CLEAN_FAILED, e))?;
    sessions.remove(path);
    let session_dir = PathBuf::from(path);
    if !session_dir.exists() {
        return Ok(());
    }
    if !is_session_workspace_dir(root, &session_dir)? {
        return Err(
            user_message::UserMessage::new(codes::FILES_SESSION_DELETE_OUTSIDE)
                .with_detail("Refus de supprimer un dossier hors session Story Studio.".to_string())
                .into_transport(),
        );
    }
    if session_holds_recording_journal(&session_dir) {
        // Un abandon de session annule la reprise du projet. La prise, qui a
        // pu échouer à la finalisation, doit encore être récupérée au lancement.
        return match fs::remove_file(session_dir.join(SESSION_RECOVERY_FILE)) {
            Err(error) if error.kind() != ErrorKind::NotFound => Err(session_failure(
                codes::FILES_SESSION_FOLDER_CLEAN_FAILED,
                error,
            )),
            _ => Ok(()),
        };
    }
    fs::remove_dir_all(&session_dir).map_err(|e| {
        let _msg_error = (e).to_string();
        user_message::UserMessage::new(codes::FILES_SESSION_FOLDER_CLEAN_FAILED)
            .param("error", user_message::transport_param(_msg_error.clone()))
            .with_detail(format!(
                "Impossible de nettoyer le dossier de session : {_msg_error}",
                _msg_error = user_message::transport_detail(&_msg_error)
            ))
            .into_transport()
    })
}

pub fn cleanup_orphan_session_workspaces(root: &Path, max_age: std::time::Duration) {
    let Ok(root) = canonical_session_root(root) else {
        return;
    };
    let cutoff = SystemTime::now().checked_sub(max_age).unwrap_or(UNIX_EPOCH);
    let Ok(entries) = fs::read_dir(&root) else {
        return;
    };

    for entry in entries.flatten() {
        let path = entry.path();
        if !path.is_dir() {
            continue;
        }
        let Some(name) = path.file_name().and_then(|value| value.to_str()) else {
            continue;
        };
        if !name.starts_with(SESSION_WORKSPACE_PREFIX) {
            continue;
        }
        // Recoverable work stays available until the user resumes or discards it.
        if path.join(SESSION_RECOVERY_FILE).is_file() || path.join(SESSION_RETAINED_FILE).is_file()
        {
            continue;
        }
        // Un enregistrement interrompu attend sa récupération : jamais purgé.
        if session_holds_recording_journal(&path) {
            continue;
        }
        let Ok(meta) = entry.metadata() else {
            continue;
        };
        let Ok(modified) = meta.modified() else {
            continue;
        };
        let live = LIVE_SESSIONS
            .lock()
            .map(|sessions| sessions.values().any(|session| session.path == path))
            .unwrap_or(true);
        if modified < cutoff && !live {
            let _ = cleanup_session_workspace(&root, &path.to_string_lossy());
        }
    }
}

pub fn list_session_recoveries(root: &Path) -> Vec<SessionRecovery> {
    let Ok(root) = canonical_session_root(root) else {
        return Vec::new();
    };
    let Ok(entries) = fs::read_dir(&root) else {
        return Vec::new();
    };

    let mut recoveries = Vec::new();
    for entry in entries.flatten() {
        let session_dir = entry.path();
        if !session_dir.is_dir() {
            continue;
        }
        let Some(name) = session_dir.file_name().and_then(|value| value.to_str()) else {
            continue;
        };
        if !name.starts_with(SESSION_WORKSPACE_PREFIX) {
            continue;
        }
        if !matches!(is_session_workspace_dir(&root, &session_dir), Ok(true)) {
            continue;
        }
        let snapshot = session_dir.join(SESSION_RECOVERY_FILE);
        if !snapshot.is_file() {
            continue;
        }
        let modified_at_ms = fs::metadata(&snapshot)
            .and_then(|meta| meta.modified())
            .ok()
            .and_then(|modified| modified.duration_since(UNIX_EPOCH).ok())
            .map(|duration| duration.as_millis())
            .unwrap_or_default();
        recoveries.push(SessionRecovery {
            session_dir: path_for_frontend(&session_dir),
            snapshot_path: path_for_frontend(&snapshot),
            modified_at_ms,
        });
    }

    recoveries.sort_by_key(|entry| Reverse(entry.modified_at_ms));
    recoveries
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::support::user_message::MessageTransportAssertions as _;

    fn test_session_root(label: &str) -> PathBuf {
        std::env::temp_dir().join(format!(
            "story_studio_session_tests_{}_{}_{}",
            label,
            std::process::id(),
            now_nanos()
        ))
    }

    #[test]
    fn session_owner_write_failure_is_a_coded_message() {
        let root = test_session_root("owner-failure");
        fs::create_dir_all(root.join(SESSION_OWNER_FILE)).unwrap();
        let error = write_session_owner(&root, "proof").unwrap_err();
        let message: serde_json::Value = serde_json::from_str(&error).unwrap();
        assert_eq!(message["code"], codes::FILES_SESSION_FOLDER_CREATE_FAILED);
        assert!(message["params"]["error"].is_string());
        assert!(!message["detail"].as_str().unwrap().is_empty());
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn session_registry_failures_match_frontend_transport_fixture() {
        let fixtures: Vec<serde_json::Value> = serde_json::from_str(include_str!(
            "../../../scripts/fixtures/catalogue/session-errors.json"
        ))
        .unwrap();
        for fixture in fixtures {
            let code = if fixture["code"] == codes::FILES_SESSION_FOLDER_CREATE_FAILED {
                codes::FILES_SESSION_FOLDER_CREATE_FAILED
            } else {
                codes::FILES_SESSION_FOLDER_CLEAN_FAILED
            };
            let transport = session_failure(code, "registry unavailable");
            assert_eq!(
                serde_json::from_str::<serde_json::Value>(&transport).unwrap(),
                fixture
            );
        }
        // Exercise the poison error without poisoning the process registry.
        let local = std::sync::Mutex::new(());
        let _ = std::panic::catch_unwind(|| {
            let _guard = local.lock().unwrap();
            panic!("injected poison");
        });
        let error = local.lock().unwrap_err();
        let message: serde_json::Value = serde_json::from_str(&session_failure(
            codes::FILES_SESSION_FOLDER_CLEAN_FAILED,
            error,
        ))
        .unwrap();
        assert_eq!(message["code"], codes::FILES_SESSION_FOLDER_CLEAN_FAILED);
        assert!(!message["detail"].as_str().unwrap().is_empty());
    }

    #[test]
    fn create_session_workspace_stays_under_root_and_creates_dirs() {
        let root = test_session_root("create");
        let session = create_session_workspace(&root).expect("create session workspace");
        let session_path = PathBuf::from(&session);
        assert!(is_session_workspace_dir(&root, &session_path).expect("validate session"));
        for dir_name in SESSION_WORKSPACE_DIRS {
            assert!(
                session_path.join(dir_name).is_dir(),
                "{dir_name} should exist"
            );
        }
        cleanup_session_workspace(&root, &session).expect("cleanup session");
        fs::remove_dir(root).expect("cleanup test root");
    }

    #[test]
    fn list_session_recoveries_returns_snapshots_newest_first() {
        let root = test_session_root("recoveries");
        let older = create_session_workspace(&root).expect("create older session");
        let newer = create_session_workspace(&root).expect("create newer session");
        let older_snapshot = PathBuf::from(&older).join(SESSION_RECOVERY_FILE);
        let newer_snapshot = PathBuf::from(&newer).join(SESSION_RECOVERY_FILE);
        fs::write(&older_snapshot, b"{}").expect("write older snapshot");
        // Windows CI can coalesce very close filesystem timestamps, so keep the
        // gap comfortably above millisecond rounding before testing sort order.
        std::thread::sleep(std::time::Duration::from_millis(100));
        fs::write(&newer_snapshot, b"{}").expect("write newer snapshot");

        let recoveries = list_session_recoveries(&root);
        let older_index = recoveries
            .iter()
            .position(|entry| entry.snapshot_path == path_for_frontend(&older_snapshot))
            .expect("older recovery listed");
        let newer_index = recoveries
            .iter()
            .position(|entry| entry.snapshot_path == path_for_frontend(&newer_snapshot))
            .expect("newer recovery listed");
        assert!(newer_index < older_index);

        cleanup_session_workspace(&root, &older).expect("cleanup older session");
        cleanup_session_workspace(&root, &newer).expect("cleanup newer session");
        fs::remove_dir(root).expect("cleanup test root");
    }

    #[test]
    fn cleanup_session_workspace_rejects_non_session_dir() {
        let root = test_session_root("reject");
        let dir = root.join("story_studio_not_a_session");
        fs::create_dir_all(&dir).expect("create temp dir");
        let err = cleanup_session_workspace(&root, &dir.to_string_lossy()).unwrap_err();
        assert!(err.contains_any_code(&[codes::FILES_SESSION_DELETE_OUTSIDE]));
        fs::remove_dir_all(root).expect("manual cleanup");
    }

    // La purge de démarrage (24 h) ne distingue pas un dossier de session
    // vide d'un dossier qui porte encore une reprise jamais proposée à l'auteur.
    #[test]
    fn startup_purge_keeps_a_session_that_still_offers_a_recovery() {
        let root = test_session_root("purge-session");
        // Session d'un processus précédent (plantage) : absente du registre vivant.
        let session = root.join(format!("{SESSION_WORKSPACE_PREFIX}4242_1_0"));
        fs::create_dir_all(session.join("fichiers-importes")).expect("create crashed session");
        fs::write(
            session.join("fichiers-importes").join("histoire.mp3"),
            b"audio",
        )
        .expect("write session media");
        fs::write(session.join(SESSION_RECOVERY_FILE), b"{}").expect("write recovery snapshot");
        std::thread::sleep(std::time::Duration::from_millis(50));

        // Même appel que `cleanup_application_cache` au lancement, l'âge limite
        // ramené à zéro pour tenir lieu des 24 h écoulées.
        cleanup_orphan_session_workspaces(&root, std::time::Duration::ZERO);

        let recoveries = list_session_recoveries(&root);
        let survived = session.join(SESSION_RECOVERY_FILE).is_file();
        let _ = fs::remove_dir_all(&root);
        assert!(
            survived,
            "le dossier de session et sa reprise ont été supprimés sans avoir été proposés"
        );
        assert_eq!(
            recoveries.len(),
            1,
            "la reprise doit rester proposée à l'accueil"
        );
    }

    #[test]
    fn startup_purge_keeps_a_saved_opaque_session_after_close() {
        let root = test_session_root("purge-opaque");
        let session = root.join(format!("{SESSION_WORKSPACE_PREFIX}4242_6_0"));
        fs::create_dir_all(&session).unwrap();
        let source = session.join("hidden-source.wav");
        fs::write(&source, b"source of a future recipe").unwrap();
        // Projet enregistré : la reprise est retirée, seul le repère durable reste.
        fs::write(session.join(SESSION_RETAINED_FILE), b"").unwrap();
        cleanup_orphan_session_workspaces(&root, std::time::Duration::ZERO);
        let saved_source = fs::read(&source);
        fs::remove_dir_all(root).unwrap();
        assert_eq!(saved_source.unwrap(), b"source of a future recipe");
    }

    #[test]
    fn retain_session_workspace_writes_the_marker_that_survives_the_purge() {
        let root = test_session_root("retain-marker");
        let session = create_session_workspace(&root).unwrap();
        let source = Path::new(&session).join("hidden-source.wav");
        fs::write(&source, b"source").unwrap();
        retain_session_workspace(&root, &session).unwrap();
        let marker = Path::new(&session).join(SESSION_RETAINED_FILE).is_file();
        cleanup_orphan_session_workspaces(&root, std::time::Duration::ZERO);
        let kept = source.is_file();
        let _ = fs::remove_dir_all(&root);
        assert!(marker);
        assert!(kept, "la purge a supprimé une session retenue");
    }

    #[test]
    fn retain_session_workspace_rejects_a_folder_outside_the_sessions() {
        let root = test_session_root("retain-reject");
        let dir = root.join("story_studio_not_a_session");
        fs::create_dir_all(&dir).unwrap();
        let err = retain_session_workspace(&root, &dir.to_string_lossy()).unwrap_err();
        let written = dir.join(SESSION_RETAINED_FILE).exists();
        let missing = retain_session_workspace(&root, &root.join("absent").to_string_lossy());
        let _ = fs::remove_dir_all(&root);
        assert!(err.contains_any_code(&[codes::FILES_SESSION_PATH_OUTSIDE]));
        assert!(!written);
        assert!(missing.is_err());
    }

    // Témoin : une session orpheline sans reprise est bien purgée.
    #[test]
    fn startup_purge_still_removes_an_orphan_session_without_recovery() {
        let root = test_session_root("purge-temoin");
        let session = root.join(format!("{SESSION_WORKSPACE_PREFIX}4242_2_0"));
        fs::create_dir_all(session.join("fichiers-importes")).expect("create orphan session");
        std::thread::sleep(std::time::Duration::from_millis(50));
        cleanup_orphan_session_workspaces(&root, std::time::Duration::ZERO);
        let removed = !session.exists();
        let _ = fs::remove_dir_all(&root);
        assert!(removed);
    }

    // Un enregistrement interrompu (journal de prise) n'est jamais purgé avec sa session.
    #[test]
    fn startup_purge_keeps_a_session_holding_a_recording_journal() {
        let root = test_session_root("purge-journal");
        let with_journal = root.join(format!("{SESSION_WORKSPACE_PREFIX}4242_3_0"));
        let in_project = root.join(format!("{SESSION_WORKSPACE_PREFIX}4242_4_0"));
        let without = root.join(format!("{SESSION_WORKSPACE_PREFIX}4242_5_0"));
        fs::create_dir_all(with_journal.join("enregistrements")).unwrap();
        fs::create_dir_all(in_project.join("enregistrements/Azuro")).unwrap();
        fs::create_dir_all(without.join("enregistrements")).unwrap();
        fs::write(with_journal.join("enregistrements/.prise-a.ssrec"), b"x").unwrap();
        fs::write(
            in_project.join("enregistrements/Azuro/.prise-b.ssrec"),
            b"x",
        )
        .unwrap();
        // Un fichier ordinaire ne protège pas la session.
        fs::write(without.join("enregistrements/prise.flac"), b"x").unwrap();
        std::thread::sleep(std::time::Duration::from_millis(50));
        cleanup_orphan_session_workspaces(&root, std::time::Duration::ZERO);
        let kept = (with_journal.exists(), in_project.exists(), without.exists());
        let _ = fs::remove_dir_all(&root);
        assert_eq!(kept, (true, true, false));
    }

    #[test]
    fn discarding_a_session_clears_its_snapshot_but_preserves_the_recording_journal() {
        let root = test_session_root("discard-with-journal");
        let session = create_session_workspace(&root).unwrap();
        let dir = Path::new(&session);
        let recordings = dir.join("enregistrements/Azuro");
        fs::create_dir_all(&recordings).unwrap();
        let journal = recordings.join(".prise-a.ssrec");
        fs::write(&journal, b"journal de prise").unwrap();
        let snapshot = dir.join(SESSION_RECOVERY_FILE);
        fs::write(&snapshot, b"{}").unwrap();

        cleanup_session_workspace(&root, &session).unwrap();
        assert!(!snapshot.exists());
        assert_eq!(fs::read(&journal).unwrap(), b"journal de prise");

        fs::remove_file(journal).unwrap();
        cleanup_session_workspace(&root, &session).unwrap();
        assert!(!dir.exists());
        fs::remove_dir_all(root).unwrap();
    }

    struct CacheFixtureRoot(PathBuf);
    impl Drop for CacheFixtureRoot {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn check_project_cache_dependency(kind: &str) {
        let root = CacheFixtureRoot(std::env::temp_dir().join(format!(
            "project_cache_{kind}_{}_{}",
            std::process::id(),
            uuid::Uuid::new_v4()
        )));
        fs::create_dir_all(&root.0).unwrap();
        let output = std::process::Command::new("node")
            .arg(
                PathBuf::from(env!("CARGO_MANIFEST_DIR"))
                    .join("../scripts/projectMediaCacheFixture.mjs"),
            )
            .arg(&root.0)
            .arg(kind)
            .output()
            .expect("run offline JS fixture");
        assert!(
            output.status.success(),
            "fixture failed: {}\n{}",
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr)
        );
        let fixture: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();
        let cache = PathBuf::from(fixture["cache"].as_str().unwrap());
        let path = PathBuf::from(fixture["path"].as_str().unwrap());
        let cache_media = PathBuf::from(fixture["media"].as_str().unwrap());
        let media = PathBuf::from(fixture["durableMedia"].as_str().unwrap());
        // Même limite de 24 h qu'au lancement ; aucun raccourcissement de la purge.
        let old = SystemTime::now() - std::time::Duration::from_secs(3 * 24 * 3600);
        fs::File::options()
            .write(true)
            .open(&cache_media)
            .unwrap()
            .set_times(fs::FileTimes::new().set_modified(old))
            .unwrap();
        fs::File::options()
            .write(true)
            .open(&media)
            .unwrap()
            .set_times(fs::FileTimes::new().set_modified(old))
            .unwrap();
        if kind == "recovery" {
            assert_eq!(
                crate::support::temp::list_session_recoveries(&cache.join("sessions")).len(),
                1
            );
        }
        crate::cleanup_application_cache(&cache);
        assert!(
            !cache_media.exists(),
            "le cache abandonné est toujours purgé"
        );
        assert!(path.is_file(), "le fichier projet/reprise a survécu");
        if kind == "recovery" {
            assert_eq!(
                crate::support::temp::list_session_recoveries(&cache.join("sessions")).len(),
                1,
                "#45 garde bien la reprise proposée"
            );
        }
        assert!(
            media.is_file(),
            "{kind}: média référencé perdu après la purge de démarrage"
        );
    }

    #[test]
    fn recovery_keeps_its_embedded_cover_after_a_weekend() {
        check_project_cache_dependency("recovery");
    }

    #[test]
    fn saved_download_survives_startup_after_a_copy_failure() {
        check_project_cache_dependency("saved-download");
    }
}
