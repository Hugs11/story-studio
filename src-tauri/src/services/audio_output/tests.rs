//! Tests du transport natif, par la sortie témoin : ce que le rappel rend est ce qui
//! partirait vers la carte.

use std::convert::Infallible;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use super::callback::fade_in_gain;
use super::witness::WitnessBackend;
use super::*;
use crate::services::audio_workshop::provider::{
    cache::system_free_space, CacheConfig, WorkCache, WorkProvider,
};
use crate::services::audio_workshop::recipe::{Block, Recipe, Source, Track};
use crate::services::audio_workshop::render::mix::{FrameProvider, Mixer};
use crate::services::audio_workshop::source::{
    DecodeProvenance, FfmpegIdentity, QuickKey, SourceIdentity,
};
use crate::support::ffmpeg::get_ffmpeg_path;

// ---------------------------------------------------------------------------
// Aides
// ---------------------------------------------------------------------------

fn wait_for(what: &str, condition: impl Fn() -> bool) {
    let deadline = Instant::now() + Duration::from_secs(10);
    while !condition() {
        assert!(Instant::now() < deadline, "délai dépassé : {what}");
        std::thread::sleep(Duration::from_micros(200));
    }
}

/// Permis distribués au producteur d'essai : sans permis, il attend (réponse retardée).
#[derive(Default)]
struct Gate(AtomicUsize);

impl Gate {
    fn allow(&self, count: usize) {
        self.0.fetch_add(count, Ordering::SeqCst);
    }

    fn take(&self) -> bool {
        self.0
            .fetch_update(Ordering::SeqCst, Ordering::SeqCst, |n| n.checked_sub(1))
            .is_ok()
    }
}

type Value = Box<dyn Fn(u64, u64, usize) -> f32 + Send>;

/// Son d'essai : `value(début, trame, canal)`, rendu par morceaux, éventuellement
/// retenu par une porte.
struct Wave {
    channels: usize,
    length: u64,
    chunk: u64,
    value: Value,
    gate: Option<Arc<Gate>>,
}

impl Wave {
    fn new(channels: usize, length: u64, value: Value) -> Self {
        Self {
            channels,
            length,
            chunk: 441,
            value,
            gate: None,
        }
    }
}

impl PcmSession for Wave {
    fn channels(&self) -> usize {
        self.channels
    }

    fn length(&self) -> u64 {
        self.length
    }

    fn prepare(&mut self, _: &AtomicBool) -> Result<(), OutputError> {
        Ok(())
    }

    fn render(
        &mut self,
        start: u64,
        cancelled: &AtomicBool,
        sink: &mut dyn FnMut(&[f32]) -> bool,
    ) -> Result<(), OutputError> {
        let mut at = start;
        let mut buffer = Vec::new();
        while at < self.length {
            if let Some(gate) = &self.gate {
                loop {
                    if cancelled.load(Ordering::Acquire) {
                        return Ok(());
                    }
                    if gate.take() {
                        break;
                    }
                    std::thread::sleep(Duration::from_micros(100));
                }
            }
            let frames = self.chunk.min(self.length - at);
            buffer.clear();
            for frame in at..at + frames {
                for channel in 0..self.channels {
                    buffer.push((self.value)(start, frame, channel));
                }
            }
            if !sink(&buffer) {
                return Ok(());
            }
            at += frames;
        }
        Ok(())
    }
}

fn output_with(witness: &WitnessBackend) -> Arc<AudioOutput> {
    AudioOutput::with_guard(Arc::new(witness.clone()), false)
}

fn bits(samples: &[f32]) -> Vec<u32> {
    samples.iter().map(|s| s.to_bits()).collect()
}

/// Trames du fondu d'entrée de 2 ms à 44,1 kHz.
const FADE_IN_FRAMES_44K: usize = 88;

/// Un Play ou un saut au milieu du son commence par une rampe de 2 ms : la rampe est
/// vérifiée valeur par valeur (la référence multipliée par le gain de la trame), le corps
/// qui la suit l'est au bit près.
fn assert_fade_in_then_exact_body(
    delivered: &[f32],
    reference: &[f32],
    channels: usize,
    what: &str,
) {
    let ramp = FADE_IN_FRAMES_44K * channels;
    for (index, (got, want)) in delivered[..ramp].iter().zip(reference).enumerate() {
        let gain = fade_in_gain(index / channels, FADE_IN_FRAMES_44K);
        assert_eq!(
            got.to_bits(),
            (want * gain).to_bits(),
            "{what} : rampe, échantillon {index}"
        );
    }
    assert_eq!(delivered[0], 0.0, "{what} : la rampe part de zéro");
    let end = delivered.len().min(reference.len());
    assert_eq!(
        bits(&delivered[ramp..end]),
        bits(&reference[ramp..end]),
        "{what} : corps"
    );
}

/// Après une reprise à `at` (motif `encoded`, mono) : première trame nulle (gain 0), puis
/// la rampe, puis le corps exact. `samples` commence à la première trame de la reprise.
fn assert_resumed_at(samples: &[f32], at: u64) {
    assert_eq!(samples[0], 0.0);
    for (k, sample) in samples.iter().enumerate().take(FADE_IN_FRAMES_44K).skip(1) {
        assert_eq!(
            sample.to_bits(),
            (encoded(at + k as u64) * fade_in_gain(k, FADE_IN_FRAMES_44K)).to_bits(),
            "rampe, trame {k}"
        );
    }
    for (k, sample) in samples.iter().enumerate().skip(FADE_IN_FRAMES_44K).take(50) {
        assert_eq!(*sample, encoded(at + k as u64), "corps, trame {k}");
    }
}

// ---------------------------------------------------------------------------
// Bits jusqu'au rappel : égalité avec Mixer::window
// ---------------------------------------------------------------------------

fn synthetic_source(id: &str, channels: u16, length: u64) -> Source {
    let digest = "0".repeat(64);
    Source {
        id: id.into(),
        path: format!("/m/{id}.flac"),
        stream: 0,
        native_rate: 44_100,
        channels,
        native_length: length,
        length,
        identity: SourceIdentity {
            sha256: digest.clone(),
            quick_key: QuickKey {
                size: 0,
                modified_ms: None,
                created_ms: None,
                edges_sha256: digest.clone(),
            },
        },
        decode: DecodeProvenance {
            ffmpeg: FfmpegIdentity {
                version: "test".into(),
                sha256: digest,
            },
            decoder: "flac".into(),
            profile: "v1".into(),
            position_markers: [None; 4],
        },
    }
}

