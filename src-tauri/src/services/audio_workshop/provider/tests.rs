//! Fournisseurs et cache de travail : témoins générés par le test avec le vrai
//! ffmpeg ; l'oracle est le décodage v1 intégral depuis l'origine (même commande
//! que le rendu), relu sans passer par les fournisseurs.

use std::fs;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::AtomicBool;
use std::sync::Arc;
use std::time::{Duration, Instant};

use super::super::profile::{v1_channels, v1_decoder_command};
use super::super::recipe::Source;
use super::super::render::ffmpeg_tests::{ffmpeg, generate, run, take_child_events, Scratch};
use super::super::render::mix::FrameProvider;
use super::cache::{CacheConfig, CacheKey, FreeSpace, WorkCache};
use super::copy::{self, CopyReader, Production, WAIT_MAX};
use super::direct::{aligned_start, DirectProvider, PREROLL_FRAMES};
use super::work::WorkProvider;
use super::{ProviderError, PCM_BYTES};
use crate::support::ffmpeg::apply_no_window;

fn inspect(ffmpeg: &Path, id: &str, path: &Path) -> Source {
    Source::inspect(id.into(), path, 0, ffmpeg, &AtomicBool::new(false)).unwrap()
}

/// Décodage v1 intégral depuis l'origine, coupé à la longueur utile.
fn reference(ffmpeg: &Path, source: &Source, path: &Path) -> Vec<f32> {
    let channels = v1_channels(source.channels);
    let mut command = v1_decoder_command(ffmpeg, path, source.stream, source.native_rate, channels);
    apply_no_window(&mut command);
    let output = command.stdin(Stdio::null()).output().unwrap();
    assert!(output.status.success());
    let mut samples: Vec<f32> = output
        .stdout
        .chunks_exact(PCM_BYTES)
        .map(|bytes| f32::from_le_bytes(bytes.try_into().unwrap()))
        .collect();
    assert!(samples.len() >= source.length as usize * channels);
    samples.truncate(source.length as usize * channels);
    samples
}

fn bits(samples: &[f32]) -> Vec<u32> {
    samples.iter().map(|sample| sample.to_bits()).collect()
}

struct Witness {
    source: Source,
    path: PathBuf,
    pcm: Vec<f32>,
}

impl Witness {
    fn make(scratch: &Scratch, ffmpeg: &Path, name: &str, signal: &str, args: &[&str]) -> Self {
        let path = scratch.file(name);
        generate(ffmpeg, signal, args, &path);
        let source = inspect(ffmpeg, name, &path);
        let pcm = reference(ffmpeg, &source, &path);
        Self { source, path, pcm }
    }

    fn expected(&self, first: u64, frames: u64) -> &[f32] {
        let channels = v1_channels(self.source.channels);
        &self.pcm[first as usize * channels..(first + frames) as usize * channels]
    }
}

const STEREO_48K: &str =
    "aevalsrc=0.4*sin(2*PI*(300*t+90*t*t))+0.1*sin(2*PI*5000*t)|0.3*sin(2*PI*777*t)+0.05*sin(2*PI*9000*t):s=48000:d=3";
const MONO_44K: &str = "aevalsrc=0.45*sin(2*PI*(200*t+25*t*t)):s=44100:d=3";
const MONO_22K: &str = "aevalsrc=0.4*sin(2*PI*(150*t+60*t*t)):s=22050:d=3";
const STEREO_44K: &str =
    "aevalsrc=0.4*sin(2*PI*(250*t+70*t*t))|0.35*sin(2*PI*(400*t+40*t*t)):s=44100:d=3";

fn witnesses(scratch: &Scratch, ffmpeg: &Path) -> Vec<Witness> {
    vec![
        Witness::make(
            scratch,
            ffmpeg,
            "stereo48.flac",
            STEREO_48K,
            &["-c:a", "flac"],
        ),
        Witness::make(scratch, ffmpeg, "mono44.wav", MONO_44K, &[]),
        Witness::make(scratch, ffmpeg, "mono22.flac", MONO_22K, &["-c:a", "flac"]),
        Witness::make(
            scratch,
            ffmpeg,
            "cbr.mp3",
            STEREO_44K,
            &["-c:a", "libmp3lame", "-b:a", "128k"],
        ),
        Witness::make(
            scratch,
            ffmpeg,
            "vbr.mp3",
            STEREO_44K,
            &["-c:a", "libmp3lame", "-q:a", "2"],
        ),
        Witness::make(
            scratch,
            ffmpeg,
            "mono48.mp3",
            STEREO_48K,
            &["-c:a", "libmp3lame", "-ac", "1", "-b:a", "96k"],
        ),
    ]
}

fn read_window<P: FrameProvider>(
    provider: &mut P,
    block: &str,
    source: &Source,
    first: u64,
    frames: u64,
    last: bool,
) -> Vec<f32>
where
    P::Error: std::fmt::Debug,
{
    let mut samples = vec![0.0; frames as usize * v1_channels(source.channels)];
    provider
        .read_frames(block, source, first, &mut samples, last)
        .unwrap();
    samples
}

#[test]
fn aligned_start_is_a_whole_number_of_native_frames() {
    for rate in [
        8_000, 11_025, 22_050, 32_000, 44_100, 48_000, 88_200, 96_000,
    ] {
        for first in [0, 1, 22_049, 22_050, 22_051, 123_456, 1_000_000] {
            let (start, native) = aligned_start(first, rate);
            assert!(
                first - start >= PREROLL_FRAMES.min(first),
                "{rate} Hz, {first}"
            );
            assert_eq!(
                u128::from(start) * u128::from(rate),
                u128::from(native) * 44_100,
                "{rate} Hz, {first}"
            );
        }
    }
}

#[test]
fn direct_windows_equal_the_full_decode_bit_for_bit() {
    let ffmpeg = ffmpeg();
    let scratch = Scratch::new();
    let cancelled = AtomicBool::new(false);
    for witness in witnesses(&scratch, &ffmpeg) {
        let source = &witness.source;
        let frames = 4_096;
        for first in [
            0,
            1,
            147,
            1_000,
            22_050,
            44_100,
            70_001,
            source.length - frames,
        ] {
            let mut provider =
                DirectProvider::new(&ffmpeg, |_| Some(witness.path.clone()), &cancelled);
            let window = read_window(&mut provider, "b", source, first, frames, true);
            assert_eq!(
                bits(&window),
                bits(witness.expected(first, frames)),
                "{} à la trame {first}",
                source.id
            );
        }
    }
}

