use super::*;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;

static NEXT: AtomicUsize = AtomicUsize::new(0);

struct Scratch(PathBuf);
impl Scratch {
    fn new() -> Self {
        let dir = std::env::temp_dir().join(format!(
            "audio-peaks-command-{}-{}",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::SeqCst)
        ));
        std::fs::create_dir_all(&dir).unwrap();
        Self(dir)
    }
    fn source(&self, content: &[u8]) -> PathBuf {
        let path = self.0.join("source.wav");
        std::fs::write(&path, content).unwrap();
        path
    }
    fn cache(&self) -> Option<Arc<PeaksCache>> {
        Some(Arc::new(PeaksCache::new(self.0.join("cache"))))
    }
}
impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn peaks(total: u64) -> Peaks {
    Peaks {
        sample_rate: 22_050,
        window_samples: 441,
        total_samples: total,
        windows: vec![-5, 5],
    }
}

fn service() -> Arc<PeaksService> {
    Arc::new(PeaksService::default())
}

#[test]
fn relative_paths_are_refused() {
    let error = tauri::async_runtime::block_on(service().peaks(
        PathBuf::from("relative.wav"),
        None,
        |_, _| Ok(peaks(1)),
    ))
    .unwrap_err();
    assert!(error.contains(codes::FILES_ABSOLUTE_PATH_REQUIRED));
}

#[test]
fn a_missing_file_is_reported_without_computing() {
    let scratch = Scratch::new();
    let error = tauri::async_runtime::block_on(service().peaks(
        scratch.0.join("absent.wav"),
        None,
        |_, _| panic!("no computation for a missing file"),
    ))
    .unwrap_err();
    assert!(error.contains(codes::FILES_NOT_FOUND_OR_INACCESSIBLE));
}

#[test]
fn concurrent_requests_for_the_same_file_share_one_computation() {
    tauri::async_runtime::block_on(async {
        let scratch = Scratch::new();
        let source = scratch.source(b"audio");
        let service = service();
        let calls = Arc::new(AtomicUsize::new(0));
        let compute = |calls: Arc<AtomicUsize>| {
            move |_: &Path, _: &(dyn Fn() -> bool + Sync)| {
                calls.fetch_add(1, Ordering::SeqCst);
                std::thread::sleep(Duration::from_millis(200));
                Ok(peaks(7))
            }
        };
        let spawn_call = || {
            let (service, source, cache) = (service.clone(), source.clone(), scratch.cache());
            let compute = compute(calls.clone());
            tauri::async_runtime::spawn(async move { service.peaks(source, cache, compute).await })
        };
        let (first, second) = (spawn_call(), spawn_call());
        let (first, second) = (first.await.unwrap(), second.await.unwrap());
        assert_eq!(first.unwrap(), second.unwrap());
        assert_eq!(calls.load(Ordering::SeqCst), 1);
    });
}

#[test]
fn the_disk_cache_serves_a_second_call_and_a_changed_file_recomputes() {
    tauri::async_runtime::block_on(async {
        let scratch = Scratch::new();
        let source = scratch.source(b"audio");
        let calls = Arc::new(AtomicUsize::new(0));
        let counted = |calls: Arc<AtomicUsize>, total: u64| {
            move |_: &Path, _: &(dyn Fn() -> bool + Sync)| {
                calls.fetch_add(1, Ordering::SeqCst);
                Ok(peaks(total))
            }
        };
        // Un nouveau service par appel : seul le disque peut répondre au second.
        let first = service()
            .peaks(source.clone(), scratch.cache(), counted(calls.clone(), 1))
            .await
            .unwrap();
        let again = service()
            .peaks(source.clone(), scratch.cache(), counted(calls.clone(), 99))
            .await
            .unwrap();
        assert_eq!(first, again);
        assert_eq!(calls.load(Ordering::SeqCst), 1);

        scratch.source(b"a different, longer audio file");
        let changed = service()
            .peaks(source.clone(), scratch.cache(), counted(calls.clone(), 2))
            .await
            .unwrap();
        assert_eq!(calls.load(Ordering::SeqCst), 2);
        assert_eq!(Peaks::decode(&changed).unwrap().total_samples, 2);
    });
}

#[test]
fn a_computation_error_is_returned_and_not_cached() {
    tauri::async_runtime::block_on(async {
        let scratch = Scratch::new();
        let source = scratch.source(b"audio");
        let error = service()
            .peaks(source.clone(), scratch.cache(), |_, _| {
                Err("coded failure".into())
            })
            .await
            .unwrap_err();
        assert_eq!(error, "coded failure");
        let ok = service()
            .peaks(source, scratch.cache(), |_, _| Ok(peaks(3)))
            .await
            .unwrap();
        assert_eq!(Peaks::decode(&ok).unwrap().total_samples, 3);
    });
}

