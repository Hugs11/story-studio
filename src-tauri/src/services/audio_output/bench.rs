//! Banc natif N : gestes réels sur le vrai périphérique, horodatés à l'horloge
//! de la capture loopback (QPC, unités de 100 ns). Lancé par `bench/audio-output-n/run.mjs`
//! (qui démarre la capture, appelle ce test, puis analyse) ; jamais dans la suite courante
//! (`#[ignore]`).
//!
//! Variables : `SS_BENCH_STEP`, `SS_BENCH_OUT` (dossier de sortie), `SS_BENCH_MEDIA`
//! (fichiers, séparés par `;`), `SS_BENCH_TRIALS`, `SS_BENCH_SECONDS`, `SS_BENCH_START`
//! (trame de départ), `SS_BENCH_LAYERS` (`1` : sources superposées).
//!
//! La sortie réelle est enveloppée par une prise (`Tap`) qui garde les trames
//! livrées au rappel et l'instant de présentation de chaque tampon : c'est la référence
//! exacte de la soustraction de captures (même fréquence que la capture).

use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde_json::json;

use super::backend::{CallbackFactory, EventSink, OpenedStream, OutputBackend, OutputFailure};
use super::*;
use crate::services::audio_workshop::provider::{cache::system_free_space, CacheConfig, WorkCache};
use crate::services::audio_workshop::recipe::{Recipe, Source};
use crate::support::ffmpeg::get_ffmpeg_path;

#[cfg(windows)]
pub(super) use super::probe_clock::counter_100ns;
pub(super) use super::probe_clock::qpc_100ns;

const MARKER_SLOT: u64 = 882; // 20 ms à 44,1 kHz

struct Markers {
    pilot: Vec<f32>,
    tones: [Vec<f32>; 3],
}

impl Markers {
    fn new() -> Self {
        let wave = |hz: f64, length: u32, amplitude: f32| {
            (0..length)
                .map(|i| {
                    (f64::from(i) * hz * std::f64::consts::TAU / 44_100.0).cos() as f32 * amplitude
                })
                .collect()
        };
        Self {
            pilot: wave(441.0, 100, 0.07),
            tones: [2200.0, 1000.0, 1600.0].map(|hz| wave(hz, MARKER_SLOT as u32, 0.22)),
        }
    }

    fn sample(&self, frame: u64) -> f32 {
        let second = frame / 44_100;
        let intra_second = frame % 44_100;
        let scrambled = (frame as u32).wrapping_mul(0x9e37_79b9).rotate_left(11);
        let mut value = self.pilot[frame as usize % 100] + (scrambled >> 22) as f32 / 131_072.0;
        if let Some(offset) = intra_second.checked_sub(4_410) {
            let slot = offset / MARKER_SLOT;
            if slot <= 10 {
                let tone = if slot == 0 {
                    0
                } else {
                    1 + ((second >> (slot - 1)) & 1) as usize
                };
                value += self.tones[tone][(offset % MARKER_SLOT) as usize];
            }
        }
        value
    }

    /// Premières erreurs (rang de trame, bits obtenus, bits attendus) : diagnostic seulement.
    fn error_details(
        &self,
        samples: &[f32],
        channels: usize,
        first: u64,
        room: usize,
    ) -> Vec<[u64; 3]> {
        samples
            .chunks_exact(channels)
            .enumerate()
            .filter_map(|(index, frame)| {
                let expected = self.sample(first + index as u64);
                frame
                    .iter()
                    .take(2)
                    .find(|sample| sample.to_bits() != expected.to_bits())
                    .map(|sample| {
                        [
                            first + index as u64,
                            u64::from(sample.to_bits()),
                            u64::from(expected.to_bits()),
                        ]
                    })
            })
            .take(room)
            .collect()
    }

    fn count_errors(&self, samples: &[f32], channels: usize, first: u64) -> u64 {
        samples
            .chunks_exact(channels)
            .enumerate()
            .filter(|(index, frame)| {
                let expected = self.sample(first + *index as u64);
                frame
                    .iter()
                    .take(2)
                    .any(|sample| sample.to_bits() != expected.to_bits())
            })
            .count() as u64
    }
}

struct MarkerSession {
    markers: Arc<Markers>,
    length: u64,
}

