//! Demandes de la WebView : le jeton est acquis avant de lancer le travail.
//! Une annulation arrivée avant son démarrage est donc conservée sans ambiguïté.
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock, Weak};
use std::time::{Duration, Instant};
use tokio::sync::watch;

use crate::services::audio_workshop::render::{KillSwitch, Reaped};
use crate::support::user_message::{codes, UserMessage};

pub(crate) const REAP_TIMEOUT: Duration = Duration::from_secs(2);

#[derive(Default)]
pub(crate) struct Request {
    pub(crate) stop: AtomicBool,
    pub(crate) processes: KillSwitch,
    done: Reaped,
    signal: OnceLock<watch::Sender<bool>>,
    claimed: AtomicBool,
}

fn registry() -> &'static Mutex<HashMap<String, Arc<Request>>> {
    static REQUESTS: OnceLock<Mutex<HashMap<String, Arc<Request>>>> = OnceLock::new();
    REQUESTS.get_or_init(Mutex::default)
}

pub(crate) fn begin() -> String {
    let id = uuid::Uuid::new_v4().to_string();
    registry()
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .insert(id.clone(), Arc::new(Request::default()));
    id
}

pub(crate) struct RequestGuard {
    id: String,
    pub(crate) request: Arc<Request>,
}

pub(crate) fn claim(id: String) -> Result<RequestGuard, UserMessage> {
    let requests = registry().lock().unwrap_or_else(|p| p.into_inner());
    let request = requests
        .get(&id)
        .cloned()
        .ok_or_else(|| UserMessage::new(codes::FILES_TASK_ABANDONED))?;
    request.claimed.store(true, Ordering::Release);
    Ok(RequestGuard { id, request })
}

impl Drop for RequestGuard {
    fn drop(&mut self) {
        self.request.done.mark();
        registry()
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .remove(&self.id);
    }
}

impl Request {
    pub(crate) fn cancelled(&self) -> bool {
        self.stop.load(Ordering::Acquire)
    }

    pub(crate) async fn stopped(&self) {
        let mut signal = self
            .signal
            .get_or_init(|| watch::channel(false).0)
            .subscribe();
        while !self.cancelled() {
            if signal.changed().await.is_err() {
                break;
            }
        }
    }

    pub(crate) fn cancel(&self) {
        self.stop.store(true, Ordering::Release);
        self.signal
            .get_or_init(|| watch::channel(false).0)
            .send_replace(true);
        self.processes.close();
    }
}

/// Signal immédiat ; attente uniquement sur un fil de travail, jamais sous verrou audio.
pub(crate) fn cancel(id: &str) -> bool {
    let request = registry()
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .get(id)
        .cloned();
    let Some(request) = request else {
        return true;
    };
    request.cancel();
    let done = request.done.wait(Instant::now() + REAP_TIMEOUT);
    if !done {
        let mut requests = registry().lock().unwrap_or_else(|p| p.into_inner());
        if !request.claimed.load(Ordering::Acquire) {
            requests.remove(id);
        }
    }
    done
}

/// Lecteurs annexes d'une source : rattachement par chemin à la prise qui les révoque.
#[derive(Default)]
struct Readers {
    scopes: Vec<Weak<SourceScope>>,
    readers: Vec<Weak<SourceReader>>,
}

fn readers() -> &'static Mutex<HashMap<PathBuf, Readers>> {
    static READERS: OnceLock<Mutex<HashMap<PathBuf, Readers>>> = OnceLock::new();
    READERS.get_or_init(Mutex::default)
}

fn with_readers<T>(path: &Path, work: impl FnOnce(&mut Readers) -> T) -> T {
    let path = path.canonicalize().unwrap_or_else(|_| path.to_owned());
    let mut registry = readers().lock().unwrap_or_else(|p| p.into_inner());
    registry.retain(|_, entry| {
        entry.scopes.retain(|scope| scope.strong_count() > 0);
        entry.readers.retain(|job| job.strong_count() > 0);
        !entry.scopes.is_empty() || !entry.readers.is_empty()
    });
    work(registry.entry(path).or_default())
}

pub(crate) struct SourceScope(KillSwitch);

impl SourceScope {
    pub(crate) fn bind(path: &Path, switch: KillSwitch) -> Arc<Self> {
        let scope = Arc::new(Self(switch));
        with_readers(path, |entry| {
            for reader in entry.readers.iter().filter_map(Weak::upgrade) {
                scope.0.watch_source_reader(&reader.request, &reader.done);
            }
            entry.scopes.push(Arc::downgrade(&scope));
        });
        scope
    }
}

pub(crate) struct SourceReader {
    request: Arc<Request>,
    done: Arc<Reaped>,
}

impl SourceReader {
    #[cfg(test)]
    pub(crate) fn cancel_for_test(path: &Path) {
        with_readers(path, |entry| {
            for reader in entry.readers.iter().filter_map(Weak::upgrade) {
                reader.request.cancel();
            }
        });
    }

    /// Inscription avant le travail : une tâche en attente conserve la révocation
    /// et ne peut pas redémarrer après celle-ci.
    pub(crate) fn begin(path: &Path) -> Arc<Self> {
        let reader = Arc::new(Self {
            request: Arc::new(Request::default()),
            done: Arc::new(Reaped::default()),
        });
        with_readers(path, |entry| {
            for scope in entry.scopes.iter().filter_map(Weak::upgrade) {
                scope.0.watch_source_reader(&reader.request, &reader.done);
            }
            entry.readers.push(Arc::downgrade(&reader));
        });
        reader
    }

    pub(crate) fn cancelled(&self) -> bool {
        self.request.cancelled()
    }

    pub(crate) async fn stopped(&self) {
        self.request.stopped().await;
    }
}

impl Drop for SourceReader {
    fn drop(&mut self) {
        self.done.mark();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cancellation_expires_an_unclaimed_ticket() {
        let id = begin();
        assert!(!cancel(&id));
        assert!(claim(id.clone()).is_err());
        assert!(!registry().lock().unwrap().contains_key(&id));
    }

    #[test]
    fn cancellation_before_claim_is_remembered_and_completion_cleans_the_ticket() {
        let id = begin();
        let request = registry().lock().unwrap().get(&id).unwrap().clone();
        request.cancel();
        let guard = claim(id.clone()).unwrap();
        assert!(guard.request.cancelled());
        tauri::async_runtime::block_on(guard.request.stopped());
        assert!(!request.done.wait(Instant::now()));
        drop(guard);
        assert!(request.done.wait(Instant::now() + REAP_TIMEOUT));
        assert!(!registry().lock().unwrap().contains_key(&id));
        assert!(cancel(&id));
    }
    #[test]
    fn a_reader_started_before_the_source_is_revoked_and_awaited() {
        let path = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join(uuid::Uuid::new_v4().to_string());
        let reader = SourceReader::begin(&path);
        let switch = KillSwitch::default();
        let _scope = SourceScope::bind(&path, switch.clone());
        switch.close();
        assert!(reader.cancelled());
        assert!(!switch.wait_reaped(Instant::now()));
        drop(reader);
        assert!(switch.wait_reaped(Instant::now() + Duration::from_secs(2)));
    }

    #[test]
    fn a_late_reader_cannot_restart_a_revoked_source() {
        let path = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join(uuid::Uuid::new_v4().to_string());
        let switch = KillSwitch::default();
        let _scope = SourceScope::bind(&path, switch.clone());
        switch.close();
        let reader = SourceReader::begin(&path);
        assert!(reader.cancelled());
        drop(reader);
        assert!(switch.wait_reaped(Instant::now() + Duration::from_secs(2)));
    }
}