#[test]
fn a_computation_nobody_waits_for_is_stopped() {
    tauri::async_runtime::block_on(async {
        let scratch = Scratch::new();
        let source = scratch.source(b"audio");
        let service = service();
        let (started_tx, started_rx) = std::sync::mpsc::channel();
        let stopped = Arc::new(AtomicUsize::new(0));
        let observed = stopped.clone();
        let call = {
            let service = service.clone();
            tauri::async_runtime::spawn(async move {
                service
                    .peaks(source, None, move |_, should_stop| {
                        started_tx.send(()).unwrap();
                        for _ in 0..200 {
                            if should_stop() {
                                observed.fetch_add(1, Ordering::SeqCst);
                                return Err("cancelled".into());
                            }
                            std::thread::sleep(Duration::from_millis(10));
                        }
                        Ok(peaks(1))
                    })
                    .await
            })
        };
        started_rx.recv_timeout(Duration::from_secs(5)).unwrap();
        call.abort();
        let _ = call.await;
        // The worker sees the stop request, then releases its flight entry:
        // wait for both, a slow machine can observe the first before the second.
        for _ in 0..100 {
            if stopped.load(Ordering::SeqCst) == 1 && service.flights.lock().unwrap().is_empty() {
                break;
            }
            tokio_sleep().await;
        }
        assert_eq!(stopped.load(Ordering::SeqCst), 1);
        assert!(service.flights.lock().unwrap().is_empty());
    });
}

async fn tokio_sleep() {
    tauri::async_runtime::spawn_blocking(|| std::thread::sleep(Duration::from_millis(20)))
        .await
        .unwrap();
}

#[test]
fn a_cached_file_is_served_while_the_decoders_are_all_busy() {
    tauri::async_runtime::block_on(async {
        let scratch = Scratch::new();
        let source = scratch.source(b"audio");
        // Remplit le cache.
        service()
            .peaks(source.clone(), scratch.cache(), |_, _| Ok(peaks(5)))
            .await
            .unwrap();
        let busy = service();
        let permits = busy
            .semaphore
            .clone()
            .acquire_many_owned(MAX_CONCURRENT as u32)
            .await
            .unwrap();
        let (sent, received) = std::sync::mpsc::channel();
        let scratch_cache = scratch.cache();
        let call = tauri::async_runtime::spawn(async move {
            let result = busy
                .peaks(source, scratch_cache, |_, _| panic!("cache expected"))
                .await;
            let _ = sent.send(result);
        });
        let served = tauri::async_runtime::spawn_blocking(move || {
            received.recv_timeout(Duration::from_secs(5))
        })
        .await
        .unwrap()
        .expect("the cache read must not wait for a decoder slot")
        .unwrap();
        call.await.unwrap();
        assert_eq!(Peaks::decode(&served).unwrap().total_samples, 5);
        drop(permits);
    });
}

#[test]
fn temporary_editor_previews_are_not_cached() {
    let root = PathBuf::from("/cache-root");
    let preview = root
        .join(AUDIO_PREVIEWS_DIR)
        .join("story_studio_audio_preview_x.wav");
    assert!(is_temporary_preview(&preview, &root));
    assert!(!is_temporary_preview(
        &PathBuf::from("/projects/a/voice.wav"),
        &root
    ));
}

#[test]
fn abandoning_a_request_cancels_queued_peaks_without_starting_a_decoder() {
    tauri::async_runtime::block_on(async {
        let scratch = Scratch::new();
        let source = scratch.source(b"audio");
        let service = service();
        let permits = service
            .semaphore
            .clone()
            .acquire_many_owned(MAX_CONCURRENT as u32)
            .await
            .unwrap();
        let id = source_requests::begin();
        let guard = source_requests::claim(id.clone()).unwrap();
        let worker = service.clone();
        let call = tauri::async_runtime::spawn(async move {
            worker
                .peaks_requested(
                    source,
                    None,
                    |_, _| panic!("queued decoder must not start"),
                    Some(&guard.request),
                )
                .await
        });
        let deadline = std::time::Instant::now() + Duration::from_secs(5);
        while service.flights.lock().unwrap().is_empty() {
            assert!(std::time::Instant::now() < deadline);
            tokio_sleep().await;
        }
        assert!(
            tauri::async_runtime::spawn_blocking(move || source_requests::cancel(&id))
                .await
                .unwrap()
        );
        assert!(call.await.unwrap().is_err());
        assert!(service.flights.lock().unwrap().is_empty());
        drop(permits);
    });
}