impl PcmSession for MarkerSession {
    fn channels(&self) -> usize {
        1
    }
    fn length(&self) -> u64 {
        self.length
    }
    fn prepare(&mut self, _: &AtomicBool) -> Result<(), OutputError> {
        Ok(())
    }
    fn render(
        &mut self,
        mut start: u64,
        cancelled: &AtomicBool,
        sink: &mut dyn FnMut(&[f32]) -> bool,
    ) -> Result<(), OutputError> {
        let mut block = Vec::with_capacity(2_205);
        while start < self.length && !cancelled.load(Ordering::Acquire) {
            let end = (start + 2_205).min(self.length);
            block.clear();
            block.extend((start..end).map(|index| self.markers.sample(index)));
            if !sink(&block) {
                break;
            }
            start = end;
        }
        Ok(())
    }
}

#[test]
fn content_markers_detect_lost_and_duplicated_frames_without_silence() {
    let markers = Markers::new();
    let start = 44_095;
    let data: Vec<_> = (start..start + 100)
        .map(|frame| markers.sample(frame))
        .collect();
    assert_eq!(markers.count_errors(&data, 1, start), 0);
    let mut lost = data.clone();
    lost.remove(5);
    assert_eq!(markers.count_errors(&lost, 1, start), 94);
    let mut duplicated = data.clone();
    duplicated.insert(6, data[5]);
    assert_eq!(markers.count_errors(&duplicated, 1, start), 95);
}
/// Preuve que le moteur n'altère pas les marqueurs : la sortie temoin (meme moteur, meme
/// session de marqueurs, meme comparaison binaire que le banc) tiree plus vite que le temps reel.
fn witness_marker_run(seconds: u64) -> (u64, u64, u64) {
    let witness = super::witness::WitnessBackend::new(SOURCE_RATE, 2);
    let output = AudioOutput::with_guard(Arc::new(witness.clone()), false);
    let markers = Arc::new(Markers::new());
    let length = (seconds + 3) * u64::from(SOURCE_RATE);
    output
        .load(Box::new(MarkerSession {
            markers: markers.clone(),
            length,
        }))
        .unwrap();
    output.play(Some(0)).unwrap();
    let wanted = seconds * u64::from(SOURCE_RATE);
    let (mut checked, mut errors) = (0_u64, 0_u64);
    let started = Instant::now();
    while checked < wanted {
        assert!(
            started.elapsed() < Duration::from_secs(900),
            "temoin trop lent"
        );
        let queued = output.state().queued_frames;
        if queued < 441 {
            std::thread::sleep(Duration::from_micros(200));
            continue;
        }
        let pulled = witness.pull(queued.min(4_410).min((wanted - checked) as usize));
        errors += markers.count_errors(&pulled, 2, checked);
        checked += (pulled.len() / 2) as u64;
    }
    (checked, errors, output.state().underrun_frames)
}

#[test]
fn the_engine_delivers_every_marker_frame_bit_for_bit_on_the_witness_output() {
    let (checked, errors, underruns) = witness_marker_run(60);
    assert_eq!((checked, errors, underruns), (60 * 44_100, 0, 0));
}

/// Meme duree que la campagne (600 s) : `cargo test --lib --release engine_delivers_600s -- --ignored`.
#[test]
#[ignore = "preuve longue (10 min de contenu, quelques secondes en release)"]
fn engine_delivers_600s_of_markers_with_zero_error() {
    let (checked, errors, underruns) = witness_marker_run(600);
    assert_eq!((checked, errors, underruns), (600 * 44_100, 0, 0));
}

struct TapInner {
    samples: Vec<f32>,
    /// (instant de présentation du tampon en 100 ns, trames du tampon, trames avant lui).
    log: Vec<(u64, u32, u64)>,
}

struct Tap {
    inner: Mutex<TapInner>,
    keep_samples: usize,
    /// Instant du geste attendu (0 = pas de recherche) et premier son relevé après lui.
    armed: AtomicU64,
    found: AtomicU64,
    /// Trames livrées au total (tous tampons) et rang de la première trame sonore trouvée.
    total_frames: AtomicU64,
    found_frame: AtomicU64,
    markers: Option<Arc<Markers>>,
    marker_limit: AtomicU64,
    marker_checked: AtomicU64,
    marker_errors: AtomicU64,
    /// Rang (dans le flux livre) de la premiere trame des marqueurs : pose une fois, jamais
    /// deplace par un geste ulterieur (l'arret rearme `armed` mais pas l'oracle).
    marker_origin: AtomicU64,
    /// Premieres erreurs et nombre d'erreurs par seconde de contenu (diagnostic de l'oracle).
    marker_error_log: Mutex<MarkerErrorLog>,
    /// Instant de presentation (pilote) de la derniere trame non nulle depuis le dernier geste.
    last_sound: AtomicU64,
}

