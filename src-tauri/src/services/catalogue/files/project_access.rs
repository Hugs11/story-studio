//! Live editor project leases, independent of catalogue file operations.
use super::{fail, Result};
use crate::{
    services::catalogue::{
        store::{error, Store},
        writes,
    },
    support::user_message::codes,
};
use rusqlite::params;
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    sync::Mutex,
};
struct Access {
    path: PathBuf,
    expires: u64,
    modified: bool,
}
/// A saved project an editor designated for a Lunii send: the file and the
/// content token of the save it was designated at. Never shown to the interface.
#[derive(Clone)]
struct SendChoice {
    path: PathBuf,
    token: String,
    created: u64,
}
/// Live project leases belong to their catalogue instance.
/// Keeping them process-global makes unrelated catalogues serialize their IO
/// and retains leases after the owning catalogue has closed.
/// The second map holds the « projet ouvert » send selections delivered by a
/// lease: they outlive the lease (an editor may close while the send waits).
#[derive(Default)]
pub(crate) struct ProjectAccesses(
    Mutex<HashMap<String, Access>>,
    Mutex<HashMap<String, SendChoice>>,
);
fn stamp() -> u64 {
    super::plan::stamp()
}
/// A selection never used within a day is dropped (its send was never queued).
const SEND_CHOICE_LIFETIME_SECONDS: u64 = 24 * 60 * 60;
impl Store {
    /// Validate the live editor designation while reading only the saved project.
    /// The caller must do media IO after this callback has released the mutex.
    pub(crate) fn with_editor_project<T>(
        &self,
        token: &str,
        editor_path: &str,
        read: impl FnOnce(&Path) -> Result<T>,
    ) -> Result<T> {
        let access = self.accesses().lock().map_err(error)?;
        let a = access
            .get(token)
            .filter(|a| a.expires > stamp())
            .ok_or_else(|| fail(codes::STORYTELLER_PROJECT_SAVE_REQUIRED))?;
        if a.modified
            || writes::comparison_key(Path::new(editor_path)) != writes::comparison_key(&a.path)
        {
            return Err(fail(codes::STORYTELLER_PROJECT_SAVE_REQUIRED));
        }
        self.require_no_recovery(&a.path)?;
        read(&a.path)
    }
    /// Delivers an opaque send selection for the saved project of a live,
    /// unmodified editor lease, bound to the path and the content token of
    /// that save. The send revalidates both under the lease before any work.
    fn send_selection(&self, token: Option<&str>, editor_path: Option<&str>) -> Result<Value> {
        let path =
            self.with_editor_project(token.unwrap_or(""), editor_path.unwrap_or(""), |path| {
                Ok(path.to_owned())
            })?;
        let token = crate::services::catalogue::open::target::current_token(
            &path,
            std::time::Duration::from_secs(5),
        )
        .ok_or_else(|| fail(codes::STORYTELLER_PROJECT_SAVE_REQUIRED))?;
        let id = uuid::Uuid::new_v4().to_string();
        let mut choices = self.project_accesses.1.lock().map_err(error)?;
        let now = stamp();
        choices.retain(|_, c| now.saturating_sub(c.created) < SEND_CHOICE_LIFETIME_SECONDS);
        choices.insert(
            id.clone(),
            SendChoice {
                path,
                token,
                created: now,
            },
        );
        Ok(json!({ "selection": id }))
    }
    /// The project file and save token designated by a send selection, which is
    /// consumed: one selection serves one send.
    pub(crate) fn take_send_selection(&self, id: &str) -> Result<Option<(PathBuf, String)>> {
        let mut choices = self.project_accesses.1.lock().map_err(error)?;
        Ok(choices.remove(id).map(|c| (c.path, c.token)))
    }
    /// Serialize send preparation with editor admission and normal saves.
    pub(crate) fn with_project_send<T>(
        &self,
        path: &Path,
        prepare: impl FnOnce(bool) -> Result<T>,
    ) -> Result<T> {
        let mut access = self.accesses().lock().map_err(error)?;
        access.retain(|_, a| a.expires > stamp());
        self.require_no_recovery(path)?;
        let matches = |a: &&Access| {
            writes::comparison_key(&a.path) == writes::comparison_key(path)
                || writes::file_id(path)
                    .is_some_and(|id| writes::file_id(&a.path).as_ref() == Some(&id))
        };
        if access.values().filter(matches).any(|a| a.modified) {
            return Err(fail(codes::STORYTELLER_PROJECT_SAVE_REQUIRED));
        }
        prepare(access.values().any(|a| matches(&a)))
    }
    fn accesses(&self) -> &Mutex<HashMap<String, Access>> {
        &self.project_accesses.0
    }
    pub(super) fn require_project_idle(&self, path: &Path) -> Result<()> {
        if self.project_in_use(path)? {
            return Err(fail(codes::CATALOG_PROJECT_IN_USE));
        }
        Ok(())
    }
    pub(super) fn reserve_removal<T>(
        &self,
        path: &Path,
        reserve: impl FnOnce() -> Result<T>,
    ) -> Result<T> {
        let access = self.accesses().lock().map_err(error)?;
        if access.values().any(|a| {
            a.expires > stamp()
                && (writes::comparison_key(&a.path) == writes::comparison_key(path)
                    || writes::file_id(path)
                        .is_some_and(|id| writes::file_id(&a.path).as_ref() == Some(&id)))
        }) {
            return Err(fail(codes::CATALOG_PROJECT_IN_USE));
        }
        // project_access holds this same mutex while checking durable guards.
        // Publish removal evidence before another editor can obtain a lease.
        let result = reserve();
        drop(access);
        result
    }
    fn project_in_use(&self, path: &Path) -> Result<bool> {
        let mut access = self.accesses().lock().map_err(error)?;
        access.retain(|_, a| a.expires > stamp());
        Ok(access.values().any(|a| {
            writes::comparison_key(&a.path) == writes::comparison_key(path)
                || writes::file_id(path)
                    .is_some_and(|id| writes::file_id(&a.path).as_ref() == Some(&id))
        }))
    }
    pub fn project_access(
        &self,
        action: &str,
        path: Option<String>,
        token: Option<String>,
        work_id: Option<String>,
    ) -> Result<Value> {
        if action == "status" {
            let path = path.ok_or_else(|| fail(codes::CATALOG_MUTATION_INVALID))?;
            return Ok(json!({"inUse": self.project_in_use(Path::new(&path))?}));
        }
        if action == "sendSelection" {
            return self.send_selection(token.as_deref(), path.as_deref());
        }
        // Durable guards must be checked before reading a project or waiting
        // for a recovery which may itself be blocked in native filesystem IO.
        if matches!(action, "open" | "save") {
            if let Some(path) = path.as_deref() {
                if self.pending_backup_paths()?.iter().any(|pending| {
                    super::super::store::startup_paths_overlap(Path::new(path), pending)
                }) {
                    return Err(fail(codes::CATALOG_FILE_RECOVERY_REQUIRED));
                }
            }
        }
        let mut access = self.accesses().lock().map_err(error)?;
        access.retain(|_, a| a.expires > stamp());
        if matches!(action, "modified" | "saved") {
            let a = access
                .get_mut(token.as_deref().unwrap_or(""))
                .ok_or_else(|| fail(codes::CATALOG_PROJECT_IN_USE))?;
            a.modified = action == "modified";
            return Ok(json!({"updated":true}));
        }
        if action == "bind" {
            let a = access
                .get_mut(token.as_deref().unwrap_or(""))
                .ok_or_else(|| fail(codes::CATALOG_PROJECT_IN_USE))?;
            let work = work_id
                .filter(|w| !w.is_empty() && w.len() < 200)
                .ok_or_else(|| fail(codes::CATALOG_MUTATION_INVALID))?;
            self.write(|tx| {
                tx.execute(
                    "INSERT OR REPLACE INTO project_session_origin VALUES (?1,?2,?3)",
                    params![
                        work,
                        writes::comparison_key(&a.path),
                        writes::file_id(&a.path)
                    ],
                )
                .map_err(error)?;
                Ok(())
            })?;
            return Ok(json!({"bound":true}));
        }
        if action == "release" {
            if let Some(id) = token {
                access.remove(&id);
            }
            return Ok(json!({"released":true}));
        }
        let path = PathBuf::from(path.ok_or_else(|| fail(codes::CATALOG_MUTATION_INVALID))?);
        if !path.is_absolute() || !matches!(action, "open" | "save") {
            return Err(fail(codes::CATALOG_MUTATION_INVALID));
        }
        self.require_no_recovery(&path)?;
        let id = uuid::Uuid::new_v4().to_string();
        access.insert(
            id.clone(),
            Access {
                path,
                // Fail closed until the editor has synchronized its work state.
                modified: true,
                expires: if action == "open" {
                    u64::MAX
                } else {
                    stamp() + 600
                },
            },
        );
        Ok(json!({"token":id}))
    }
}

