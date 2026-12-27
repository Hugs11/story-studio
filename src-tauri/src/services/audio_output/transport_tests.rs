//! Contrat de la surface de production : prise (`loadId`), annulation, événements,
//! écoute directe sans empreinte ni cache. La sortie témoin remplace le pilote ; ffmpeg
//! est le vrai (sauf le décodeur figé, un faux exécutable).

use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use super::listen_session::ListenSession;
use super::transport::{AudioOutputEvent, StateSink, Transport};
use super::witness::WitnessBackend;
use super::*;
use crate::services::audio_workshop::provider::DirectProvider;
use crate::services::audio_workshop::recipe::Source;
use crate::services::audio_workshop::render::mix::{FrameProvider, Mixer};
use crate::services::audio_workshop::render::KillSwitch;
use crate::support::ffmpeg::get_ffmpeg_path;
use crate::support::user_message::{codes, UserMessage};

// ---------------------------------------------------------------------------
// Aides
// ---------------------------------------------------------------------------

fn wait_for(what: &str, condition: impl Fn() -> bool) {
    let deadline = Instant::now() + Duration::from_secs(10);
    while !condition() {
        assert!(Instant::now() < deadline, "délai dépassé : {what}");
        std::thread::sleep(Duration::from_millis(2));
    }
}

#[derive(Default)]
struct Collector {
    events: Mutex<Vec<AudioOutputEvent>>,
    /// Tenu par un test : l'émission attend (barrière avant émission).
    gate: Mutex<()>,
}

impl StateSink for Collector {
    fn emit(&self, event: AudioOutputEvent) {
        drop(self.gate.lock().unwrap());
        self.events.lock().unwrap().push(event);
    }
}

impl Collector {
    fn all(&self) -> Vec<AudioOutputEvent> {
        self.events.lock().unwrap().clone()
    }

    fn statuses(&self) -> Vec<Status> {
        self.all().iter().map(|e| e.state.status).collect()
    }
}

fn paced_witness() -> WitnessBackend {
    WitnessBackend::new(44_100, 1).paced(441, Duration::from_millis(5))
}

fn transport(witness: &WitnessBackend) -> (Transport, Arc<Collector>) {
    let collector = Arc::new(Collector::default());
    let backend = witness.clone();
    let transport = Transport::with_factory(
        Box::new(move || {
            (
                Arc::new(backend.clone()) as Arc<dyn OutputBackend>,
                Some(backend),
            )
        }),
        false,
        collector.clone(),
    );
    (transport, collector)
}

/// Sinus mono de valeur et de fréquence données ; options pour les cas limites.
struct Tone {
    value: f32,
    hertz: f64,
    length: u64,
    /// `prepare` attend la libération (ou l'annulation) : une ouverture lente.
    hold: Option<Arc<AtomicBool>>,
    fail_render: Arc<AtomicBool>,
}

impl Tone {
    fn new(value: f32, hertz: f64, length: u64) -> Self {
        Self {
            value,
            hertz,
            length,
            hold: None,
            fail_render: Arc::new(AtomicBool::new(false)),
        }
    }
}

impl PcmSession for Tone {
    fn channels(&self) -> usize {
        1
    }

    fn length(&self) -> u64 {
        self.length
    }

    fn prepare(&mut self, cancelled: &AtomicBool) -> Result<(), OutputError> {
        if let Some(hold) = &self.hold {
            while !hold.load(Ordering::Acquire) {
                if cancelled.load(Ordering::Acquire) {
                    return Err(OutputError::Session("cancelled".into()));
                }
                std::thread::sleep(Duration::from_millis(1));
            }
        }
        Ok(())
    }

    fn render(
        &mut self,
        start: u64,
        cancelled: &AtomicBool,
        sink: &mut dyn FnMut(&[f32]) -> bool,
    ) -> Result<(), OutputError> {
        if self.fail_render.load(Ordering::Acquire) {
            return Err(OutputError::Session("boom".into()));
        }
        let mut at = start;
        while at < self.length && !cancelled.load(Ordering::Acquire) {
            // Une panne armée en cours de son : le fournisseur tombe au morceau suivant.
            if self.fail_render.load(Ordering::Acquire) {
                return Err(OutputError::Session("boom".into()));
            }
            let frames = 441.min(self.length - at);
            let chunk: Vec<f32> = (at..at + frames)
                .map(|n| {
                    self.value
                        * (n as f64 * self.hertz * std::f64::consts::TAU / 44_100.0).sin() as f32
                })
                .collect();
            if !sink(&chunk) {
                return Ok(());
            }
            at += frames;
        }
        Ok(())
    }
}