fn block(id: &str, source: &str, at: u64, range: std::ops::Range<u64>) -> Block {
    Block {
        id: id.into(),
        source_id: source.into(),
        source_in: range.start,
        source_out: range.end,
        at,
        gain_db: 0.0,
        fade_in: 0,
        fade_out: 0,
        fade_in_skip: None,
        fade_out_skip: None,
        crossfade_in: 0,
    }
}

fn mixing_recipe() -> Recipe {
    let mut first = block("a", "a", 0, 0..100_000);
    first.fade_in = 2_000;
    first.gain_db = -3.0;
    let mut second = block("b", "b", 30_000, 0..60_000);
    second.fade_out = 5_000;
    Recipe {
        length: 120_000,
        sources: vec![
            synthetic_source("a", 2, 100_000),
            synthetic_source("b", 1, 80_000),
        ],
        tracks: vec![
            Track {
                id: "t1".into(),
                gain_db: 0.0,
                follow_time: true,
                blocks: vec![first],
            },
            Track {
                id: "t2".into(),
                gain_db: -6.0,
                follow_time: true,
                blocks: vec![second],
            },
        ],
        ..Recipe::empty()
    }
}

fn synth(source: &str, frame: u64, channel: usize) -> f32 {
    let base = if source == "a" { 0.013 } else { 0.031 };
    ((frame as f32 * base) + channel as f32).sin() * 0.45
}

struct Synth;

impl FrameProvider for Synth {
    type Error = Infallible;

    fn read_frames(
        &mut self,
        _: &str,
        source: &Source,
        first: u64,
        samples: &mut [f32],
        _: bool,
    ) -> Result<(), Infallible> {
        let channels = usize::from(source.channels.min(2));
        for (index, frame) in samples.chunks_exact_mut(channels).enumerate() {
            for (channel, sample) in frame.iter_mut().enumerate() {
                *sample = synth(&source.id, first + index as u64, channel);
            }
        }
        Ok(())
    }
}

/// Session adossée à `Mixer::window`, avec un fournisseur synthétique (sans ffmpeg).
struct MixSession {
    recipe: Recipe,
    chunk: usize,
}

impl PcmSession for MixSession {
    fn channels(&self) -> usize {
        Mixer::new(&self.recipe).unwrap().channels()
    }

    fn length(&self) -> u64 {
        self.recipe.length
    }

    fn prepare(&mut self, _: &AtomicBool) -> Result<(), OutputError> {
        Ok(())
    }

    fn render(
        &mut self,
        start: u64,
        cancelled: &AtomicBool,
        sink: &mut dyn FnMut(&[f32]) -> bool,
    ) -> Result<(), OutputError> {
        let mixer = Mixer::new(&self.recipe).unwrap();
        let mut window = mixer
            .window(start..self.recipe.length)
            .unwrap()
            .with_chunk_frames(self.chunk);
        let mut samples = Vec::new();
        while !cancelled.load(Ordering::Acquire) {
            let Ok(Some(_)) = window.next_chunk(&mut Synth, &mut samples) else {
                break;
            };
            if !sink(&samples) {
                break;
            }
        }
        Ok(())
    }
}

/// Le rendu de référence : `Mixer::window` d'une traite, sans transport.
fn reference_window(recipe: &Recipe, start: u64) -> Vec<f32> {
    let mixer = Mixer::new(recipe).unwrap();
    let mut window = mixer.window(start..recipe.length).unwrap();
    let mut all = Vec::new();
    let mut chunk = Vec::new();
    while window.next_chunk(&mut Synth, &mut chunk).unwrap().is_some() {
        all.extend_from_slice(&chunk);
    }
    all
}

fn delivered_after_play(
    output: &AudioOutput,
    witness: &WitnessBackend,
    start: u64,
    total: usize,
) -> Vec<f32> {
    output.play(Some(start)).unwrap();
    wait_for("fin de la production", || {
        output.shared.finished.load(Ordering::Acquire)
            == u64::from(output.shared.generation.load(Ordering::Acquire)) + 1
    });
    let channels = output.state().device_channels.unwrap();
    let mut delivered = Vec::new();
    // Tirages de tailles irrégulières : la livraison ne dépend pas de la taille du tampon.
    let mut size = 97;
    while delivered.len() < total {
        let wanted = (total - delivered.len()).div_ceil(channels).min(size);
        delivered.extend(witness.pull(wanted));
        size = size * 7 % 1013 + 1;
    }
    delivered.truncate(total);
    delivered
}

#[test]
fn the_callback_delivers_exactly_the_bits_of_mixer_window() {
    let recipe = mixing_recipe();
    for start in [0, 12_345] {
        let reference = reference_window(&recipe, start);
        for chunk in [2_205, 1_000, 64] {
            let witness = WitnessBackend::new(44_100, 2);
            let output = output_with(&witness);
            output
                .load(Box::new(MixSession {
                    recipe: recipe.clone(),
                    chunk,
                }))
                .unwrap();
            let delivered =
                delivered_after_play(&output, &witness, start, reference.len() + 2 * 441);
            let what = format!("début {start}, morceaux de {chunk}");
            if start == 0 {
                assert_eq!(
                    bits(&delivered[..reference.len()]),
                    bits(&reference),
                    "{what}"
                );
            } else {
                assert_fade_in_then_exact_body(&delivered[..reference.len()], &reference, 2, &what);
            }
            // Après la fin : du silence, et aucune sous-alimentation comptée.
            assert!(delivered[reference.len()..].iter().all(|s| *s == 0.0));
            let state = output.state();
            assert_eq!(state.underrun_frames, 0);
            assert_eq!(state.status, Status::Ended);
            assert_eq!(state.position_frames, recipe.length);
        }
    }
}

#[test]
fn a_mono_mix_sounds_on_both_channels_and_extra_device_channels_are_silent() {
    let value: Value = Box::new(|_, frame, _| (frame % 100) as f32 / 128.0);
    let witness = WitnessBackend::new(44_100, 3);
    let output = output_with(&witness);
    output.load(Box::new(Wave::new(1, 1_000, value))).unwrap();
    let delivered = delivered_after_play(&output, &witness, 0, 3 * 1_000);
    for (frame, samples) in delivered.chunks_exact(3).enumerate() {
        let expected = (frame % 100) as f32 / 128.0;
        assert_eq!(samples, [expected, expected, 0.0], "trame {frame}");
    }
}

// ---------------------------------------------------------------------------
// Silence compté
// ---------------------------------------------------------------------------