/// Premieres erreurs (rang, bits obtenus, bits attendus) et nombre d'erreurs par seconde.
type MarkerErrorLog = (Vec<[u64; 3]>, std::collections::BTreeMap<u64, u64>);

const NO_ORIGIN: u64 = u64::MAX;
const ERROR_LOG_ROOM: usize = 64;

impl Tap {
    fn new(keep_samples: usize, markers: Option<Arc<Markers>>) -> Arc<Self> {
        Arc::new(Self {
            inner: Mutex::new(TapInner {
                samples: Vec::with_capacity(keep_samples),
                log: Vec::with_capacity(2_000_000),
            }),
            keep_samples,
            armed: AtomicU64::new(0),
            found: AtomicU64::new(0),
            total_frames: AtomicU64::new(0),
            found_frame: AtomicU64::new(0),
            markers,
            marker_limit: AtomicU64::new(0),
            marker_checked: AtomicU64::new(0),
            marker_errors: AtomicU64::new(0),
            marker_origin: AtomicU64::new(NO_ORIGIN),
            marker_error_log: Mutex::new((Vec::new(), Default::default())),
            last_sound: AtomicU64::new(0),
        })
    }

    /// `entered` : QPC a l'entree du rappel. L'instant de presentation d'une trame est celui du
    /// tampon donne par le pilote (`entered` + delai annonce, base de temps du geste) plus son rang.
    fn record(
        &self,
        entered: u64,
        out: &[f32],
        latency: Option<Duration>,
        channels: usize,
        rate: u32,
    ) {
        let present = entered + latency.map_or(0, |d| (d.as_nanos() / 100) as u64);
        let before = self
            .total_frames
            .fetch_add((out.len() / channels) as u64, Ordering::Relaxed);
        let armed = self.armed.load(Ordering::Acquire);
        let instant = |frame: u64| present + frame * 10_000_000 / u64::from(rate);
        if armed != 0 {
            if self.found.load(Ordering::Relaxed) == 0 {
                if let Some(index) = out.iter().position(|s| s.abs() > 0.002) {
                    let frame = (index / channels) as u64;
                    let at = instant(frame);
                    if at >= armed {
                        self.found_frame.store(before + frame, Ordering::Relaxed);
                        self.found.store(at, Ordering::Release);
                        if self.markers.is_some()
                            && self.marker_origin.load(Ordering::Relaxed) == NO_ORIGIN
                        {
                            self.marker_origin.store(before + frame, Ordering::Release);
                        }
                    }
                }
            }
            // Derniere trame non nulle (rampe d'extinction comprise).
            if let Some(index) = out.iter().rposition(|s| *s != 0.0) {
                let at = instant((index / channels) as u64);
                if at >= armed {
                    self.last_sound.fetch_max(at, Ordering::AcqRel);
                }
            }
        }
        if let Some(markers) = &self.markers {
            let origin = self.marker_origin.load(Ordering::Acquire);
            if rate == SOURCE_RATE && origin != NO_ORIGIN {
                let skip = origin.saturating_sub(before) as usize;
                let first = before.saturating_sub(origin);
                let count = (out.len() / channels).saturating_sub(skip).min(
                    self.marker_limit
                        .load(Ordering::Relaxed)
                        .saturating_sub(first) as usize,
                );
                if count > 0 {
                    let window = &out[skip * channels..(skip + count) * channels];
                    let errors = markers.count_errors(window, channels, first);
                    if errors > 0 {
                        if let Ok(mut log) = self.marker_error_log.try_lock() {
                            let room = ERROR_LOG_ROOM.saturating_sub(log.0.len());
                            let details =
                                markers.error_details(window, channels, first, usize::MAX);
                            for detail in &details {
                                *log.1.entry(detail[0] / 44_100).or_default() += 1;
                            }
                            log.0.extend(details.into_iter().take(room));
                        }
                    }
                    self.marker_errors.fetch_add(errors, Ordering::Relaxed);
                    self.marker_checked
                        .fetch_add(count as u64, Ordering::Relaxed);
                }
            }
        }
        if let Ok(mut inner) = self.inner.try_lock() {
            let frames = (out.len() / channels) as u32;
            if inner.log.len() < inner.log.capacity() {
                inner.log.push((present, frames, before));
            }
            let room = self.keep_samples.saturating_sub(inner.samples.len());
            let take = room.min(out.len());
            inner.samples.extend_from_slice(&out[..take]);
        }
    }