#[test]
fn direct_sequential_reads_reuse_one_process_and_jumps_replace_it() {
    let ffmpeg = ffmpeg();
    let scratch = Scratch::new();
    let cancelled = AtomicBool::new(false);
    let witness = Witness::make(&scratch, &ffmpeg, "a.flac", STEREO_48K, &["-c:a", "flac"]);
    let source = &witness.source;
    take_child_events();
    let mut provider = DirectProvider::new(&ffmpeg, |_| Some(witness.path.clone()), &cancelled);
    let mut first = 30_000;
    for _ in 0..8 {
        let window = read_window(&mut provider, "b", source, first, 8_000, false);
        assert_eq!(bits(&window), bits(witness.expected(first, 8_000)));
        first += 8_000;
    }
    assert_eq!(
        take_child_events().len(),
        1,
        "un seul processus en séquence"
    );
    // Saut en arrière : un nouveau processus, l'ancien est tué.
    let window = read_window(&mut provider, "b", source, 500, 8_000, false);
    assert_eq!(bits(&window), bits(witness.expected(500, 8_000)));
    assert_eq!(provider.open_streams(), 1);
    // Lire au-delà de la longueur utile est refusé.
    let mut samples = vec![0.0; 2 * 10];
    let error = provider
        .read_frames("b", source, source.length - 5, &mut samples, false)
        .unwrap_err();
    assert!(matches!(error, ProviderError::OutOfRange { .. }));
}

#[test]
fn direct_window_is_bounded_and_the_next_one_restarts() {
    let ffmpeg = ffmpeg();
    let scratch = Scratch::new();
    let cancelled = AtomicBool::new(false);
    // 70 s : plus que la fenêtre maximale d'un processus (30 s).
    let witness = Witness::make(
        &scratch,
        &ffmpeg,
        "long.wav",
        "aevalsrc=0.4*sin(2*PI*(100*t+3*t*t)):s=44100:d=70",
        &[],
    );
    let source = &witness.source;
    take_child_events();
    let mut provider = DirectProvider::new(&ffmpeg, |_| Some(witness.path.clone()), &cancelled);
    let mut first = 0;
    while first + 88_200 <= source.length {
        let window = read_window(&mut provider, "b", source, first, 88_200, false);
        assert_eq!(
            bits(&window),
            bits(witness.expected(first, 88_200)),
            "à {first}"
        );
        first += 88_200;
    }
    let started = take_child_events();
    assert!(started.len() >= 3, "{started:?}");
    // Les processus de fenêtres épuisées ont été attendus ; seul reste ouvert
    // celui du flux en cours (aucun ici : la dernière fenêtre atteint la fin).
    assert_eq!(
        started.iter().filter(|(_, waited)| !waited).count(),
        provider.open_streams()
    );
    assert!(provider.open_streams() <= 1);
}

fn test_cache(
    dir: &Path,
    ffmpeg: &Path,
    config: CacheConfig,
    free: Option<FreeSpace>,
) -> WorkCache {
    let free = free.unwrap_or_else(|| Arc::new(|_| Ok(u64::MAX / 2)));
    WorkCache::open(dir.to_owned(), ffmpeg, config, free).unwrap()
}

fn dir_files(dir: &Path) -> Vec<(String, u64)> {
    let mut files: Vec<_> = fs::read_dir(dir)
        .unwrap()
        .flatten()
        .map(|entry| {
            (
                entry.file_name().to_string_lossy().into_owned(),
                // `fs::metadata` rouvre le fichier : la taille d'un fichier en cours
                // d'écriture est exacte, pas celle de l'énumération (Windows).
                fs::metadata(entry.path()).unwrap().len(),
            )
        })
        .collect();
    files.sort();
    files
}

fn dir_bytes(dir: &Path) -> u64 {
    dir_files(dir).iter().map(|(_, size)| size).sum()
}

#[test]
fn abandoned_direct_decoding_leaves_no_orphan_process() {
    let ffmpeg = ffmpeg();
    let scratch = Scratch::new();
    let cancelled = AtomicBool::new(false);
    let witness = Witness::make(&scratch, &ffmpeg, "a.flac", STEREO_48K, &["-c:a", "flac"]);
    take_child_events();
    {
        let mut provider = DirectProvider::new(&ffmpeg, |_| Some(witness.path.clone()), &cancelled);
        read_window(&mut provider, "b", &witness.source, 10_000, 4_096, false);
        read_window(&mut provider, "c", &witness.source, 50_000, 4_096, false);
        assert_eq!(provider.open_streams(), 2);
    }
    let events = take_child_events();
    assert_eq!(events.len(), 2);
    assert!(events.iter().all(|(_, waited)| *waited), "{events:?}");
}

#[test]
fn copy_equals_the_full_decode_and_direct_equals_copy() {
    let ffmpeg = ffmpeg();
    let scratch = Scratch::new();
    let cancelled = AtomicBool::new(false);
    let cache = test_cache(
        &scratch.file("cache"),
        &ffmpeg,
        CacheConfig::default(),
        None,
    );
    for witness in witnesses(&scratch, &ffmpeg) {
        let source = &witness.source;
        // Pendant la production : le composé sert depuis la copie ou le direct.
        let mut provider =
            WorkProvider::new(&cache, &ffmpeg, |_| Some(witness.path.clone()), &cancelled);
        let tail = source.length - 3_000;
        let window = read_window(&mut provider, "b", source, tail, 3_000, true);
        assert_eq!(
            bits(&window),
            bits(witness.expected(tail, 3_000)),
            "{}",
            source.id
        );
        assert!(cache.wait_idle(Duration::from_secs(60)));
        // Copie publiée : mêmes échantillons, du début à la fin.
        let mut copy = cache
            .acquire(source, &witness.path)
            .expect("copie complète");
        let mut all = vec![0.0; witness.pcm.len()];
        copy.read(0, &mut all).unwrap();
        assert_eq!(bits(&all), bits(&witness.pcm), "{} : copie", source.id);
        let mut direct = DirectProvider::new(&ffmpeg, |_| Some(witness.path.clone()), &cancelled);
        let middle = read_window(&mut direct, "b", source, 60_001, 5_000, true);
        assert_eq!(bits(&middle), bits(witness.expected(60_001, 5_000)));
    }
    let files = dir_files(&scratch.file("cache"));
    assert!(
        files.iter().all(|(name, _)| name.ends_with(".wav")),
        "{files:?}"
    );
}