#[test]
fn a_missing_chunk_is_counted_silence_not_garbage() {
    let gate = Arc::new(Gate::default());
    let witness = WitnessBackend::new(44_100, 1);
    let output = output_with(&witness);
    let mut wave = Wave::new(1, 100_000, Box::new(|_, _, _| 0.25));
    wave.chunk = 1_000;
    wave.gate = Some(gate.clone());
    output.load(Box::new(wave)).unwrap();
    gate.allow(1);
    output.play(Some(0)).unwrap();
    wait_for("premier morceau", || output.state().queued_frames == 1_000);
    let delivered = witness.pull(1_500);
    assert!(delivered[..1_000].iter().all(|s| *s == 0.25));
    assert!(delivered[1_000..].iter().all(|s| *s == 0.0));
    let state = output.state();
    assert_eq!(state.underrun_frames, 500);
    assert_eq!(state.underrun_events, 1);
    assert_eq!(state.anchor.unwrap().available_until_frames, 1_000);
    // Le producteur reprend : le son reprend sans trou de plus.
    gate.allow(1);
    wait_for("second morceau", || output.state().queued_frames == 1_000);
    assert!(witness.pull(1_000).iter().all(|s| *s == 0.25));
    assert_eq!(output.state().underrun_frames, 500);
    output.stop();
}

#[test]
fn startup_latency_before_the_first_chunk_is_not_an_underrun() {
    let gate = Arc::new(Gate::default());
    let witness = WitnessBackend::new(44_100, 1);
    let output = output_with(&witness);
    let mut wave = Wave::new(1, 10_000, Box::new(|_, _, _| 0.5));
    wave.gate = Some(gate);
    output.load(Box::new(wave)).unwrap();
    output.play(Some(0)).unwrap();
    assert!(witness.pull(2_000).iter().all(|s| *s == 0.0));
    assert_eq!(output.state().underrun_frames, 0);
    output.stop();
}

// ---------------------------------------------------------------------------
// Génération, extinction, son périmé
// ---------------------------------------------------------------------------

const FADE_FRAMES_44K: usize = 176;

#[test]
fn a_stop_fades_out_in_four_milliseconds_then_nothing_but_silence() {
    let witness = WitnessBackend::new(44_100, 1);
    let output = output_with(&witness);
    output
        .load(Box::new(Wave::new(1, 100_000, Box::new(|_, _, _| 0.5))))
        .unwrap();
    output.play(Some(0)).unwrap();
    wait_for("file pleine", || output.state().queued_frames >= 20_000);
    assert!(witness.pull(1_000).iter().all(|s| *s == 0.5));
    output.stop();
    let after = witness.pull(1_000);
    let fade = FADE_FRAMES_44K;
    // Rampe décroissante depuis la dernière trame livrée, puis du silence exact.
    assert_eq!(after[0], 0.5);
    for pair in after[..fade].windows(2) {
        assert!(pair[1] < pair[0]);
    }
    assert!(after[fade - 1] < 0.01);
    assert!(
        after[fade..].iter().all(|s| *s == 0.0),
        "son périmé après la rampe"
    );
    wait_for("file vidée", || output.state().queued_frames == 0);
}

#[derive(Debug, PartialEq)]
enum Frame {
    Current,
    RampOut,
    FadeIn,
}

/// Ce qu'une trame non nulle peut légitimement être : le son courant, la rampe d'extinction
/// de la dernière trame livrée, ou la rampe d'entrée du son courant.
fn classify_frame(value: f32, current: Option<f32>, last: f32) -> Option<Frame> {
    if Some(value) == current {
        return Some(Frame::Current);
    }
    if (1..=FADE_FRAMES_44K)
        .any(|step| value.to_bits() == (last * (step as f32 / FADE_FRAMES_44K as f32)).to_bits())
    {
        return Some(Frame::RampOut);
    }
    current
        .is_some_and(|c| {
            (1..FADE_IN_FRAMES_44K)
                .any(|k| value.to_bits() == (c * fade_in_gain(k, FADE_IN_FRAMES_44K)).to_bits())
        })
        .then_some(Frame::FadeIn)
}

/// Opposition : aucune trame périmée (marqueur d'un autre geste) ne doit passer pour une
/// valeur de rampe du geste courant, quel que soit le couple de gestes.
#[test]
fn no_stale_marker_is_ever_mistaken_for_a_fade_value() {
    for current in 0..1_000_u64 {
        for stale in (0..1_000_u64).filter(|stale| *stale != current) {
            assert_eq!(
                classify_frame(marker(stale), Some(marker(current)), 0.0),
                None,
                "le marqueur périmé {stale} passe pour une trame du geste {current}"
            );
        }
    }
}

/// Marqueurs en bande étroite, 1 − (s + 1)·2⁻²⁰ : aucun rapport entre deux marqueurs, ni entre
/// un marqueur et une valeur de rampe (k/88, k/176), ne vaut un de ces rapports.
fn marker(start: u64) -> f32 {
    1.0 - (start + 1) as f32 * 2.0_f32.powi(-20)
}

#[test]
fn no_stale_frame_reaches_the_card_after_a_thousand_gestures_with_delayed_answers() {
    let gate = Arc::new(Gate::default());
    let witness = WitnessBackend::new(44_100, 1);
    let output = output_with(&witness);
    let mut wave = Wave::new(1, 6_000, Box::new(|start, _, _| marker(start)));
    wave.chunk = 64;
    wave.gate = Some(gate.clone());
    output.load(Box::new(wave)).unwrap();

    let mut seed = 0x2545_f491_4f6c_dd1d_u64;
    let mut random = move |bound: u64| {
        seed ^= seed << 13;
        seed ^= seed >> 7;
        seed ^= seed << 17;
        seed % bound
    };
    let mut last = 0.0_f32;
    let (mut real, mut ramp) = (0_u64, 0_u64);
    for gesture in 0..1_000_u64 {
        let current = if random(4) == 0 {
            output.stop();
            None
        } else {
            // Début unique par geste : le marqueur identifie la lecture.
            let start = gesture + 1;
            output.play(Some(start)).unwrap();
            Some(marker(start))
        };
        // Réponse du producteur retardée d'un nombre aléatoire de morceaux.
        gate.allow(random(4) as usize);
        std::thread::sleep(Duration::from_micros(random(300)));
        for value in witness.pull(random(200) as usize + 1) {
            if value == 0.0 {
                continue;
            }
            match classify_frame(value, current, last) {
                Some(Frame::Current) => {
                    last = value;
                    real += 1;
                }
                Some(Frame::FadeIn) => last = value,
                Some(Frame::RampOut) => ramp += 1,
                None => panic!(
                    "geste {gesture} : trame {value} ni du son courant ({current:?}) ni de la rampe de {last}"
                ),
            }
        }
    }
    // Le test n'est pas vide : du son courant et des extinctions ont bien été livrés.
    assert!(real > 1_000, "{real} trames courantes");
    assert!(ramp > 100, "{ramp} trames de rampe");
}

// ---------------------------------------------------------------------------
// Position, pause, reprise
// ---------------------------------------------------------------------------