    fn arm(&self, at: u64) {
        self.last_sound.store(0, Ordering::Release);
        self.found.store(0, Ordering::Release);
        self.armed.store(at, Ordering::Release);
    }

    fn last_sound(&self) -> Option<u64> {
        match self.last_sound.load(Ordering::Acquire) {
            0 => None,
            at => Some(at),
        }
    }

    fn first_sound(&self) -> Option<u64> {
        match self.found.load(Ordering::Acquire) {
            0 => None,
            at => Some(at),
        }
    }
}

struct TapBackend {
    inner: CpalBackend,
    tap: Arc<Tap>,
}

impl OutputBackend for TapBackend {
    fn default_route(&self) -> Result<String, OutputFailure> {
        self.inner.default_route()
    }

    fn open(
        &self,
        preferred_rate: u32,
        factory: CallbackFactory,
        events: EventSink,
    ) -> Result<OpenedStream, OutputFailure> {
        let tap = self.tap.clone();
        let wrapped: CallbackFactory = Box::new(move |format| {
            let mut callback = factory(format);
            let tap = tap.clone();
            Box::new(move |out, latency| {
                let entered = qpc_100ns();
                callback(out, latency);
                tap.record(entered, out, latency, format.channels, format.sample_rate);
            })
        });
        // `SS_BENCH_RATE` : ouvrir à la fréquence du mélangeur système (référence de soustraction
        // exacte : trames livrées et capture à la même fréquence).
        let rate = env_u64("SS_BENCH_RATE", u64::from(preferred_rate)) as u32;
        self.inner.open(rate, wrapped, events)
    }
}

pub(super) struct Bench {
    out: PathBuf,
    pub(super) output: Arc<AudioOutput>,
    tap: Arc<Tap>,
    events: Vec<serde_json::Value>,
}

pub(super) fn env(name: &str) -> Option<String> {
    std::env::var(name).ok().filter(|v| !v.is_empty())
}

pub(super) fn env_u64(name: &str, default: u64) -> u64 {
    env(name).and_then(|v| v.parse().ok()).unwrap_or(default)
}

fn media() -> Vec<PathBuf> {
    env("SS_BENCH_MEDIA")
        .unwrap_or_default()
        .split(';')
        .filter(|p| !p.is_empty())
        .map(PathBuf::from)
        .collect()
}

fn pause_ms(ms: u64) {
    std::thread::sleep(Duration::from_millis(ms));
}

impl Bench {
    fn new(keep_seconds: u64) -> Self {
        let out = PathBuf::from(env("SS_BENCH_OUT").expect("SS_BENCH_OUT"));
        Self::with_backend(&out, keep_seconds, CpalBackend::system_default())
    }

    /// Banc sur un pilote donné (la sortie du système, ou un périphérique nommé : validation acoustique).
    pub(super) fn with_backend(
        out: &std::path::Path,
        keep_seconds: u64,
        inner: CpalBackend,
    ) -> Self {
        let out = out.to_path_buf();
        std::fs::create_dir_all(&out).unwrap();
        std::fs::write(out.join("pid.txt"), std::process::id().to_string()).unwrap();
        let markers = (env("SS_BENCH_STEP").as_deref() == Some("continuous"))
            .then(|| Arc::new(Markers::new()));
        let tap = Tap::new(keep_seconds as usize * 48_000 * 2, markers);
        let backend = Arc::new(TapBackend {
            inner,
            tap: tap.clone(),
        });
        Self {
            out,
            output: AudioOutput::new(backend),
            tap,
            events: Vec::new(),
        }
    }

    fn emit(&mut self, value: serde_json::Value) {
        self.events.push(value);
    }

    /// Ajoute a l'evenement du dernier geste les instants de presentation annonces par le
    /// pilote (premiere trame non silencieuse depuis le geste, derniere trame non nulle), dans
    /// la base de temps du geste. A appeler une fois l'effet du geste acheve.
    pub(super) fn annotate_driver(&mut self) {
        let first = self.tap.first_sound();
        let last = self.tap.last_sound();
        if let Some(serde_json::Value::Object(event)) = self.events.last_mut() {
            event.insert("firstPresented".into(), json!(first));
            event.insert("lastPresented".into(), json!(last));
        }
    }