#[test]
fn a_wav_copy_is_readable_by_ffmpeg() {
    let ffmpeg = ffmpeg();
    let scratch = Scratch::new();
    let witness = Witness::make(&scratch, &ffmpeg, "a.flac", STEREO_48K, &["-c:a", "flac"]);
    let dir = scratch.file("cache");
    let cache = test_cache(&dir, &ffmpeg, CacheConfig::default(), None);
    // Lecteur gardé jusqu'à la fin : le relâcher plus tôt annulerait la copie.
    let reader = cache.acquire(&witness.source, &witness.path).unwrap();
    assert!(cache.wait_idle(Duration::from_secs(60)));
    drop(reader);
    let file = dir_files(&dir).remove(0).0;
    let decoded = run(
        &ffmpeg,
        &[
            "-i",
            dir.join(file).to_str().unwrap(),
            "-f",
            "f32le",
            "pipe:1",
        ],
    );
    assert_eq!(decoded.len(), witness.pcm.len() * PCM_BYTES);
}

#[test]
fn the_cache_key_depends_on_content_binary_and_profile_inputs() {
    let ffmpeg = ffmpeg();
    let scratch = Scratch::new();
    let witness = Witness::make(&scratch, &ffmpeg, "a.flac", STEREO_48K, &["-c:a", "flac"]);
    let base = CacheKey::new(&witness.source, &"a".repeat(64));
    assert_eq!(base, CacheKey::new(&witness.source, &"a".repeat(64)));
    assert_ne!(
        base,
        CacheKey::new(&witness.source, &"b".repeat(64)),
        "binaire ffmpeg"
    );
    let mut other = witness.source.clone();
    other.identity.sha256 = "c".repeat(64);
    assert_ne!(base, CacheKey::new(&other, &"a".repeat(64)), "contenu");
    let mut other = witness.source.clone();
    other.stream = 1;
    assert_ne!(base, CacheKey::new(&other, &"a".repeat(64)), "flux");
    // Le chemin ne compte pas : un original déplacé garde sa copie.
    let mut other = witness.source.clone();
    other.path = "ailleurs.flac".into();
    assert_eq!(base, CacheKey::new(&other, &"a".repeat(64)));
}

#[test]
fn orphan_partials_are_removed_at_open_and_never_reused_as_complete() {
    let ffmpeg = ffmpeg();
    let scratch = Scratch::new();
    let witness = Witness::make(&scratch, &ffmpeg, "a.flac", STEREO_48K, &["-c:a", "flac"]);
    let dir = scratch.file("cache");
    let probe = test_cache(&dir, &ffmpeg, CacheConfig::default(), None);
    let key = probe.key_for(&witness.source);
    drop(probe);
    // Un partiel au nom du fichier final et au suffixe partiel.
    let final_name = format!("{}.wav", key.0);
    fs::write(dir.join(format!("{final_name}.partial")), vec![0; 4096]).unwrap();
    fs::write(dir.join("zzzz.wav.partial"), b"x").unwrap();
    // Un faux « complet » de mauvaise taille.
    fs::write(dir.join(&final_name), vec![0; 5000]).unwrap();
    let cache = test_cache(&dir, &ffmpeg, CacheConfig::default(), None);
    assert!(dir_files(&dir)
        .iter()
        .all(|(name, _)| !name.ends_with(".partial")));
    let mut reader = cache.acquire(&witness.source, &witness.path).unwrap();
    assert!(cache.wait_idle(Duration::from_secs(60)));
    let mut all = vec![0.0; witness.pcm.len()];
    reader.read(0, &mut all).unwrap();
    assert_eq!(bits(&all), bits(&witness.pcm));
    assert_eq!(cache.productions_started(), 1);
}

#[test]
fn a_same_size_corruption_in_a_checked_block_forces_a_rebuild() {
    let ffmpeg = ffmpeg();
    let scratch = Scratch::new();
    let witness = Witness::make(&scratch, &ffmpeg, "a.flac", STEREO_48K, &["-c:a", "flac"]);
    let dir = scratch.file("cache");
    let cache = test_cache(&dir, &ffmpeg, CacheConfig::default(), None);
    // Lecteur gardé jusqu'à la fin : le relâcher plus tôt annulerait la copie.
    let reader = cache.acquire(&witness.source, &witness.path).unwrap();
    assert!(cache.wait_idle(Duration::from_secs(60)));
    drop(reader);
    let (name, size) = dir_files(&dir).remove(0);
    let path = dir.join(name);
    let mut bytes = fs::read(&path).unwrap();
    assert_eq!(bytes.len() as u64, size);
    bytes[200] ^= 0xff; // dans le premier bloc vérifié
    fs::write(&path, bytes).unwrap();
    let mut reader = cache.acquire(&witness.source, &witness.path).unwrap();
    assert!(cache.wait_idle(Duration::from_secs(60)));
    let mut all = vec![0.0; witness.pcm.len()];
    reader.read(0, &mut all).unwrap();
    assert_eq!(bits(&all), bits(&witness.pcm));
    assert_eq!(cache.productions_started(), 2);
}

fn small_config(copies: u64, source: &Source) -> CacheConfig {
    let size = copy::file_size(source.length, v1_channels(source.channels));
    CacheConfig {
        budget: size * copies + size / 2,
        free_margin: 1024,
        max_producers: 2,
        retry_after: Duration::from_secs(300),
    }
}

fn five_second_sources(scratch: &Scratch, ffmpeg: &Path, count: usize) -> Vec<Witness> {
    (0..count)
        .map(|index| {
            Witness::make(
                scratch,
                ffmpeg,
                &format!("s{index}.wav"),
                &format!(
                    "aevalsrc=0.4*sin(2*PI*({}*t+30*t*t))|0.3*sin(2*PI*{}*t):s=44100:d=5",
                    200 + 37 * index,
                    300 + 51 * index
                ),
                &[],
            )
        })
        .collect()
}

fn find_path(witnesses: &[Witness], source: &Source) -> Option<PathBuf> {
    witnesses
        .iter()
        .find(|witness| witness.source.id == source.id)
        .map(|witness| witness.path.clone())
}

#[test]
fn the_budget_counts_partials_and_evicts_the_least_recently_used() {
    let ffmpeg = ffmpeg();
    let scratch = Scratch::new();
    let witnesses = five_second_sources(&scratch, &ffmpeg, 3);
    let dir = scratch.file("cache");
    let config = small_config(2, &witnesses[0].source);
    let budget = config.budget;
    let cache = test_cache(&dir, &ffmpeg, config, None);
    for witness in &witnesses {
        let reader = cache.acquire(&witness.source, &witness.path);
        assert!(reader.is_some());
        assert!(cache.stats().bytes <= budget, "{:?}", cache.stats());
        assert!(cache.wait_idle(Duration::from_secs(60)));
        drop(reader);
        assert!(dir_bytes(&dir) <= budget);
    }
    // La première, la moins récente, a été évincée ; les deux dernières restent.
    assert_eq!(cache.stats().entries, 2);
    let names: Vec<_> = dir_files(&dir).into_iter().map(|(name, _)| name).collect();
    for (index, witness) in witnesses.iter().enumerate() {
        let present = names.contains(&format!("{}.wav", cache.key_for(&witness.source).0));
        assert_eq!(present, index != 0, "source {index}");
    }
}