fn encoded(frame: u64) -> f32 {
    (frame % 4_096) as f32 / 4_096.0 + 1.0 / 8_192.0
}

fn counting(length: u64) -> Wave {
    Wave::new(1, length, Box::new(|_, frame, _| encoded(frame)))
}

#[test]
fn position_is_bounded_by_the_last_delivered_frame() {
    let witness = WitnessBackend::new(44_100, 1);
    let output = output_with(&witness);
    output.load(Box::new(counting(400_000))).unwrap();
    output.play(Some(1_000)).unwrap();
    wait_for("file", || output.state().queued_frames >= 100);
    let pulled = witness.pull(100);
    assert_eq!(pulled[0], 0.0);
    assert_eq!(pulled[99], encoded(1_099));
    std::thread::sleep(Duration::from_millis(50));
    assert_eq!(output.state().position_frames, 1_100);
    output.pause();
    assert_eq!(output.state().position_frames, 1_100);
}

#[test]
fn stop_retains_the_measured_position_and_rewinds_for_play() {
    let witness = WitnessBackend::new(44_100, 1);
    let output = output_with(&witness);
    output.load(Box::new(counting(400_000))).unwrap();
    output.play(Some(1_000)).unwrap();
    wait_for("file", || output.state().queued_frames >= 25);
    let pulled = witness.pull(25);
    assert_eq!(pulled[0], 0.0);
    assert_eq!(
        pulled[24],
        (encoded(1_024) * fade_in_gain(24, FADE_IN_FRAMES_44K))
    );
    output.stop();
    let state = output.state();
    assert_eq!(state.stopped_at_frames, Some(1_025));
    assert_eq!(state.position_frames, 0);
    output.play(None).unwrap();
    witness.pull(FADE_FRAMES_44K);
    wait_for("première trame après retour à zéro", || {
        let frame = witness.pull(1)[0];
        if frame == 0.0 {
            return false;
        }
        assert_eq!(frame, encoded(0));
        true
    });
}

#[test]
fn preparation_does_not_lock_state_or_stop() {
    use std::sync::mpsc;
    struct SlowPrepare(mpsc::Sender<()>, mpsc::Receiver<()>);
    impl PcmSession for SlowPrepare {
        fn channels(&self) -> usize {
            1
        }
        fn length(&self) -> u64 {
            500
        }
        fn prepare(&mut self, cancelled: &AtomicBool) -> Result<(), OutputError> {
            self.0.send(()).unwrap();
            self.1.recv().unwrap();
            assert!(cancelled.load(Ordering::Acquire));
            Ok(())
        }
        fn render(
            &mut self,
            _: u64,
            _: &AtomicBool,
            _: &mut dyn FnMut(&[f32]) -> bool,
        ) -> Result<(), OutputError> {
            unreachable!()
        }
    }
    let witness = WitnessBackend::new(44_100, 1);
    let output = output_with(&witness);
    let (started, starting) = mpsc::channel();
    let (release, finish) = mpsc::channel();
    let (stopped, stopping) = mpsc::channel();
    std::thread::scope(|scope| {
        let load = scope.spawn(|| output.load(Box::new(SlowPrepare(started, finish))));
        starting.recv().unwrap();
        scope.spawn(|| {
            let state = output.state();
            output.stop();
            stopped.send((state.status, state.duration_frames)).unwrap();
        });
        let state_before_release = stopping.recv_timeout(Duration::from_millis(200));
        release.send(()).unwrap();
        let load_result = load.join();
        assert_eq!(state_before_release, Ok((Status::Loading, 0)));
        assert!(load_result.unwrap().is_err());
    });
}

#[test]
fn interruption_after_seek_uses_only_the_interrupted_generation() {
    for extra_callbacks in [0, 2] {
        let witness = WitnessBackend::new(44_100, 1);
        let output = output_with(&witness);
        output.load(Box::new(counting(400_000))).unwrap();
        output.play(Some(1_000)).unwrap();
        wait_for("file", || output.state().queued_frames >= 100);
        witness.pull(30);
        witness.pull(70);
        output.seek(20_000).unwrap();
        for _ in 0..extra_callbacks {
            witness.pull(1); // extinction de l'ancienne génération
        }
        output.on_suspend();
        assert_eq!(output.state().status, Status::Interrupted);
        assert_eq!(output.state().position_frames, 20_000);
    }
}

#[test]
fn pause_returns_the_position_actually_delivered_and_play_resumes_there() {
    let witness = WitnessBackend::new(44_100, 1).paced(441, Duration::from_millis(10));
    let output = output_with(&witness);
    output.load(Box::new(counting(400_000))).unwrap();
    output.play(Some(1_000)).unwrap();
    wait_for("lecture", || witness.recorded().len() >= 10_000);
    output.pause();
    let state = output.state();
    assert_eq!(state.status, Status::Paused);
    // Trames réellement livrées avant la rampe : le motif encode la position.
    let recorded = witness.recorded();
    let lead = recorded.iter().position(|s| *s != 0.0).unwrap() - 1;
    // Les 88 premières trames sont la rampe d'entrée, vérifiée valeur par valeur ; le corps est
    // ensuite exact et compte les trames livrées.
    assert_resumed_at(&recorded[lead..], 1_000);
    let body = &recorded[lead + FADE_IN_FRAMES_44K..];
    let delivered = FADE_IN_FRAMES_44K as u64
        + body
            .iter()
            .enumerate()
            .take_while(|(index, value)| {
                **value == encoded(1_000 + (FADE_IN_FRAMES_44K + *index) as u64)
            })
            .count() as u64;
    assert!(delivered >= 10_000 - 441 - lead as u64);
    assert_eq!(state.position_frames, 1_000 + delivered);
    // La reprise repart exactement de là (la rampe d'extinction est d'abord laissée finir).
    std::thread::sleep(Duration::from_millis(150));
    witness.clear_recording();
    output.play(None).unwrap();
    wait_for("reprise", || witness.recorded().iter().any(|s| *s != 0.0));
    let resumed = witness.recorded();
    // La première trame de la rampe est nulle : la première valeur non nulle est la trame 1.
    let first = resumed.iter().position(|s| *s != 0.0).unwrap();
    assert_resumed_at(&resumed[first - 1..], state.position_frames);
    output.stop();
    assert_eq!(output.state().position_frames, 0);
}

