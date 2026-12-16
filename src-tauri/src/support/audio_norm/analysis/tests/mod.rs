//! Tests de l'analyse d'un son, sur un vrai ffmpeg. Les témoins viennent du
//! harnais de l'oracle des sons (`sound_oracle::witnesses`), jamais d'un
//! générateur recopié ici.

mod cache;
mod disk;
mod e48_perf;
mod envelope;
mod fold;
mod issues;
mod long;
mod loudness;
mod mono;
mod mono_parity;
mod pass_a;
mod session;
mod shared;
mod time_break;

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};

use sha2::{Digest, Sha256};

use super::*;
use crate::sound_oracle::witnesses::{shared_set, wav_bytes, Pcm};
use crate::support::ffmpeg::{get_ffmpeg_path, now_millis};

pub(super) fn ffmpeg() -> PathBuf {
    get_ffmpeg_path().expect("FFmpeg requis pour les tests de l'analyse")
}

pub(super) fn never() -> bool {
    false
}

/// Le chemin d'un témoin court de l'oracle (généré une fois, partagé).
pub(super) fn witness(id: &str) -> PathBuf {
    let item = shared_set()
        .iter()
        .find(|item| item.id == id)
        .unwrap_or_else(|| panic!("témoin inconnu : {id}"));
    assert!(item.failure.is_none(), "témoin {id} non reproduit");
    item.path.clone()
}

/// Tous les témoins courts reproduits, dans l'ordre du harnais.
pub(super) fn all_witnesses() -> Vec<(String, PathBuf)> {
    shared_set()
        .iter()
        .filter(|item| item.failure.is_none())
        .map(|item| (item.id.clone(), item.path.clone()))
        .collect()
}

pub(super) fn sha_of(path: &Path) -> [u8; 32] {
    let bytes = std::fs::read(path).unwrap_or_default();
    Sha256::digest(&bytes).into()
}

/// Un dossier de travail neuf (jeté par le système avec le dossier temporaire).
pub(super) fn scratch(name: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "story_studio_analysis_{}_{}_{}",
        std::process::id(),
        now_millis(),
        name
    ));
    std::fs::create_dir_all(&dir).expect("dossier de travail");
    dir
}

pub(super) fn request(path: &Path, measures: MeasureSet) -> AnalysisRequest<'_> {
    AnalysisRequest {
        source: path,
        content_sha256: sha_of(path),
        stream_rank: None,
        measures,
        downmix: DownmixLaw::Ordinary,
        sharing: Sharing::Shared,
        deadline: Instant::now() + Duration::from_secs(120),
    }
}

pub(super) fn analyze_now(
    ctx: &AnalysisContext,
    path: &Path,
    measures: MeasureSet,
) -> Arc<SoundAnalysis> {
    analyze(ctx, &request(path, measures), &never).expect("analyse")
}

/// Un WAV mono 44,1 kHz de `seconds` secondes de sinus, pour les analyses
/// lentes (avec `-re` : elles durent autant que le son).
pub(super) fn sine_wav(dir: &Path, name: &str, seconds: f64) -> PathBuf {
    let rate = 44_100_u32;
    let count = (f64::from(rate) * seconds) as usize;
    let data = (0..count)
        .map(|index| {
            let phase = 2.0 * std::f64::consts::PI * 440.0 * index as f64 / f64::from(rate);
            (phase.sin() * 0.3 * f64::from(i16::MAX)) as i16
        })
        .collect();
    let path = dir.join(name);
    std::fs::write(
        &path,
        wav_bytes(&Pcm {
            rate,
            channels: 1,
            data,
        }),
    )
    .expect("écriture du WAV");
    path
}

pub(super) fn slow_context() -> AnalysisContext {
    AnalysisContext::new(ffmpeg()).with_input_options(&["-re"])
}

/// Attend (sans borne de test : l'appelant a sa propre borne) qu'un processus
/// ait été lancé par le contexte.
pub(super) fn wait_for_launch(ctx: &AnalysisContext, count: u64) {
    let started = std::time::Instant::now();
    while ctx.launch_count() < count {
        assert!(
            started.elapsed() < Duration::from_secs(20),
            "aucun lancement observé"
        );
        std::thread::sleep(Duration::from_millis(2));
    }
}

/// Fixe l'échéance absolue de la demande à `after` à partir de maintenant.
pub(super) fn set_deadline_in(request: &mut AnalysisRequest<'_>, after: Duration) {
    request.deadline = Instant::now() + after;
}