#[test]
fn protected_sources_are_never_evicted_and_a_refusal_is_not_retried_in_a_loop() {
    let ffmpeg = ffmpeg();
    let scratch = Scratch::new();
    let witnesses = five_second_sources(&scratch, &ffmpeg, 3);
    let dir = scratch.file("cache");
    let cache = test_cache(&dir, &ffmpeg, small_config(1, &witnesses[0].source), None);
    let all: Vec<&Source> = witnesses.iter().map(|w| &w.source).collect();
    cache.set_protected(&all);
    let reader = cache.acquire(&witnesses[0].source, &witnesses[0].path);
    assert!(reader.is_some());
    assert!(cache.wait_idle(Duration::from_secs(60)));
    drop(reader);
    let before = dir_files(&dir);
    // Le budget ne tient qu'une copie et elle est protégée : repli direct, sans relance.
    for _ in 0..20 {
        for witness in &witnesses[1..] {
            assert!(cache.acquire(&witness.source, &witness.path).is_none());
        }
    }
    assert_eq!(cache.productions_started(), 1);
    assert_eq!(dir_files(&dir), before);
    assert_eq!(cache.stats().entries, 1);
    // Le composé sert les autres sources en direct, mêmes échantillons.
    let cancelled = AtomicBool::new(false);
    let mut provider = WorkProvider::new(
        &cache,
        &ffmpeg,
        |source| find_path(&witnesses, source),
        &cancelled,
    );
    for witness in &witnesses {
        let id = &witness.source.id;
        let window = read_window(&mut provider, id, &witness.source, 100_000, 4_096, false);
        assert_eq!(bits(&window), bits(witness.expected(100_000, 4_096)));
    }
    assert_eq!(cache.productions_started(), 1);
}

#[test]
fn at_most_two_producers_run_at_once() {
    let ffmpeg = ffmpeg();
    let scratch = Scratch::new();
    let witnesses = five_second_sources(&scratch, &ffmpeg, 5);
    let cache = test_cache(
        &scratch.file("cache"),
        &ffmpeg,
        CacheConfig::default(),
        None,
    );
    let mut readers = Vec::new();
    for witness in &witnesses {
        readers.push(cache.acquire(&witness.source, &witness.path));
        assert!(cache.stats().running <= 2, "{:?}", cache.stats());
    }
    assert!(cache.wait_idle(Duration::from_secs(60)));
    drop(readers);
}

#[test]
fn an_unreadable_free_space_or_a_too_big_copy_falls_back_to_direct() {
    let ffmpeg = ffmpeg();
    let scratch = Scratch::new();
    let witnesses = five_second_sources(&scratch, &ffmpeg, 1);
    let dir = scratch.file("cache");
    let failing: FreeSpace = Arc::new(|_| Err(std::io::Error::other("volume absent")));
    let cache = test_cache(&dir, &ffmpeg, CacheConfig::default(), Some(failing));
    assert!(cache
        .acquire(&witnesses[0].source, &witnesses[0].path)
        .is_none());
    let tiny = CacheConfig {
        budget: 1024,
        ..CacheConfig::default()
    };
    let cache = test_cache(&dir, &ffmpeg, tiny, None);
    assert!(cache
        .acquire(&witnesses[0].source, &witnesses[0].path)
        .is_none());
    assert_eq!(cache.productions_started(), 0);
    assert!(dir_files(&dir).is_empty());
}

#[test]
fn nearly_full_disk_with_four_sources_falls_back_without_visible_errors() {
    let ffmpeg = ffmpeg();
    let scratch = Scratch::new();
    let witnesses = five_second_sources(&scratch, &ffmpeg, 4);
    let size = copy::file_size(witnesses[0].source.length, 2);
    let dir = scratch.file("cache");
    // Volume simulé : de la place pour deux copies et la marge, pas pour quatre.
    let margin = 100_000;
    let capacity = 2 * size + margin + size / 4;
    let free: FreeSpace = {
        let dir = dir.clone();
        Arc::new(move |_| Ok(capacity.saturating_sub(dir_bytes(&dir))))
    };
    let config = CacheConfig {
        budget: 3 * 1024 * 1024 * 1024,
        free_margin: margin,
        max_producers: 2,
        retry_after: Duration::from_secs(300),
    };
    let cache = test_cache(&dir, &ffmpeg, config, Some(free));
    let all: Vec<&Source> = witnesses.iter().map(|w| &w.source).collect();
    cache.set_protected(&all);
    let cancelled = AtomicBool::new(false);
    // Trois passes de lecture sur les quatre sources, la deuxième terminée par
    // la publication des copies : jamais d'erreur, toujours les mêmes échantillons.
    for pass in 0..3 {
        let mut provider = WorkProvider::new(
            &cache,
            &ffmpeg,
            |source| find_path(&witnesses, source),
            &cancelled,
        );
        for (index, witness) in witnesses.iter().enumerate() {
            for first in [0, 90_000, 150_000] {
                let id = format!("{pass}-{index}-{first}");
                let window = read_window(&mut provider, &id, &witness.source, first, 4_096, true);
                assert_eq!(bits(&window), bits(witness.expected(first, 4_096)), "{id}");
            }
            assert!(
                dir_bytes(&dir) + margin <= capacity,
                "disque simulé dépassé : {} + {margin} > {capacity} ({size}) {:?} {:?}",
                dir_bytes(&dir),
                dir_files(&dir),
                cache.stats()
            );
        }
        if pass == 1 {
            assert!(cache.wait_idle(Duration::from_secs(60)));
        }
    }
    assert!(cache.wait_idle(Duration::from_secs(60)));
    // Deux copies au plus ; les deux autres sources sont restées en direct.
    let stats = cache.stats();
    assert_eq!(stats.entries, 2, "{stats:?}");
    assert_eq!(cache.productions_started(), 2);
    assert!(dir_bytes(&dir) + margin <= capacity);
    assert!(dir_bytes(&dir) <= 3 * 1024 * 1024 * 1024);
    assert!(dir_files(&dir)
        .iter()
        .all(|(name, _)| name.ends_with(".wav")));
    drop(cache);
    assert!(dir_files(&dir)
        .iter()
        .all(|(name, _)| !name.ends_with(".partial")));
}

