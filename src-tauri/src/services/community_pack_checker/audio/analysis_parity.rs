//! Parité de l'analyse d'un son avec ce que le vérificateur tire aujourd'hui de
//! ses commandes : écrêtage (`measure_clip_stats`) et informations de flux
//! (`ffmpeg -hide_banner -i`). `measure_clip_stats` est privé : ce module enfant
//! l'appelle directement, sur les témoins courts de l'oracle des sons ; le test
//! ignoré rejoue la comparaison sur les sons longs.

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use super::legacy_probe::{measure_clip_stats, run_ffmpeg};
use crate::sound_oracle::witnesses::{long_witnesses, shared_set};
use crate::support::audio_norm::analysis::{
    analyze, parse_audio_stream, parse_duration, AnalysisContext, AnalysisRequest, DownmixLaw,
    MeasureSet, Sharing, SoundAnalysis,
};
use crate::support::ffmpeg::get_ffmpeg_path;

type Item = (String, PathBuf);

fn analysis_of(ffmpeg: &Path, path: &Path, measures: MeasureSet) -> Arc<SoundAnalysis> {
    use sha2::{Digest, Sha256};
    let mut file = std::fs::File::open(path).expect("son à analyser");
    let mut hasher = Sha256::new();
    std::io::copy(&mut file, &mut hasher).expect("lecture du son");
    let request = AnalysisRequest {
        source: path,
        content_sha256: hasher.finalize().into(),
        stream_rank: None,
        measures,
        downmix: DownmixLaw::Ordinary,
        sharing: Sharing::Shared,
        deadline: std::time::Instant::now() + Duration::from_secs(900),
    };
    analyze(
        &AnalysisContext::new(ffmpeg.to_path_buf()),
        &request,
        &|| false,
    )
    .expect("analyse")
}

fn clip_pair(analysis: &SoundAnalysis) -> Option<(u64, u64)> {
    let clip = analysis.clip?;
    Some((clip.clipped_samples()?, clip.samples))
}

fn short_items() -> Vec<Item> {
    shared_set()
        .iter()
        .filter(|item| item.failure.is_none())
        .map(|item| (item.id.clone(), item.path.clone()))
        .collect()
}

/// Écrêtage : crête, compte et total égaux à `measure_clip_stats`, avec et sans
/// branche enveloppe. Rend (mesurés, illisibles).
fn compare_clip(ffmpeg: &Path, items: &[Item]) -> (usize, usize) {
    let (mut some, mut none) = (0, 0);
    for (id, path) in items {
        let today = measure_clip_stats(ffmpeg, path);
        for measures in [MeasureSet::BASE, MeasureSet::WITH_ENVELOPE] {
            let analysis = analysis_of(ffmpeg, path, measures);
            assert_eq!(
                clip_pair(&analysis),
                today,
                "{id} (enveloppe : {})",
                measures.envelope
            );
        }
        if today.is_some() {
            some += 1;
        } else {
            none += 1;
        }
    }
    (some, none)
}

/// Durée, codec, fréquence et nom des canaux égaux à ce que lit le vérificateur
/// dans `ffmpeg -hide_banner -i`. Rend le nombre de flux comparés.
fn compare_stream(ffmpeg: &Path, items: &[Item]) -> usize {
    let mut compared = 0;
    for (id, path) in items {
        let metadata = run_ffmpeg(ffmpeg, path, &["-hide_banner", "-i"]).expect("ffmpeg -i");
        let duration = parse_duration(&metadata);
        let (codec, sample_rate, channels) = parse_audio_stream(&metadata);
        let analysis = analysis_of(ffmpeg, path, MeasureSet::WITH_ENVELOPE);
        let ours = analysis.stream.as_ref();
        assert_eq!(
            ours.and_then(|stream| stream.duration_secs.map(f64::to_bits)),
            duration.map(f64::to_bits),
            "{id} : durée"
        );
        assert_eq!(ours.and_then(|stream| stream.codec.clone()), codec, "{id}");
        assert_eq!(
            ours.and_then(|stream| stream.sample_rate),
            sample_rate,
            "{id}"
        );
        assert_eq!(
            ours.and_then(|stream| stream.channel_name.clone()),
            channels,
            "{id}"
        );
        if codec.is_some() {
            compared += 1;
        }
    }
    compared
}

#[test]
fn clip_stats_equal_measure_clip_stats_with_and_without_the_envelope_branch() {
    let ffmpeg = get_ffmpeg_path().expect("FFmpeg requis pour la parité");
    let (some, none) = compare_clip(&ffmpeg, &short_items());
    assert!(some > 20, "trop peu de mesures comparées : {some}");
    assert!(
        none >= 3,
        "les sons illisibles doivent être couverts : {none}"
    );
    // Les témoins nommés par la parité : écrêté, presque silencieux, très faible.
    for id in ["loud-clipped", "near-silent", "quiet-45"] {
        let item = shared_set().iter().find(|item| item.id == id).unwrap();
        assert!(measure_clip_stats(&ffmpeg, &item.path).is_some(), "{id}");
    }
}

#[test]
fn stream_facts_equal_what_the_checker_reads_from_ffmpeg_i() {
    let ffmpeg = get_ffmpeg_path().expect("FFmpeg requis pour la parité");
    let compared = compare_stream(&ffmpeg, &short_items());
    assert!(compared > 20, "trop peu de flux comparés : {compared}");
}

/// Lancé à la main, machine au repos : `SOUND_ORACLE_WITNESSES` est le
/// dossier des témoins de la référence (les trois sons longs y sont).
#[test]
#[ignore = "sons longs : SOUND_ORACLE_WITNESSES, lancé à la main"]
fn long_witnesses_keep_the_clip_and_stream_parity() {
    let ffmpeg = get_ffmpeg_path().expect("FFmpeg requis pour la parité");
    let items = long_witnesses();
    assert_eq!(compare_clip(&ffmpeg, &items), (3, 0));
    assert_eq!(compare_stream(&ffmpeg, &items), 3);
}