#[cfg(test)]
mod access_isolation_tests {
    use super::*;

    #[test]
    fn independent_catalogues_do_not_share_project_access_mutex() {
        let root =
            std::env::temp_dir().join(format!("project-access-isolation-{}", uuid::Uuid::new_v4()));
        let first = Store::open(&root.join("first/data"), &root.join("first/cache")).unwrap();
        let second = Store::open(&root.join("second/data"), &root.join("second/cache")).unwrap();
        let path = root.join("Independent.mbah").to_string_lossy().into_owned();
        let guard = first.accesses().lock().unwrap();
        let (send, receive) = std::sync::mpsc::channel();
        let worker = std::thread::spawn(move || {
            let result = (|| -> Result<()> {
                for action in ["open", "save"] {
                    let receipt = second.project_access(action, Some(path.clone()), None, None)?;
                    second.project_access(
                        "release",
                        None,
                        Some(receipt["token"].as_str().unwrap().into()),
                        None,
                    )?;
                }
                Ok(())
            })();
            send.send(result).unwrap();
        });
        let result = receive.recv_timeout(crate::test_support::timeout());
        drop(guard);
        worker.join().unwrap();
        assert!(
            result.is_ok(),
            "an independent catalogue retained the project access mutex"
        );
        result.unwrap().unwrap();
        drop(first);
        std::fs::remove_dir_all(root).unwrap();
    }
}