#[test]
fn dropping_the_cache_cancels_productions_and_leaves_no_partial() {
    let ffmpeg = ffmpeg();
    let scratch = Scratch::new();
    let witness = Witness::make(
        &scratch,
        &ffmpeg,
        "long.wav",
        "aevalsrc=0.4*sin(2*PI*(100*t+3*t*t)):s=44100:d=240",
        &[],
    );
    let dir = scratch.file("cache");
    let cache = test_cache(&dir, &ffmpeg, CacheConfig::default(), None);
    let _reader = cache.acquire(&witness.source, &witness.path).unwrap();
    drop(cache);
    assert!(dir_files(&dir).is_empty(), "{:?}", dir_files(&dir));
}

#[test]
fn a_reader_waits_a_bounded_time_and_otherwise_reports_not_ready() {
    let scratch = Scratch::new();
    let path = scratch.file("copy.partial");
    fs::write(&path, vec![0u8; 44 + 4 * 1000]).unwrap();
    let mut samples = vec![0.0; 100];
    // Rien d'écrit et fenêtre proche : attente bornée puis NotReady.
    let production = Production::new();
    let mut reader = CopyReader::in_progress(&path, 1_000, 1, production).unwrap();
    let start = Instant::now();
    assert!(matches!(
        reader.read(0, &mut samples),
        Err(ProviderError::NotReady)
    ));
    let waited = start.elapsed();
    assert!(
        waited >= WAIT_MAX / 2 && waited < WAIT_MAX * 4,
        "{waited:?}"
    );
    // Production échouée : plus d'attente.
    let production = Production::new();
    let mut reader = CopyReader::in_progress(&path, 1_000, 1, production.clone()).unwrap();
    production.finish(false);
    let start = Instant::now();
    assert!(matches!(
        reader.read(0, &mut samples),
        Err(ProviderError::NotReady)
    ));
    assert!(start.elapsed() < WAIT_MAX / 2);
    // Fenêtre lointaine : repli immédiat, sans attente.
    let mut reader = CopyReader::in_progress(&path, 100 * 44_100, 1, Production::new()).unwrap();
    let start = Instant::now();
    assert!(matches!(
        reader.read(50 * 44_100, &mut samples),
        Err(ProviderError::NotReady)
    ));
    assert!(start.elapsed() < WAIT_MAX / 2);
}

#[test]
fn a_changed_source_is_refused_by_the_composed_provider() {
    let ffmpeg = ffmpeg();
    let scratch = Scratch::new();
    let witness = Witness::make(&scratch, &ffmpeg, "a.wav", MONO_44K, &[]);
    let other = scratch.file("autre.wav");
    generate(
        &ffmpeg,
        "aevalsrc=0.2*sin(2*PI*900*t):s=44100:d=2",
        &[],
        &other,
    );
    let cache = test_cache(
        &scratch.file("cache"),
        &ffmpeg,
        CacheConfig::default(),
        None,
    );
    let cancelled = AtomicBool::new(false);
    let mut provider = WorkProvider::new(&cache, &ffmpeg, |_| Some(other.clone()), &cancelled);
    let mut samples = vec![0.0; 100];
    let error = provider
        .read_frames("b", &witness.source, 0, &mut samples, false)
        .unwrap_err();
    assert!(
        matches!(error, ProviderError::SourceChanged(_)),
        "{error:?}"
    );
    assert_eq!(cache.productions_started(), 0);
}

/// Ouverture dans l'atelier, en-tête d'écoute et lecture au milieu du son, pour chaque
/// format commun : les échantillons sont ceux du décodage intégral.
#[test]
fn every_common_format_opens_and_reads_like_the_full_decode() {
    use super::super::listen::ListenSource;
    use crate::support::media_formats::{tests as formats, AUDIO_EXTENSIONS};
    let ffmpeg = ffmpeg();
    let scratch = Scratch::new();
    let cancelled = AtomicBool::new(false);
    let mut verified = 0;
    for ext in AUDIO_EXTENSIONS {
        let dir = scratch.file(ext);
        fs::create_dir_all(&dir).unwrap();
        let Some(path) = formats::make_real_audio(&dir, ext, 2.0) else {
            continue;
        };
        let source = inspect(&ffmpeg, ext, &path);
        let seconds = source.length as f64 / 44_100.0;
        assert!((1.9..2.2).contains(&seconds), "{ext} : {seconds}");
        let pcm = reference(&ffmpeg, &source, &path);
        assert!(pcm.iter().any(|sample| *sample > 0.05), "{ext} muet");
        let listen = ListenSource::probe(&path, &ffmpeg, &cancelled)
            .unwrap_or_else(|error| panic!("{ext} : {error:?}"));
        assert_eq!(listen.source.native_rate, source.native_rate, "{ext}");
        assert_eq!(listen.source.channels, source.channels, "{ext}");
        let mut provider = DirectProvider::new(&ffmpeg, |_| Some(path.clone()), &cancelled);
        let channels = v1_channels(source.channels);
        let window = read_window(&mut provider, "b", &source, 60_000, 4_096, true);
        assert_eq!(
            bits(&window),
            bits(&pcm[60_000 * channels..64_096 * channels]),
            "{ext}"
        );
        verified += 1;
    }
    assert!(verified >= formats::PRODUCED_FORMATS_MIN, "{verified}");
}

/// Dans une vidéo dont le son commence après l'image, une lecture au milieu tombe sur
/// les mêmes échantillons que le décodage intégral.
#[test]
fn a_video_whose_sound_starts_late_is_read_at_the_right_place() {
    let ffmpeg = ffmpeg();
    let scratch = Scratch::new();
    let path = scratch.file("retard.mov");
    let args = [
        "-itsoffset",
        "0.3",
        "-f",
        "lavfi",
        "-i",
        MONO_44K,
        "-map",
        "0:v",
        "-map",
        "1:a",
        "-c:v",
        "mpeg4",
        "-c:a",
        "pcm_s16le",
    ];
    generate(
        &ffmpeg,
        "testsrc=size=176x144:rate=10:duration=4",
        &args,
        &path,
    );
    let source = inspect(&ffmpeg, "s", &path);
    let cancelled = AtomicBool::new(false);
    let mut provider = DirectProvider::new(&ffmpeg, |_| Some(path.clone()), &cancelled);
    let window = read_window(&mut provider, "b", &source, 88_200, 4_096, true);
    assert_eq!(
        bits(&window),
        bits(&reference(&ffmpeg, &source, &path)[88_200..92_296])
    );
}

