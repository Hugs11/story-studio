use std::cell::RefCell;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::process::{Command, ExitStatus};
use std::sync::atomic::{AtomicBool, Ordering};

use super::super::recipe::{Recipe, Source};
use super::super::source::{fingerprints_for_relink, quick_key, SourceStatus};
use super::super::tests::test_native_length;
use super::ffmpeg::DecoderProvider;
use super::mix::{FrameProvider, CHUNK_FRAMES};
use super::mix_tests::{block, source, track};
use super::{render_verified_recipe as render_recipe, RenderError, RenderReport, RenderStage};
use crate::support::ffmpeg::{apply_no_window, get_ffmpeg_path};

#[derive(Debug, PartialEq, Eq)]
enum ChildEvent {
    Started(RenderStage, u32),
    Waited(RenderStage, u32, Option<bool>),
}

thread_local! {
    static CHILD_EVENTS: RefCell<Vec<ChildEvent>> = const { RefCell::new(Vec::new()) };
}

/// Enfants lancés puis attendus par ce fil depuis la dernière remise à zéro :
/// `(pid lancé, attendu après arrêt)`. Vide ensuite le journal.
pub(in super::super) fn take_child_events() -> Vec<(u32, bool)> {
    let events = CHILD_EVENTS.with_borrow_mut(std::mem::take);
    events
        .iter()
        .filter_map(|event| match event {
            ChildEvent::Started(_, pid) => Some(*pid),
            ChildEvent::Waited(..) => None,
        })
        .map(|pid| {
            let waited = events
                .iter()
                .any(|event| matches!(event, ChildEvent::Waited(_, p, _) if *p == pid));
            (pid, waited)
        })
        .collect()
}

pub(super) fn child_started(stage: RenderStage, pid: u32) {
    CHILD_EVENTS.with_borrow_mut(|events| events.push(ChildEvent::Started(stage, pid)));
}

pub(super) fn child_waited(stage: RenderStage, pid: u32, status: io::Result<ExitStatus>) {
    CHILD_EVENTS.with_borrow_mut(|events| {
        events.push(ChildEvent::Waited(
            stage,
            pid,
            status.ok().map(|s| s.success()),
        ));
    });
}

#[test]
fn a_closed_request_kills_and_reaps_even_a_late_decoder() {
    use super::{KillSwitch, Process};
    use std::process::Stdio;
    let switch = KillSwitch::default();
    switch.close();
    let worker_switch = switch.clone();
    let (send, receive) = std::sync::mpsc::channel();
    let worker = std::thread::spawn(move || {
        let switch = worker_switch;
        let _registry = switch.install();
        take_child_events();
        let mut process = Process::spawn(
            Command::new(ffmpeg())
                .args(["-nostdin", "-i", "pipe:0", "-f", "null", "-"])
                .stdin(Stdio::piped())
                .stdout(Stdio::null()),
            RenderStage::Decode,
        )
        .unwrap();
        // stdin reste ouvert : sans le kill à l'enregistrement tardif, finish attend.
        let failed = process.finish(&AtomicBool::new(false)).is_err();
        drop(process);
        let events = take_child_events();
        send.send((failed, events)).unwrap();
    });
    let outcome = receive.recv_timeout(std::time::Duration::from_secs(2));
    // Nettoyer aussi la régression volontaire, avant de signaler l'échéance manquée.
    switch.kill_all();
    worker.join().unwrap();
    let (failed, events) = outcome.expect("le décodeur tardif doit être tué avant l'échéance");
    assert!(failed);
    assert_eq!(events.len(), 1);
    assert!(events[0].1);
    assert!(switch.wait_reaped(std::time::Instant::now() + std::time::Duration::from_secs(2)));
}

pub(in super::super) struct Scratch(PathBuf);

