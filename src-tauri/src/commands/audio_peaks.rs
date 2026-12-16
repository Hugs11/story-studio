//! Pics de forme d'onde d'un fichier audio, calculés hors de la WebView.
//! Le résultat est un tampon binaire (voir `support::audio_peaks::Peaks::encode`).
//! Un calcul en cours pour la même empreinte (chemin, taille, date) est
//! mutualisé ; le résultat est conservé dans un cache disque de l'application,
//! sauf pour les aperçus temporaires de l'éditeur audio. Un calcul dont plus
//! aucun appelant n'attend le résultat est abandonné (ffmpeg tué).
use crate::services::audio_workshop::render::Reaped;
use crate::support::source_requests::{self, Request};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
use tauri::Manager;
use tokio::sync::{watch, Semaphore};

use crate::support::audio_peaks::{compute_peaks, Peaks, PeaksCache, SourceStamp};
use crate::support::ffmpeg::get_ffmpeg_path;
use crate::support::temp::AUDIO_PREVIEWS_DIR;
use crate::support::user_message::{codes, transport_param, UserMessage};

/// Dossier du cache, sous `app_cache_dir()`.
const PEAKS_CACHE_DIR: &str = "audio-peaks";
/// Décodages simultanés au plus ; les autres attendent sans bloquer de fil.
const MAX_CONCURRENT: usize = 2;

type Shared = Result<Arc<Vec<u8>>, String>;
type Flights = HashMap<SourceStamp, (watch::Sender<Option<Shared>>, Arc<Reaped>)>;

fn interrupted(reason: &str) -> String {
    UserMessage::new(codes::FILES_TASK_ABANDONED)
        .param("error", reason)
        .into_transport()
}

fn inaccessible(error: impl std::fmt::Display) -> String {
    UserMessage::new(codes::FILES_NOT_FOUND_OR_INACCESSIBLE)
        .param(
            "label",
            transport_param(codes::AUDIO_FILE_LABEL_TRANSPORT.to_string()),
        )
        .param("error", error.to_string())
        .into_transport()
}

async fn stamp_of(path: PathBuf) -> Result<SourceStamp, String> {
    tokio::task::spawn_blocking(move || SourceStamp::of(&path).map_err(inaccessible))
        .await
        .map_err(|error| interrupted(&error.to_string()))?
}

struct PeaksService {
    flights: Mutex<Flights>,
    semaphore: Arc<Semaphore>,
}

impl Default for PeaksService {
    fn default() -> Self {
        Self {
            flights: Mutex::new(HashMap::new()),
            semaphore: Arc::new(Semaphore::new(MAX_CONCURRENT)),
        }
    }
}

/// Retire l'entrée de calcul en cours à la fin de la tâche, même si elle
/// plante : sans cela, les demandes suivantes attendraient indéfiniment.
struct FlightGuard {
    service: Arc<PeaksService>,
    stamp: SourceStamp,
    sender: watch::Sender<Option<Shared>>,
    done: Arc<Reaped>,
}

impl Drop for FlightGuard {
    fn drop(&mut self) {
        let mut flights = self
            .service
            .flights
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        // Une entrée plus récente pour la même empreinte n'est pas la nôtre.
        if flights
            .get(&self.stamp)
            .is_some_and(|(sender, _)| sender.same_channel(&self.sender))
        {
            flights.remove(&self.stamp);
        }
        self.done.mark();
    }
}

impl PeaksService {
    #[cfg(test)]
    async fn peaks(
        self: &Arc<Self>,
        path: PathBuf,
        cache: Option<Arc<PeaksCache>>,
        compute: impl FnOnce(&Path, &(dyn Fn() -> bool + Sync)) -> Result<Peaks, String>
            + Send
            + 'static,
    ) -> Shared {
        self.peaks_requested(path, cache, compute, None).await
    }