    fn inspect() -> Result<Recipe, String> {
        let ffmpeg = get_ffmpeg_path()?;
        let layers = env("SS_BENCH_LAYERS").as_deref() == Some("1");
        recipe_session::recipe_from_files(&media(), layers, &ffmpeg, &AtomicBool::new(false))
            .map_err(|e| e.to_string())
    }

    fn load(&self, cache: &str) -> Result<(u64, Duration), String> {
        self.load_recipe(Self::inspect()?, cache, false)
    }

    fn load_recipe(
        &self,
        recipe: Recipe,
        cache: &str,
        direct: bool,
    ) -> Result<(u64, Duration), String> {
        let started = Instant::now();
        let ffmpeg = get_ffmpeg_path()?;
        let length = recipe.length;
        let resolve: recipe_session::Resolver = Arc::new(|s: &Source| Some(PathBuf::from(&s.path)));
        let session = if direct {
            RecipeSession::direct(recipe, ffmpeg, resolve)
        } else {
            let cache = Arc::new(
                WorkCache::open(
                    self.out.join(cache),
                    &ffmpeg,
                    CacheConfig::default(),
                    system_free_space(),
                )
                .map_err(|e| format!("{e:?}"))?,
            );
            RecipeSession::new(recipe, ffmpeg, cache, resolve)
        }
        .map_err(|e| e.to_string())?
        .with_chunk_frames(env_u64("SS_BENCH_CHUNK", 2_205) as usize);
        self.output
            .load(Box::new(session))
            .map_err(|e| e.to_string())?;
        Ok((length, started.elapsed()))
    }

    /// Geste horodaté : l'instant est relevé juste avant l'appel, comme le ferait la
    /// commande (l'IPC en plus ne se compte pas ici : environ 1 ms).
    pub(super) fn gesture(
        &mut self,
        step: &str,
        trial: u64,
        kind: &str,
        action: impl FnOnce(&AudioOutput),
    ) -> u64 {
        let t0 = qpc_100ns();
        self.tap.arm(t0);
        action(&self.output);
        let returned = qpc_100ns();
        self.emit(
            json!({"step": step, "trial": trial, "kind": kind, "t": t0, "returned": returned}),
        );
        t0
    }

    pub(super) fn finish(&self, summary: serde_json::Value) {
        let mut text = self
            .events
            .iter()
            .map(serde_json::Value::to_string)
            .collect::<Vec<_>>()
            .join("\n");
        text.push('\n');
        std::fs::write(self.out.join("events.jsonl"), text).unwrap();
        std::fs::write(self.out.join("summary.json"), summary.to_string()).unwrap();
        let inner = self.tap.inner.lock().unwrap();
        let bytes: Vec<u8> = inner.samples.iter().flat_map(|s| s.to_le_bytes()).collect();
        std::fs::write(self.out.join("tap.f32"), bytes).unwrap();
        let log: String = inner
            .log
            .iter()
            .map(|(t, n, b)| format!("{t},{n},{b}\n"))
            .collect();
        std::fs::write(self.out.join("tap.csv"), log).unwrap();
        std::fs::write(
            self.out.join("final-state.json"),
            serde_json::to_string(&self.output.state()).unwrap(),
        )
        .unwrap();
    }
}

fn wait_sound(bench: &Bench, within_ms: u64) -> Option<u64> {
    let deadline = Instant::now() + Duration::from_millis(within_ms);
    while Instant::now() < deadline {
        if let Some(at) = bench.tap.first_sound() {
            return Some(at);
        }
        std::thread::sleep(Duration::from_millis(1));
    }
    None
}

/// Geste → son chaud (Play, déplacement, J, L) et arrêt (Stop, K, invalidation).
/// Média : 10 s de silence puis 10 s de ton, en alternance (voir `run.mjs`).
fn step_gestures(bench: &mut Bench, stops: bool) {
    let trials = env_u64("SS_BENCH_TRIALS", 25);
    let (length, _) = bench.load("cache").expect("chargement");
    let at = |seconds: u64| seconds * 44_100;
    bench.output.warm().unwrap();
    for trial in 0..trials {
        if stops {
            for kind in ["stop", "k", "invalidate"] {
                // Dans le ton, puis le geste : le son doit s'éteindre.
                bench.output.play(Some(at(12))).unwrap();
                pause_ms(700);
                bench.gesture("stops", trial, kind, |o| match kind {
                    "stop" => o.stop(),
                    "k" => o.pause(),
                    _ => o.interrupt_stream(),
                });
                pause_ms(600);
                bench.annotate_driver();
                bench.output.stop();
                pause_ms(300);
            }
        } else {
            // Play : arrêté, la position est dans le ton.
            bench.output.stop();
            bench.output.seek(at(12)).unwrap();
            pause_ms(500);
            bench.gesture("gestures", trial, "play", |o| o.play(None).unwrap());
            pause_ms(700);
            bench.annotate_driver();
            bench.output.stop();
            // Déplacement, J, L : lecture dans le silence, saut vers le ton.
            for (kind, from, to) in [("seek", 5, 15), ("j", 25, 15), ("l", 5, 15)] {
                bench.output.play(Some(at(from))).unwrap();
                pause_ms(600);
                bench.gesture("gestures", trial, kind, |o| o.seek(at(to)).unwrap());
                pause_ms(700);
                bench.annotate_driver();
                bench.output.stop();
                pause_ms(300);
            }
        }
    }
    bench.output.stop();
    let step = if stops { "stops" } else { "gestures" };
    bench.finish(json!({"step": step, "trials": trials, "length": length}));
}