#[test]
fn seek_while_paused_moves_the_position_and_seek_while_playing_restarts_there() {
    let witness = WitnessBackend::new(44_100, 1).paced(441, Duration::from_millis(5));
    let output = output_with(&witness);
    output.load(Box::new(counting(400_000))).unwrap();
    output.seek(5_000).unwrap();
    assert_eq!(output.state().position_frames, 5_000);
    assert!(matches!(
        output.seek(400_001),
        Err(OutputError::OutOfRange { .. })
    ));
    output.play(None).unwrap();
    wait_for("début de lecture", || {
        witness.recorded().iter().any(|s| *s != 0.0)
    });
    witness.clear_recording();
    output.seek(200_000).unwrap();
    // Attente déclarée : la nouvelle génération commence à zéro (fondu d'entrée de 2 ms, après
    // l'extinction de l'ancienne). Sa première trame est repérée par la trame 1 de la rampe,
    // valeur propre à la cible (le motif est périodique, mais la rampe y est lue en entier).
    let marker_value = encoded(200_001) * fade_in_gain(1, FADE_IN_FRAMES_44K);
    wait_for("lecture après le saut", || {
        let after = witness.recorded();
        after
            .iter()
            .position(|s| s.to_bits() == marker_value.to_bits())
            .is_some_and(|at| after.len() >= at + 300)
    });
    let after = witness.recorded();
    let at = after
        .iter()
        .position(|s| s.to_bits() == marker_value.to_bits())
        .unwrap();
    assert_resumed_at(&after[at - 1..], 200_000);
    output.stop();
}

#[test]
fn the_anchor_gives_a_position_that_follows_the_card() {
    let witness = WitnessBackend::new(48_000, 2).paced(480, Duration::from_millis(10));
    let output = output_with(&witness);
    output
        .load(Box::new(Wave::new(2, 4_000_000, Box::new(|_, _, _| 0.1))))
        .unwrap();
    output.play(Some(0)).unwrap();
    wait_for("lecture", || witness.recorded().len() >= 48_000);
    let first = output.state();
    let card_first = witness.recorded().len() / 2;
    std::thread::sleep(Duration::from_millis(1_000));
    let second = output.state();
    let card_second = witness.recorded().len() / 2;
    let anchor = second.anchor.clone().expect("ancre");
    assert!(first.position_frames < second.position_frames);
    // La position interpolée suit les trames réellement tirées par la carte (48 kHz -> ligne de
    // temps à 44,1 kHz) : une erreur de fréquence donnerait 3 840 trames d'écart sur 1 s.
    // Tolérance : 5 périodes (un tirage glissé entre `state()` et `recorded()`, l'extrapolation).
    let advanced = (second.position_frames - first.position_frames) as f64;
    let card = (card_second - card_first) as f64 * 44_100.0 / 48_000.0;
    assert!(
        (advanced - card).abs() < 5.0 * 441.0,
        "avancé {advanced}, carte {card}"
    );
    // L'horloge murale ne sert que de borne haute : jamais en avance (une période de marge).
    let wall = (second.now_ns - first.now_ns) as f64 * 44_100.0 / 1e9;
    assert!(
        advanced < wall + 2.0 * 441.0,
        "avancé {advanced}, horloge {wall}"
    );
    assert_eq!(anchor.generation, second.generation);
    assert_eq!(
        interpolate(&anchor, anchor.presentation_ns, 48_000),
        anchor.position_frames
    );
    output.stop();
}

/// Pilote lent : 40 ms annoncés pour des tampons de 10 ms. L'ancre la plus récente est celle d'un
/// tampon pas encore audible : la position lue est la trame en cours de présentation (une
/// période près), pas celle du tampon en file.
#[test]
fn a_slow_driver_does_not_make_the_cursor_run_ahead_of_the_sound() {
    let witness = WitnessBackend::new(44_100, 1).with_latency(Duration::from_millis(40));
    let output = output_with(&witness);
    output.load(Box::new(counting(4_000_000))).unwrap();
    output.play(Some(0)).unwrap();
    wait_for("file", || output.state().queued_frames >= 44_100);
    // Une génération neuve ne descend jamais sous son début (aucun tampon n'est encore audible).
    witness.pull(441);
    assert_eq!(output.state().position_frames, 0);
    for _ in 0..19 {
        witness.pull(441);
    }
    let state = output.state();
    let anchor = state.anchor.clone().expect("ancre");
    // Dernier tampon : trames 8 379..8 820, présenté 40 ms après l'appel, donc pas encore audible.
    assert_eq!(anchor.position_frames, 19 * 441);
    // Trame en cours de présentation : celle du tampon ancre moins 40 ms de lecture (1 764).
    let presented = 19 * 441 - 1_764;
    assert!(
        state.position_frames.abs_diff(presented) <= 441,
        "position {} pour une trame présentée {presented}",
        state.position_frames
    );
    output.stop();
}

#[test]
fn interpolation_converts_device_frames_to_timeline_frames() {
    let anchor = AnchorState {
        generation: 1,
        position_frames: 1_000,
        presentation_ns: 2_000_000_000,
        generation_start_frames: 0,
        available_until_frames: 50_000,
        direction: Direction::Forward,
        rate: 1,
    };
    // Une seconde plus tard : 44 100 trames de ligne de temps, quelle que soit la fréquence.
    assert_eq!(interpolate(&anchor, 3_000_000_000, 48_000), 1_000 + 44_100);
    assert_eq!(interpolate(&anchor, 3_000_000_000, 44_100), 1_000 + 44_100);
    // Avant l'instant de présentation, la position recule d'autant (lecture continue), sans
    // descendre sous le début de la génération.
    let ahead = AnchorState {
        position_frames: 30_000,
        generation_start_frames: 900,
        ..anchor
    };
    // Une demi-seconde avant la présentation : 22 050 trames de ligne de temps plus tôt.
    assert_eq!(interpolate(&ahead, 1_500_000_000, 48_000), 30_000 - 22_050);
    assert_eq!(interpolate(&ahead, 1_000_000_000, 48_000), 900);
    assert_eq!(interpolate(&ahead, 0, 48_000), 900);
}

/// Même fixture que `scripts/audioPositionClock.test.mjs` : le portage JS de `interpolate` et
/// l'original rendent les mêmes positions (attendus écrits à la main dans la fixture).
#[test]
fn interpolation_matches_the_shared_fixture() {
    let fixture: serde_json::Value = serde_json::from_str(include_str!(
        "../../../../scripts/fixtures/audio-anchor-interpolation.json"
    ))
    .expect("fixture lisible");
    let cases = fixture["cases"].as_array().expect("cas");
    assert!(cases.len() >= 10);
    for case in cases {
        let name = case["name"].as_str().unwrap();
        let field = |value: &serde_json::Value, key: &str| value[key].as_u64().unwrap();
        let raw = &case["anchor"];
        // Les cas sans `direction` ni `rate` sont en avant, ×1.
        let direction = match raw["direction"].as_str() {
            Some("reverse") => Direction::Reverse,
            _ => Direction::Forward,
        };
        let anchor = AnchorState {
            generation: 1,
            position_frames: field(raw, "positionFrames"),
            presentation_ns: field(raw, "presentationNs"),
            generation_start_frames: field(raw, "generationStartFrames"),
            available_until_frames: field(raw, "availableUntilFrames"),
            direction,
            rate: raw["rate"].as_u64().unwrap_or(1) as u32,
        };
        let rate = case["deviceRate"].as_u64().unwrap() as u32;
        assert_eq!(
            interpolate(&anchor, field(case, "nowNs"), rate),
            field(case, "expected"),
            "{name}"
        );
    }
}