    async fn peaks_requested(
        self: &Arc<Self>,
        path: PathBuf,
        cache: Option<Arc<PeaksCache>>,
        compute: impl FnOnce(&Path, &(dyn Fn() -> bool + Sync)) -> Result<Peaks, String>
            + Send
            + 'static,
        request: Option<&Request>,
    ) -> Shared {
        if !path.is_absolute() {
            return Err(UserMessage::new(codes::FILES_ABSOLUTE_PATH_REQUIRED)
                .param(
                    "label",
                    transport_param(codes::AUDIO_FILE_LABEL_TRANSPORT.to_string()),
                )
                .into_transport());
        }
        let stamp = stamp_of(path).await?;
        if request.is_some_and(Request::cancelled) {
            return Err(interrupted("cancelled"));
        }
        let (mut receiver, sender, done) = {
            let mut flights = self.flights.lock().unwrap();
            if let Some((sender, done)) = flights
                .get(&stamp)
                .filter(|(sender, _)| !sender.is_closed())
            {
                (sender.subscribe(), sender.clone(), done.clone())
            } else {
                let (sender, receiver) = watch::channel(None);
                let done = Arc::new(Reaped::default());
                flights.insert(stamp.clone(), (sender.clone(), done.clone()));
                let worker_sender = sender.clone();
                let worker_done = done.clone();
                let service = Arc::clone(self);
                let stamp = stamp.clone();
                // Cette tâche termine le calcul même si l'appelant abandonne.
                tokio::spawn(async move {
                    let guard = FlightGuard {
                        service: service.clone(),
                        stamp: stamp.clone(),
                        sender: worker_sender.clone(),
                        done: worker_done,
                    };
                    let sender = worker_sender;
                    // Le cache est lu avant la limite de concurrence : une
                    // lecture n'attend pas derrière des décodages en cours.
                    let cached = {
                        let (cache, stamp) = (cache.clone(), stamp.clone());
                        tokio::task::spawn_blocking(move || cache?.load(&stamp))
                            .await
                            .ok()
                            .flatten()
                    };
                    let result = match cached {
                        Some(bytes) => Ok(Arc::new(bytes)),
                        None => {
                            let mut acquire =
                                std::pin::pin!(service.semaphore.clone().acquire_owned());
                            let mut closed = std::pin::pin!(sender.closed());
                            let permit = std::future::poll_fn(|cx| {
                                use std::future::Future;
                                if closed.as_mut().poll(cx).is_ready() {
                                    return std::task::Poll::Ready(None);
                                }
                                acquire.as_mut().poll(cx).map(Some)
                            })
                            .await;
                            let Some(permit) = permit else {
                                return;
                            };
                            let permit = permit.unwrap();
                            let worker_sender = sender.clone();
                            let worker_stamp = stamp.clone();
                            tokio::task::spawn_blocking(move || {
                                let _permit = permit;
                                run(&worker_stamp, cache.as_deref(), compute, &|| {
                                    worker_sender.is_closed()
                                })
                            })
                            .await
                            .unwrap_or_else(|error| Err(interrupted(&error.to_string())))
                        }
                    };
                    sender.send_replace(Some(result));
                    drop(guard);
                });
                (receiver, sender, done)
            }
        };
        loop {
            if let Some(result) = receiver.borrow().clone() {
                return result;
            }
            let changed = {
                let mut changed = std::pin::pin!(receiver.changed());
                let stopped = async {
                    match request {
                        Some(request) => request.stopped().await,
                        None => std::future::pending::<()>().await,
                    }
                };
                let mut stopped = std::pin::pin!(stopped);
                std::future::poll_fn(|cx| {
                    use std::future::Future;
                    if stopped.as_mut().poll(cx).is_ready() {
                        return std::task::Poll::Ready(None);
                    }
                    changed.as_mut().poll(cx).map(Some)
                })
                .await
            };
            if let Some(changed) = changed {
                changed.map_err(|error| interrupted(&error.to_string()))?;
            } else {
                drop(receiver);
                // Le dernier demandeur attend le calcul et ses tubes, hors verrou audio.
                // Un autre demandeur vivant garde son résultat et son décodage.
                if sender.is_closed() {
                    {
                        let mut flights = self.flights.lock().unwrap_or_else(|p| p.into_inner());
                        if flights
                            .get(&stamp)
                            .is_some_and(|(current, _)| current.same_channel(&sender))
                        {
                            flights.remove(&stamp);
                        }
                    }
                    tokio::task::spawn_blocking(move || {
                        done.wait(std::time::Instant::now() + source_requests::REAP_TIMEOUT)
                    })
                    .await
                    .ok();
                }
                return Err(interrupted("cancelled"));
            }
        }
    }
}

fn run(
    stamp: &SourceStamp,
    cache: Option<&PeaksCache>,
    compute: impl FnOnce(&Path, &(dyn Fn() -> bool + Sync)) -> Result<Peaks, String>,
    should_stop: &(dyn Fn() -> bool + Sync),
) -> Shared {
    let bytes = compute(&stamp.path, should_stop)?.encode();
    // Un fichier remplacé pendant le calcul n'est pas mis en cache.
    if SourceStamp::of(&stamp.path).ok().as_ref() == Some(stamp) {
        if let Some(cache) = cache {
            cache.store(stamp, &bytes);
        }
    }
    Ok(Arc::new(bytes))
}

/// Les aperçus temporaires de l'éditeur (nouveau fichier à chaque réglage) ne
/// sont pas mis en cache : leurs pics ne servent qu'une fois.
fn is_temporary_preview(path: &Path, cache_root: &Path) -> bool {
    let previews = cache_root.join(AUDIO_PREVIEWS_DIR);
    path.starts_with(&previews)
        || match (path.canonicalize(), previews.canonicalize()) {
            (Ok(path), Ok(previews)) => path.starts_with(previews),
            _ => false,
        }
}

#[tauri::command]
pub(crate) async fn audio_waveform_peaks(
    app: tauri::AppHandle,
    path: String,
    request_id: String,
) -> Result<tauri::ipc::Response, UserMessage> {
    static SERVICE: OnceLock<Arc<PeaksService>> = OnceLock::new();
    let guard = source_requests::claim(request_id)?;
    let path = PathBuf::from(path);
    let cache = app
        .path()
        .app_cache_dir()
        .ok()
        .filter(|root| !is_temporary_preview(&path, root))
        .map(|root| Arc::new(PeaksCache::new(root.join(PEAKS_CACHE_DIR))));
    let bytes = SERVICE
        .get_or_init(|| Arc::new(PeaksService::default()))
        .peaks_requested(
            path,
            cache,
            |input, should_stop| compute_peaks(&get_ffmpeg_path()?, input, should_stop),
            Some(&guard.request),
        )
        .await
        .map_err(UserMessage::from)?;
    Ok(tauri::ipc::Response::new(bytes.as_ref().clone()))
}

#[cfg(test)]
mod tests;