/// La même vidéo, plus longue que la fenêtre de 30 s : la lecture ne s'arrête pas au bord.
#[test]
fn a_long_video_whose_sound_starts_late_is_read_past_the_window() {
    let ffmpeg = ffmpeg();
    let scratch = Scratch::new();
    let path = scratch.file("long.mov");
    let args = [
        "-itsoffset",
        "0.3",
        "-f",
        "lavfi",
        "-i",
        "sine=frequency=440:sample_rate=44100:duration=36",
        "-map",
        "0:v",
        "-map",
        "1:a",
        "-c:v",
        "mpeg4",
        "-c:a",
        "pcm_s16le",
    ];
    generate(
        &ffmpeg,
        "testsrc=size=64x48:rate=2:duration=36",
        &args,
        &path,
    );
    let source = inspect(&ffmpeg, "s", &path);
    let cancelled = AtomicBool::new(false);
    let mut provider = DirectProvider::new(&ffmpeg, |_| Some(path.clone()), &cancelled);
    let frames = 32 * 44_100;
    let window = read_window(&mut provider, "b", &source, 0, frames, true);
    assert_eq!(
        bits(&window),
        bits(&reference(&ffmpeg, &source, &path)[..frames as usize])
    );
}

#[test]
fn a_video_without_sound_is_refused_when_opened() {
    let ffmpeg = ffmpeg();
    let scratch = Scratch::new();
    let dir = scratch.file("muet");
    fs::create_dir_all(&dir).unwrap();
    let path = crate::support::media_formats::tests::make_silent_video(&dir);
    let cancelled = AtomicBool::new(false);
    let opened = Source::inspect("s".into(), &path, 0, &ffmpeg, &cancelled);
    assert_eq!(
        opened.unwrap_err().user_message().code,
        "AUDIO_WORKSHOP_CHECK_FAILED"
    );
    assert!(super::super::listen::ListenSource::probe(&path, &ffmpeg, &cancelled).is_err());
}

#[test]
fn a_path_with_spaces_quotes_and_accents_is_passed_as_one_argument() {
    let ffmpeg = ffmpeg();
    let scratch = Scratch::new();
    let path = scratch.file("l'été à Noël (1).wav");
    generate(&ffmpeg, MONO_44K, &[], &path);
    let source = inspect(&ffmpeg, "s", &path);
    let cancelled = AtomicBool::new(false);
    let mut provider = DirectProvider::new(&ffmpeg, |_| Some(path.clone()), &cancelled);
    let window = read_window(&mut provider, "b", &source, 20_000, 1_000, true);
    assert_eq!(
        bits(&window),
        bits(&reference(&ffmpeg, &source, &path)[20_000..21_000])
    );
}

#[test]
fn a_source_modified_in_the_middle_never_publishes_a_poisoned_copy() {
    let ffmpeg = ffmpeg();
    let scratch = Scratch::new();
    let witness = Witness::make(&scratch, &ffmpeg, "a.wav", MONO_44K, &[]);
    let dir = scratch.file("cache");
    let cache = test_cache(&dir, &ffmpeg, CacheConfig::default(), None);
    // Même taille, mêmes bords, contenu du milieu différent.
    let mut bytes = fs::read(&witness.path).unwrap();
    let middle = bytes.len() / 2;
    bytes[middle..middle + 64].fill(0x55);
    fs::write(&witness.path, bytes).unwrap();
    let reader = cache.acquire(&witness.source, &witness.path);
    assert!(cache.wait_idle(Duration::from_secs(60)));
    drop(reader);
    assert_eq!(cache.stats().entries, 0);
    assert!(dir_files(&dir).is_empty(), "{:?}", dir_files(&dir));
    assert!(cache.acquire(&witness.source, &witness.path).is_none());
}

#[test]
fn a_refused_production_does_not_evict_copies_it_cannot_replace() {
    let ffmpeg = ffmpeg();
    let scratch = Scratch::new();
    let small = five_second_sources(&scratch, &ffmpeg, 2);
    let big = Witness::make(
        &scratch,
        &ffmpeg,
        "big.wav",
        "aevalsrc=0.4*sin(2*PI*(100*t+3*t*t))|0.3*sin(2*PI*330*t):s=44100:d=30",
        &[],
    );
    let size = copy::file_size(small[0].source.length, 2);
    let dir = scratch.file("cache");
    // Le volume libre ne change pas : 1 copie de plus, jamais assez pour `big`
    // (même en y ajoutant les deux copies évincées).
    let free: FreeSpace = Arc::new(move |_| Ok(size + 2_048));
    let config = CacheConfig {
        free_margin: 1_024,
        ..CacheConfig::default()
    };
    let cache = test_cache(&dir, &ffmpeg, config, Some(free));
    // Les petites sources tiennent : elles sont produites.
    for witness in &small {
        let reader = cache.acquire(&witness.source, &witness.path);
        assert!(reader.is_some());
        assert!(cache.wait_idle(Duration::from_secs(60)));
        drop(reader);
    }
    assert_eq!(cache.stats().entries, 2);
    let before = dir_files(&dir);
    assert!(cache.acquire(&big.source, &big.path).is_none());
    assert_eq!(dir_files(&dir), before);
    assert_eq!(cache.stats().entries, 2);
    for witness in &small {
        let mut reader = cache.acquire(&witness.source, &witness.path).unwrap();
        let mut all = vec![0.0; witness.pcm.len()];
        reader.read(0, &mut all).unwrap();
        assert_eq!(bits(&all), bits(&witness.pcm));
    }
    assert_eq!(cache.productions_started(), 2);
}

#[test]
fn direct_equals_the_full_decode_far_into_every_accepted_format() {
    let ffmpeg = ffmpeg();
    let scratch = Scratch::new();
    let cancelled = AtomicBool::new(false);
    let signal = "aevalsrc=0.4*sin(2*PI*(220*t+0.3*t*t))+0.1*sin(2*PI*3100*t):s=44100:d=310";
    let formats: [(&str, &[&str]); 5] = [
        ("vbr.mp3", &["-c:a", "libmp3lame", "-q:a", "4"]),
        (
            "noxing.mp3",
            &["-c:a", "libmp3lame", "-b:a", "96k", "-write_xing", "0"],
        ),
        ("aac.m4a", &["-c:a", "aac", "-b:a", "96k"]),
        ("opus.webm", &["-c:a", "libopus", "-b:a", "64k"]),
        ("vorbis.ogg", &["-c:a", "libvorbis", "-q:a", "3"]),
    ];
    let mut failures = Vec::new();
    for (name, args) in formats {
        let path = scratch.file(name);
        generate(&ffmpeg, signal, args, &path);
        let source = inspect(&ffmpeg, name, &path);
        let pcm = reference(&ffmpeg, &source, &path);
        let channels = v1_channels(source.channels);
        for first in [
            0,
            100_000,
            150 * 44_100 + 7,
            240 * 44_100 + 123,
            source.length - 4_096,
        ] {
            let mut provider = DirectProvider::new(&ffmpeg, |_| Some(path.clone()), &cancelled);
            let window = read_window(&mut provider, "b", &source, first, 4_096, true);
            let start = first as usize * channels;
            if bits(&window) != bits(&pcm[start..start + 4_096 * channels]) {
                failures.push(format!("{name} @ {first}"));
            }
        }
    }
    assert!(failures.is_empty(), "{failures:?}");
}