#[test]
fn abandoning_one_of_two_requesters_keeps_the_shared_peaks() {
    tauri::async_runtime::block_on(async {
        let scratch = Scratch::new();
        let path = scratch.source(b"audio");
        let service = service();
        let permits = service
            .semaphore
            .clone()
            .acquire_many_owned(MAX_CONCURRENT as u32)
            .await
            .unwrap();
        let id = source_requests::begin();
        let guard = source_requests::claim(id.clone()).unwrap();
        let first = {
            let (service, path) = (service.clone(), path.clone());
            tauri::async_runtime::spawn(async move {
                service
                    .peaks_requested(path, None, |_, _| Ok(peaks(9)), Some(&guard.request))
                    .await
            })
        };
        let second = {
            let service = service.clone();
            tauri::async_runtime::spawn(async move {
                service.peaks(path, None, |_, _| Ok(peaks(9))).await
            })
        };
        let deadline = std::time::Instant::now() + Duration::from_secs(5);
        while !service
            .flights
            .lock()
            .unwrap()
            .values()
            .any(|(sender, _)| sender.receiver_count() == 2)
        {
            assert!(std::time::Instant::now() < deadline);
            tokio_sleep().await;
        }
        assert!(
            tauri::async_runtime::spawn_blocking(move || source_requests::cancel(&id))
                .await
                .unwrap()
        );
        assert!(first.await.unwrap().is_err());
        drop(permits);
        assert_eq!(
            Peaks::decode(&second.await.unwrap().unwrap())
                .unwrap()
                .total_samples,
            9
        );
    });
}

#[test]
fn closing_without_a_transport_lease_reaps_real_peaks_and_releases_the_file() {
    tauri::async_runtime::block_on(async {
        let scratch = Scratch::new();
        let path = scratch.source(b"");
        // WAV PCM mono de 60 s ; le tube de ffmpeg ne peut contenir tout le PCM.
        let data = 60u32 * 44_100 * 2;
        let mut header = Vec::new();
        header.extend_from_slice(b"RIFF");
        header.extend_from_slice(&(36 + data).to_le_bytes());
        header.extend_from_slice(b"WAVEfmt ");
        header.extend_from_slice(&16u32.to_le_bytes());
        header.extend_from_slice(&1u16.to_le_bytes());
        header.extend_from_slice(&1u16.to_le_bytes());
        header.extend_from_slice(&44_100u32.to_le_bytes());
        header.extend_from_slice(&88_200u32.to_le_bytes());
        header.extend_from_slice(&2u16.to_le_bytes());
        header.extend_from_slice(&16u16.to_le_bytes());
        header.extend_from_slice(b"data");
        header.extend_from_slice(&data.to_le_bytes());
        std::fs::write(&path, header).unwrap();
        std::fs::OpenOptions::new()
            .write(true)
            .open(&path)
            .unwrap()
            .set_len(44 + u64::from(data))
            .unwrap();
        let id = source_requests::begin();
        let guard = source_requests::claim(id.clone()).unwrap();
        let (ready, started) = std::sync::mpsc::channel();
        let (release, held) = std::sync::mpsc::channel();
        let worker_path = path.clone();
        let call = tauri::async_runtime::spawn(async move {
            service()
                .peaks_requested(
                    worker_path,
                    None,
                    move |path, stop| {
                        crate::support::audio_peaks::BEFORE_READ.with_borrow_mut(|hook| {
                            *hook = Some(Box::new(move || {
                                ready.send(()).unwrap();
                                held.recv_timeout(Duration::from_secs(5)).unwrap();
                            }));
                        });
                        compute_peaks(&get_ffmpeg_path().unwrap(), path, &|| {
                            if stop() {
                                let _ = release.send(());
                                true
                            } else {
                                false
                            }
                        })
                    },
                    Some(&guard.request),
                )
                .await
        });
        started.recv_timeout(Duration::from_secs(5)).unwrap();
        assert!(
            tauri::async_runtime::spawn_blocking(move || source_requests::cancel(&id))
                .await
                .unwrap()
        );
        assert!(
            call.await.unwrap().is_err(),
            "pics terminés sans annulation"
        );
        // Fin réelle vérifiée sur chaque OS ; Windows refuse en plus un renommage
        // lorsque ffmpeg conserve le handle (POSIX autorise ce renommage).
        #[cfg(windows)]
        std::fs::rename(&path, scratch.0.join("moved.wav")).unwrap();
    });
}