fn scratch() -> PathBuf {
    let dir = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("target")
        .join(format!("audio-listen-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

const STEREO: &str =
    "aevalsrc=0.4*sin(2*PI*(250*t+70*t*t))|0.35*sin(2*PI*(400*t+40*t*t)):s=44100:d=3";

fn generate(ffmpeg: &Path, signal: &str, args: &[&str], path: &Path) {
    let output = Command::new(ffmpeg)
        .args([
            "-hide_banner",
            "-loglevel",
            "error",
            "-y",
            "-f",
            "lavfi",
            "-i",
        ])
        .arg(signal)
        .args(args)
        .arg(path)
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
}

fn bits(samples: &[f32]) -> Vec<u32> {
    samples.iter().map(|s| s.to_bits()).collect()
}

fn open(ffmpeg: &Path, path: &Path) -> ListenSession {
    ListenSession::open(path, ffmpeg, KillSwitch::default(), &AtomicBool::new(false))
        .expect("fichier d'écoute")
}

/// Tout ce que la session rend de `start` à la fin du flux.
fn drain(session: &mut ListenSession, start: u64) -> Vec<f32> {
    let mut all = Vec::new();
    session
        .render(start, &AtomicBool::new(false), &mut |chunk| {
            all.extend_from_slice(chunk);
            true
        })
        .unwrap();
    all
}

fn handle_length(session: &ListenSession) -> (u64, bool) {
    let handle = session.handle();
    (
        handle.length.unwrap().load(Ordering::Acquire),
        handle.exact.unwrap().load(Ordering::Acquire),
    )
}

// ---------------------------------------------------------------------------
// ListenSession : mêmes bits que le décodage direct, sans cache ni empreinte
// ---------------------------------------------------------------------------

#[test]
fn a_listen_session_delivers_the_bits_of_the_direct_provider_and_creates_nothing() {
    let ffmpeg = get_ffmpeg_path().expect("FFmpeg requis");
    let dir = scratch();
    let formats: [(&str, &[&str]); 4] = [
        ("tone.wav", &[]),
        ("tone.flac", &["-c:a", "flac"]),
        ("cbr.mp3", &["-c:a", "libmp3lame", "-b:a", "128k"]),
        ("vbr.mp3", &["-c:a", "libmp3lame", "-q:a", "2"]),
    ];
    let mut created = Vec::new();
    for (name, args) in formats {
        let path = dir.join(name);
        generate(&ffmpeg, STEREO, args, &path);
        created.push(name.to_owned());
        let cancelled = AtomicBool::new(false);
        let source = Source::inspect("ref".into(), &path, 0, &ffmpeg, &cancelled).unwrap();
        let channels = if source.channels == 1 { 1 } else { 2 };
        let mut reference = vec![0.0; source.length as usize * channels];
        let resolve = |_: &Source| Some(path.clone());
        DirectProvider::new(&ffmpeg, resolve, &cancelled)
            .read_frames("b", &source, 0, &mut reference, true)
            .unwrap();

        let mut session = open(&ffmpeg, &path);
        assert_eq!(session.channels(), channels, "{name}");
        // Pas d'empreinte : l'identité de la source d'écoute est un repère vide.
        assert!(
            session.listen_identity().chars().all(|digit| digit == '0'),
            "{name}"
        );
        let rendered = drain(&mut session, 0);
        assert!(
            rendered.len() >= reference.len(),
            "{name} : {} < {}",
            rendered.len(),
            reference.len()
        );
        assert_eq!(
            bits(&rendered[..reference.len()]),
            bits(&reference),
            "{name} depuis l'origine"
        );
        // Longueur réelle atteinte : exacte, et à la marge de vidage du rééchantillonneur près.
        let (length, exact) = handle_length(&session);
        assert!(exact, "{name}");
        assert!(
            (source.length..=source.length + 300).contains(&length),
            "{name} : {length} contre {}",
            source.length
        );

        // Après un saut lointain : mêmes bits que le décodage direct à cette position.
        let first = 70_000_u64;
        let jumped = drain(&mut open(&ffmpeg, &path), first);
        let from = first as usize * channels;
        assert_eq!(
            bits(&jumped[..reference.len() - from]),
            bits(&reference[from..]),
            "{name} depuis {first}"
        );

        // Corps du son : mêmes bits que `Mixer::window` (qui ajoute 10 ms de micro-fondu aux bords).
        let recipe = super::recipe_session::recipe_from_files(
            std::slice::from_ref(&path),
            false,
            &ffmpeg,
            &cancelled,
        )
        .unwrap();
        let mixer = Mixer::new(&recipe).unwrap();
        let mut window = mixer.window(0..recipe.length).unwrap();
        let mut provider = DirectProvider::new(&ffmpeg, resolve, &cancelled);
        let mut mixed = Vec::new();
        let mut chunk = Vec::new();
        while window
            .next_chunk(&mut provider, &mut chunk)
            .unwrap()
            .is_some()
        {
            mixed.extend_from_slice(&chunk);
        }
        let interior = 441 * channels..mixed.len() - 441 * channels;
        assert_eq!(
            bits(&rendered[interior.clone()]),
            bits(&mixed[interior]),
            "{name} contre Mixer::window"
        );
    }
    // Rien n'a été créé à côté des fichiers (ni cache, ni copie de travail, ni empreinte).
    let mut found: Vec<String> = std::fs::read_dir(&dir)
        .unwrap()
        .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
        .collect();
    found.sort();
    created.sort();
    assert_eq!(found, created);
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn a_lying_header_neither_truncates_nor_fails() {
    let ffmpeg = get_ffmpeg_path().expect("FFmpeg requis");
    let dir = scratch();
    let path = dir.join("noxing.mp3");
    generate(
        &ffmpeg,
        STEREO,
        &["-c:a", "libmp3lame", "-b:a", "96k", "-write_xing", "0"],
        &path,
    );
    let truth = drain(&mut open(&ffmpeg, &path), 0).len() / 2;

    // En-tête sous-estimé : le son entier est rendu, la durée grandit jusqu'à la fin réelle.
    let mut under = open(&ffmpeg, &path).announced(10_000);
    assert_eq!(handle_length(&under), (10_000, false));
    let rendered = drain(&mut under, 0);
    assert_eq!(rendered.len() / 2, truth, "pas de troncature");
    assert_eq!(handle_length(&under), (truth as u64, true));

    // En-tête surestimé : fin normale, sans erreur, durée corrigée vers le bas.
    let mut over = open(&ffmpeg, &path).announced(50_000_000);
    let rendered = drain(&mut over, 0);
    assert_eq!(rendered.len() / 2, truth);
    assert_eq!(handle_length(&over), (truth as u64, true));

    // L'en-tête réel d'un MP3 sans Xing est lui-même approximatif.
    let header = open(&ffmpeg, &path)
        .handle()
        .length
        .unwrap()
        .load(Ordering::Acquire);
    assert!(header.abs_diff(truth as u64) < 44_100 / 10, "{header}");
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn the_transport_reaches_ended_and_corrects_the_duration_when_the_header_lies() {
    let ffmpeg = get_ffmpeg_path().expect("FFmpeg requis");
    let dir = scratch();
    let path = dir.join("noxing.mp3");
    generate(
        &ffmpeg,
        "aevalsrc=0.4*sin(2*PI*440*t):s=44100:d=1",
        &[
            "-ac",
            "1",
            "-c:a",
            "libmp3lame",
            "-b:a",
            "96k",
            "-write_xing",
            "0",
        ],
        &path,
    );
    let witness = paced_witness();
    let (transport, events) = transport(&witness);
    let claimed = transport.claim("t1");
    assert_eq!(claimed.load_id, "t1");
    let opened = transport.open_file("t1", &path, &ffmpeg).unwrap();
    assert!(!opened.superseded && !opened.duration_exact);
    transport.play("t1", None).unwrap();
    wait_for("fin du son", || events.statuses().contains(&Status::Ended));
    let last = events.all().pop().unwrap();
    assert_eq!(last.state.status, Status::Ended);
    assert!(last.state.duration_exact);
    assert_eq!(last.state.position_frames, last.state.duration_frames);
    assert!(last.error.is_none());
    let _ = std::fs::remove_dir_all(&dir);
}

// ---------------------------------------------------------------------------
// Erreurs : codes
// ---------------------------------------------------------------------------

#[test]
fn errors_map_to_dedicated_codes_and_defects_stay_generic() {
    let code = |error: OutputError| UserMessage::from(error).code;
    assert_eq!(
        code(OutputError::Backend(OutputFailure::NoDevice)),
        codes::AUDIO_OUTPUT_NO_DEVICE
    );
    assert_eq!(
        code(OutputError::Backend(OutputFailure::Open("x".into()))),
        codes::AUDIO_OUTPUT_OPEN_FAILED
    );
    assert_eq!(
        code(OutputError::Backend(OutputFailure::Play("x".into()))),
        codes::AUDIO_OUTPUT_OPEN_FAILED
    );
    assert_eq!(
        code(OutputError::Session("x".into())),
        codes::AUDIO_OUTPUT_STREAM_FAILED
    );
    for defect in [
        OutputError::NotLoaded,
        OutputError::OutOfRange {
            frame: 2,
            length: 1,
        },
        OutputError::Closed,
    ] {
        assert_eq!(code(defect), codes::UNEXPECTED_ERROR);
    }
    let message = UserMessage::from(OutputError::Source {
        path: "a.mp3".into(),
        detail: "d".into(),
    });
    assert_eq!(message.code, codes::AUDIO_OUTPUT_SOURCE_UNREADABLE);
    assert_eq!(message.params["path"], "a.mp3");
}

#[test]
fn a_missing_or_undecodable_file_is_unreadable() {
    let ffmpeg = get_ffmpeg_path().expect("FFmpeg requis");
    let dir = scratch();
    let text = dir.join("notes.mp3");
    std::fs::write(&text, b"ceci n'est pas un son").unwrap();
    for path in [dir.join("absent.mp3"), text] {
        let error = ListenSession::open(
            &path,
            &ffmpeg,
            KillSwitch::default(),
            &AtomicBool::new(false),
        )
        .err()
        .expect("illisible");
        assert!(matches!(error, OutputError::Source { .. }), "{error}");
        assert_eq!(
            UserMessage::from(error).code,
            codes::AUDIO_OUTPUT_SOURCE_UNREADABLE
        );
    }
    let _ = std::fs::remove_dir_all(&dir);
}

// ---------------------------------------------------------------------------
// Prise : le dernier geste gagne
// ---------------------------------------------------------------------------

fn heard(witness: &WitnessBackend, near: f32) -> bool {
    witness
        .recorded()
        .iter()
        .any(|s| (s.abs() - near).abs() < 0.02)
}

#[test]
fn the_last_gesture_wins_even_if_an_earlier_opening_finishes_last() {
    let witness = paced_witness();
    let (transport, _events) = transport(&witness);
    transport.claim("t1");
    transport.claim("t2");
    // B s'installe et joue ; A, plus lente, termine en dernier.
    let b = transport
        .install("t2", Box::new(Tone::new(0.3, 440.0, 200_000)))
        .unwrap();
    assert!(!b.superseded);
    transport.play("t2", None).unwrap();
    wait_for("B audible", || heard(&witness, 0.3));
    let a = transport
        .install("t1", Box::new(Tone::new(0.9, 330.0, 200_000)))
        .unwrap();
    assert!(a.superseded, "A est annulée sans erreur");
    // Les gestes tardifs de A (dont un unload) n'atteignent pas B.
    for reply in [
        transport.play("t1", Some(0)).unwrap(),
        transport.pause("t1").unwrap(),
        transport.seek("t1", 10).unwrap(),
        transport.stop("t1").unwrap(),
        transport.unload("t1").unwrap(),
    ] {
        assert!(!reply.applied);
    }
    assert!(transport.state("t1").is_none());
    let state = transport.state("t2").unwrap().state;
    assert_eq!(state.status, Status::Playing);
    std::thread::sleep(Duration::from_millis(60));
    assert!(!heard(&witness, 0.9), "A n'a jamais été audible");
    transport.stop("t2").unwrap();
}

#[test]
fn opaque_claims_a_then_b_then_a_again_each_cancel_the_previous() {
    let witness = paced_witness();
    let (transport, _events) = transport(&witness);
    transport.claim("a1");
    transport
        .install("a1", Box::new(Tone::new(0.3, 440.0, 200_000)))
        .unwrap();
    transport.claim("b");
    let b = transport
        .install("b", Box::new(Tone::new(0.5, 330.0, 123_456)))
        .unwrap();
    assert_eq!(
        b.duration_frames, 123_456,
        "la durée est celle de ce chargement"
    );
    // Le même champ reprend la main : jeton neuf, les deux précédents sont périmés.
    transport.claim("a2");
    for stale in ["a1", "b"] {
        assert!(!transport.play(stale, Some(0)).unwrap().applied, "{stale}");
        assert!(transport.state(stale).is_none(), "{stale}");
    }
    transport
        .install("a2", Box::new(Tone::new(0.7, 220.0, 200_000)))
        .unwrap();
    assert!(transport.play("a2", None).unwrap().applied);
    wait_for("A audible", || heard(&witness, 0.7));
    // Seule la dernière prise a parlé : 220 Hz, ni 440 ni 330.
    let summary = transport.witness_summary(false).unwrap();
    let hertz = summary.dominant_hz.unwrap();
    assert!((150.0..260.0).contains(&hertz), "{hertz}");
}

#[test]
fn an_old_unload_in_flight_after_a_reload_does_not_touch_the_new_claim() {
    let witness = paced_witness();
    let (transport, _events) = transport(&witness);
    transport.claim("old-page");
    transport
        .install("old-page", Box::new(Tone::new(0.3, 440.0, 400_000)))
        .unwrap();
    transport.play("old-page", None).unwrap();
    // Rechargement de la page : le nouveau claim est reçu avant l'unload de l'ancienne page.
    transport.claim("new-page");
    transport
        .install("new-page", Box::new(Tone::new(0.6, 330.0, 400_000)))
        .unwrap();
    transport.play("new-page", None).unwrap();
    assert!(!transport.unload("old-page").unwrap().applied);
    assert!(!transport.stop("old-page").unwrap().applied);
    wait_for("nouvelle page audible", || heard(&witness, 0.6));
    let state = transport.state("new-page").unwrap().state;
    assert_eq!(state.status, Status::Playing);
    // Un jeton identique rejoué (deux compteurs égaux) ne revient pas sur une prise close.
    assert!(transport.unload("new-page").unwrap().applied);
    assert!(!transport.play("new-page", Some(0)).unwrap().applied);
}

#[test]
fn closing_during_an_opening_cancels_it_without_error() {
    let witness = paced_witness();
    let (transport, _events) = transport(&witness);
    let transport = Arc::new(transport);
    transport.claim("t1");
    let mut slow = Tone::new(0.3, 440.0, 100_000);
    slow.hold = Some(Arc::new(AtomicBool::new(false)));
    let opening = {
        let transport = transport.clone();
        std::thread::spawn(move || transport.install("t1", Box::new(slow)))
    };
    std::thread::sleep(Duration::from_millis(50));
    let started = Instant::now();
    assert!(transport.unload("t1").unwrap().applied);
    let opened = opening.join().unwrap().unwrap();
    assert!(opened.superseded);
    assert!(started.elapsed() < Duration::from_secs(1));
    // La prise 1 n'a plus de son : rien à jouer, et la sortie n'a rien entendu.
    assert!(!transport.play("t1", None).unwrap().applied);
    assert!(witness.recorded().iter().all(|s| *s == 0.0));
}

#[test]
fn a_new_claim_cancels_the_opening_in_progress_of_the_previous_one() {
    let witness = paced_witness();
    let (transport, _events) = transport(&witness);
    let transport = Arc::new(transport);
    transport.claim("t1");
    let mut slow = Tone::new(0.9, 330.0, 100_000);
    slow.hold = Some(Arc::new(AtomicBool::new(false)));
    let opening = {
        let transport = transport.clone();
        std::thread::spawn(move || transport.install("t1", Box::new(slow)))
    };
    std::thread::sleep(Duration::from_millis(50));
    let started = Instant::now();
    transport.claim("t2");
    transport
        .install("t2", Box::new(Tone::new(0.3, 440.0, 100_000)))
        .unwrap();
    assert!(opening.join().unwrap().unwrap().superseded);
    assert!(started.elapsed() < Duration::from_secs(1));
    transport.play("t2", None).unwrap();
    wait_for("B audible", || heard(&witness, 0.3));
    assert!(!heard(&witness, 0.9));
}

// ---------------------------------------------------------------------------
// Décodeur figé : tué depuis l'extérieur, jamais d'orphelin
// ---------------------------------------------------------------------------

/// Faux exécutable qui ne répond jamais, créé une fois par binaire de test. La création d'un
/// script exécutable dépend du système (`chmod` sous Unix, `.bat` sous Windows) : contrainte
/// de fixture seulement. Le script Windows boucle sans fils (un fils hériterait des tubes et
/// les garderait ouverts) ; sous Unix, un processus enfant l'écrit, pour qu'aucun descripteur
/// d'écriture ne soit hérité par un autre fil de test au moment de l'exécuter (`ETXTBSY`).
fn frozen_decoder() -> PathBuf {
    static FROZEN: std::sync::OnceLock<PathBuf> = std::sync::OnceLock::new();
    FROZEN
        .get_or_init(|| {
            let dir = Path::new(env!("CARGO_MANIFEST_DIR"))
                .join("target")
                .join("audio-listen-frozen");
            std::fs::create_dir_all(&dir).unwrap();
            #[cfg(unix)]
            {
                let path = dir.join(format!("frozen-ffmpeg-{}", std::process::id()));
                let status = Command::new("sh")
                    .arg("-c")
                    .arg("printf '#!/bin/sh\\nexec sleep 20\\n' > \"$0\" && chmod 755 \"$0\"")
                    .arg(&path)
                    .status()
                    .unwrap();
                assert!(status.success());
                path
            }
            #[cfg(windows)]
            {
                let path = dir.join(format!("frozen-ffmpeg-{}.bat", std::process::id()));
                let script = ["@echo off", ":wait", "goto wait", ""].join("\r\n");
                std::fs::write(&path, script).unwrap();
                path
            }
        })
        .clone()
}

fn frozen_session(ffmpeg: &Path, dir: &Path, transport: &Transport, id: &str) -> ListenSession {
    let tone = dir.join("tone.wav");
    if !tone.exists() {
        generate(ffmpeg, STEREO, &[], &tone);
    }
    let (cancelled, kill) = transport.lease_tools(id).expect("prise courante");
    ListenSession::open(&tone, ffmpeg, kill, &cancelled)
        .unwrap()
        .with_decoder(frozen_decoder())
}

#[test]
fn a_frozen_decoder_is_killed_by_the_next_claim_and_the_next_sound_plays() {
    let ffmpeg = get_ffmpeg_path().expect("FFmpeg requis");
    let dir = scratch();
    let witness = paced_witness();
    let (transport, _events) = transport(&witness);
    let transport = Arc::new(transport);
    transport.claim("t1");
    let session = frozen_session(&ffmpeg, &dir, &transport, "t1");
    let opening = {
        let transport = transport.clone();
        std::thread::spawn(move || transport.install("t1", Box::new(session)))
    };
    std::thread::sleep(Duration::from_millis(300));
    let started = Instant::now();
    transport.claim("t2");
    let opened = transport
        .install("t2", Box::new(Tone::new(0.3, 440.0, 100_000)))
        .unwrap();
    assert!(!opened.superseded);
    assert!(opening.join().unwrap().unwrap().superseded);
    // Le décodeur figé n'a pas retardé le son suivant (il aurait attendu ~20 s).
    assert!(
        started.elapsed() < Duration::from_secs(2),
        "{:?}",
        started.elapsed()
    );
    transport.play("t2", None).unwrap();
    wait_for("B audible", || heard(&witness, 0.3));
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn a_frozen_decoder_is_released_by_closing_without_a_next_play() {
    let ffmpeg = get_ffmpeg_path().expect("FFmpeg requis");
    let dir = scratch();
    let witness = paced_witness();
    let (transport, _events) = transport(&witness);
    let transport = Arc::new(transport);
    transport.claim("t1");
    let session = frozen_session(&ffmpeg, &dir, &transport, "t1");
    let opening = {
        let transport = transport.clone();
        std::thread::spawn(move || transport.install("t1", Box::new(session)))
    };
    std::thread::sleep(Duration::from_millis(300));
    let started = Instant::now();
    transport.unload("t1").unwrap();
    // `install` ne rend la main qu'après la récolte du processus tué (`Process` l'attend).
    assert!(opening.join().unwrap().unwrap().superseded);
    assert!(
        started.elapsed() < Duration::from_secs(1),
        "{:?}",
        started.elapsed()
    );
    let _ = std::fs::remove_dir_all(&dir);
}

/// Sous Windows, `remove_file` réussit même sur un fichier ouvert (FILE_SHARE_DELETE) :
/// seule une ouverture exclusive prouve que plus personne ne le tient.
fn assert_released(path: &Path) {
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        std::fs::OpenOptions::new()
            .read(true)
            .share_mode(0)
            .open(path)
            .expect("fichier encore ouvert après l'acquittement d'unload");
    }
    std::fs::remove_file(path).expect("fichier libéré");
}

#[test]
fn unload_waits_for_an_in_flight_file_probe() {
    use crate::services::audio_workshop::listen::BEFORE_PROBE_SPAWN;

    let ffmpeg = get_ffmpeg_path().expect("FFmpeg requis");
    let dir = scratch();
    for entry in [false, true] {
        let flac = dir.join(format!("opening-{entry}.flac"));
        generate(&ffmpeg, "sine=f=440:r=44100:d=1", &["-c:a", "flac"], &flac);
        let witness = paced_witness();
        let (transport, _events) = transport(&witness);
        let transport = Arc::new(transport);
        transport.claim("opening");
        let (entered, ready) = std::sync::mpsc::channel();
        let opening = {
            let transport = transport.clone();
            let flac = flac.clone();
            let ffmpeg = ffmpeg.clone();
            std::thread::spawn(move || {
                BEFORE_PROBE_SPAWN.with_borrow_mut(|hook| {
                    *hook = Some(Box::new(move |path| {
                        // Simule une création de processus lente qui tient déjà la source.
                        let _source = std::fs::File::open(path).unwrap();
                        entered.send(()).unwrap();
                        std::thread::sleep(Duration::from_millis(300));
                    }));
                });
                if entry {
                    transport.open_entry(
                        "opening",
                        super::entry_session::Resolved::File(flac),
                        &ffmpeg,
                    )
                } else {
                    transport.open_file("opening", &flac, &ffmpeg)
                }
            })
        };
        ready.recv_timeout(Duration::from_secs(5)).unwrap();
        transport.unload("opening").unwrap();
        // Vérification immédiate, avant même de joindre le fil d'ouverture.
        assert_released(&flac);
        assert!(opening.join().unwrap().unwrap().superseded);
    }
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn unload_eviction_and_close_answer_once_the_listened_file_is_released() {
    let ffmpeg = get_ffmpeg_path().expect("FFmpeg requis");
    let dir = scratch();
    for action in ["unload", "evict", "close"] {
        let flac = dir.join(format!("take-{action}.flac"));
        generate(
            &ffmpeg,
            "sine=f=440:r=44100:d=300",
            &["-c:a", "flac"],
            &flac,
        );
        let witness = paced_witness();
        let (transport, _events) = transport(&witness);
        transport.claim("t1");
        transport.open_file("t1", &flac, &ffmpeg).unwrap();
        transport.play("t1", None).unwrap();
        wait_for("son", || witness.recorded().len() > 5_000);
        // L'appelant (« Utiliser », renommage) agit sur le fichier dès l'acquittement.
        match action {
            "unload" => assert!(transport.unload("t1").unwrap().applied),
            "evict" => {
                transport.claim("t2");
                // Le jeton évincé décharge quand même (`release` côté interface).
                assert!(!transport.unload("t1").unwrap().applied);
            }
            _ => drop(transport),
        }
        assert_released(&flac);
    }
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn a_decoder_that_is_never_reaped_does_not_freeze_unload_past_the_timeout() {
    let witness = paced_witness();
    let (transport, _events) = transport(&witness);
    transport.claim("t1");
    transport
        .install("t1", Box::new(Tone::new(0.3, 440.0, 100_000)))
        .unwrap();
    let child = Command::new(frozen_decoder())
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn()
        .unwrap();
    // Enregistré mais jamais récolté : aucun propriétaire n'appelle `mark_reaped`.
    let pipe = super::kill::Reapable::new(child);
    transport.entry_kill("t1").unwrap().register(&pipe);
    let started = Instant::now();
    assert!(transport.unload("t1").unwrap().applied);
    let elapsed = started.elapsed();
    assert!(
        elapsed >= UNLOAD_REAP_TIMEOUT && elapsed < UNLOAD_REAP_TIMEOUT + Duration::from_secs(1),
        "{elapsed:?}"
    );
    assert!(pipe.killed());
    pipe.kill_and_wait();
}

// ---------------------------------------------------------------------------
// Événements
// ---------------------------------------------------------------------------

#[test]
fn events_follow_playing_then_ended_with_increasing_revisions() {
    let witness = paced_witness();
    let (transport, events) = transport(&witness);
    transport.claim("t7");
    transport
        .install("t7", Box::new(Tone::new(0.3, 440.0, 8_820)))
        .unwrap();
    let played = transport.play("t7", None).unwrap();
    assert!(played.applied);
    wait_for("fin", || events.statuses().contains(&Status::Ended));
    let stopped = transport.stop("t7").unwrap();
    let all = events.all();
    assert!(all.iter().all(|e| e.load_id == "t7"));
    let revisions: Vec<u64> = all.iter().map(|e| e.revision).collect();
    assert!(revisions.windows(2).all(|w| w[0] < w[1]), "{revisions:?}");
    let statuses = events.statuses();
    let playing = statuses.iter().position(|s| *s == Status::Playing).unwrap();
    let ended = statuses.iter().position(|s| *s == Status::Ended).unwrap();
    assert!(playing < ended);
    // La révision de la réponse est celle de l'événement du geste.
    assert!(all[playing].revision <= played.revision);
    assert!(
        stopped.revision > all[ended].revision,
        "Ended livré avant Stop"
    );
    assert_eq!(events.statuses().last(), Some(&Status::Stopped));
}

#[test]
fn losing_the_device_emits_interrupted_without_waiting_for_a_gesture() {
    let witness = paced_witness();
    let (transport, events) = transport(&witness);
    transport.claim("t1");
    transport
        .install("t1", Box::new(Tone::new(0.3, 440.0, 400_000)))
        .unwrap();
    transport.play("t1", None).unwrap();
    wait_for("lecture", || witness.recorded().len() >= 2_000);
    witness.set_route("autre");
    witness.lose_device();
    wait_for("interruption", || {
        events.statuses().contains(&Status::Interrupted)
    });
    let interrupted = events
        .all()
        .into_iter()
        .find(|e| e.state.status == Status::Interrupted)
        .unwrap();
    assert!(interrupted.state.position_frames > 0);
    assert!(interrupted.error.is_none());
}

#[test]
fn a_provider_failure_is_reported_with_the_stream_failed_code() {
    let witness = paced_witness();
    let (transport, events) = transport(&witness);
    transport.claim("t1");
    let broken = Tone::new(0.3, 440.0, 100_000);
    broken.fail_render.store(true, Ordering::Release);
    transport.install("t1", Box::new(broken)).unwrap();
    transport.play("t1", None).unwrap();
    wait_for("erreur", || events.all().iter().any(|e| e.error.is_some()));
    let failed = events
        .all()
        .into_iter()
        .find(|e| e.error.is_some())
        .unwrap();
    assert_eq!(
        failed.error.unwrap().code,
        codes::AUDIO_OUTPUT_STREAM_FAILED
    );
}

#[test]
fn playback_events_refresh_the_position_about_five_times_a_second() {
    let witness = paced_witness();
    let (transport, events) = transport(&witness);
    transport.claim("t1");
    transport
        .install("t1", Box::new(Tone::new(0.3, 440.0, 400_000)))
        .unwrap();
    transport.play("t1", None).unwrap();
    let before = events.all().len();
    std::thread::sleep(Duration::from_millis(1_100));
    let during = events.all().len() - before;
    assert!((3..=8).contains(&during), "{during} événements en 1,1 s");
    transport.stop("t1").unwrap();
}

// ---------------------------------------------------------------------------
// Rien ne tourne avant la première commande ; sortie témoin
// ---------------------------------------------------------------------------

#[test]
fn nothing_starts_before_the_first_claim() {
    let witness = paced_witness();
    let built = Arc::new(AtomicUsize::new(0));
    let collector = Arc::new(Collector::default());
    let backend = witness.clone();
    let counter = built.clone();
    let transport = Transport::with_factory(
        Box::new(move || {
            counter.fetch_add(1, Ordering::SeqCst);
            (Arc::new(backend) as Arc<dyn OutputBackend>, None)
        }),
        false,
        collector.clone(),
    );
    assert!(!transport.is_started());
    assert!(transport.state("t1").is_none());
    assert!(!transport.play("t1", None).unwrap().applied);
    assert!(!transport.unload("t1").unwrap().applied);
    assert!(transport.witness_summary(false).is_none());
    assert_eq!(built.load(Ordering::SeqCst), 0);
    assert_eq!(witness.opens(), 0);
    assert!(collector.all().is_empty());
    transport.claim("t1");
    assert_eq!(built.load(Ordering::SeqCst), 1);
    assert!(transport.is_started());
    // Le périphérique, lui, n'est ouvert qu'au premier Play.
    assert_eq!(witness.opens(), 0);
}

#[test]
fn the_witness_summary_tells_tone_from_silence_in_fresh_windows() {
    let witness = paced_witness();
    let (transport, _events) = transport(&witness);
    transport.claim("t1");
    transport
        .install("t1", Box::new(Tone::new(0.4, 440.0, 441_000)))
        .unwrap();
    transport.play("t1", None).unwrap();
    wait_for("ton", || witness.recorded().len() >= 22_050);
    let tone = transport.witness_summary(true).unwrap();
    assert!(tone.non_zero_frames > 10_000, "{tone:?}");
    let hertz = tone.dominant_hz.unwrap();
    assert!((hertz - 440.0).abs() < 15.0, "{hertz}");
    assert!(tone.rms > 0.2 && tone.rms < 0.4, "{}", tone.rms);
    transport.stop("t1").unwrap();
    // Fenêtre fraîche après l'arrêt : l'extinction passée, plus aucune trame non nulle.
    std::thread::sleep(Duration::from_millis(100));
    transport.witness_summary(true).unwrap();
    wait_for("fenêtre de silence", || witness.recorded().len() > 5_000);
    let quiet = transport.witness_summary(true).unwrap();
    assert_eq!(quiet.non_zero_frames, 0, "{quiet:?}");
    assert!(quiet.recorded_frames > 5_000);
    assert!(quiet.dominant_hz.is_none());
}

/// Mesure (sans seuil) : premier morceau après un saut lointain, selon le format. AAC et
/// Opus repartent de l'origine (le saut précis n'y est pas exact) : le coût se lit ici.
/// `cargo test --lib far_jump_cost -- --ignored --nocapture`
#[test]
#[ignore = "mesure"]
fn far_jump_cost() {
    let ffmpeg = get_ffmpeg_path().expect("FFmpeg requis");
    let dir = scratch();
    let signal = "aevalsrc=0.4*sin(2*PI*(220*t+0.3*t*t)):s=44100:d=1800";
    let formats: [(&str, &[&str]); 4] = [
        ("long.mp3", &["-c:a", "libmp3lame", "-q:a", "4"]),
        ("long.m4a", &["-c:a", "aac", "-b:a", "96k"]),
        ("long.webm", &["-c:a", "libopus", "-b:a", "64k"]),
        ("long.flac", &["-c:a", "flac"]),
    ];
    for (name, args) in formats {
        let path = dir.join(name);
        generate(&ffmpeg, signal, args, &path);
        let mut session = open(&ffmpeg, &path);
        for first in [0_u64, 600 * 44_100, 1_500 * 44_100] {
            let started = Instant::now();
            let mut first_chunk = None;
            session
                .render(first, &AtomicBool::new(false), &mut |_| {
                    first_chunk = Some(started.elapsed());
                    false
                })
                .unwrap();
            println!(
                "{name} @ {} s : premier morceau {:?}",
                first / 44_100,
                first_chunk
            );
        }
    }
    let _ = std::fs::remove_dir_all(&dir);
}

// ---------------------------------------------------------------------------
// Fermeture pendant l'en-tête, révisions, panne, fin réelle, débit
// ---------------------------------------------------------------------------

#[test]
fn closing_while_the_header_is_read_is_a_cancellation_not_an_unreadable_file() {
    let ffmpeg = get_ffmpeg_path().expect("FFmpeg requis");
    let dir = scratch();
    let tone = dir.join("tone.wav");
    generate(&ffmpeg, STEREO, &[], &tone);
    let witness = paced_witness();
    let (transport, _events) = transport(&witness);
    let transport = Arc::new(transport);
    transport.claim("t1");
    // Le faux exécutable tient lieu de ffmpeg : la lecture de l'en-tête ne répond jamais.
    let opening = {
        let transport = transport.clone();
        let tone = tone.clone();
        std::thread::spawn(move || transport.open_file("t1", &tone, &frozen_decoder()))
    };
    std::thread::sleep(Duration::from_millis(300));
    let started = Instant::now();
    assert!(transport.unload("t1").unwrap().applied);
    let opened = opening.join().unwrap().expect("pas d'erreur à afficher");
    assert!(opened.superseded);
    assert!(
        started.elapsed() < Duration::from_secs(1),
        "{:?}",
        started.elapsed()
    );
    assert!(!transport.play("t1", None).unwrap().applied);
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn closing_between_the_header_and_the_install_installs_nothing() {
    let ffmpeg = get_ffmpeg_path().expect("FFmpeg requis");
    let dir = scratch();
    let tone = dir.join("tone.wav");
    generate(&ffmpeg, STEREO, &[], &tone);
    let witness = paced_witness();
    let (transport, _events) = transport(&witness);
    transport.claim("t1");
    let (cancelled, kill) = transport.lease_tools("t1").unwrap();
    let session = ListenSession::open(&tone, &ffmpeg, kill, &cancelled).unwrap();
    // Barrière : la fermeture arrive entre la fin de l'en-tête et l'installation.
    assert!(transport.unload("t1").unwrap().applied);
    let opened = transport.install("t1", Box::new(session)).unwrap();
    assert!(opened.superseded);
    assert!(transport.state("t1").is_none());
    assert!(!transport.play("t1", None).unwrap().applied);
    std::thread::sleep(Duration::from_millis(60));
    assert!(witness.recorded().iter().all(|s| *s == 0.0));
    let _ = std::fs::remove_dir_all(&dir);
}

fn threaded(transport: Transport) -> Arc<Transport> {
    Arc::new(transport)
}

#[test]
fn each_revision_describes_its_own_gesture_when_a_pause_is_followed_by_a_play() {
    let witness = paced_witness();
    let (transport, events) = transport(&witness);
    let transport = threaded(transport);
    transport.claim("t1");
    transport
        .install("t1", Box::new(Tone::new(0.3, 440.0, 4_000_000)))
        .unwrap();
    transport.play("t1", None).unwrap();
    wait_for("lecture", || events.statuses().contains(&Status::Playing));
    // Barrière avant émission : tout ce qui est capturé attend la sortie.
    let held = events.gate.lock().unwrap();
    let pause = {
        let transport = transport.clone();
        std::thread::spawn(move || transport.pause("t1").unwrap())
    };
    std::thread::sleep(Duration::from_millis(150));
    let play = {
        let transport = transport.clone();
        std::thread::spawn(move || transport.play("t1", None).unwrap())
    };
    std::thread::sleep(Duration::from_millis(150));
    drop(held);
    let (pause, play) = (pause.join().unwrap(), play.join().unwrap());
    assert!(pause.applied && play.applied && pause.revision < play.revision);
    wait_for("émission", || {
        events.all().iter().any(|e| e.revision == play.revision)
    });
    let all = events.all();
    let revisions: Vec<u64> = all.iter().map(|e| e.revision).collect();
    assert!(revisions.windows(2).all(|w| w[0] < w[1]), "{revisions:?}");
    let status_of = |revision: u64| {
        all.iter()
            .find(|e| e.revision == revision)
            .map(|e| e.state.status)
    };
    assert_eq!(status_of(pause.revision), Some(Status::Paused));
    assert_eq!(status_of(play.revision), Some(Status::Playing));
    transport.stop("t1").unwrap();
}

#[test]
fn an_interruption_is_captured_before_the_stop_that_follows_it() {
    let witness = paced_witness();
    let (transport, events) = transport(&witness);
    let transport = threaded(transport);
    transport.claim("t1");
    transport
        .install("t1", Box::new(Tone::new(0.3, 440.0, 4_000_000)))
        .unwrap();
    transport.play("t1", None).unwrap();
    wait_for("lecture", || witness.recorded().len() >= 2_000);
    let held = events.gate.lock().unwrap();
    witness.set_route("autre");
    witness.lose_device();
    wait_for("sortie relâchée", || !witness.is_open());
    let stop = {
        let transport = transport.clone();
        std::thread::spawn(move || transport.stop("t1").unwrap())
    };
    std::thread::sleep(Duration::from_millis(150));
    drop(held);
    let stop = stop.join().unwrap();
    wait_for("émission", || {
        events.all().iter().any(|e| e.revision == stop.revision)
    });
    let all = events.all();
    let interrupted = all
        .iter()
        .position(|e| e.state.status == Status::Interrupted)
        .expect("Interrupted capturé");
    let stopped = all
        .iter()
        .position(|e| e.revision == stop.revision)
        .unwrap();
    assert!(interrupted < stopped);
    assert_eq!(all[stopped].state.status, Status::Stopped);
}

#[test]
fn a_decoder_failure_is_one_terminal_event_and_an_explicit_play_resumes() {
    let witness = paced_witness();
    let (transport, events) = transport(&witness);
    transport.claim("t1");
    let tone = Tone::new(0.3, 440.0, 400_000);
    tone.fail_render.store(true, Ordering::Release);
    let fail = tone.fail_render.clone();
    transport.install("t1", Box::new(tone)).unwrap();
    transport.play("t1", None).unwrap();
    wait_for("panne", || events.all().iter().any(|e| e.error.is_some()));
    // Deux périodes d'observation : aucune réémission.
    std::thread::sleep(Duration::from_millis(500));
    let failures: Vec<_> = events
        .all()
        .into_iter()
        .filter(|e| e.error.is_some())
        .collect();
    assert_eq!(failures.len(), 1, "panne signalée une seule fois");
    let failure = &failures[0];
    assert_eq!(failure.state.status, Status::Interrupted);
    assert_eq!(
        failure.error.as_ref().unwrap().code,
        codes::AUDIO_OUTPUT_STREAM_FAILED
    );
    let after = events
        .all()
        .iter()
        .filter(|e| e.revision > failure.revision)
        .count();
    assert_eq!(after, 0, "aucun événement après la transition terminale");
    // Reprise explicite : le producteur est relancé, l'erreur disparaît.
    fail.store(false, Ordering::Release);
    let resumed = transport.play("t1", None).unwrap();
    assert!(resumed.applied);
    wait_for("reprise audible", || heard(&witness, 0.3));
    let state = transport.state("t1").unwrap().state;
    assert_eq!(state.status, Status::Playing);
    assert!(state.error.is_none());
}

fn listen_to(
    transport: &Transport,
    ffmpeg: &Path,
    path: &Path,
    id: &str,
    announced: u64,
) -> super::transport::Opened {
    transport.claim(id);
    let (cancelled, kill) = transport.lease_tools(id).unwrap();
    let session = ListenSession::open(path, ffmpeg, kill, &cancelled)
        .unwrap()
        .announced(announced);
    transport.install(id, Box::new(session)).unwrap()
}

#[test]
fn a_jump_beyond_the_real_end_ends_the_sound_without_an_error() {
    let ffmpeg = get_ffmpeg_path().expect("FFmpeg requis");
    let dir = scratch();
    let signal = "aevalsrc=0.4*sin(2*PI*440*t):s=44100:d=2";
    let cases: [(&str, &[&str], bool); 2] = [
        (
            "end.mp3",
            &["-ac", "1", "-c:a", "libmp3lame", "-b:a", "96k"],
            false,
        ),
        ("end.m4a", &["-ac", "1", "-c:a", "aac", "-b:a", "96k"], true),
    ];
    for (name, args, exact_expected) in cases {
        let path = dir.join(name);
        generate(&ffmpeg, signal, args, &path);
        let witness = paced_witness();
        let (transport, events) = transport(&witness);
        // L'en-tête annonce 5 s pour un son de 2 s ; l'utilisateur saute à 4 s.
        let opened = listen_to(&transport, &ffmpeg, &path, "t1", 5 * 44_100);
        assert!(!opened.superseded && !opened.duration_exact, "{name}");
        assert!(transport.seek("t1", 4 * 44_100).unwrap().applied, "{name}");
        assert!(transport.play("t1", None).unwrap().applied, "{name}");
        wait_for("fin du son", || events.statuses().contains(&Status::Ended));
        assert!(events.all().iter().all(|e| e.error.is_none()), "{name}");
        let last = events.all().pop().unwrap();
        assert_eq!(last.state.status, Status::Ended, "{name}");
        assert_eq!(last.state.duration_exact, exact_expected, "{name}");
        if exact_expected {
            // Décodé depuis l'origine : la durée corrigée est la vraie (2 s, plus le remplissage de l'encodeur AAC).
            assert!(
                (88_200..=89_300).contains(&last.state.duration_frames),
                "{name} : {}",
                last.state.duration_frames
            );
        } else {
            assert!(last.state.duration_frames <= 5 * 44_100, "{name}");
        }
    }
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn a_jump_beyond_a_downward_corrected_duration_ends_without_an_error() {
    let ffmpeg = get_ffmpeg_path().expect("FFmpeg requis");
    let dir = scratch();
    let path = dir.join("over.m4a");
    generate(
        &ffmpeg,
        "aevalsrc=0.4*sin(2*PI*440*t):s=44100:d=2",
        &["-ac", "1", "-c:a", "aac", "-b:a", "96k"],
        &path,
    );
    for playing in [true, false] {
        let witness = paced_witness();
        let (transport, events) = transport(&witness);
        // En-tête annoncé à 5 s pour 2 s réelles ; la durée est corrigée pendant la lecture.
        let opened = listen_to(&transport, &ffmpeg, &path, "o", 5 * 44_100);
        assert!(!opened.duration_exact);
        transport.play("o", None).unwrap();
        wait_for("durée corrigée", || {
            transport.state("o").is_some_and(|s| s.state.duration_exact)
        });
        let corrected = transport.state("o").unwrap().state.duration_frames;
        assert!(corrected < 3 * 44_100, "{corrected}");
        if !playing {
            transport.pause("o").unwrap();
        }
        let before = events.all().len();
        // Saut à 3 s : au-delà de la fin réelle.
        assert!(
            transport.seek("o", 3 * 44_100).unwrap().applied,
            "{playing}"
        );
        wait_for("fin du son", || {
            transport
                .state("o")
                .is_some_and(|s| s.state.status == Status::Ended)
        });
        assert!(events.all().iter().all(|e| e.error.is_none()), "{playing}");
        let later: Vec<_> = events.all().split_off(before);
        assert!(!later.is_empty());
        assert!(is_silent(&transport), "{playing}");
    }
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn an_underestimating_header_does_not_make_a_burst_of_events() {
    let ffmpeg = get_ffmpeg_path().expect("FFmpeg requis");
    let dir = scratch();
    let path = dir.join("long.wav");
    // 30 s : le producteur ne peut pas tout décoder d'avance, la durée grandit pendant
    // toute la fenêtre d'observation.
    generate(
        &ffmpeg,
        "aevalsrc=0.4*sin(2*PI*440*t):s=44100:d=30",
        &["-ac", "1"],
        &path,
    );
    let witness = paced_witness();
    let (transport, events) = transport(&witness);
    listen_to(&transport, &ffmpeg, &path, "t1", 1_000);
    transport.play("t1", None).unwrap();
    let before = events.all().len();
    std::thread::sleep(Duration::from_millis(1_100));
    let window: Vec<_> = events.all().split_off(before);
    // La durée grandit à chaque morceau : seule la position périodique (~5 Hz) émet.
    assert!(
        (3..=8).contains(&window.len()),
        "{} événements en 1,1 s",
        window.len()
    );
    let mut durations: Vec<u64> = window
        .iter()
        .filter(|e| !e.state.duration_exact)
        .map(|e| e.state.duration_frames)
        .collect();
    durations.sort_unstable();
    durations.dedup();
    assert!(
        durations.len() >= 2,
        "la durée provisoire doit grandir dans la fenêtre : {durations:?}"
    );
    transport.stop("t1").unwrap();
    let _ = std::fs::remove_dir_all(&dir);
}

// ---------------------------------------------------------------------------
// Propriétaire de la prise, jetons à usage unique, éviction, borne provisoire,
// panne unique
// ---------------------------------------------------------------------------

/// Le témoin entend du son dans une fenêtre fraîche.
fn is_audible(transport: &Transport) -> bool {
    transport.witness_summary(true).unwrap();
    std::thread::sleep(Duration::from_millis(150));
    transport.witness_summary(true).unwrap().non_zero_frames > 1_000
}

/// Silence dans une fenêtre fraîche, après le temps de vider ce qui était déjà écrit.
fn is_silent(transport: &Transport) -> bool {
    std::thread::sleep(Duration::from_millis(100));
    transport.witness_summary(true).unwrap();
    std::thread::sleep(Duration::from_millis(200));
    transport.witness_summary(true).unwrap().non_zero_frames == 0
}

#[test]
fn a_page_reload_releases_only_the_claim_of_that_page() {
    let witness = paced_witness();
    let (transport, events) = transport(&witness);
    transport.claim_for("w1", "main");
    transport
        .install("w1", Box::new(Tone::new(0.3, 440.0, 4_000_000)))
        .unwrap();
    transport.play("w1", None).unwrap();
    wait_for("w1 audible", || heard(&witness, 0.3));
    // Le rechargement d'une autre webview ne touche pas cette prise.
    assert!(!transport.release_owner("other"));
    assert!(!transport.release_owner(""));
    assert!(is_audible(&transport));
    assert!(transport.release_owner("main"));
    assert!(is_silent(&transport));
    assert!(!transport.play("w1", None).unwrap().applied);
    assert!(transport.state("w1").is_none());
    let evictions: Vec<_> = events.all().into_iter().filter_map(|e| e.evicted).collect();
    assert_eq!(evictions.len(), 1);
    assert_eq!(evictions[0].load_id, "w1");
    assert!(evictions[0].position_frames > 0);
    // Une prise déjà close n'est pas libérée deux fois.
    assert!(!transport.release_owner("main"));
}

#[test]
fn a_page_reload_before_any_claim_starts_nothing() {
    let witness = paced_witness();
    let (transport, events) = transport(&witness);
    assert!(!transport.release_owner("main"));
    assert!(!transport.is_started());
    assert!(events.all().is_empty());
}

#[test]
fn a_gesture_right_after_a_reload_is_not_cut() {
    let witness = paced_witness();
    let (transport, _events) = transport(&witness);
    transport.claim_for("p1", "main");
    transport
        .install("p1", Box::new(Tone::new(0.3, 440.0, 4_000_000)))
        .unwrap();
    transport.play("p1", None).unwrap();
    wait_for("p1 audible", || heard(&witness, 0.3));
    assert!(transport.release_owner("main"));
    // La page rechargée joue tout de suite ; l'ancienne page n'a plus rien à dire.
    assert!(transport.claim_for("p2", "main").applied);
    transport
        .install("p2", Box::new(Tone::new(0.6, 330.0, 4_000_000)))
        .unwrap();
    transport.play("p2", None).unwrap();
    wait_for("p2 audible", || heard(&witness, 0.6));
    assert!(!transport.unload("p1").unwrap().applied);
    assert!(!transport.play("p1", None).unwrap().applied);
    assert!(!transport.stop("p1").unwrap().applied);
    assert!(is_audible(&transport));
    assert_eq!(transport.state("p2").unwrap().state.status, Status::Playing);
    transport.stop("p2").unwrap();
}

/// Prépare une prise `a` du propriétaire `main` dont le `play` reste bloqué dans l'ouverture
/// du périphérique (verrou de contrôle tenu). Rend la levée de l'ouverture et le fil du `play`.
fn slow_open_play(
    transport: &Arc<Transport>,
    witness: &WitnessBackend,
) -> (Arc<AtomicBool>, std::thread::JoinHandle<()>) {
    assert!(transport.claim_for("a", "main").applied);
    transport
        .install("a", Box::new(Tone::new(0.3, 440.0, 4_000_000)))
        .unwrap();
    let hold = witness.hold_next_open();
    let player = {
        let transport = transport.clone();
        std::thread::spawn(move || {
            let _ = transport.play("a", None);
        })
    };
    wait_for("ouverture bloquée", || witness.open_is_waiting());
    (hold, player)
}

#[test]
fn a_reload_during_a_slow_device_open_returns_at_once() {
    let witness = paced_witness();
    let (transport, events) = transport(&witness);
    let transport = Arc::new(transport);
    let (hold, player) = slow_open_play(&transport, &witness);
    // Le crochet de page (fil principal) n'attend jamais l'ouverture.
    let started = Instant::now();
    transport.release_owner("main");
    // Borne large : l'ouverture, elle, est retenue indéfiniment (jusqu'à `hold`). Une version
    // qui l'attendrait ne reviendrait pas, donc le test reste discriminant sous charge.
    assert!(
        started.elapsed() < Duration::from_secs(1),
        "le rechargement a attendu {:?}",
        started.elapsed()
    );
    hold.store(true, Ordering::Release);
    player.join().unwrap();
    wait_for("libération différée", || {
        events.all().iter().any(|e| e.evicted.is_some())
    });
    assert!(is_silent(&transport));
    let evictions: Vec<_> = events.all().into_iter().filter_map(|e| e.evicted).collect();
    assert_eq!(evictions.len(), 1);
    assert_eq!(evictions[0].load_id, "a");
}

#[test]
fn a_deferred_reload_never_releases_the_reloaded_page() {
    let witness = paced_witness();
    let (transport, events) = transport(&witness);
    let transport = Arc::new(transport);
    let (hold, player) = slow_open_play(&transport, &witness);
    // Rechargement : libération différée, puis la page rechargée prend la main avant ou après
    // son exécution (ordre non maîtrisé : le résultat doit être le même).
    transport.release_owner("main");
    let reloaded = {
        let transport = transport.clone();
        std::thread::spawn(move || {
            assert!(transport.claim_for("b", "main").applied);
            transport
                .install("b", Box::new(Tone::new(0.6, 330.0, 4_000_000)))
                .unwrap();
            transport.play("b", None).unwrap();
        })
    };
    std::thread::sleep(Duration::from_millis(30));
    hold.store(true, Ordering::Release);
    player.join().unwrap();
    reloaded.join().unwrap();
    wait_for("b audible", || heard(&witness, 0.6));
    std::thread::sleep(Duration::from_millis(200));
    assert!(is_audible(&transport));
    assert_eq!(transport.state("b").unwrap().state.status, Status::Playing);
    let evictions: Vec<_> = events.all().into_iter().filter_map(|e| e.evicted).collect();
    assert_eq!(evictions.len(), 1, "{evictions:?}");
    assert_eq!(evictions[0].load_id, "a");
}

/// Ordre défavorable, rendu déterministe : la libération de l'ancienne page s'exécute après le
/// `claim` de la page rechargée. L'époque de la nouvelle prise l'épargne.
#[test]
fn a_late_release_of_an_old_page_epoch_leaves_the_new_claim_alone() {
    let witness = paced_witness();
    // No guard thread: its tick may hold the lock and defer the release.
    let output = AudioOutput::with_guard(Arc::new(witness.clone()), false);
    assert!(output.claim("a", "main").0);
    // Rechargement : l'époque passe à 1 sans que la libération ne s'exécute encore.
    output.pages.lock().unwrap().insert("main".into(), 1);
    assert!(output.claim("b", "main").0);
    assert_eq!(output.lock().lease.epoch, 1);
    // La libération différée de l'ancienne page arrive après le claim de la nouvelle.
    assert!(output
        .release_locked(&mut output.lock(), "main", 1)
        .is_none());
    let control = output.lock();
    assert_eq!(control.lease.id, "b");
    assert!(!control.lease.cancelled.load(Ordering::Acquire));
    drop(control);
    // Un rechargement ultérieur (époque 2) libère bien la prise b.
    assert!(output.release_owner("main").is_some());
    assert!(output.lock().lease.cancelled.load(Ordering::Acquire));
}

#[test]
fn a_closed_or_current_token_cannot_be_claimed_again() {
    let witness = paced_witness();
    let (transport, _events) = transport(&witness);
    assert!(transport.claim("a").applied);
    transport
        .install("a", Box::new(Tone::new(0.3, 440.0, 400_000)))
        .unwrap();
    assert!(transport.unload("a").unwrap().applied);
    assert!(!transport.claim("a").applied, "jeton clos");
    assert!(!transport.play("a", None).unwrap().applied);
    // Le jeton courant, qui joue, ne s'auto-coupe pas.
    assert!(transport.claim("b").applied);
    transport
        .install("b", Box::new(Tone::new(0.5, 330.0, 4_000_000)))
        .unwrap();
    transport.play("b", None).unwrap();
    wait_for("b audible", || heard(&witness, 0.5));
    assert!(!transport.claim("b").applied, "jeton courant");
    assert!(is_audible(&transport));
    // Un jeton remplacé (a) ne revient pas non plus, même avec un autre jeton entre-temps.
    assert!(transport.claim("c").applied);
    assert!(!transport.claim("b").applied, "jeton remplacé");
    assert!(!transport.claim("a").applied);
    // La file est bornée : 64 jetons plus tard, le plus ancien est oublié.
    for n in 0..70 {
        assert!(transport.claim(&format!("n{n}")).applied);
    }
    assert!(!transport.claim("n69").applied);
    assert!(!transport.claim("n10").applied);
    assert!(transport.claim("a").applied, "au-delà de la file bornée");
}

#[test]
fn a_claim_names_the_evicted_claim_and_its_position() {
    let witness = paced_witness();
    let (transport, events) = transport(&witness);
    transport.claim("a");
    transport
        .install("a", Box::new(Tone::new(0.3, 440.0, 4_000_000)))
        .unwrap();
    transport.play("a", None).unwrap();
    wait_for("a joue 0,5 s", || witness.recorded().len() >= 22_050);
    let claimed = transport.claim("b");
    assert!(claimed.applied);
    let audible = witness.recorded().len() as u64;
    std::thread::sleep(Duration::from_millis(300));
    let all = events.all();
    let carriers: Vec<_> = all.iter().filter(|e| e.evicted.is_some()).collect();
    assert_eq!(carriers.len(), 1, "un seul événement porte l'éviction");
    let event = carriers[0];
    assert_eq!(event.revision, claimed.revision);
    assert_eq!(event.load_id, "b");
    let evicted = event.evicted.as_ref().unwrap();
    assert_eq!(evicted.load_id, "a");
    assert!(
        evicted.position_frames > 0 && evicted.position_frames <= audible,
        "{} / {audible}",
        evicted.position_frames
    );
    assert!(all
        .iter()
        .filter(|e| e.revision > claimed.revision)
        .all(|e| e.evicted.is_none()));
    // Un premier claim n'évince personne.
    let (fresh, fresh_events) = {
        let witness = paced_witness();
        transport_pair(&witness)
    };
    fresh.claim("x");
    assert!(fresh_events.all().iter().all(|e| e.evicted.is_none()));
}

/// `transport` sous un nom utilisable dans un test qui masque la fonction.
fn transport_pair(witness: &WitnessBackend) -> (Transport, Arc<Collector>) {
    transport(witness)
}

#[test]
fn a_jump_exactly_to_the_provisional_end_ends_instead_of_restarting() {
    let ffmpeg = get_ffmpeg_path().expect("FFmpeg requis");
    let dir = scratch();
    let signal = "aevalsrc=0.4*sin(2*PI*440*t):s=44100:d=2";
    let cases: [(&str, &[&str]); 2] = [
        (
            "bound.mp3",
            &["-ac", "1", "-c:a", "libmp3lame", "-b:a", "96k"],
        ),
        ("bound.m4a", &["-ac", "1", "-c:a", "aac", "-b:a", "96k"]),
    ];
    for (name, args) in cases {
        let path = dir.join(name);
        generate(&ffmpeg, signal, args, &path);
        let bound = 5 * 44_100;
        // (i) Saut à la borne en pause, puis Play.
        let witness = paced_witness();
        let (transport, events) = transport(&witness);
        let opened = listen_to(&transport, &ffmpeg, &path, "p", bound);
        assert!(!opened.duration_exact, "{name}");
        assert!(transport.seek("p", bound).unwrap().applied, "{name}");
        assert!(transport.play("p", None).unwrap().applied, "{name}");
        wait_for("fin (pause puis play)", || {
            events.statuses().contains(&Status::Ended)
        });
        assert!(events.all().iter().all(|e| e.error.is_none()), "{name}");
        assert!(
            witness.recorded().iter().all(|s| s.abs() < 0.02),
            "{name} : le début a été rejoué"
        );
        // (ii) Saut à la borne en lecture.
        let witness = paced_witness();
        let (transport, events) = transport_pair(&witness);
        listen_to(&transport, &ffmpeg, &path, "q", bound);
        transport.play("q", None).unwrap();
        wait_for("q audible", || heard(&witness, 0.4));
        assert!(transport.seek("q", bound).unwrap().applied, "{name}");
        wait_for("fin (saut en lecture)", || {
            events.statuses().contains(&Status::Ended)
        });
        assert!(events.all().iter().all(|e| e.error.is_none()), "{name}");
        assert!(is_silent(&transport), "{name} : le son a recommencé");
    }
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn a_jump_to_the_announced_end_of_an_underestimating_header_keeps_playing() {
    let ffmpeg = get_ffmpeg_path().expect("FFmpeg requis");
    let dir = scratch();
    let path = dir.join("under.wav");
    generate(
        &ffmpeg,
        "aevalsrc=0.4*sin(2*PI*440*t):s=44100:d=4",
        &["-ac", "1"],
        &path,
    );
    // En pause, à la borne annoncée (1 s) : le son continue au-delà.
    let witness = paced_witness();
    let (transport, _events) = transport(&witness);
    listen_to(&transport, &ffmpeg, &path, "u", 44_100);
    assert!(transport.seek("u", 44_100).unwrap().applied);
    transport.play("u", None).unwrap();
    wait_for("au-delà de la borne", || {
        transport
            .state("u")
            .is_some_and(|s| s.state.position_frames > 44_100 + 2_000)
    });
    let state = transport.state("u").unwrap().state;
    assert_eq!(state.status, Status::Playing);
    transport.stop("u").unwrap();
    // En lecture : le saut ne ramène jamais au début.
    let witness = paced_witness();
    let (transport, _events) = transport_pair(&witness);
    listen_to(&transport, &ffmpeg, &path, "v", 44_100);
    transport.play("v", None).unwrap();
    wait_for("v audible", || heard(&witness, 0.4));
    assert!(transport.seek("v", 44_100).unwrap().applied);
    wait_for("position après la borne", || {
        transport
            .state("v")
            .is_some_and(|s| s.state.position_frames > 44_100 + 2_000)
    });
    assert_eq!(transport.state("v").unwrap().state.status, Status::Playing);
    transport.stop("v").unwrap();
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn an_exact_duration_still_restarts_from_the_beginning_when_played_from_its_end() {
    let witness = paced_witness();
    let (transport, _events) = transport(&witness);
    transport.claim("t1");
    transport
        .install("t1", Box::new(Tone::new(0.3, 440.0, 20_000)))
        .unwrap();
    assert!(transport.play("t1", Some(20_000)).unwrap().applied);
    wait_for("repart du début", || heard(&witness, 0.3));
}

#[test]
fn a_failure_mid_sound_resumes_at_its_position() {
    let witness = paced_witness();
    let (transport, events) = transport(&witness);
    transport.claim("t1");
    let tone = Tone::new(0.3, 440.0, 400_000);
    let fail = tone.fail_render.clone();
    transport.install("t1", Box::new(tone)).unwrap();
    transport.play("t1", None).unwrap();
    // Le son a joué environ une seconde quand le fournisseur tombe en panne.
    wait_for("1 s de son", || witness.recorded().len() >= 44_100);
    fail.store(true, Ordering::Release);
    wait_for("panne", || events.all().iter().any(|e| e.error.is_some()));
    let failure = events
        .all()
        .into_iter()
        .find(|e| e.error.is_some())
        .unwrap();
    assert_eq!(failure.state.status, Status::Interrupted);
    let position = failure.state.position_frames;
    assert!(position >= 35_000, "position de panne : {position}");
    // Pause et saut ne réémettent pas l'erreur ; l'état la garde pour le diagnostic.
    let before = events.all().len();
    assert!(transport.pause("t1").unwrap().applied);
    assert!(transport.seek("t1", position).unwrap().applied);
    let later: Vec<_> = events.all().split_off(before);
    assert!(later.len() >= 2);
    assert!(later.iter().all(|e| e.error.is_none()), "{later:?}");
    assert_eq!(events.all().iter().filter(|e| e.error.is_some()).count(), 1);
    // Reprise explicite à la position de panne.
    fail.store(false, Ordering::Release);
    witness.clear_recording();
    let before_resume = events.all().len();
    assert!(transport.play("t1", None).unwrap().applied);
    wait_for("reprise audible", || heard(&witness, 0.3));
    // Le premier événement `Playing` après le geste, pas le dernier.
    let resumed = events
        .all()
        .split_off(before_resume)
        .into_iter()
        .find(|e| e.state.status == Status::Playing)
        .unwrap();
    assert!(
        resumed.state.position_frames >= position,
        "{} < {position}",
        resumed.state.position_frames
    );
    assert!(resumed.error.is_none());
}

#[test]
fn no_event_is_playing_with_an_error() {
    let witness = paced_witness();
    let (transport, events) = transport(&witness);
    for round in 0..20u64 {
        let id = format!("f{round}");
        transport.claim(&id);
        let tone = Tone::new(0.3, 440.0, 4_000_000);
        let fail = tone.fail_render.clone();
        transport.install(&id, Box::new(tone)).unwrap();
        transport.play(&id, None).unwrap();
        // Instant de panne variable, pendant que l'observateur tourne.
        std::thread::sleep(Duration::from_millis(3 + (round * 7) % 41));
        fail.store(true, Ordering::Release);
        wait_for("panne de la ronde", || {
            events
                .all()
                .iter()
                .any(|e| e.load_id == id && e.error.is_some())
        });
        std::thread::sleep(Duration::from_millis(60));
        let errors = events
            .all()
            .iter()
            .filter(|e| e.load_id == id && e.error.is_some())
            .count();
        assert_eq!(errors, 1, "{id} : panne montrée une seule fois");
    }
    for event in events.all() {
        assert!(
            !(event.state.status == Status::Playing
                && (event.error.is_some() || event.state.error.is_some())),
            "{event:?}"
        );
    }
}

#[test]
fn opening_publishes_loading_before_installed() {
    let witness = paced_witness();
    let (transport, events) = transport(&witness);
    let transport = Arc::new(transport);
    transport.claim("t1");
    let release = Arc::new(AtomicBool::new(false));
    let mut slow = Tone::new(0.3, 440.0, 100_000);
    slow.hold = Some(release.clone());
    let opening = {
        let transport = transport.clone();
        std::thread::spawn(move || transport.install("t1", Box::new(slow)))
    };
    wait_for("Loading publié", || {
        events
            .all()
            .iter()
            .any(|e| e.load_id == "t1" && e.state.status == Status::Loading)
    });
    release.store(true, Ordering::Release);
    assert!(!opening.join().unwrap().unwrap().superseded);
    let all = events.all();
    let loading = all
        .iter()
        .position(|e| e.state.status == Status::Loading)
        .unwrap();
    let installed = all
        .iter()
        .position(|e| e.state.status == Status::Stopped && e.state.duration_frames == 100_000)
        .unwrap();
    assert!(loading < installed);
}

/// Rechargement pendant une ouverture lente du périphérique : quand l'ouverture se termine, le
/// `play` de la prise périmée ne démarre aucun son (aucune trame de l'ancienne prise, donc
/// aucun fragment sans rampe). L'époque est posée à la main, sans libération différée, pour
/// que seule la garde de `play_step` (après l'ouverture) soit en jeu.
#[test]
fn a_play_finishing_its_open_after_a_reload_starts_no_sound() {
    let witness = paced_witness();
    // No guard thread: its tick may hold the lock and defer the release.
    let output = AudioOutput::with_guard(Arc::new(witness.clone()), false);
    assert!(output.claim("a", "main").0);
    output
        .load_for("a", Box::new(Tone::new(0.3, 440.0, 4_000_000)))
        .unwrap();
    let hold = witness.hold_next_open();
    let player = {
        let output = output.clone();
        std::thread::spawn(move || {
            let _ = output.play_for("a", None);
        })
    };
    wait_for("ouverture bloquée", || witness.open_is_waiting());
    output.pages.lock().unwrap().insert("main".into(), 1);
    hold.store(true, Ordering::Release);
    player.join().unwrap();
    std::thread::sleep(Duration::from_millis(200));
    assert!(
        witness.recorded().iter().all(|s| *s == 0.0),
        "trames de l'ancienne prise après le rechargement"
    );
    assert_ne!(output.lock().status, Status::Playing);
    // La libération de la page rechargée, elle, coupe bien la prise.
    assert!(output.release_owner("main").is_some());
}

// ---------------------------------------------------------------------------
// Ouverture du périphérique hors du verrou de contrôle, préouverture, relâche
// ---------------------------------------------------------------------------

/// Sortie à prise `a` chargée d'un son long, prête à jouer.
fn loaded_output(witness: &WitnessBackend) -> Arc<AudioOutput> {
    let output = AudioOutput::new(Arc::new(witness.clone()));
    assert!(output.claim("a", "main").0);
    output
        .load_for("a", Box::new(Tone::new(0.3, 440.0, 4_000_000)))
        .unwrap();
    output
}

fn play_in_thread(
    output: &Arc<AudioOutput>,
    id: &'static str,
    from: Option<u64>,
) -> std::thread::JoinHandle<Result<Option<u64>, OutputError>> {
    let output = output.clone();
    std::thread::spawn(move || output.play_for(id, from))
}

/// Lit `snapshot` sur un fil : si le verrou était tenu par l'ouverture, la lecture ne reviendrait
/// pas avant la levée (le test échoue au délai au lieu de se bloquer).
fn snapshot_within(
    output: &Arc<AudioOutput>,
    id: &'static str,
    limit: Duration,
) -> Option<OutputState> {
    let (tx, rx) = std::sync::mpsc::channel();
    let output = output.clone();
    std::thread::spawn(move || {
        let _ = tx.send(output.snapshot(id).map(|(_, state)| state));
    });
    rx.recv_timeout(limit)
        .expect("snapshot bloqué par l'ouverture du périphérique")
}

#[test]
fn state_answers_while_the_device_opens_and_shows_loading() {
    let witness = paced_witness();
    let output = loaded_output(&witness);
    let hold = witness.hold_next_open();
    let player = play_in_thread(&output, "a", None);
    wait_for("ouverture bloquée", || witness.open_is_waiting());
    let state = snapshot_within(&output, "a", Duration::from_secs(2)).unwrap();
    assert_eq!(state.status, Status::Loading);
    hold.store(true, Ordering::Release);
    assert!(player.join().unwrap().unwrap().is_some());
    assert_eq!(output.state().status, Status::Playing);
    assert_eq!(witness.opens(), 1);
    output.stop();
}

#[test]
fn the_loading_state_reaches_the_event_journal_before_the_open_ends() {
    let witness = paced_witness();
    let output = loaded_output(&witness);
    while output.pop_event().is_some() {}
    let hold = witness.hold_next_open();
    let player = play_in_thread(&output, "a", None);
    wait_for("ouverture bloquée", || witness.open_is_waiting());
    let mut seen = Vec::new();
    while let Some(event) = output.pop_event() {
        seen.push(event.state.status);
    }
    assert!(seen.contains(&Status::Loading), "{seen:?}");
    hold.store(true, Ordering::Release);
    player.join().unwrap().unwrap();
    output.stop();
}

#[test]
fn two_concurrent_plays_during_the_open_make_one_stream_and_one_generation() {
    let witness = paced_witness();
    let output = loaded_output(&witness);
    let before = output.state().generation;
    let hold = witness.hold_next_open();
    let first = play_in_thread(&output, "a", None);
    wait_for("ouverture bloquée", || witness.open_is_waiting());
    let second = play_in_thread(&output, "a", None);
    // Le second Play ne rouvre pas : il reconnaît l'attente du premier et revient sans attendre
    // l'ouverture (toujours bloquée).
    wait_for("second Play revenu", || second.is_finished());
    hold.store(true, Ordering::Release);
    assert!(first.join().unwrap().unwrap().is_some());
    assert!(second.join().unwrap().unwrap().is_some());
    assert_eq!(witness.opens(), 1);
    let state = output.state();
    assert_eq!(state.status, Status::Playing);
    assert_eq!(state.generation, before.wrapping_add(1));
    output.stop();
}

#[test]
fn two_plays_with_a_start_during_the_open_open_once_and_the_last_start_wins() {
    let witness = paced_witness();
    let output = loaded_output(&witness);
    let hold = witness.hold_next_open();
    let first = play_in_thread(&output, "a", Some(10_000));
    wait_for("ouverture bloquée", || witness.open_is_waiting());
    let second = play_in_thread(&output, "a", Some(50_000));
    // Le second Play a remplacé l'attente (deuxième jeton) avant la fin de l'ouverture.
    wait_for("attente remplacée", || {
        output.play_tickets.load(Ordering::Relaxed) == 2
    });
    hold.store(true, Ordering::Release);
    first.join().unwrap().unwrap();
    second.join().unwrap().unwrap();
    assert_eq!(witness.opens(), 1);
    let state = output.state();
    assert_eq!(state.status, Status::Playing);
    assert!(state.position_frames >= 50_000, "{}", state.position_frames);
    output.stop();
}

#[test]
fn a_claim_during_the_open_leaves_the_evicted_play_without_sound() {
    let witness = paced_witness();
    let output = loaded_output(&witness);
    let hold = witness.hold_next_open();
    let player = play_in_thread(&output, "a", None);
    wait_for("ouverture bloquée", || witness.open_is_waiting());
    // Une autre prise s'installe pendant l'ouverture : A est évincée, son Play est périmé.
    assert!(output.claim("b", "main").0);
    hold.store(true, Ordering::Release);
    assert!(player.join().unwrap().unwrap().is_none());
    std::thread::sleep(Duration::from_millis(150));
    assert!(
        witness.recorded().iter().all(|s| *s == 0.0),
        "le flux ouvert pour A a sonné"
    );
    assert_ne!(output.state().status, Status::Playing);
    // B réutilise le flux ouvert, sans en rouvrir un autre.
    output
        .load_for("b", Box::new(Tone::new(0.6, 330.0, 4_000_000)))
        .unwrap();
    output.play_for("b", None).unwrap();
    wait_for("B audible", || heard(&witness, 0.6));
    assert_eq!(witness.opens(), 1);
    output.stop();
}

#[test]
fn a_stop_during_the_open_cancels_the_play() {
    let witness = paced_witness();
    let output = loaded_output(&witness);
    let hold = witness.hold_next_open();
    let player = play_in_thread(&output, "a", None);
    wait_for("ouverture bloquée", || witness.open_is_waiting());
    assert!(output.stop_for("a").is_some());
    assert_eq!(output.state().status, Status::Stopped);
    hold.store(true, Ordering::Release);
    player.join().unwrap().unwrap();
    std::thread::sleep(Duration::from_millis(150));
    assert_eq!(output.state().status, Status::Stopped);
    assert!(witness.recorded().iter().all(|s| *s == 0.0));
}

#[test]
fn a_seek_during_the_open_moves_the_start_of_the_pending_play() {
    let witness = paced_witness();
    let output = loaded_output(&witness);
    let hold = witness.hold_next_open();
    let player = play_in_thread(&output, "a", None);
    wait_for("ouverture bloquée", || witness.open_is_waiting());
    assert!(output.seek_for("a", 20_000).unwrap().is_some());
    assert_eq!(output.state().status, Status::Loading);
    assert_eq!(output.lock().position, 20_000);
    hold.store(true, Ordering::Release);
    player.join().unwrap().unwrap();
    let state = output.state();
    assert_eq!(state.status, Status::Playing);
    assert!(state.position_frames >= 20_000, "{}", state.position_frames);
    output.stop();
}

/// Un Play bloqué dans l'ouverture : une coupure interne (veille, route, lecture d'état) ne
/// l'annule pas ; l'erreur d'ouverture est rendue telle quelle, statut d'avant rétabli.
fn suspended_during_open(observe: impl Fn(&Arc<AudioOutput>)) {
    let witness = paced_witness();
    let output = loaded_output(&witness);
    let hold = witness.hold_next_open();
    let player = play_in_thread(&output, "a", None);
    wait_for("ouverture bloquée", || witness.open_is_waiting());
    output.on_suspend();
    observe(&output);
    assert!(output.lock().pending_play.is_some());
    assert_eq!(output.state().status, Status::Loading);
    hold.store(true, Ordering::Release);
    assert!(player.join().unwrap().is_err());
    assert_eq!(output.state().status, Status::Stopped);
    assert!(output.lock().pending_play.is_none());
    std::thread::sleep(Duration::from_millis(100));
    assert!(witness.recorded().iter().all(|s| *s == 0.0));
}

#[test]
fn a_suspend_during_the_open_returns_the_open_error() {
    suspended_during_open(|_| {});
}

#[test]
fn a_suspend_followed_by_observer_reads_during_the_open_returns_the_open_error() {
    suspended_during_open(|output| {
        output.tick();
        output.snapshot("a");
        output.poll_route();
    });
}

#[test]
fn a_failed_open_returns_the_previous_status_and_the_error() {
    let witness = paced_witness();
    let output = loaded_output(&witness);
    witness.fail_next_open();
    assert!(output.play_for("a", None).is_err());
    assert_eq!(output.state().status, Status::Stopped);
    // Le Play suivant réussit.
    output.play_for("a", None).unwrap();
    assert_eq!(output.state().status, Status::Playing);
    output.stop();
}

#[test]
fn warm_opens_the_device_once_and_the_first_play_does_not_reopen() {
    let witness = paced_witness();
    let output = loaded_output(&witness);
    output.warm().unwrap();
    assert!(witness.is_open());
    assert_eq!(witness.opens(), 1);
    output.warm().unwrap();
    output.play_for("a", None).unwrap();
    assert_eq!(witness.opens(), 1);
    assert_eq!(output.state().status, Status::Playing);
    output.stop();
}

#[test]
fn signal_in_pause_preserves_position_and_emits_no_ended() {
    let witness = WitnessBackend::new(48_000, 2);
    let (transport, events) = transport(&witness);
    transport.claim("signal");
    transport
        .install("signal", Box::new(Tone::new(0.1, 220.0, 441_000)))
        .unwrap();
    transport.play("signal", None).unwrap();
    wait_for("signal playback queued", || {
        transport.state("signal").unwrap().state.queued_frames > 1000
    });
    witness.pull(1000);
    transport.pause("signal").unwrap();
    let before = transport.state("signal").unwrap().state;
    assert_eq!(before.status, Status::Paused);
    assert!(before.position_frames > 0);
    let event_count = events.all().len();
    transport
        .play_notification(super::signal::Notification::Done)
        .unwrap();
    let samples = witness.pull(24_000);
    // Après l'extinction de lecture, le bip reste audible pendant la pause.
    assert!(samples[1000..].iter().any(|s| s.abs() > 0.01));
    let after = transport.state("signal").unwrap().state;
    assert_eq!(after.status, Status::Paused);
    assert_eq!(after.position_frames, before.position_frames);
    assert_eq!(after.generation, before.generation);
    assert_eq!(after.signal_frames - before.signal_frames, 22_080);
    assert!(events.all()[event_count..]
        .iter()
        .all(|event| event.state.status != Status::Ended));
}

#[test]
fn warm_then_a_route_change_before_play_reopens() {
    let witness = paced_witness();
    let output = loaded_output(&witness);
    output.warm().unwrap();
    witness.set_route("casque");
    output.play_for("a", None).unwrap();
    assert_eq!(witness.opens(), 2);
    assert_eq!(output.state().route.as_deref(), Some("casque"));
    output.stop();
}

#[test]
fn an_idle_stream_is_released_after_the_delay_and_the_next_play_reopens() {
    let witness = paced_witness();
    let output = loaded_output(&witness);
    output.warm().unwrap();
    let now = Instant::now();
    // L'horloge est injectée : aucune attente réelle de 30 s.
    assert!(!output.release_idle(now + Duration::from_secs(29)));
    assert!(witness.is_open());
    assert!(output.release_idle(now + Duration::from_secs(31)));
    assert!(!witness.is_open());
    output.play_for("a", None).unwrap();
    assert_eq!(witness.opens(), 2);
    assert_eq!(output.state().status, Status::Playing);
    output.stop();
}

#[test]
fn a_playing_stream_is_never_released_as_idle() {
    let witness = paced_witness();
    let output = loaded_output(&witness);
    output.play_for("a", None).unwrap();
    let later = Instant::now() + Duration::from_secs(120);
    assert!(!output.release_idle(later));
    assert!(witness.is_open());
    // Une fois en pause, le délai repart de la dernière activité constatée.
    output.pause_for("a");
    assert!(!output.release_idle(later + Duration::from_secs(5)));
    assert!(output.release_idle(later + Duration::from_secs(31)));
    assert!(!witness.is_open());
}

#[test]
fn a_pause_right_after_a_seek_during_the_open_keeps_the_new_position() {
    let witness = paced_witness();
    let output = loaded_output(&witness);
    let hold = witness.hold_next_open();
    let player = play_in_thread(&output, "a", None);
    wait_for("ouverture bloquée", || witness.open_is_waiting());
    output.seek_for("a", 30_000).unwrap();
    output.pause_for("a");
    let state = output.state();
    assert_eq!(state.status, Status::Stopped);
    assert_eq!(state.position_frames, 30_000);
    hold.store(true, Ordering::Release);
    player.join().unwrap().unwrap();
    assert_eq!(output.state().position_frames, 30_000);
}