// ---------------------------------------------------------------------------
// Écoute : lecture non bornée, fin réelle du flux
// ---------------------------------------------------------------------------

fn unbounded(source: &Source) -> Source {
    let mut source = source.clone();
    source.length = crate::services::audio_workshop::listen::UNBOUNDED_FRAMES;
    source
}

#[test]
fn a_long_listen_reads_with_one_decoder_and_no_window() {
    let ffmpeg = ffmpeg();
    let scratch = Scratch::new();
    let cancelled = AtomicBool::new(false);
    let path = scratch.file("long.m4a");
    generate(
        &ffmpeg,
        "aevalsrc=0.4*sin(2*PI*(220*t+0.3*t*t)):s=44100:d=70",
        &["-c:a", "aac", "-b:a", "64k"],
        &path,
    );
    let source = unbounded(&inspect(&ffmpeg, "long", &path));
    let mut provider = DirectProvider::new(&ffmpeg, |_| Some(path.clone()), &cancelled);
    take_child_events();
    let mut first = 0_u64;
    let mut chunk = vec![0.0; 2_205 * 2];
    loop {
        let got = provider
            .read_available("listen", &source, first, &mut chunk)
            .unwrap()
            .frames;
        first += got;
        if got < 2_205 {
            break;
        }
    }
    assert!(first >= 70 * 44_100, "{first}");
    // Un décodeur AAC redémarré toutes les 30 s repartirait de l'origine à chaque fois.
    assert_eq!(take_child_events().len(), 1);
}

#[test]
fn a_listen_jump_beyond_the_real_end_is_a_normal_end_not_an_error() {
    let ffmpeg = ffmpeg();
    let scratch = Scratch::new();
    let cancelled = AtomicBool::new(false);
    let formats: [(&str, &[&str], bool); 2] = [
        ("end.mp3", &["-c:a", "libmp3lame", "-b:a", "128k"], false),
        ("end.m4a", &["-c:a", "aac", "-b:a", "96k"], true),
    ];
    for (name, args, from_origin) in formats {
        let path = scratch.file(name);
        generate(&ffmpeg, STEREO_44K, args, &path);
        let measured = inspect(&ffmpeg, name, &path);
        let source = unbounded(&measured);
        let mut chunk = vec![0.0; 2_205 * 2];

        // Cible bien au-delà de la fin (en-tête surestimé) : aucune erreur, fin du flux.
        let mut provider = DirectProvider::new(&ffmpeg, |_| Some(path.clone()), &cancelled);
        let outcome = provider
            .read_available("listen", &source, 6 * 44_100, &mut chunk)
            .unwrap_or_else(|error| panic!("{name} : {error:?}"));
        assert_eq!(outcome.frames, 0, "{name}");
        let end = outcome
            .end
            .unwrap_or_else(|| panic!("{name} : fin attendue"));
        if from_origin {
            // Décodé depuis l'origine : la position atteinte est la fin réelle du son.
            assert!(end.exact, "{name}");
            assert!(
                (measured.length..=measured.length + 300).contains(&end.position),
                "{name} : {} contre {}",
                end.position,
                measured.length
            );
        } else {
            // Recherche qui n'a rien produit : la fin réelle n'est pas connue, seulement bornée.
            assert!(!end.exact, "{name} {end:?} {:?}", measured.decode.decoder);
            assert!(end.position <= 6 * 44_100, "{name}");
        }

        // Cible juste avant la fin : trames partielles, puis fin exacte.
        let near = measured.length - 1_000;
        let mut provider = DirectProvider::new(&ffmpeg, |_| Some(path.clone()), &cancelled);
        let outcome = provider
            .read_available("listen", &source, near, &mut chunk)
            .unwrap();
        assert!(outcome.frames >= 1_000 && outcome.frames < 2_205, "{name}");
        let end = outcome.end.unwrap();
        assert!(end.exact, "{name}");
        assert_eq!(end.position, near + outcome.frames, "{name}");
    }
}

/// Source longue et légère : 90 min de silence FLAC, copie de plusieurs secondes d'écriture.
fn long_silent_source(scratch: &Scratch, ffmpeg: &Path) -> (Source, PathBuf) {
    let path = scratch.file("long.flac");
    generate(
        ffmpeg,
        "anullsrc=r=44100:cl=mono:d=5400",
        &["-c:a", "flac"],
        &path,
    );
    (inspect(ffmpeg, "long", &path), path)
}

#[test]
fn releasing_the_last_reader_cancels_the_copy_and_frees_the_source() {
    let ffmpeg = ffmpeg();
    let scratch = Scratch::new();
    let (source, path) = long_silent_source(&scratch, &ffmpeg);
    let dir = scratch.file("cache");
    let cache = test_cache(&dir, &ffmpeg, CacheConfig::default(), None);
    let reader = cache.acquire(&source, &path).expect("copie lancée");
    assert_eq!(cache.stats().running, 1);
    drop(reader);
    // Le processus ffmpeg est arrêté et attendu, le partiel retiré, rien n'est mis en refus.
    assert!(cache.wait_idle(Duration::from_secs(1)), "copie non annulée");
    assert!(dir_files(&dir).is_empty(), "{:?}", dir_files(&dir));
    assert_eq!(cache.stats().entries, 0);
    // Contrainte native : sous Windows ffmpeg ouvre la source sans partage de suppression ; le
    // renommage ne réussit qu'une fois le processus parti. Le test est commun aux trois OS.
    let moved = scratch.file("moved.flac");
    fs::rename(&path, &moved).expect("source renommable après le relâchement");
    fs::rename(&moved, &path).unwrap();
    // Non refusée : une réouverture relance la copie.
    let again = cache.acquire(&source, &path);
    assert!(again.is_some());
    assert_eq!(cache.productions_started(), 2);
}