/// Lecture continue (raccords, continuité, curseur, charge) : le son joue `seconds`
/// secondes, l'état est relevé à 60 Hz.
fn step_continuous(bench: &mut Bench) {
    let seconds = env_u64("SS_BENCH_SECONDS", 20);
    let start = env_u64("SS_BENCH_START", 0);
    let length = if let Some(markers) = &bench.tap.markers {
        let length = (seconds + 3) * u64::from(SOURCE_RATE);
        bench
            .tap
            .marker_limit
            .store(seconds * u64::from(SOURCE_RATE), Ordering::Relaxed);
        bench
            .output
            .load(Box::new(MarkerSession {
                markers: markers.clone(),
                length,
            }))
            .unwrap();
        length
    } else {
        bench.load("cache").expect("chargement").0
    };
    bench.output.warm().unwrap();
    pause_ms(500);
    let t0 = bench.gesture("continuous", 0, "play", |o| o.play(Some(start)).unwrap());
    wait_sound(bench, 3_000);
    bench.annotate_driver();
    let first_sound_frame = bench.tap.found_frame.load(Ordering::Relaxed);
    let started = Instant::now();
    let mut cursor = Vec::new();
    // L'arrêt final ne doit pas tomber dans la fenetre verifiee : sa rampe d'extinction n'est pas
    // du contenu. Avec les marqueurs, on attend donc que toute la fenetre soit comparee (au plus
    // 10 s de plus que la duree demandee).
    let window_done = |bench: &Bench| {
        bench.tap.markers.is_none()
            || bench.tap.marker_checked.load(Ordering::Relaxed)
                >= bench.tap.marker_limit.load(Ordering::Relaxed)
    };
    while started.elapsed() < Duration::from_secs(seconds)
        || (!window_done(bench) && started.elapsed() < Duration::from_secs(seconds + 10))
    {
        let state = bench.output.state();
        cursor.push((
            qpc_100ns(),
            state.position_frames,
            state.underrun_frames,
            state.underrun_events,
        ));
        std::thread::sleep(Duration::from_millis(16));
    }
    let final_state = bench.output.state();
    bench.gesture("continuous", 0, "stop", |o| o.stop());
    pause_ms(500);
    let lines: String = cursor
        .iter()
        .map(|(t, p, f, e)| format!("{t},{p},{f},{e}\n"))
        .collect();
    std::fs::write(bench.out.join("cursor.csv"), lines).unwrap();
    bench.finish(
        json!({"step": "continuous", "seconds": seconds, "length": length,
        "playStart": t0, "startFrame": start, "firstSoundFrame": first_sound_frame, "underrunFrames": final_state.underrun_frames,
        "underrunEvents": final_state.underrun_events, "deviceRate": final_state.device_rate,
        "driverXruns": final_state.driver_xruns,
        "markerCheckedFrames": bench.tap.marker_checked.load(Ordering::Relaxed),
        "markerErrors": bench.tap.marker_errors.load(Ordering::Relaxed),
        "markerOrigin": bench.tap.marker_origin.load(Ordering::Relaxed),
        "markerFirstErrors": bench.tap.marker_error_log.lock().map(|log| log.0.clone()).unwrap_or_default(),
        "markerErrorsBySecond": bench.tap.marker_error_log.lock().map(|log| log.1.clone()).unwrap_or_default()}),
    );
}

fn with_cold_gesture<T>(tap: &Tap, action: impl FnOnce() -> T) -> (u64, T) {
    let t0 = qpc_100ns();
    tap.arm(t0);
    (t0, action())
}