// ---------------------------------------------------------------------------
// Veille, perte de route, sortie par défaut
// ---------------------------------------------------------------------------

#[test]
fn a_lost_device_invalidates_releases_the_stream_and_waits_for_an_explicit_play() {
    let witness = WitnessBackend::new(44_100, 1).paced(441, Duration::from_millis(5));
    let output = output_with(&witness);
    output.load(Box::new(counting(4_000_000))).unwrap();
    output.play(Some(0)).unwrap();
    wait_for("lecture", || witness.recorded().len() >= 8_000);
    witness.lose_device();
    wait_for("flux relâché", || !witness.is_open());
    let state = output.state();
    assert_eq!(state.status, Status::Interrupted);
    assert!(state.position_frames > 0);
    // Aucun son ne repart tout seul.
    assert_eq!(witness.pull(441).len(), 0);
    assert_eq!(witness.opens(), 1);
    let at = state.position_frames;
    // Le premier Play explicite rouvre et reprend à la position gardée.
    witness.clear_recording();
    output.play(None).unwrap();
    assert_eq!(witness.opens(), 2);
    wait_for("reprise", || witness.recorded().iter().any(|s| *s != 0.0));
    let resumed = witness.recorded();
    let first = resumed.iter().position(|s| *s != 0.0).unwrap();
    wait_for("rampe complète", || {
        witness.recorded().len() >= first + 200
    });
    assert_resumed_at(&witness.recorded()[first - 1..], at);
    output.stop();
}

#[test]
fn a_detected_suspend_behaves_like_a_lost_device() {
    let witness = WitnessBackend::new(44_100, 1).paced(441, Duration::from_millis(5));
    let output = output_with(&witness);
    output.load(Box::new(counting(4_000_000))).unwrap();
    output.play(Some(0)).unwrap();
    wait_for("lecture", || witness.recorded().len() >= 8_000);
    output.on_suspend();
    assert!(!witness.is_open());
    assert_eq!(output.state().status, Status::Interrupted);
    // Rien ne joue sans geste.
    let silent = witness.recorded().len();
    std::thread::sleep(Duration::from_millis(50));
    assert_eq!(witness.recorded().len(), silent);
    output.play(None).unwrap();
    assert_eq!(output.state().status, Status::Playing);
    output.stop();
}

#[test]
fn the_default_route_is_resolved_at_each_play() {
    let witness = WitnessBackend::new(44_100, 1).paced(441, Duration::from_millis(5));
    let output = output_with(&witness);
    output
        .load(Box::new(Wave::new(1, 400_000, Box::new(|_, _, _| 0.2))))
        .unwrap();
    output.play(Some(0)).unwrap();
    assert_eq!(output.state().route.as_deref(), Some("witness-default"));
    output.pause();
    // Même route : le flux reste ouvert, aucune réouverture.
    output.play(None).unwrap();
    assert_eq!(witness.opens(), 1);
    output.pause();
    witness.set_route("casque");
    output.play(None).unwrap();
    assert_eq!(witness.opens(), 2);
    assert_eq!(output.state().route.as_deref(), Some("casque"));
    output.stop();
}

#[test]
fn explicit_play_rechecks_the_route_even_while_playing() {
    let witness = WitnessBackend::new(44_100, 1);
    let output = output_with(&witness);
    output.load(Box::new(counting(400_000))).unwrap();
    output.play(Some(1_000)).unwrap();
    witness.set_route("casque");
    output.play(None).unwrap();
    assert_eq!(output.state().route.as_deref(), Some("casque"));
}

#[test]
fn route_change_without_driver_error_stops_until_play() {
    let witness = WitnessBackend::new(44_100, 1);
    let output = AudioOutput::new(Arc::new(witness.clone()));
    output.load(Box::new(counting(400_000))).unwrap();
    output.play(Some(1_000)).unwrap();
    wait_for("file", || output.state().queued_frames >= 100);
    witness.pull(100);
    witness.set_route("casque");
    wait_for("ancienne route fermée", || !witness.is_open());
    assert_eq!(output.state().status, Status::Interrupted);
    assert_eq!(output.state().position_frames, 1_100);
    output.seek(2_000).unwrap();
    assert!(witness.pull(100).is_empty());
    output.play(None).unwrap();
    wait_for("nouvelle route", || output.state().queued_frames >= 200);
    assert_resumed_at(&witness.pull(200), 2_000);
}

#[cfg(windows)]
#[test]
fn native_suspend_mutes_even_with_the_guard_delayed_and_a_pending_seek() {
    let witness = WitnessBackend::new(44_100, 1);
    let output = output_with(&witness);
    output.load(Box::new(counting(400_000))).unwrap();
    output.play(Some(1_000)).unwrap();
    wait_for("file", || output.state().queued_frames >= 200);
    assert_eq!(witness.pull(100)[99], encoded(1_099));
    output.seek(2_000).unwrap();
    let delayed_guard = output.lock();
    output.native_suspend(1);
    output.native_resume(2);
    assert_eq!(witness.pull(400), vec![0.0; 400]);
    drop(delayed_guard);
    output.seek(3_000).unwrap();
    assert_eq!(output.state().status, Status::Interrupted);
    assert!(!witness.is_open());
    output.play(None).unwrap();
    wait_for("reprise", || output.state().queued_frames >= 200);
    assert_resumed_at(&witness.pull(200), 3_000);
}

#[test]
fn driver_incident_counts_even_with_a_full_queue() {
    let witness = WitnessBackend::new(44_100, 1);
    let output = output_with(&witness);
    output.load(Box::new(counting(400_000))).unwrap();
    output.play(None).unwrap();
    wait_for("file pleine", || output.state().queued_frames == 44_100 * 4);
    witness.xrun();
    assert_eq!(output.state().underrun_frames, 0);
    assert_eq!(output.state().driver_xruns, 1);
}