impl Scratch {
    pub(in super::super) fn new() -> Self {
        let path = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("target")
            .join(format!("workshop-render-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&path).unwrap();
        Self(path)
    }

    pub(in super::super) fn file(&self, name: &str) -> PathBuf {
        self.0.join(name)
    }
}

impl Drop for Scratch {
    fn drop(&mut self) {
        fs::remove_dir_all(&self.0).expect("nettoyage des fichiers de test");
    }
}

pub(in super::super) fn ffmpeg() -> PathBuf {
    get_ffmpeg_path().expect("FFmpeg requis pour les régressions du rendu de l'atelier")
}

pub(in super::super) fn run(ffmpeg: &Path, args: &[&str]) -> Vec<u8> {
    let mut command = Command::new(ffmpeg);
    apply_no_window(&mut command);
    let output = command
        .args(["-v", "error", "-nostdin"])
        .args(args)
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "{args:?}: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    output.stdout
}

pub(in super::super) fn generate(ffmpeg: &Path, signal: &str, args: &[&str], path: &Path) {
    let mut command = vec!["-f", "lavfi", "-i", signal];
    command.extend_from_slice(args);
    command.push(path.to_str().unwrap());
    run(ffmpeg, &command);
}

fn pcm16(ffmpeg: &Path, path: &Path) -> Vec<i16> {
    run(
        ffmpeg,
        &[
            "-i",
            path.to_str().unwrap(),
            "-c:a",
            "pcm_s16le",
            "-f",
            "s16le",
            "pipe:1",
        ],
    )
    .chunks_exact(2)
    .map(|bytes| i16::from_le_bytes(bytes.try_into().unwrap()))
    .collect()
}

fn streaminfo(path: &Path) -> (u64, u64, u64, u64) {
    let flac = fs::read(path).unwrap();
    assert_eq!(&flac[..4], b"fLaC");
    assert_eq!(flac[4] & 0x7f, 0); // STREAMINFO
    let value = u64::from_be_bytes(flac[18..26].try_into().unwrap());
    (
        value >> 44,
        ((value >> 41) & 7) + 1,
        ((value >> 36) & 31) + 1,
        value & ((1 << 36) - 1),
    )
}

#[test]
fn source_contract_keeps_useful_frames_and_checks_a_changed_decoder_before_rendering() {
    let ffmpeg = ffmpeg();
    let scratch = Scratch::new();
    let input = scratch.file("streams.mka");
    let output = scratch.file("valid.flac");
    let cancelled = AtomicBool::new(false);
    run(
        &ffmpeg,
        &[
            "-f",
            "lavfi",
            "-i",
            "anullsrc=r=44100:cl=stereo:d=0.25",
            "-f",
            "lavfi",
            "-i",
            r"aevalsrc=0.8*eq(n\,1920):s=48000:d=0.25",
            "-map",
            "0:a",
            "-map",
            "1:a",
            "-c:a",
            "pcm_f32le",
            input.to_str().unwrap(),
        ],
    );
    let source = Source::inspect("source".into(), &input, 1, &ffmpeg, &cancelled).unwrap();
    assert_eq!(
        (source.stream, source.channels, source.native_rate),
        (1, 1, 48_000)
    );
    assert_eq!((source.native_length, source.length), (12_000, 11_025));
    assert_eq!(source.decode.decoder, "pcm_f32le");
    assert_eq!(
        source.decode.position_markers,
        [Some(1764), None, None, None]
    );
    let mut recipe = Recipe {
        length: source.length,
        tracks: vec![track(
            "track",
            vec![block("a", "source", 0, 0..source.length)],
        )],
        sources: vec![source],
        ..Recipe::empty()
    };
    super::render_recipe(
        &recipe,
        &ffmpeg,
        |_| Some(input.clone()),
        &output,
        &cancelled,
    )
    .unwrap();
    assert_eq!(streaminfo(&output).3, 11_025);
    let validated = fs::read(&output).unwrap();
    recipe.sources[0].decode.ffmpeg.version = "previous-build".into();
    assert_eq!(
        recipe.sources[0]
            .check(&input, &ffmpeg, &cancelled)
            .unwrap(),
        SourceStatus::CompatibleDecoder
    );
    recipe.sources[0].decode.position_markers[0] = Some(1763);
    let next = scratch.file("new.partial");
    let error = super::render_recipe(&recipe, &ffmpeg, |_| Some(input.clone()), &next, &cancelled)
        .unwrap_err();
    assert!(matches!(
        error,
        RenderError::SourceCheck {
            status: SourceStatus::DecodeChanged,
            ..
        }
    ));
    assert_eq!(error.user_message().code, "AUDIO_WORKSHOP_DECODE_CHANGED");
    assert!(!next.exists());
    assert_eq!(fs::read(&output).unwrap(), validated);
    recipe.sources[0].decode.position_markers = [Some(1764), Some(4000), None, None];
    assert_eq!(
        recipe.sources[0]
            .check(&input, &ffmpeg, &cancelled)
            .unwrap(),
        SourceStatus::DecodeChanged,
        "a previously measured peak disappeared from the second quarter"
    );
}

#[test]
fn moved_source_matches_its_full_digest_and_middle_replacement_is_refused() {
    let ffmpeg = ffmpeg();
    let scratch = Scratch::new();
    let input = scratch.file("original.wav");
    let moved = scratch.file("renamed.wav");
    let impostor = scratch.file("impostor.wav");
    let cancelled = AtomicBool::new(false);
    generate(&ffmpeg, "sine=r=44100:d=1", &["-c:a", "pcm_s16le"], &input);
    let source = Source::inspect("source".into(), &input, 0, &ffmpeg, &cancelled).unwrap();
    fs::rename(&input, &moved).unwrap();
    fs::copy(&moved, &impostor).unwrap();
    let mut bytes = fs::read(&impostor).unwrap();
    let middle = bytes.len() / 2;
    bytes[middle] ^= 1;
    fs::write(&impostor, &bytes).unwrap();
    let fingerprints = fingerprints_for_relink(
        [&moved, &impostor]
            .map(|path| path.to_str().unwrap().to_owned())
            .to_vec(),
        &[source.identity.quick_key.size],
    );
    assert_eq!(
        fingerprints[moved.to_str().unwrap()],
        source.identity.sha256
    );
    assert_ne!(
        fingerprints[impostor.to_str().unwrap()],
        source.identity.sha256
    );
    assert_eq!(
        source.check(&moved, &ffmpeg, &cancelled).unwrap(),
        SourceStatus::Ready
    );
    fs::rename(moved, &input).unwrap();
    let modified = fs::metadata(&input).unwrap().modified().unwrap();
    fs::write(&input, &bytes).unwrap();
    fs::OpenOptions::new()
        .write(true)
        .open(&input)
        .unwrap()
        .set_modified(modified)
        .unwrap();
    assert_eq!(quick_key(&input).unwrap(), source.identity.quick_key);

    let recipe = Recipe {
        length: 2000,
        tracks: vec![track("track", vec![block("a", "source", 0, 0..2000)])],
        sources: vec![source],
        ..Recipe::empty()
    };
    let output = scratch.file("new.partial");
    let error = super::render_recipe(
        &recipe,
        &ffmpeg,
        |_| Some(input.clone()),
        &output,
        &cancelled,
    )
    .unwrap_err();
    assert!(matches!(
        error,
        RenderError::SourceCheck {
            status: SourceStatus::SourceChanged,
            ..
        }
    ));
    assert_eq!(error.user_message().code, "AUDIO_WORKSHOP_SOURCE_CHANGED");
    assert!(!output.exists());
}

#[test]
fn flac_preserves_timeline_impulses_and_stereo_channels() {
    let ffmpeg = ffmpeg();
    let scratch = Scratch::new();
    let mono = scratch.file("48k.wav");
    let stereo = scratch.file("44k.wav");
    let output = scratch.file("result.partial");
    generate(
        &ffmpeg,
        r"aevalsrc=0.8*eq(n\,4800):s=48000:d=0.25",
        &["-c:a", "pcm_f32le"],
        &mono,
    );
    generate(
        &ffmpeg,
        r"aevalsrc=0.8*eq(n\,2400)|-0.6*eq(n\,2600):s=44100:d=0.25",
        &["-c:a", "pcm_f32le"],
        &stereo,
    );
    let recipe = Recipe {
        length: 16_000,
        sources: vec![source("mono", 1, 11_025), source("stereo", 2, 11_025)],
        tracks: vec![track(
            "track",
            vec![
                block("a", "mono", 1200, 1000..8000),
                block("b", "stereo", 9000, 1200..6200),
            ],
        )],
        ..Recipe::empty()
    };
    let mut recipe = recipe;
    recipe.sources[0].native_rate = 48_000;
    recipe.sources[0].native_length = test_native_length(48_000, recipe.sources[0].length);
    let report = render_recipe(
        &recipe,
        &ffmpeg,
        |s| {
            Some(if s.id == "mono" {
                mono.clone()
            } else {
                stereo.clone()
            })
        },
        &output,
        &AtomicBool::new(false),
    )
    .unwrap();
    assert_eq!(
        report,
        RenderReport {
            frames_written: 16_000,
            channels: 2,
            clipped_samples: 0
        }
    );
    assert_eq!(streaminfo(&output), (44_100, 2, 16, 16_000));
    let pcm = pcm16(&ffmpeg, &output);
    assert_eq!(pcm.len(), 32_000);
    let peak = |range: std::ops::Range<usize>, channel: usize| {
        range
            .max_by_key(|&frame| pcm[frame * 2 + channel].unsigned_abs())
            .unwrap()
    };
    assert!(peak(1200..8200, 0).abs_diff(4610) <= 1);
    assert_eq!(peak(1200..8200, 1), peak(1200..8200, 0));
    assert!(pcm[4610 * 2..4610 * 2 + 2].iter().all(|s| *s > 20_000));
    assert_eq!(peak(9000..14000, 0), 10_200);
    assert_eq!(peak(9000..14000, 1), 10_400);
    assert!(pcm[28_000..].iter().all(|s| s.unsigned_abs() <= 1));
}

// Empreinte limitée à Windows : chaque OS embarque son propre binaire ffmpeg, dont
// le décodage et swr peuvent différer de ±1 LSB (la quantification v1, elle, est
// identique partout). Valeur confirmée par un recalcul indépendant du moteur
// (script Python). Empreintes Linux et macOS à ajouter au
// premier passage sur ces machines.
#[cfg(target_os = "windows")]
#[test]
fn v1_reference_render_matches_windows_pcm_sha256() {
    use sha2::{Digest, Sha256};

    let ffmpeg = ffmpeg();
    let scratch = Scratch::new();
    let mono = scratch.file("mono.wav");
    let stereo = scratch.file("stereo.wav");
    let output = scratch.file("reference.flac");
    for (signal, path) in [
        ("aevalsrc=0.25:s=44100", &mono),
        (
            r"aevalsrc=0.125+0.25*lt(mod(n\,53)\,17)|-0.25+0.125*lt(mod(n\,37)\,11):s=48000",
            &stereo,
        ),
    ] {
        generate(
            &ffmpeg,
            signal,
            &["-af", "atrim=end_sample=1600", "-c:a", "pcm_f32le"],
            path,
        );
    }
    let mut resampled = source("stereo", 2, 1470);
    resampled.native_rate = 48_000;
    resampled.native_length = test_native_length(48_000, resampled.length);
    let mut c = block("c", "stereo", 1011, 50..750);
    c.crossfade_in = 7;
    let recipe = Recipe {
        length: 1800,
        sources: vec![source("mono", 1, 1600), resampled],
        tracks: vec![track(
            "track",
            vec![
                block("a", "mono", 11, 20..28),
                block("b", "mono", 19, 28..1020),
                c,
            ],
        )],
        ..Recipe::empty()
    };
    render_recipe(
        &recipe,
        &ffmpeg,
        |source| {
            Some(if source.id == "mono" {
                mono.clone()
            } else {
                stereo.clone()
            })
        },
        &output,
        &AtomicBool::new(false),
    )
    .unwrap();
    let pcm = run(
        &ffmpeg,
        &[
            "-i",
            output.to_str().unwrap(),
            "-c:a",
            "pcm_s16le",
            "-f",
            "s16le",
            "pipe:1",
        ],
    );
    assert_eq!(pcm.len(), 1800 * 2 * 2);
    // Oracle calculé séparément sur le PCM décodé sous Windows.
    assert_eq!(
        format!("{:x}", Sha256::digest(&pcm)),
        "3b15f033c4f60bf9a55f4da84955618cad50ede7fc22e8f25a1ecd87eff8febb"
    );
}

#[test]
fn mp3_slice_matches_sequential_decode_far_from_start() {
    let ffmpeg = ffmpeg();
    let scratch = Scratch::new();
    let input = scratch.file("voice.mp3");
    let output = scratch.file("slice.flac");
    generate(
        &ffmpeg,
        "aevalsrc=0.45*sin(2*PI*(200*t+25*t*t)):s=44100:d=14",
        &["-c:a", "libmp3lame"],
        &input,
    );
    let reference = pcm16(&ffmpeg, &input);
    assert_eq!(reference.len(), 617_400);
    let recipe = Recipe {
        length: 100_000,
        sources: vec![source("mp3", 1, 617_400)],
        tracks: vec![track(
            "track",
            vec![block("late", "mp3", 0, 462_013..562_013)],
        )],
        ..Recipe::empty()
    };
    let report = render_recipe(
        &recipe,
        &ffmpeg,
        |_| Some(input.clone()),
        &output,
        &AtomicBool::new(false),
    )
    .unwrap();
    assert_eq!(report.frames_written, 100_000);
    assert_eq!(streaminfo(&output), (44_100, 1, 16, 100_000));
    let actual = pcm16(&ffmpeg, &output);
    // En dehors des micro-fondus, l'unique tramage peut déplacer un code s16.
    for (&expected, &sample) in reference[462_513..561_513].iter().zip(&actual[500..99_500]) {
        assert!(expected.abs_diff(sample) <= 1, "{expected} vs {sample}");
    }
}

#[test]
fn very_short_resampled_source_uses_the_full_recipe_length() {
    let ffmpeg = ffmpeg();
    let scratch = Scratch::new();
    let input = scratch.file("short.wav");
    let output = scratch.file("short.flac");
    generate(
        &ffmpeg,
        "aevalsrc=0.5:s=48000",
        &["-af", "atrim=end_sample=10", "-c:a", "pcm_f32le"],
        &input,
    );
    let mut source = source("short", 1, 9);
    source.native_rate = 48_000;
    source.native_length = test_native_length(48_000, source.length);
    let recipe = Recipe {
        length: 9,
        sources: vec![source],
        tracks: vec![track("track", vec![block("a", "short", 0, 0..9)])],
        ..Recipe::empty()
    };
    render_recipe(
        &recipe,
        &ffmpeg,
        |_| Some(input.clone()),
        &output,
        &AtomicBool::new(false),
    )
    .unwrap();
    assert_eq!(streaminfo(&output), (44_100, 1, 16, 9));
    assert!(pcm16(&ffmpeg, &output)[4] > 10_000);
}

#[test]
fn ffmpeg_selects_the_audio_stream_and_downmixes_surround() {
    let ffmpeg = ffmpeg();
    let scratch = Scratch::new();
    let input = scratch.file("streams.mkv");
    let output = scratch.file("surround.flac");
    generate(
        &ffmpeg,
        "aevalsrc=0:s=44100:d=0.1",
        &[
            "-f",
            "lavfi",
            "-i",
            "aevalsrc=0|0|0.5|0|0|0:c=5.1:s=44100:d=0.1",
            "-map",
            "0:a",
            "-map",
            "1:a",
            "-c:a",
            "pcm_f32le",
        ],
        &input,
    );
    let mut source = source("other-stream", 6, 4410);
    source.stream = 1;
    let recipe = Recipe {
        length: 4410,
        sources: vec![source],
        tracks: vec![track("track", vec![block("a", "other-stream", 0, 0..4410)])],
        ..Recipe::empty()
    };
    render_recipe(
        &recipe,
        &ffmpeg,
        |_| Some(input.clone()),
        &output,
        &AtomicBool::new(false),
    )
    .unwrap();
    assert_eq!(streaminfo(&output), (44_100, 2, 16, 4410));
    let pcm = pcm16(&ffmpeg, &output);
    assert!(pcm[2000] > 4000);
    assert!(pcm[2000].abs_diff(pcm[2001]) <= 1);
}

#[test]
fn cancellation_reaps_an_active_decoder_and_encoder() {
    let ffmpeg = ffmpeg();
    let scratch = Scratch::new();
    let input = scratch.file("long.wav");
    let output = scratch.file("cancelled.partial");
    generate(&ffmpeg, "sine=r=44100:d=8", &[], &input);
    let chunk = CHUNK_FRAMES as u64;
    let recipe = Recipe {
        length: 4 * chunk,
        sources: vec![
            source("first", 1, 4 * chunk),
            source("second", 1, 4 * chunk),
        ],
        tracks: vec![
            track("t1", vec![block("a", "first", 0, 0..4 * chunk)]),
            track("t2", vec![block("b", "second", chunk, 0..chunk)]),
        ],
        ..Recipe::empty()
    };
    let cancelled = AtomicBool::new(false);
    CHILD_EVENTS.with_borrow_mut(Vec::clear);
    let result = render_recipe(
        &recipe,
        &ffmpeg,
        |s| {
            if s.id == "second" {
                cancelled.store(true, Ordering::Relaxed);
            }
            Some(input.clone())
        },
        &output,
        &cancelled,
    );
    assert!(matches!(result, Err(RenderError::Cancelled)));
    let events = CHILD_EVENTS.with_borrow_mut(std::mem::take);
    let [ChildEvent::Started(RenderStage::Encode, encoder), ChildEvent::Started(RenderStage::Decode, decoder), ..] =
        events.as_slice()
    else {
        panic!("ffmpeg: {events:?}")
    };
    assert_eq!(events.len(), 4, "{events:?}");
    assert!(
        events.contains(&ChildEvent::Waited(
            RenderStage::Encode,
            *encoder,
            Some(false)
        )),
        "{events:?}"
    );
    assert!(
        events.contains(&ChildEvent::Waited(
            RenderStage::Decode,
            *decoder,
            Some(false)
        )),
        "{events:?}"
    );
}

fn constant_wav(ffmpeg: &Path, path: &Path, rate: u32, native_frames: u64) {
    generate(
        ffmpeg,
        &format!("aevalsrc=0.5:s={rate}"),
        &[
            "-af",
            &format!("atrim=end_sample={native_frames}"),
            "-c:a",
            "pcm_f32le",
        ],
        path,
    );
}

fn resampled_whole_source(rate: u32, native_frames: u64, length: u64) -> Vec<i16> {
    let ffmpeg = ffmpeg();
    let scratch = Scratch::new();
    let input = scratch.file("full.wav");
    let output = scratch.file("full.flac");
    constant_wav(&ffmpeg, &input, rate, native_frames);
    let mut source = source("s", 1, length);
    source.native_rate = rate;
    source.native_length = test_native_length(rate, source.length);
    let recipe = Recipe {
        length,
        sources: vec![source],
        tracks: vec![track("track", vec![block("a", "s", 0, 0..length)])],
        ..Recipe::empty()
    };
    let report = render_recipe(
        &recipe,
        &ffmpeg,
        |_| Some(input.clone()),
        &output,
        &AtomicBool::new(false),
    )
    .unwrap();
    assert_eq!(report.frames_written, length);
    assert_eq!(streaminfo(&output), (44_100, 1, 16, length));
    pcm16(&ffmpeg, &output)
}

#[test]
fn odd_88k2_source_renders_through_its_rounded_end() {
    // 12 345 / 2 = 6 172,5, arrondi vers le haut dans la recette.
    let pcm = resampled_whole_source(88_200, 12_345, 6_173);
    assert_eq!(pcm.len(), 6_173);
    assert!(pcm[3_000].abs_diff(16_384) <= 1);
    assert_eq!(pcm[6_172], 0);
}

#[test]
fn full_48k_source_ends_against_zero_padding() {
    // 150 × 147/160 = 137,8125. Avec la marche vers zéro, le swr
    // dépasse légèrement 0,5 à l'avant-dernière trame. Après le fondu
    // (1/68), le résultat est proche de 255, contre 241 avec une fin réfléchie.
    let pcm = resampled_whole_source(48_000, 150, 138);
    assert_eq!(pcm.len(), 138);
    assert!((252..=258).contains(&pcm[136]), "{}", pcm[136]);
    assert_eq!(pcm[137], 0);
}

#[test]
fn crossfade_reads_the_resampled_source_end_with_two_decoders() {
    let ffmpeg = ffmpeg();
    let scratch = Scratch::new();
    let input = scratch.file("odd.wav");
    let output = scratch.file("crossfade.flac");
    constant_wav(&ffmpeg, &input, 88_200, 12_345);
    let mut source = source("s", 1, 6_173);
    source.native_rate = 88_200;
    source.native_length = test_native_length(88_200, source.length);
    let mut b = block("b", "s", 1000, 500..1500);
    b.crossfade_in = 201;
    let recipe = Recipe {
        length: 2_000,
        sources: vec![source],
        // La marge sortante de 101 trames atteint exactement 6 173.
        tracks: vec![track("track", vec![block("a", "s", 0, 5072..6072), b])],
        ..Recipe::empty()
    };
    let report = render_recipe(
        &recipe,
        &ffmpeg,
        |_| Some(input.clone()),
        &output,
        &AtomicBool::new(false),
    )
    .unwrap();
    assert_eq!(report.frames_written, 2_000);
    assert_eq!(report.clipped_samples, 0);
    assert_eq!(streaminfo(&output), (44_100, 1, 16, 2_000));
    let pcm = pcm16(&ffmpeg, &output);
    assert!(pcm[900].abs_diff(16_384) <= 1);
    // Les deux marges à 0,5 se somment avec des poids de √½.
    assert!(pcm[1000].abs_diff(23_170) <= 1, "{}", pcm[1000]);
    assert!(pcm[1100].abs_diff(16_384) <= 1);
}

#[test]
fn strong_surround_downmix_is_normalized_without_clipping() {
    let ffmpeg = ffmpeg();
    let scratch = Scratch::new();
    let input = scratch.file("strong.wav");
    let output = scratch.file("strong.flac");
    generate(
        &ffmpeg,
        "aevalsrc=0.75|0.75|0.75|0.75|0.75|0.75:c=5.1:s=44100:d=0.1",
        &["-c:a", "pcm_f32le"],
        &input,
    );
    let recipe = Recipe {
        length: 4_410,
        sources: vec![source("s", 6, 4_410)],
        tracks: vec![track("track", vec![block("a", "s", 0, 0..4_410)])],
        ..Recipe::empty()
    };
    let report = render_recipe(
        &recipe,
        &ffmpeg,
        |_| Some(input.clone()),
        &output,
        &AtomicBool::new(false),
    )
    .unwrap();
    assert_eq!(report.clipped_samples, 0);
    let pcm = pcm16(&ffmpeg, &output);
    assert!(pcm[2000].abs_diff(24_576) <= 1);
    assert!(pcm[2001].abs_diff(24_576) <= 1);
}

#[test]
fn flac_keeps_exact_silence() {
    let ffmpeg = ffmpeg();
    let scratch = Scratch::new();
    let output = scratch.file("silence.flac");
    let recipe = Recipe {
        length: 44_100,
        ..Recipe::empty()
    };
    render_recipe(&recipe, &ffmpeg, |_| None, &output, &AtomicBool::new(false)).unwrap();
    let pcm = pcm16(&ffmpeg, &output);
    assert_eq!(pcm.len(), 44_100);
    assert!(pcm.iter().all(|&code| code == 0));
}

#[test]
fn weak_signal_is_dithered_and_renders_identical_flac_bytes() {
    let ffmpeg = ffmpeg();
    let scratch = Scratch::new();
    let input = scratch.file("weak.wav");
    let length = 90_000;
    generate(
        &ffmpeg,
        "aevalsrc=0.25/32768:s=44100",
        &["-af", "atrim=end_sample=90000", "-c:a", "pcm_f32le"],
        &input,
    );
    let recipe = Recipe {
        length,
        sources: vec![source("s", 1, length)],
        tracks: vec![track("track", vec![block("a", "s", 0, 0..length)])],
        ..Recipe::empty()
    };
    let (first, second) = (scratch.file("first.flac"), scratch.file("second.flac"));
    for output in [&first, &second] {
        render_recipe(
            &recipe,
            &ffmpeg,
            |_| Some(input.clone()),
            output,
            &AtomicBool::new(false),
        )
        .unwrap();
    }
    assert_eq!(fs::read(&first).unwrap(), fs::read(&second).unwrap());
    let pcm = pcm16(&ffmpeg, &first);
    // Un quart de LSB avec TPDF peut donner -1, 0 et +1, avec une moyenne
    // proche du signal. Sans tramage, toute la plage serait à zéro.
    for interior in [&pcm[500..CHUNK_FRAMES], &pcm[CHUNK_FRAMES..89_500]] {
        assert!(interior.iter().all(|&code| (-1..=1).contains(&code)));
        assert!([-1, 0, 1].iter().all(|code| interior.contains(code)));
        let mean = f64::from(interior.iter().map(|&code| i32::from(code)).sum::<i32>())
            / interior.len() as f64;
        assert!((mean - 0.25).abs() < 0.05, "{mean}");
    }
}

#[test]
fn decoder_refuses_backtracking_and_repeated_reads() {
    let ffmpeg = ffmpeg();
    let scratch = Scratch::new();
    let input = scratch.file("order.wav");
    constant_wav(&ffmpeg, &input, 44_100, 4000);
    let source = source("s", 1, 4000);
    let cancelled = AtomicBool::new(false);
    let mut provider = DecoderProvider::new(&ffmpeg, |_: &_| Some(input.clone()), &cancelled);
    let mut samples = [0.0; 4];
    provider
        .read_frames("a", &source, 20, &mut samples, false)
        .unwrap();
    assert_eq!(samples, [0.5; 4]);
    for actual in [18, 20, 25] {
        assert!(matches!(
            provider.read_frames("a", &source, actual, &mut samples, false),
            Err(RenderError::DecodeOrder { block_id, expected: Some(24), actual: at })
                if block_id == "a" && at == actual
        ));
    }
    provider
        .read_frames("a", &source, 24, &mut samples, true)
        .unwrap();
    assert!(matches!(
        provider.read_frames("a", &source, 24, &mut samples, true),
        Err(RenderError::DecodeOrder { block_id, expected: None, actual: 24 })
            if block_id == "a"
    ));
}

#[test]
fn late_48k_wav_slice_keeps_absolute_impulse_position() {
    late_48k_impulse("wav", "pcm_f32le");
}

#[test]
fn late_48k_mp3_slice_keeps_absolute_impulse_position() {
    late_48k_impulse("mp3", "libmp3lame");
}

fn late_48k_impulse(extension: &str, codec: &str) {
    let ffmpeg = ffmpeg();
    let scratch = Scratch::new();
    let input = scratch.file(&format!("impulse.{extension}"));
    let output = scratch.file("impulse.flac");
    generate(
        &ffmpeg,
        r"aevalsrc=0.8*eq(n\,528000):s=48000:d=12",
        &["-c:a", codec],
        &input,
    );
    let mut source = source("s", 1, 529_200);
    source.native_rate = 48_000;
    source.native_length = test_native_length(48_000, source.length);
    let recipe = Recipe {
        length: 12_500,
        sources: vec![source],
        tracks: vec![track("track", vec![block("a", "s", 123, 481_013..493_013)])],
        ..Recipe::empty()
    };
    render_recipe(
        &recipe,
        &ffmpeg,
        |_| Some(input.clone()),
        &output,
        &AtomicBool::new(false),
    )
    .unwrap();
    assert_eq!(streaminfo(&output), (44_100, 1, 16, 12_500));
    let pcm = pcm16(&ffmpeg, &output);
    let (peak, code) = pcm
        .iter()
        .enumerate()
        .max_by_key(|(_, code)| code.unsigned_abs())
        .unwrap();
    // 11 s × 44 100 = 485 100, moins in puis plus at = 4 210.
    assert!(peak.abs_diff(4210) <= 1, "{peak}");
    assert!(*code > 10_000, "{code}");
}

#[test]
fn missing_file_and_wrong_stream_report_decoder_stderr() {
    let ffmpeg = ffmpeg();
    let scratch = Scratch::new();
    let input = scratch.file("source.wav");
    constant_wav(&ffmpeg, &input, 44_100, 4000);
    let mut recipe = Recipe {
        length: 4000,
        sources: vec![source("s", 1, 4000)],
        tracks: vec![track("track", vec![block("a", "s", 0, 0..4000)])],
        ..Recipe::empty()
    };
    for (path, stream, stem, diagnostic) in [
        (scratch.file("absent.wav"), 0, "missing", "absent.wav"),
        (input, 1, "wrong-stream", "0:a:1"),
    ] {
        recipe.sources[0].stream = stream;
        let error = render_recipe(
            &recipe,
            &ffmpeg,
            |_| Some(path.clone()),
            &scratch.file(&format!("{stem}.flac")),
            &AtomicBool::new(false),
        )
        .unwrap_err();
        assert!(
            matches!(error, RenderError::Ffmpeg { stage: RenderStage::Decode, status, stderr }
            if !status.success() && stderr.contains(diagnostic))
        );
    }
}

#[test]
fn existing_output_reports_encoder_error_and_retains_original_bytes() {
    let ffmpeg = ffmpeg();
    let scratch = Scratch::new();
    let output = scratch.file("already-there.flac");
    fs::write(&output, b"original").unwrap();
    let recipe = Recipe {
        length: 4000,
        ..Recipe::empty()
    };
    let error =
        render_recipe(&recipe, &ffmpeg, |_| None, &output, &AtomicBool::new(false)).unwrap_err();
    assert!(
        matches!(error, RenderError::Ffmpeg { stage: RenderStage::Encode, stderr, .. }
        if stderr.contains("already-there.flac"))
    );
    assert_eq!(fs::read(&output).unwrap(), b"original");
}

#[test]
fn mp3_trailing_tags_keep_pcm_but_middle_damage_fails() {
    let ffmpeg = ffmpeg();
    let scratch = Scratch::new();
    let path = scratch.file("03 MP3 fin APE.mp3");
    generate(&ffmpeg, "sine=d=4", &["-c:a", "libmp3lame"], &path);
    let audio = fs::read(&path).unwrap();
    let inspect = || Source::inspect("sound".into(), &path, 0, &ffmpeg, &AtomicBool::new(false));
    let original = inspect().unwrap();
    assert_eq!(original.native_length, 176_400);
    let decode = || {
        let mut command = super::super::profile::v1_decoder_command(&ffmpeg, &path, 0, 44_100, 1);
        apply_no_window(&mut command);
        let output = command.output().unwrap();
        assert!(output.status.success());
        output.stdout
    };
    let pcm = decode();
    assert_eq!(pcm.len() as u64, original.length * 4);
    let item = b"\x0b\0\0\0\0\0\0\0MP3GAIN_UNDO\0+001,+001,N";
    let tag = |flags: u32| {
        let mut bytes = b"APETAGEX".to_vec();
        for field in [2000, item.len() as u32 + 32, 1, flags, 0, 0] {
            bytes.extend(field.to_le_bytes());
        }
        bytes
    };
    let mut id3 = [0; 128];
    id3[..3].copy_from_slice(b"TAG");
    for tail in [
        id3.to_vec(),
        [tag(0xa0000000), item.to_vec(), tag(0x80000000)].concat(),
        [item.to_vec(), tag(0), id3.to_vec()].concat(),
        [item.to_vec(), tag(0)].concat(),
    ] {
        fs::write(&path, [audio.as_slice(), &tail].concat()).unwrap();
        let measured = inspect().unwrap();
        assert!(decode() == pcm);
        assert_eq!(measured.native_length, original.native_length);
        assert_eq!(measured.length, original.length);
        assert_eq!(
            measured.decode.position_markers,
            original.decode.position_markers
        );
    }
    let mut damaged = fs::read(&path).unwrap();
    let middle = audio.len() / 2;
    damaged[middle..middle + 1024].fill(0);
    fs::write(&path, damaged).unwrap();
    assert!(matches!(
        inspect(),
        Err(RenderError::Ffmpeg {
            stage: RenderStage::Decode,
            ..
        })
    ));
}