#[test]
fn cold_gesture_is_armed_before_loading() {
    let tap = Tap::new(0, None);
    qpc_100ns(); // Initialise aussi l'origine de l'horloge hors Windows.
    let (gesture, at_load) = with_cold_gesture(&tap, || tap.armed.load(Ordering::Acquire));
    assert_ne!(
        at_load, 0,
        "le chargement doit déjà voir le repère du geste"
    );
    assert_eq!(at_load, gesture);
}

/// Démarrages à froid : cache neuf à chaque essai, chargement, puis Play à
/// `SS_BENCH_START`. Mesure aussi la première trame non nulle vue par le rappel.
fn step_cold(bench: &mut Bench, short: bool) {
    let trials = env_u64("SS_BENCH_TRIALS", 10);
    let start = env_u64("SS_BENCH_START", 0);
    let recipe = Bench::inspect().expect("recette de référence");
    let mut results = Vec::new();
    let name = if short { "listen" } else { "cold" };
    let keep_stream = env("SS_BENCH_KEEP_STREAM").as_deref() == Some("1");
    for trial in 0..trials {
        if keep_stream {
            // Hors mesure : le flux est ouvert avant le geste.
            let _ = bench.output.warm();
        }
        let cache = format!("cache-{trial}");
        let _ = std::fs::remove_dir_all(bench.out.join(&cache));
        let recipe = recipe.clone();
        let finished = AtomicBool::new(false);
        let (t0, ((load_time, loaded, returned), (first_state, first_state_at))) =
            with_cold_gesture(&bench.tap, || {
                std::thread::scope(|scope| {
                    let observer = scope.spawn(|| loop {
                        let state = bench.output.state();
                        if state.status != Status::Stopped || finished.load(Ordering::Acquire) {
                            break (state.status, qpc_100ns());
                        }
                        pause_ms(1);
                    });
                    let action =
                        bench
                            .load_recipe(recipe, &cache, short)
                            .and_then(|(_, load_time)| {
                                let loaded = qpc_100ns();
                                bench
                                    .output
                                    .play(Some(start))
                                    .map_err(|error| error.to_string())?;
                                Ok((load_time, loaded, qpc_100ns()))
                            });
                    finished.store(true, Ordering::Release);
                    (
                        action.expect("chargement et Play"),
                        observer.join().unwrap(),
                    )
                })
            });
        bench.emit(
            json!({"step": name, "trial": trial, "kind": "play", "t": t0, "returned": returned}),
        );
        let heard = wait_sound(bench, 10_000);
        bench.annotate_driver();
        results.push(
            json!({"trial": trial, "loadMs": load_time.as_millis() as u64,
            "loadedMs": (loaded - t0) as f64 / 10_000.0,
            "firstNativeState": first_state, "firstNativeStateMs": (first_state_at - t0) as f64 / 10_000.0,
            "tapSoundMs": heard.map(|h| h.saturating_sub(t0) as f64 / 10_000.0)}),
        );
        pause_ms(6_200_u64.saturating_sub((qpc_100ns() - t0) / 10_000));
        bench.emit(json!({"kind": "trialEnd", "t": qpc_100ns()}));
        bench.output.stop();
        // Par défaut, chaque essai rouvre le périphérique (« ouverture comprise ») ; avec
        // `SS_BENCH_KEEP_STREAM=1`, le flux reste ouvert (« flux déjà ouvert »).
        if !keep_stream {
            bench.output.on_suspend();
        }
        bench.output.unload();
        pause_ms(300);
        let _ = std::fs::remove_dir_all(bench.out.join(&cache));
    }
    bench.finish(json!({"step": name, "trials": results}));
}

/// Repères de la veille : (veille vue, instant de la veille, instant du réveil), en 100 ns.
/// Windows : notifications d'alimentation datées au QPC.
#[cfg(windows)]
fn watch_sleep(bench: &Bench, say: &dyn Fn(String), cycle: u64) -> (bool, u64, u64) {
    let previous_wake = bench.output.last_wake_qpc.load(Ordering::Acquire);
    let previous_suspend = bench.output.last_suspend_qpc.load(Ordering::Acquire);
    say(format!("SLEEP_NOW {cycle}"));
    let deadline = Instant::now() + Duration::from_secs(120);
    let wake_counter = loop {
        let now = bench.output.last_wake_qpc.load(Ordering::Acquire);
        if now != previous_wake || Instant::now() >= deadline {
            break now;
        }
        pause_ms(50);
    };
    let suspend_counter = bench.output.last_suspend_qpc.load(Ordering::Acquire);
    let woke = wake_counter != previous_wake && suspend_counter != previous_suspend;
    (
        woke,
        counter_100ns(suspend_counter),
        counter_100ns(wake_counter),
    )
}