#[test]
fn reopening_right_after_the_release_waits_for_the_cancellation_then_restarts() {
    let ffmpeg = ffmpeg();
    let scratch = Scratch::new();
    let (source, path) = long_silent_source(&scratch, &ffmpeg);
    let dir = scratch.file("cache");
    let cache = test_cache(&dir, &ffmpeg, CacheConfig::default(), None);
    let reader = cache.acquire(&source, &path).expect("copie lancée");
    drop(reader);
    // Aucune attente entre le relâchement et la réouverture : la production annulée est encore
    // en cours de sortie, la réouverture ne doit pas tomber en décodage direct pour 300 s.
    let again = cache.acquire(&source, &path);
    assert!(again.is_some(), "réouverture immédiate sans copie");
    assert_eq!(cache.productions_started(), 2);
}

#[test]
fn a_second_reader_keeps_the_copy_alive_until_it_is_released_too() {
    let ffmpeg = ffmpeg();
    let scratch = Scratch::new();
    let (source, path) = long_silent_source(&scratch, &ffmpeg);
    let dir = scratch.file("cache");
    let cache = test_cache(&dir, &ffmpeg, CacheConfig::default(), None);
    let first = cache.acquire(&source, &path).expect("copie lancée");
    let second = cache.acquire(&source, &path).expect("lecteur rattaché");
    drop(first);
    assert!(!cache.wait_idle(Duration::from_millis(400)));
    assert_eq!(cache.stats().running, 1);
    drop(second);
    assert!(cache.wait_idle(Duration::from_secs(1)));
    assert!(dir_files(&dir).is_empty());
}

#[test]
fn unload_does_not_wait_for_a_work_copy_with_another_reader() {
    use crate::services::audio_output::{witness::WitnessBackend, AudioOutput};

    let ffmpeg = ffmpeg();
    let scratch = Scratch::new();
    let (source, path) = long_silent_source(&scratch, &ffmpeg);
    let cache = test_cache(
        &scratch.file("cache"),
        &ffmpeg,
        CacheConfig::default(),
        None,
    );
    let output = AudioOutput::new(Arc::new(WitnessBackend::new(44_100, 1)));
    output.claim("preview", "test");
    let preview = {
        let (_, kill, _opening) = output.lease_tools("preview").unwrap();
        let _guard = kill.files.install();
        cache.acquire(&source, &path).expect("lecteur aperçu")
    };
    let export = cache.acquire(&source, &path).expect("lecteur export");
    drop(preview);
    assert_eq!(cache.stats().running, 1);
    let started = Instant::now();
    assert!(output.unload_for("preview").is_some());
    assert!(
        started.elapsed() < Duration::from_millis(500),
        "{:?}",
        started.elapsed()
    );
    assert_eq!(cache.stats().running, 1, "l'export poursuit sa copie");
    drop(export);
    assert!(cache.wait_idle(Duration::from_secs(1)));
}

#[test]
fn a_reader_cannot_attach_to_a_production_already_cancelled() {
    let scratch = Scratch::new();
    let path = scratch.file("copy.partial");
    fs::write(&path, vec![0u8; 44 + 4 * 1000]).unwrap();
    let production = Production::new();
    let reader = CopyReader::in_progress(&path, 1_000, 1, production.clone()).unwrap();
    drop(reader);
    assert!(production.is_cancelled());
    assert!(CopyReader::in_progress(&path, 1_000, 1, production).is_err());
    // Une production terminée n'est pas annulée par le départ de son lecteur.
    let done = Production::new();
    let reader = CopyReader::in_progress(&path, 1_000, 1, done.clone()).unwrap();
    done.finish(true);
    drop(reader);
    assert!(!done.is_cancelled());
}

#[test]
fn revocation_detaches_only_its_readers_and_refuses_a_late_attachment() {
    use crate::services::audio_workshop::render::KillSwitch;
    let ffmpeg = ffmpeg();
    let scratch = Scratch::new();
    let (source, path) = long_silent_source(&scratch, &ffmpeg);
    let cache = test_cache(
        &scratch.file("cache"),
        &ffmpeg,
        CacheConfig::default(),
        None,
    );
    let export = cache.acquire(&source, &path).unwrap();
    let preview = KillSwitch::default();
    let retained = {
        let _registry = preview.install();
        cache.acquire(&source, &path).unwrap()
    };
    preview.close();
    // Le lecteur d'aperçu reste détenu, mais ne compte plus ; l'export continue.
    assert_eq!(cache.stats().running, 1);
    {
        let _registry = preview.install();
        assert!(cache.acquire(&source, &path).is_none());
    }
    drop(export);
    assert!(cache.wait_idle(Duration::from_secs(2)));
    drop(retained);
}

#[test]
fn the_last_copy_reader_stops_a_decoder_blocked_on_source_io() {
    use super::super::render::{Process, RenderStage};
    use std::io::Read;
    use std::process::{Command, Stdio};
    let ffmpeg = ffmpeg();
    let scratch = Scratch::new();
    let (source, path) = long_silent_source(&scratch, &ffmpeg);
    let partial = scratch.file("blocked.partial");
    fs::write(&partial, []).unwrap();
    let production = Production::new();
    let reader = CopyReader::in_progress(&partial, source.length, 1, production.clone()).unwrap();
    let (opened, ready) = std::sync::mpsc::channel();
    let (finished, done) = std::sync::mpsc::channel();
    let worker_production = production.clone();
    let worker_path = path.clone();
    let worker = std::thread::spawn(move || {
        let _registry = worker_production.processes.install();
        // Lecture volontairement lente : après le premier PCM, le prochain read
        // attend ffmpeg. L'annulation doit tuer le processus pour le débloquer.
        let mut process = Process::spawn(
            Command::new(ffmpeg)
                .args(["-v", "error", "-nostdin", "-readrate", "0.001", "-i"])
                .arg(worker_path)
                .args(["-f", "f32le", "-"])
                .stdin(Stdio::null())
                .stdout(Stdio::piped()),
            RenderStage::Decode,
        )
        .unwrap();
        let mut stdout = process.take_stdout();
        let mut buffer = [0; 4096];
        assert!(stdout.read(&mut buffer).unwrap() > 0);
        opened.send(()).unwrap();
        let _ = std::io::copy(&mut stdout, &mut std::io::sink());
        drop(stdout);
        drop(process); // kill + wait + jonction stderr avant le signal de fin.
        finished.send(()).unwrap();
    });
    ready.recv_timeout(Duration::from_secs(10)).unwrap();
    drop(reader);
    let released = done.recv_timeout(Duration::from_secs(2)).is_ok();
    // Nettoyer aussi lorsque la régression échoue : aucun enfant orphelin.
    production.processes.close();
    worker.join().unwrap();
    assert!(released, "le dernier lecteur n'a pas débloqué le décodeur");
    // Windows refuse le renommage si ffmpeg conserve le fichier ; POSIX l'autorise.
    #[cfg(windows)]
    fs::rename(&path, scratch.file("moved.wav")).unwrap();
}
