//! État de session : ffmpeg résolu au premier usage, contexte gardé, refait si
//! le chemin change ; un clone partage cache et compteur.

use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Mutex;

use super::super::session::SoundAnalysisState;
use super::*;

#[test]
fn ffmpeg_missing_at_first_use_is_an_error_then_it_succeeds_once_available() {
    let available: Arc<Mutex<Option<PathBuf>>> = Arc::new(Mutex::new(None));
    let source = available.clone();
    let state = SoundAnalysisState::with_resolver(move || {
        source
            .lock()
            .unwrap()
            .clone()
            .ok_or_else(|| "FFmpeg introuvable".to_string())
    });
    assert!(state.context().is_err());
    assert!(state.context().is_err(), "l'échec n'est pas gardé");
    *available.lock().unwrap() = Some(ffmpeg());
    let ctx = state.context().expect("ffmpeg devenu disponible");
    let path = sine_wav(&scratch("session-first"), "short.wav", 0.3);
    assert_eq!(
        analyze_now(&ctx, &path, MeasureSet::BASE).decodability,
        Decodability::Clean
    );
}

#[test]
fn the_context_is_built_once_and_resolved_each_time() {
    let resolved = Arc::new(AtomicUsize::new(0));
    let count = resolved.clone();
    let state = SoundAnalysisState::with_resolver(move || {
        count.fetch_add(1, Ordering::SeqCst);
        Ok(ffmpeg())
    });
    let path = sine_wav(&scratch("session-same"), "short.wav", 0.3);
    let first = state.context().unwrap();
    analyze_now(&first, &path, MeasureSet::BASE);
    let second = state.context().unwrap();
    assert_eq!(second.cached_entries(), 1, "le cache de session est gardé");
    assert_eq!(second.launch_count(), 1);
    assert_eq!(resolved.load(Ordering::SeqCst), 2);
}

#[test]
fn the_context_is_rebuilt_when_the_ffmpeg_path_changes() {
    let dir = scratch("session-path");
    // Un autre chemin, sans fichier : le contexte refait n'est jamais lancé ici.
    let other = dir.join("ffmpeg2");
    let current = Arc::new(Mutex::new(ffmpeg()));
    let source = current.clone();
    let state = SoundAnalysisState::with_resolver(move || Ok(source.lock().unwrap().clone()));
    let path = sine_wav(&dir, "short.wav", 0.3);
    let first = state.context().unwrap();
    analyze_now(&first, &path, MeasureSet::BASE);
    *current.lock().unwrap() = other;
    let rebuilt = state.context().unwrap();
    assert_eq!(rebuilt.cached_entries(), 0, "autre ffmpeg, autre cache");
    assert_eq!(rebuilt.launch_count(), 0);
}

#[test]
fn two_clones_share_the_cache_and_the_launch_counter() {
    let ctx = AnalysisContext::new(ffmpeg());
    let clone = ctx.clone();
    let path = sine_wav(&scratch("session-clone"), "short.wav", 0.3);
    analyze_now(&ctx, &path, MeasureSet::BASE);
    analyze_now(&clone, &path, MeasureSet::BASE);
    assert_eq!(
        clone.launch_count(),
        1,
        "un seul lancement pour deux clones"
    );
    assert_eq!(ctx.launch_count(), 1);
    assert_eq!(clone.cached_entries(), 1);
    assert_eq!(ctx.cached_entries(), 1);
}