/// Linux, macOS : la veille est vue au réveil par le détecteur d'horloges (`sleep_clock`), qui
/// invalide la lecture (époque de veille). L'instant de la veille est celui du signal donné à
/// l'opérateur ; celui du réveil, la détection (au plus un pas de garde après le réveil réel).
#[cfg(not(windows))]
fn watch_sleep(bench: &Bench, say: &dyn Fn(String), cycle: u64) -> (bool, u64, u64) {
    let previous = bench.output.suspend_epoch();
    let suspend = qpc_100ns();
    say(format!("SLEEP_NOW {cycle}"));
    let deadline = Instant::now() + Duration::from_secs(120);
    while bench.output.suspend_epoch() == previous && Instant::now() < deadline {
        pause_ms(50);
    }
    (
        bench.output.suspend_epoch() != previous,
        suspend,
        qpc_100ns(),
    )
}

// Un cycle par processus permet de conserver chaque prise indépendamment.
fn step_sleep(bench: &mut Bench) {
    use std::io::Write;
    let cycle = env_u64("SS_BENCH_CYCLE", 0);
    bench.load("cache").expect("chargement");
    bench.output.warm().unwrap();
    let say = |text: String| {
        println!("{text}");
        let _ = std::io::stdout().flush();
    };
    let go = bench.out.join(format!("go-{cycle}"));
    let capture_failed = bench.out.join("capture-failed");
    // WASAPI peut cesser de livrer des trames quand aucun flux ne rend de silence.
    // Ce flux indépendant est déjà ouvert à la veille et ne commande pas le transport.
    let silent_stream = || {
        CpalBackend::system_default()
            .open(
                44_100,
                Box::new(|_| Box::new(|out, _| out.fill(0.0))),
                Arc::new(|_| {}),
            )
            .map_err(|error| eprintln!("flux silencieux du banc : {error}"))
            .ok()
    };
    let before_silence = silent_stream();
    bench.output.play(Some(0)).unwrap();
    pause_ms(3000);
    let (woke, suspend_qpc, wake_qpc) = watch_sleep(bench, &say, cycle);
    say(format!("WOKE {cycle} {woke}"));
    let mut play_qpc = 0;
    let mut capture_armed_qpc = 0;
    let mut state = bench.output.state();
    if woke {
        // Le flux d'avant veille peut avoir été invalidé par le pilote.
        let _silence = silent_stream();
        drop(before_silence);
        let deadline = Instant::now() + Duration::from_secs(60);
        while !go.exists() && !capture_failed.exists() && Instant::now() < deadline {
            pause_ms(20);
        }
        if go.exists() {
            capture_armed_qpc = qpc_100ns();
            pause_ms(20_000);
            state = bench.output.state();
            play_qpc = bench.gesture("sleep", cycle, "play", |o| o.play(None).unwrap());
            pause_ms(5500);
        }
    }
    let end_qpc = qpc_100ns();
    bench.output.stop();
    bench.finish(
        json!({"step": "sleep", "cycle": cycle, "wakeDetected": woke,
        "suspendQpc": suspend_qpc, "wakeQpc": wake_qpc,
        "captureArmedQpc": capture_armed_qpc, "playQpc": play_qpc, "endQpc": end_qpc,
        "statusAfterWake": state.status}),
    );
}
#[test]
#[ignore = "banc : joue du son sur la sortie par défaut ; lancé par bench/audio-output-n/run.mjs"]
fn bench_step() {
    let step = env("SS_BENCH_STEP").expect("SS_BENCH_STEP");
    let keep = match step.as_str() {
        "joins" => 40,
        "gestures" | "stops" | "cold" | "listen" => 1,
        _ => 5,
    };
    let mut bench = Bench::new(keep);
    match step.as_str() {
        "gestures" => step_gestures(&mut bench, false),
        "stops" => step_gestures(&mut bench, true),
        "joins" | "continuous" | "cursor" | "load" => step_continuous(&mut bench),
        "cold" => step_cold(&mut bench, false),
        "listen" => step_cold(&mut bench, true),
        "sleep" => step_sleep(&mut bench),
        other => panic!("étape inconnue : {other}"),
    }
}