#[test]
fn second_invalidation_does_not_cut_the_ramp() {
    let witness = WitnessBackend::new(44_100, 1);
    let output = output_with(&witness);
    output
        .load(Box::new(Wave::new(1, 400_000, Box::new(|_, _, _| 0.5))))
        .unwrap();
    output.play(None).unwrap();
    wait_for("file", || output.state().queued_frames >= 100);
    assert_eq!(witness.pull(1), [0.5]);
    output.stop();
    let mut ramp = witness.pull(50);
    output.seek(2_000).unwrap();
    ramp.extend(witness.pull(FADE_FRAMES_44K - 50));
    for (i, sample) in ramp.into_iter().enumerate() {
        assert_eq!(
            sample,
            0.5 * (FADE_FRAMES_44K - i) as f32 / FADE_FRAMES_44K as f32
        );
    }
    assert_eq!(witness.pull(10), vec![0.0; 10]);
}

#[test]
fn route_invalidation_waits_for_the_ramp_before_closing() {
    let witness = WitnessBackend::new(44_100, 1);
    let output = output_with(&witness);
    output
        .load(Box::new(Wave::new(1, 400_000, Box::new(|_, _, _| 0.5))))
        .unwrap();
    output.play(None).unwrap();
    wait_for("file", || output.state().queued_frames >= 100);
    assert_eq!(witness.pull(1), [0.5]);
    let generation = output.shared.generation.load(Ordering::Acquire);
    std::thread::scope(|scope| {
        scope.spawn(|| output.interrupt_stream());
        wait_for("invalidation", || {
            output.shared.generation.load(Ordering::Acquire) != generation
        });
        assert_eq!(witness.pull(50)[0], 0.5);
        assert!(witness.is_open());
        let tail = witness.pull(FADE_FRAMES_44K - 50);
        assert_eq!(tail.last(), Some(&(0.5 / FADE_FRAMES_44K as f32)));
    });
    assert!(!witness.is_open());
}

#[test]
fn a_refused_open_is_an_error_and_leaves_the_transport_stopped() {
    let witness = WitnessBackend::new(44_100, 1);
    let output = output_with(&witness);
    output
        .load(Box::new(Wave::new(1, 1_000, Box::new(|_, _, _| 0.2))))
        .unwrap();
    witness.fail_next_open();
    assert!(matches!(output.play(Some(0)), Err(OutputError::Backend(_))));
    assert_eq!(output.state().status, Status::Stopped);
    output.play(Some(0)).unwrap();
    output.stop();
}

#[test]
fn nothing_loaded_is_a_clean_error() {
    let output = output_with(&WitnessBackend::new(44_100, 2));
    assert!(matches!(output.play(None), Err(OutputError::NotLoaded)));
    assert!(matches!(output.seek(1), Err(OutputError::NotLoaded)));
    output.pause();
    output.stop();
    assert_eq!(output.state().status, Status::Stopped);
}

// ---------------------------------------------------------------------------
// Fréquence du périphérique : convertisseur continu
// ---------------------------------------------------------------------------

#[test]
fn a_48_khz_device_gets_a_continuous_conversion_without_seams() {
    let sine = |frame: u64, rate: f64| {
        (frame as f64 * 1_000.0 * std::f64::consts::TAU / rate).sin() as f32 * 0.5
    };
    let witness = WitnessBackend::new(48_000, 1);
    let output = output_with(&witness);
    let mut wave = Wave::new(
        1,
        44_100 * 3,
        Box::new(move |_, frame, _| sine(frame, 44_100.0)),
    );
    wave.chunk = 2_205;
    output.load(Box::new(wave)).unwrap();
    let delivered = delivered_after_play(&output, &witness, 0, 48_000 * 3);
    let mut worst = 0.0_f32;
    let mut worst_at_seam = 0.0_f32;
    for (index, value) in delivered.iter().enumerate().take(48_000 * 3 - 200).skip(16) {
        let error = (value - sine(index as u64, 48_000.0)).abs();
        worst = worst.max(error);
        // Une jonction de morceau tombe tous les 2 205 trames d'entrée (2 400 en sortie).
        let seam = index % 2_400;
        if !(8..2_392).contains(&seam) {
            worst_at_seam = worst_at_seam.max(error);
        }
    }
    let db = |v: f32| 20.0 * f64::from(v).max(1e-12).log10();
    assert!(db(worst) < -70.0, "{} dBFS", db(worst));
    assert!(
        db(worst_at_seam) < -70.0,
        "{} dBFS aux jonctions",
        db(worst_at_seam)
    );
    assert_eq!(output.state().device_rate, Some(48_000));
    assert_eq!(output.state().underrun_frames, 0);
}

// ---------------------------------------------------------------------------
// Avec le vrai ffmpeg et les vrais fournisseurs de l'atelier
// ---------------------------------------------------------------------------

fn write_wav(path: &std::path::Path, seconds: u32) {
    let rate = 44_100_u32;
    let mut data = Vec::new();
    for n in 0..rate * seconds {
        let angle = f64::from(n) * 440.0 * std::f64::consts::TAU / f64::from(rate);
        data.extend_from_slice(&((angle.sin() * 0.4 * 32_767.0) as i16).to_le_bytes());
    }
    let mut file = Vec::new();
    file.extend_from_slice(b"RIFF");
    file.extend_from_slice(&(36 + data.len() as u32).to_le_bytes());
    file.extend_from_slice(b"WAVEfmt ");
    file.extend_from_slice(&16_u32.to_le_bytes());
    file.extend_from_slice(&1_u16.to_le_bytes());
    file.extend_from_slice(&1_u16.to_le_bytes());
    file.extend_from_slice(&rate.to_le_bytes());
    file.extend_from_slice(&(rate * 2).to_le_bytes());
    file.extend_from_slice(&2_u16.to_le_bytes());
    file.extend_from_slice(&16_u16.to_le_bytes());
    file.extend_from_slice(b"data");
    file.extend_from_slice(&(data.len() as u32).to_le_bytes());
    file.extend_from_slice(&data);
    std::fs::write(path, file).unwrap();
}

#[test]
fn the_real_providers_deliver_the_bits_of_mixer_window_to_the_callback() {
    let ffmpeg = get_ffmpeg_path().expect("FFmpeg requis");
    let dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("target")
        .join(format!("audio-output-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();
    let wav = dir.join("tone.wav");
    write_wav(&wav, 4);
    let cancelled = AtomicBool::new(false);
    let recipe = recipe_session::recipe_from_files(&[wav], false, &ffmpeg, &cancelled)
        .expect("recette d'essai");
    let cache = Arc::new(
        WorkCache::open(
            dir.join("work"),
            &ffmpeg,
            CacheConfig::default(),
            system_free_space(),
        )
        .unwrap(),
    );
    let resolve = |source: &Source| Some(std::path::PathBuf::from(&source.path));

    // Référence : Mixer::window sur le même fournisseur composé, sans transport.
    let start = 40_000;
    let reference = {
        let mixer = Mixer::new(&recipe).unwrap();
        let mut window = mixer.window(start..recipe.length).unwrap();
        let mut provider = WorkProvider::new(&cache, &ffmpeg, resolve, &cancelled);
        let mut all = Vec::new();
        let mut chunk = Vec::new();
        while window
            .next_chunk(&mut provider, &mut chunk)
            .unwrap()
            .is_some()
        {
            all.extend_from_slice(&chunk);
        }
        all
    };
    let channels = Mixer::new(&recipe).unwrap().channels();
    assert_eq!(channels, 1);
    assert_eq!(reference.len() as u64, recipe.length - start);

    let witness = WitnessBackend::new(44_100, 1);
    let output = output_with(&witness);
    assert!(cache.wait_idle(Duration::from_secs(5)));
    let before_load = cache.acquisitions();
    let session = RecipeSession::new(recipe, ffmpeg, cache.clone(), Arc::new(resolve)).unwrap();
    output.load(Box::new(session)).unwrap();
    assert_eq!(cache.acquisitions(), before_load + 1);
    let delivered = delivered_after_play(&output, &witness, start, reference.len());
    assert_fade_in_then_exact_body(&delivered, &reference, 1, "fournisseurs réels");
    assert_eq!(output.state().underrun_frames, 0);
    let _ = delivered_after_play(&output, &witness, start + 400, 500);
    output.seek(start + 1_000).unwrap();
    wait_for("fin du rendu après seek", || {
        output.shared.finished.load(Ordering::Acquire)
            == u64::from(output.shared.generation.load(Ordering::Acquire)) + 1
    });
    let after_seek = witness.pull(FADE_FRAMES_44K + 500);
    assert_fade_in_then_exact_body(
        &after_seek[FADE_FRAMES_44K..],
        &reference[1_000..1_500],
        1,
        "après le saut",
    );
    assert_eq!(cache.acquisitions(), before_load + 1);
    drop(output);
    drop(cache);
    let _ = std::fs::remove_dir_all(&dir);
}

// ---------------------------------------------------------------------------
// Fondu d'entrée de 2 ms
// ---------------------------------------------------------------------------

#[test]
fn a_play_or_seek_in_the_middle_ramps_in_over_two_milliseconds_on_every_channel() {
    let witness = WitnessBackend::new(44_100, 2);
    let output = output_with(&witness);
    output
        .load(Box::new(Wave::new(
            2,
            400_000,
            Box::new(|_, _, c| 0.5 - c as f32 * 0.25),
        )))
        .unwrap();
    output.play(Some(10_000)).unwrap();
    wait_for("file", || output.state().queued_frames >= 400);
    let entry = witness.pull(200);
    for (k, frame) in entry.chunks_exact(2).enumerate() {
        let gain = if k < FADE_IN_FRAMES_44K {
            k as f32 / 88.0
        } else {
            1.0
        };
        assert_eq!(frame, [0.5 * gain, 0.25 * gain], "trame {k}");
    }
    // Un saut en lecture : extinction de la voix précédente, puis nouvelle rampe d'entrée.
    output.seek(50_000).unwrap();
    wait_for("file", || output.state().queued_frames >= 600);
    let jump = witness.pull(FADE_FRAMES_44K + 200);
    let after = &jump[FADE_FRAMES_44K * 2..];
    assert_eq!(&after[..2], [0.0, 0.0]);
    assert_eq!(&after[2..4], [0.5 / 88.0, 0.25 / 88.0]);
    assert_eq!(&after[FADE_IN_FRAMES_44K * 2..][..2], [0.5, 0.25]);
    // Du début du son, aucune rampe : le son est tel que le rendu le donne.
    output.stop();
    witness.pull(FADE_FRAMES_44K + 10);
    output.play(Some(0)).unwrap();
    wait_for("file", || output.state().queued_frames >= 20);
    assert_eq!(&witness.pull(2)[..2], [0.5, 0.25]);
    output.stop();
}

// ---------------------------------------------------------------------------
// Débranchement du casque : pause, sortie par défaut du système
// ---------------------------------------------------------------------------

#[test]
fn unplugging_the_headphones_pauses_and_the_new_default_output_takes_over_on_play() {
    let witness = WitnessBackend::new(44_100, 1).paced(441, Duration::from_millis(5));
    let output = AudioOutput::new(Arc::new(witness.clone()));
    output.load(Box::new(counting(4_000_000))).unwrap();
    output.play(Some(0)).unwrap();
    wait_for("lecture", || witness.recorded().len() >= 8_000);
    // Le casque part : la sortie par défaut devient les haut-parleurs et le flux est perdu.
    witness.set_route("haut-parleurs");
    witness.lose_device();
    wait_for("ancienne sortie relâchée", || !witness.is_open());
    let state = output.state();
    assert_eq!(state.status, Status::Interrupted, "en pause, pas un arrêt");
    assert!(state.position_frames >= 8_000 - 441 * 2);
    // Rien ne sort sur les haut-parleurs sans geste.
    std::thread::sleep(Duration::from_millis(40));
    assert!(!witness.is_open());
    assert_eq!(witness.opens(), 1);
    // Play explicite : la sortie par défaut du moment, au point où la pause a laissé le son.
    let at = state.position_frames;
    witness.clear_recording();
    output.play(None).unwrap();
    assert_eq!(output.state().route.as_deref(), Some("haut-parleurs"));
    assert_eq!(witness.opens(), 2);
    wait_for("reprise", || witness.recorded().len() >= 400);
    let resumed = witness.recorded();
    let first = resumed.iter().position(|s| *s != 0.0).unwrap();
    assert_resumed_at(&resumed[first - 1..], at);
    output.stop();
}
#[cfg(windows)]
#[test]
fn a_guard_tick_between_native_suspend_and_sleep_preserves_the_first_play() {
    let witness = WitnessBackend::new(44_100, 1);
    let output = output_with(&witness);
    output.load(Box::new(counting(400_000))).unwrap();
    output.play(Some(0)).unwrap();
    let epoch = output.suspend_epoch();
    let mut detector = super::sleep_clock::SleepDetector::default();
    let at = |running, elapsed| super::sleep_clock::Clocks {
        running: Duration::from_millis(running),
        elapsed: Duration::from_millis(elapsed),
    };
    let mut tick = |clocks| super::suspend::observe_sleep(&output, &mut detector, || Some(clocks));
    tick(at(1_000, 1_000));
    output.native_suspend(1);
    tick(at(1_250, 1_250));
    output.native_resume(2);
    output.play(None).unwrap();
    tick(at(1_500, 61_500));
    assert_eq!(output.suspend_epoch(), epoch + 1);
    wait_for("reprise", || output.state().queued_frames >= 200);
    assert_eq!(output.state().status, Status::Playing);
    assert!(witness.pull(200).iter().any(|&sample| sample != 0.0));
}
