//! Écoute de la recette : mise à jour sans rechargement, navette (avant ×N, arrière), lecture d'une
//! plage. Une **rampe** (la valeur de l'échantillon est son numéro de trame, signe et pente
//! choisis) prouve le sens, la vitesse et l'absence de trame périmée. La sortie témoin tirée à la
//! main (`pull`) rend les essais déterministes ; ffmpeg est le vrai pour les recettes sur fichiers.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use super::recipe_session::{check_sources, recipe_from_files, resolver_for};
use super::transport::{AudioOutputEvent, StateSink, Transport};
use super::witness::WitnessBackend;
use super::*;
use crate::services::audio_workshop::recipe::Recipe;
use crate::support::ffmpeg::get_ffmpeg_path;
use crate::support::user_message::{codes, UserMessage};

// ---------------------------------------------------------------------------
// Aides
// ---------------------------------------------------------------------------

fn wait_for(what: &str, condition: impl Fn() -> bool) {
    let deadline = Instant::now() + Duration::from_secs(10);
    while !condition() {
        assert!(Instant::now() < deadline, "délai dépassé : {what}");
        std::thread::sleep(Duration::from_millis(1));
    }
}

/// Rampe mono : l'échantillon de la trame `f` vaut `signe × pente × (f + 1)`.
struct Ramp {
    length: u64,
    sign: f32,
    slope: f32,
    random: bool,
    hold: Option<Arc<AtomicBool>>,
    fail_prepare: bool,
    /// Plus grand nombre de trames passées au `sink` en un seul appel de `render`.
    biggest: Arc<AtomicUsize>,
}

impl Ramp {
    fn new(length: u64) -> Self {
        Self {
            length,
            sign: 1.0,
            slope: 1.0,
            random: true,
            hold: None,
            fail_prepare: false,
            biggest: Arc::new(AtomicUsize::new(0)),
        }
    }

    fn negative(mut self) -> Self {
        self.sign = -1.0;
        self
    }

    fn steep(mut self, slope: f32) -> Self {
        self.slope = slope;
        self
    }

    /// Accès séquentiel seulement (comme une écoute directe).
    fn sequential(mut self) -> Self {
        self.random = false;
        self
    }

    /// `prepare` attend la levée du drapeau rendu (ou l'annulation).
    fn held(mut self) -> (Self, Arc<AtomicBool>) {
        let hold = Arc::new(AtomicBool::new(false));
        self.hold = Some(hold.clone());
        (self, hold)
    }

    fn failing(mut self) -> Self {
        self.fail_prepare = true;
        self
    }
}

impl PcmSession for Ramp {
    fn channels(&self) -> usize {
        1
    }

    fn length(&self) -> u64 {
        self.length
    }

    fn random_access(&self) -> bool {
        self.random
    }

    fn prepare(&mut self, cancelled: &AtomicBool) -> Result<(), OutputError> {
        if self.fail_prepare {
            return Err(OutputError::Session("boom".into()));
        }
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
        let mut at = start;
        let mut delivered = 0;
        while at < self.length && !cancelled.load(Ordering::Acquire) {
            let frames = 441.min(self.length - at);
            let chunk: Vec<f32> = (at..at + frames)
                .map(|frame| self.sign * self.slope * (frame as f32 + 1.0))
                .collect();
            let go = sink(&chunk);
            delivered += chunk.len();
            self.biggest.fetch_max(delivered, Ordering::Relaxed);
            if !go {
                return Ok(());
            }
            at += frames;
        }
        Ok(())
    }
}

fn manual() -> WitnessBackend {
    WitnessBackend::new(44_100, 1)
}

fn paced() -> WitnessBackend {
    WitnessBackend::new(44_100, 1).paced(441, Duration::from_millis(5))
}

fn output_with(witness: &WitnessBackend) -> Arc<AudioOutput> {
    AudioOutput::with_guard(Arc::new(witness.clone()), false)
}

/// Prise `a` du propriétaire `main`, `session` chargée.
fn loaded(witness: &WitnessBackend, session: Ramp) -> Arc<AudioOutput> {
    let output = output_with(witness);
    assert!(output.claim("a", "main").0);
    output.load_for("a", Box::new(session)).unwrap();
    output
}

fn state_of(output: &AudioOutput) -> OutputState {
    output.snapshot("a").expect("prise courante").1
}

fn queued(output: &AudioOutput) -> usize {
    state_of(output).queued_frames
}

fn wait_status(output: &AudioOutput, status: Status) {
    wait_for(&format!("statut {status:?}"), || {
        state_of(output).status == status
    });
}

/// Tire `total` trames par tampons de 441 (la position publiée suit les tampons).
fn pull_by_buffers(witness: &WitnessBackend, total: usize) -> Vec<f32> {
    let mut all = Vec::new();
    while all.len() < total {
        all.extend(witness.pull(441));
    }
    all
}

/// Tire jusqu'à ce que le statut change (la fin d'un son attend que la file soit vide).
fn pull_until(witness: &WitnessBackend, output: &AudioOutput, status: Status) -> Vec<f32> {
    let deadline = Instant::now() + Duration::from_secs(10);
    let mut all = Vec::new();
    while state_of(output).status != status {
        assert!(
            Instant::now() < deadline,
            "statut {status:?} jamais atteint"
        );
        all.extend(witness.pull(441));
        std::thread::sleep(Duration::from_millis(1));
    }
    all
}

fn silent(witness: &WitnessBackend) -> bool {
    std::thread::sleep(Duration::from_millis(100));
    (0..5).all(|_| witness.pull(441).iter().all(|sample| *sample == 0.0))
}

fn drain_events(output: &AudioOutput) -> Vec<AudioOutputEvent> {
    let mut events = Vec::new();
    while let Some(event) = output.pop_event() {
        events.push(event);
    }
    events
}

/// Écart moyen entre échantillons consécutifs d'une fenêtre (la pente de la rampe entendue).
fn mean_step(samples: &[f32]) -> f64 {
    let steps: Vec<f64> = samples
        .windows(2)
        .map(|pair| f64::from(pair[1]) - f64::from(pair[0]))
        .collect();
    steps.iter().sum::<f64>() / steps.len() as f64
}

// ---------------------------------------------------------------------------
// Navette arrière
// ---------------------------------------------------------------------------

#[test]
fn a_reverse_shuttle_delivers_a_strictly_decreasing_ramp_across_block_joints() {
    let witness = manual();
    let output = loaded(&witness, Ramp::new(400_000));
    assert!(output
        .shuttle_for("a", Direction::Reverse, 1, Some(300_000))
        .unwrap()
        .is_some());
    wait_for("file", || queued(&output) >= 60_000);
    let delivered = witness.pull(60_000);
    // Trame 299 999 d'abord (valeur 300 000), jamais de trou ni de répétition, y compris aux
    // raccords des blocs rendus en avant puis inversés (22 050 trames chacun à ×1).
    for (index, sample) in delivered.iter().enumerate().skip(88) {
        assert_eq!(*sample, (300_000 - index) as f32, "échantillon {index}");
    }
    let state = state_of(&output);
    assert_eq!(
        state.shuttle,
        Some(Shuttle {
            direction: Direction::Reverse,
            rate: 1
        })
    );
    let anchor = state.anchor.expect("ancre");
    assert_eq!(anchor.direction, Direction::Reverse);
    assert_eq!(anchor.rate, 1);
    assert_eq!(anchor.generation_start_frames, 300_000);
    output.stop();
}

#[test]
fn a_reverse_shuttle_at_48_khz_is_continuous_across_block_joints() {
    let witness = WitnessBackend::new(48_000, 1);
    let output = loaded(&witness, Ramp::new(400_000));
    output
        .shuttle_for("a", Direction::Reverse, 1, Some(300_000))
        .unwrap()
        .unwrap();
    wait_for("file", || queued(&output) >= 60_000);
    let delivered = witness.pull(60_000);
    // Raccords des blocs de 22 050 trames de source : sorties 24 000 et 48 000. Sur une rampe,
    // le rééchantillonneur continu garde une pente de -1 trame de source par trame de source
    // (-44 100 / 48 000 par trame de sortie), de part et d'autre de chaque raccord, sans saut.
    let slope = |from: usize, to: usize| {
        (f64::from(delivered[to]) - f64::from(delivered[from])) / (to - from) as f64 * 48_000.0
            / 44_100.0
    };
    for joint in [24_000_usize, 48_000] {
        for (from, to) in [(joint - 3_000, joint - 100), (joint + 100, joint + 3_000)] {
            let value = slope(from, to);
            assert!(
                (value + 1.0).abs() <= 0.02,
                "pente {value} entre {from} et {to}"
            );
        }
        let step = (f64::from(delivered[joint + 1]) - f64::from(delivered[joint - 1])).abs();
        assert!(step < 4.0, "saut {step} au raccord {joint}");
    }
    assert!(delivered[200..].windows(2).all(|pair| pair[1] < pair[0]));
    output.stop();
}

#[test]
fn a_reverse_shuttle_reaching_zero_pauses_there_and_is_not_an_end() {
    let witness = paced();
    let output = loaded(&witness, Ramp::new(100_000));
    output
        .shuttle_for("a", Direction::Reverse, 2, Some(30_000))
        .unwrap();
    wait_status(&output, Status::Paused);
    let state = state_of(&output);
    assert_eq!(state.position_frames, 0);
    assert_eq!(state.shuttle, None);
    assert!(state.anchor.is_none());
    let events = drain_events(&output);
    assert!(events
        .iter()
        .all(|event| event.state.status != Status::Ended));
    let last = events.last().expect("événement de pause");
    assert_eq!(last.state.status, Status::Paused);
    assert_eq!(last.state.position_frames, 0);
}

#[test]
fn a_reverse_shuttle_from_the_start_pauses_at_once() {
    let witness = paced();
    let output = loaded(&witness, Ramp::new(100_000));
    output
        .shuttle_for("a", Direction::Reverse, 1, Some(0))
        .unwrap();
    wait_status(&output, Status::Paused);
    assert_eq!(state_of(&output).position_frames, 0);
}

#[test]
fn a_reverse_shuttle_needs_a_random_access_session() {
    let witness = manual();
    let output = loaded(&witness, Ramp::new(100_000).sequential());
    let refused = output
        .shuttle_for("a", Direction::Reverse, 1, Some(50_000))
        .unwrap_err();
    assert!(matches!(refused, OutputError::Refused(_)), "{refused:?}");
    assert_eq!(
        UserMessage::from(refused).code,
        codes::UNEXPECTED_ERROR.to_string()
    );
    assert_eq!(state_of(&output).status, Status::Stopped);
    // En avant, toute session sert, à ×N aussi.
    assert!(output
        .shuttle_for("a", Direction::Forward, 4, Some(0))
        .unwrap()
        .is_some());
    output.stop();
}

#[test]
fn a_listen_session_cannot_play_backwards_but_a_recipe_session_can() {
    let ffmpeg = get_ffmpeg_path().expect("FFmpeg requis");
    let dir = scratch();
    let wav = dir.join("tone.wav");
    generate(&ffmpeg, &wav, 1);
    let listen = super::listen_session::ListenSession::open(
        &wav,
        &ffmpeg,
        crate::services::audio_workshop::render::KillSwitch::default(),
        &AtomicBool::new(false),
    )
    .unwrap();
    assert!(!listen.random_access());
    let recipe = recipe_from_files(
        std::slice::from_ref(&wav),
        false,
        &ffmpeg,
        &AtomicBool::new(false),
    )
    .unwrap();
    let session = RecipeSession::direct(recipe, ffmpeg, resolver_for(HashMap::new())).unwrap();
    assert!(session.random_access());
    let _ = std::fs::remove_dir_all(&dir);
}

// ---------------------------------------------------------------------------
// Navette en avant ×N et position
// ---------------------------------------------------------------------------

#[test]
fn a_forward_shuttle_plays_the_ramp_n_times_faster_and_the_position_follows() {
    let witness = manual();
    let output = loaded(&witness, Ramp::new(4_000_000));
    for rate in [1_u32, 2, 4, 8] {
        witness.clear_recording();
        output
            .shuttle_for("a", Direction::Forward, rate, Some(100_000))
            .unwrap();
        wait_for("file", || queued(&output) >= 30_000);
        let delivered = pull_by_buffers(&witness, 30_000);
        // Après le fondu d'entrée et le régime du rééchantillonneur : la rampe avance de `rate`
        // trames de source par trame de sortie.
        let step = mean_step(&delivered[2_000..28_000]);
        assert!(
            (step - f64::from(rate)).abs() < 0.02,
            "×{rate} : pas moyen {step}"
        );
        let state = state_of(&output);
        assert_eq!(
            state.shuttle,
            Some(Shuttle {
                direction: Direction::Forward,
                rate
            })
        );
        // Position : 100 000 + rate × trames livrées, au tampon et à la latence près.
        let expected = 100_000 + u64::from(rate) * delivered.len() as u64;
        let tolerance = u64::from(rate) * 1_000;
        assert!(
            state.position_frames.abs_diff(expected) <= tolerance,
            "×{rate} : position {} pour {expected}",
            state.position_frames
        );
    }
    output.stop();
}

#[test]
fn the_reverse_position_descends_n_times_per_delivered_frame() {
    let witness = manual();
    let output = loaded(&witness, Ramp::new(4_000_000));
    for rate in [1_u32, 2, 4] {
        witness.clear_recording();
        output
            .shuttle_for("a", Direction::Reverse, rate, Some(3_000_000))
            .unwrap();
        wait_for("file", || queued(&output) >= 30_000);
        let delivered = pull_by_buffers(&witness, 30_000);
        let step = mean_step(&delivered[2_000..28_000]);
        assert!(
            (step + f64::from(rate)).abs() < 0.02,
            "arrière ×{rate} : pas moyen {step}"
        );
        let expected = 3_000_000 - u64::from(rate) * delivered.len() as u64;
        let position = state_of(&output).position_frames;
        assert!(
            position.abs_diff(expected) <= u64::from(rate) * 1_000,
            "arrière ×{rate} : position {position} pour {expected}"
        );
    }
    output.stop();
}

#[test]
fn a_forward_shuttle_to_the_end_ends_like_a_play() {
    let witness = paced();
    let output = loaded(&witness, Ramp::new(60_000));
    output
        .shuttle_for("a", Direction::Forward, 8, Some(0))
        .unwrap();
    wait_status(&output, Status::Ended);
    let state = state_of(&output);
    assert_eq!(state.position_frames, 60_000);
    assert_eq!(state.shuttle, None);
}

#[test]
fn a_rate_outside_1_2_4_8_is_refused_without_touching_the_sound() {
    let witness = manual();
    let output = loaded(&witness, Ramp::new(400_000));
    output.play_for("a", Some(1_000)).unwrap();
    wait_for("file", || queued(&output) >= 1_000);
    for rate in [0_u32, 3, 5, 16] {
        let refused = output
            .shuttle_for("a", Direction::Forward, rate, None)
            .unwrap_err();
        assert!(matches!(refused, OutputError::Refused(_)), "×{rate}");
    }
    let state = state_of(&output);
    assert_eq!(state.status, Status::Playing);
    assert_eq!(state.shuttle, None);
    output.stop();
}

#[test]
fn a_shuttle_without_a_start_leaves_from_the_current_position() {
    let witness = manual();
    let output = loaded(&witness, Ramp::new(1_000_000));
    output.play_for("a", Some(200_000)).unwrap();
    wait_for("file", || queued(&output) >= 20_000);
    pull_by_buffers(&witness, 10_000);
    output
        .shuttle_for("a", Direction::Reverse, 1, None)
        .unwrap();
    wait_for("file", || queued(&output) >= 5_000);
    let first = witness
        .pull(441)
        .into_iter()
        .rev()
        .find(|sample| *sample > 0.0)
        .expect("son");
    // La navette repart de là où l'on était (≈ 210 000), pas du début ni de 200 000.
    assert!(
        (first - 210_000.0).abs() < 3_000.0,
        "reprise vers {first} au lieu d'environ 210 000"
    );
    output.stop();
}

// ---------------------------------------------------------------------------
// Lecture d'une plage
// ---------------------------------------------------------------------------

#[test]
fn a_range_delivers_exactly_to_minus_from_frames_then_pauses_at_the_start() {
    let witness = manual();
    let output = loaded(&witness, Ramp::new(400_000));
    assert!(output
        .play_range_for("a", 100_000, 102_646, ReturnTo::Start)
        .unwrap()
        .is_some());
    wait_for("file", || queued(&output) >= 2_646);
    let mut all = pull_until(&witness, &output, Status::Paused);
    all.extend(witness.pull(441));
    // 2 646 trames de source exactement (le rappel rend d'abord un fondu d'entrée de 2 ms), puis du
    // silence : rien de la suite de la rampe.
    for (index, sample) in all.iter().enumerate().take(2_646).skip(88) {
        assert_eq!(*sample, (100_000 + index + 1) as f32, "échantillon {index}");
    }
    assert!(all[2_646..].iter().all(|sample| *sample == 0.0));
    let state = state_of(&output);
    assert_eq!(state.status, Status::Paused);
    assert_eq!(state.position_frames, 100_000);
    assert_eq!(state.shuttle, None);
}

#[test]
fn a_range_can_return_to_its_end() {
    let witness = manual();
    let output = loaded(&witness, Ramp::new(400_000));
    output
        .play_range_for("a", 100_000, 102_646, ReturnTo::End)
        .unwrap();
    wait_for("file", || queued(&output) >= 2_646);
    pull_until(&witness, &output, Status::Paused);
    assert_eq!(state_of(&output).position_frames, 102_646);
}

#[test]
fn a_range_ending_at_the_length_returns_to_its_start_or_is_the_end_of_the_sound() {
    let witness = manual();
    let output = loaded(&witness, Ramp::new(5_000));
    output
        .play_range_for("a", 4_000, 5_000, ReturnTo::Start)
        .unwrap();
    wait_for("file", || queued(&output) >= 1_000);
    // Parité 0.9.13 : retour au départ, en pause, même en touchant la fin.
    pull_until(&witness, &output, Status::Paused);
    assert_eq!(state_of(&output).position_frames, 4_000);
    // Retour à la fin d'une plage qui atteint la longueur : fin du son.
    output
        .play_range_for("a", 4_000, 5_000, ReturnTo::End)
        .unwrap();
    wait_for("file", || queued(&output) >= 1_000);
    pull_until(&witness, &output, Status::Ended);
    assert_eq!(state_of(&output).position_frames, 5_000);
}

#[test]
fn a_range_at_48_khz_delivers_the_resampled_length_within_the_resampler_latency() {
    let witness = WitnessBackend::new(48_000, 1);
    let output = loaded(&witness, Ramp::new(400_000));
    output
        .play_range_for("a", 100_000, 102_646, ReturnTo::Start)
        .unwrap();
    wait_for("file", || queued(&output) >= 2_800);
    let all = pull_until(&witness, &output, Status::Paused);
    let heard = all.iter().rposition(|sample| *sample != 0.0).unwrap() + 1;
    let expected = 2_646.0 * 48_000.0 / 44_100.0;
    // Tolérance : la queue du rééchantillonneur cubique (trois trames de sortie au plus).
    assert!(
        (heard as f64 - expected).abs() <= 4.0,
        "{heard} trames entendues pour {expected}"
    );
}

#[test]
fn a_range_ending_past_the_length_plays_to_the_length_then_returns_to_its_start() {
    let witness = manual();
    let output = loaded(&witness, Ramp::new(5_000));
    assert!(output
        .play_range_for("a", 4_000, 5_010, ReturnTo::Start)
        .unwrap()
        .is_some());
    wait_for("file", || queued(&output) >= 1_000);
    // Parité 0.9.13 : une pré-écoute qui revient au départ ne finit pas en `Ended`.
    pull_until(&witness, &output, Status::Paused);
    assert_eq!(state_of(&output).position_frames, 4_000);
}

#[test]
fn bounds_outside_the_sound_or_a_null_range_are_not_applied() {
    let witness = manual();
    let output = loaded(&witness, Ramp::new(10_000));
    for (from, to) in [
        (5_000, 5_000),
        (6_000, 5_000),
        (20_000, 30_000),
        (10_000, 12_000),
    ] {
        assert!(
            output
                .play_range_for("a", from, to, ReturnTo::Start)
                .unwrap()
                .is_none(),
            "{from}..{to}"
        );
    }
    assert_eq!(state_of(&output).status, Status::Stopped);
    // Cas borné : une fin au-delà du son est ramenée à sa longueur, le geste est appliqué.
    assert!(output
        .play_range_for("a", 9_000, 12_000, ReturnTo::End)
        .unwrap()
        .is_some());
    wait_for("file", || queued(&output) >= 1_000);
    pull_until(&witness, &output, Status::Ended);
    assert_eq!(state_of(&output).position_frames, 10_000);
}

#[test]
fn a_range_emptied_by_a_shorter_recipe_during_the_open_ends_instead_of_playing_the_recipe() {
    let witness = manual();
    let output = loaded(&witness, Ramp::new(1_000_000));
    let hold = witness.hold_next_open();
    let ranged = {
        let output = output.clone();
        in_thread(move || output.play_range_for("a", 50_000, 60_000, ReturnTo::Start))
    };
    wait_for("ouverture bloquée", || witness.open_is_waiting());
    output
        .update_for("a", Box::new(Ramp::new(40_000)))
        .unwrap()
        .unwrap();
    hold.store(true, Ordering::Release);
    ranged.join().unwrap().unwrap();
    // Plage vide après bornage : fin, pas de lecture de toute la recette depuis 0.
    let state = state_of(&output);
    assert_eq!(state.status, Status::Paused);
    assert_eq!(state.position_frames, 40_000);
    assert_eq!(state.duration_frames, 40_000);
    assert_eq!(queued(&output), 0);
}

#[test]
fn a_gesture_during_a_range_cancels_or_replaces_it() {
    let witness = manual();
    let output = loaded(&witness, Ramp::new(1_000_000));
    // Pause : la plage est annulée, la position est celle de la pause.
    output
        .play_range_for("a", 100_000, 300_000, ReturnTo::Start)
        .unwrap();
    wait_for("file", || queued(&output) >= 5_000);
    pull_by_buffers(&witness, 5_000);
    output.pause_for("a").unwrap();
    let paused = state_of(&output);
    assert_eq!(paused.status, Status::Paused);
    assert!(paused.position_frames > 100_000);
    // Une autre plage remplace la première.
    output
        .play_range_for("a", 500_000, 501_000, ReturnTo::Start)
        .unwrap();
    wait_for("file", || queued(&output) >= 1_000);
    pull_until(&witness, &output, Status::Paused);
    assert_eq!(state_of(&output).position_frames, 500_000);
    // Un saut pendant une plage la termine : le son continue au-delà de sa fin.
    output
        .play_range_for("a", 100_000, 101_000, ReturnTo::Start)
        .unwrap();
    wait_for("file", || queued(&output) >= 441);
    output.seek_for("a", 700_000).unwrap();
    wait_for("file", || queued(&output) >= 5_000);
    witness.clear_recording();
    let after = pull_by_buffers(&witness, 5_000);
    assert!(after[1_000] > 700_000.0, "{}", after[1_000]);
    assert_eq!(state_of(&output).status, Status::Playing);
    output.stop();
}

// ---------------------------------------------------------------------------
// Mise à jour de la recette
// ---------------------------------------------------------------------------

#[test]
fn an_update_while_paused_keeps_status_and_position_without_a_loading_state() {
    let witness = manual();
    let output = loaded(&witness, Ramp::new(400_000));
    output.play_for("a", Some(100_000)).unwrap();
    wait_for("file", || queued(&output) >= 1_000);
    pull_by_buffers(&witness, 1_000);
    output.pause_for("a").unwrap();
    let before = output.snapshot("a").unwrap();
    drain_events(&output);
    let revision = output
        .update_for("a", Box::new(Ramp::new(300_000).negative()))
        .unwrap()
        .expect("appliquée");
    assert!(revision > before.0, "{revision} après {}", before.0);
    let after = state_of(&output);
    assert_eq!(after.status, Status::Paused);
    assert_eq!(after.position_frames, before.1.position_frames);
    assert_eq!(after.duration_frames, 300_000);
    assert!(after.duration_exact);
    let statuses: Vec<_> = drain_events(&output)
        .iter()
        .map(|event| event.state.status)
        .collect();
    assert!(!statuses.contains(&Status::Loading), "{statuses:?}");
    // Plus court que la position : bornée à la nouvelle longueur.
    output
        .update_for("a", Box::new(Ramp::new(50_000)))
        .unwrap()
        .unwrap();
    let bounded = state_of(&output);
    assert_eq!(bounded.position_frames, 50_000);
    assert_eq!(bounded.status, Status::Paused);
}

#[test]
fn a_longer_recipe_after_the_end_pauses_at_the_position_instead_of_staying_ended() {
    let witness = manual();
    let output = loaded(&witness, Ramp::new(5_000));
    output.play_for("a", Some(4_000)).unwrap();
    wait_for("file", || queued(&output) >= 1_000);
    pull_until(&witness, &output, Status::Ended);
    output
        .update_for("a", Box::new(Ramp::new(9_000)))
        .unwrap()
        .unwrap();
    let state = state_of(&output);
    assert_eq!(state.status, Status::Paused);
    assert_eq!(state.position_frames, 5_000);
    assert_eq!(state.duration_frames, 9_000);
    // Plus courte ou égale : la fin reste la fin.
    output
        .update_for("a", Box::new(Ramp::new(5_000)))
        .unwrap()
        .unwrap();
    output.play_for("a", Some(4_000)).unwrap();
    wait_for("file", || queued(&output) >= 1_000);
    pull_until(&witness, &output, Status::Ended);
    output
        .update_for("a", Box::new(Ramp::new(3_000)))
        .unwrap()
        .unwrap();
    let shorter = state_of(&output);
    assert_eq!(shorter.status, Status::Ended);
    assert_eq!(shorter.position_frames, 3_000);
}

#[test]
fn an_update_while_playing_starts_a_new_generation_with_no_stale_frame() {
    let witness = manual();
    let output = loaded(&witness, Ramp::new(1_000_000));
    output.play_for("a", Some(100_000)).unwrap();
    wait_for("file", || queued(&output) >= 20_000);
    let before = state_of(&output).generation;
    pull_by_buffers(&witness, 4_410);
    output
        .update_for("a", Box::new(Ramp::new(1_000_000).negative()))
        .unwrap()
        .unwrap();
    let during = state_of(&output);
    assert_eq!(during.status, Status::Playing);
    assert_eq!(during.generation, before.wrapping_add(1));
    wait_for("file", || queued(&output) >= 20_000);
    let tail = witness.pull(20_000);
    // L'extinction de 4 ms de l'ancienne génération (positive) précède la nouvelle (négative),
    // jamais l'inverse : aucune trame de l'ancienne recette après la première de la nouvelle.
    let first_new = tail.iter().position(|sample| *sample < 0.0).expect("B");
    assert!(
        tail[first_new..].iter().all(|sample| *sample <= 0.0),
        "trame de l'ancienne recette après la bascule"
    );
    let fade_out = tail[..first_new]
        .iter()
        .filter(|sample| **sample > 0.0)
        .count();
    assert!(fade_out <= 177, "extinction de {fade_out} trames");
    // La nouvelle recette reprend à la position où l'on était (≈ 104 410) et avance trame à trame.
    let body = &tail[first_new + 90..first_new + 2_000];
    assert!(body.windows(2).all(|pair| pair[1] == pair[0] - 1.0));
    let resumed = -body[0];
    assert!(
        (resumed - 104_410.0).abs() < 2_000.0,
        "reprise vers {resumed}"
    );
    output.stop();
}

#[test]
fn the_old_recipe_keeps_playing_while_the_new_one_prepares() {
    let witness = manual();
    let output = loaded(&witness, Ramp::new(1_000_000));
    output.play_for("a", Some(0)).unwrap();
    wait_for("file", || queued(&output) >= 20_000);
    let (fresh, release) = Ramp::new(1_000_000).negative().held();
    let updating = {
        let output = output.clone();
        std::thread::spawn(move || output.update_for("a", Box::new(fresh)))
    };
    std::thread::sleep(Duration::from_millis(50));
    // Pendant la préparation : l'état répond, le statut reste `playing`, l'ancienne rampe sonne.
    let state = state_of(&output);
    assert_eq!(state.status, Status::Playing);
    let heard = pull_by_buffers(&witness, 2_000);
    assert!(heard[100..].windows(2).all(|pair| pair[1] == pair[0] + 1.0));
    assert!(!updating.is_finished());
    release.store(true, Ordering::Release);
    assert!(updating.join().unwrap().unwrap().is_some());
    output.stop();
}

#[test]
fn two_close_updates_install_only_the_last_one() {
    let witness = manual();
    let output = loaded(&witness, Ramp::new(1_000_000));
    output.play_for("a", Some(0)).unwrap();
    wait_for("file", || queued(&output) >= 20_000);
    let (first, release) = Ramp::new(1_000_000).steep(3.0).held();
    let stale = {
        let output = output.clone();
        std::thread::spawn(move || output.update_for("a", Box::new(first)))
    };
    std::thread::sleep(Duration::from_millis(30));
    let last = output
        .update_for("a", Box::new(Ramp::new(1_000_000).negative()))
        .unwrap();
    assert!(last.is_some());
    release.store(true, Ordering::Release);
    // La première est périmée : `applied: false`, jamais installée.
    assert!(stale.join().unwrap().unwrap().is_none());
    wait_for("file", || queued(&output) >= 5_000);
    let tail = witness.pull(5_000);
    let first_new = tail.iter().position(|sample| *sample < 0.0).unwrap();
    assert!(tail[first_new + 90..]
        .windows(2)
        .all(|pair| pair[1] == pair[0] - 1.0));
    output.stop();
}

#[test]
fn a_failed_preparation_keeps_the_old_recipe_and_returns_the_error() {
    let witness = manual();
    let output = loaded(&witness, Ramp::new(1_000_000));
    output.play_for("a", Some(0)).unwrap();
    wait_for("file", || queued(&output) >= 20_000);
    let error = output
        .update_for("a", Box::new(Ramp::new(500_000).negative().failing()))
        .unwrap_err();
    assert!(matches!(error, OutputError::Session(_)));
    let state = state_of(&output);
    assert_eq!(state.status, Status::Playing);
    assert_eq!(state.duration_frames, 1_000_000);
    let heard = pull_by_buffers(&witness, 2_000);
    assert!(heard[100..].windows(2).all(|pair| pair[1] == pair[0] + 1.0));
    output.stop();
}

#[test]
fn a_direct_listening_session_becomes_a_recipe_with_the_position_kept() {
    let witness = manual();
    let output = loaded(&witness, Ramp::new(400_000).sequential());
    output.play_for("a", Some(30_000)).unwrap();
    wait_for("file", || queued(&output) >= 5_000);
    pull_by_buffers(&witness, 3_000);
    output.pause_for("a").unwrap();
    let before = state_of(&output);
    output
        .update_for("a", Box::new(Ramp::new(400_000)))
        .unwrap()
        .unwrap();
    let after = state_of(&output);
    assert_eq!(after.status, Status::Paused);
    assert_eq!(after.position_frames, before.position_frames);
    // L'arrière devient possible : la nouvelle session est à accès aléatoire.
    assert!(output
        .shuttle_for("a", Direction::Reverse, 1, None)
        .unwrap()
        .is_some());
    output.stop();
}

#[test]
fn an_update_shorter_than_the_position_ends_a_forward_playback() {
    let witness = paced();
    let output = loaded(&witness, Ramp::new(2_000_000));
    output.play_for("a", Some(1_500_000)).unwrap();
    wait_status(&output, Status::Playing);
    output
        .update_for("a", Box::new(Ramp::new(100_000)))
        .unwrap()
        .unwrap();
    let state = state_of(&output);
    assert_eq!(state.status, Status::Ended);
    assert_eq!(state.position_frames, 100_000);
    assert!(silent(&witness));
}

#[test]
fn an_update_keeps_a_running_shuttle_with_its_direction_and_rate() {
    let witness = manual();
    let output = loaded(&witness, Ramp::new(2_000_000));
    output
        .shuttle_for("a", Direction::Reverse, 4, Some(1_500_000))
        .unwrap();
    wait_for("file", || queued(&output) >= 10_000);
    output
        .update_for("a", Box::new(Ramp::new(2_000_000).negative()))
        .unwrap()
        .unwrap();
    assert_eq!(
        state_of(&output).shuttle,
        Some(Shuttle {
            direction: Direction::Reverse,
            rate: 4
        })
    );
    wait_for("file", || queued(&output) >= 20_000);
    let tail = witness.pull(20_000);
    let first_new = tail.iter().position(|sample| *sample < 0.0).unwrap();
    assert!(tail[first_new..].iter().all(|sample| *sample <= 0.0));
    let step = mean_step(&tail[first_new + 2_000..first_new + 18_000]);
    assert!(
        (step - 4.0).abs() < 0.02,
        "pas moyen {step} (la rampe négative monte)"
    );
    output.stop();
}

// ---------------------------------------------------------------------------
// Course d'ouverture du périphérique
// ---------------------------------------------------------------------------

fn in_thread<T: Send + 'static>(
    work: impl FnOnce() -> T + Send + 'static,
) -> std::thread::JoinHandle<T> {
    std::thread::spawn(work)
}

#[test]
fn during_a_device_open_only_the_last_shuttle_or_range_sounds_at_its_position() {
    let witness = manual();
    let output = loaded(&witness, Ramp::new(1_000_000));
    let hold = witness.hold_next_open();
    let first = {
        let output = output.clone();
        in_thread(move || output.shuttle_for("a", Direction::Forward, 2, Some(10_000)))
    };
    wait_for("ouverture bloquée", || witness.open_is_waiting());
    assert_eq!(state_of(&output).status, Status::Loading);
    let second = {
        let output = output.clone();
        in_thread(move || output.play_range_for("a", 50_000, 51_000, ReturnTo::Start))
    };
    wait_for("attente remplacée", || {
        output.play_tickets.load(Ordering::Relaxed) == 2
    });
    hold.store(true, Ordering::Release);
    first.join().unwrap().unwrap();
    second.join().unwrap().unwrap();
    assert_eq!(witness.opens(), 1);
    wait_for("file", || queued(&output) >= 1_000);
    pull_until(&witness, &output, Status::Paused);
    // Seule la plage a sonné : toutes les valeurs entendues sont dans [50 000, 51 001].
    let heard: Vec<f32> = witness
        .recorded()
        .into_iter()
        .filter(|sample| *sample != 0.0)
        .skip(88)
        .collect();
    assert!(!heard.is_empty());
    assert!(
        heard
            .iter()
            .all(|sample| (50_000.0..=51_001.0).contains(sample)),
        "une trame de la navette a sonné"
    );
    assert_eq!(state_of(&output).position_frames, 50_000);
}

#[test]
fn a_seek_during_a_shuttle_open_moves_the_start_and_keeps_the_shuttle() {
    let witness = manual();
    let output = loaded(&witness, Ramp::new(1_000_000));
    let hold = witness.hold_next_open();
    let shuttle = {
        let output = output.clone();
        in_thread(move || output.shuttle_for("a", Direction::Reverse, 1, Some(10_000)))
    };
    wait_for("ouverture bloquée", || witness.open_is_waiting());
    output.seek_for("a", 600_000).unwrap().unwrap();
    hold.store(true, Ordering::Release);
    shuttle.join().unwrap().unwrap();
    wait_for("file", || queued(&output) >= 5_000);
    let state = state_of(&output);
    assert_eq!(
        state.shuttle,
        Some(Shuttle {
            direction: Direction::Reverse,
            rate: 1
        })
    );
    let heard = witness.pull(2_000);
    let sample = heard[1_000];
    assert!((sample - 599_000.0).abs() < 1_500.0, "départ vers {sample}");
    output.stop();
}

/// Un geste qui coupe le son pendant l'ouverture d'une navette : rien ne sonne à la fin.
fn cut_during_a_shuttle_open(cut: impl FnOnce(&Arc<AudioOutput>)) {
    let witness = manual();
    let output = loaded(&witness, Ramp::new(1_000_000));
    let hold = witness.hold_next_open();
    let shuttle = {
        let output = output.clone();
        in_thread(move || output.shuttle_for("a", Direction::Reverse, 2, Some(500_000)))
    };
    wait_for("ouverture bloquée", || witness.open_is_waiting());
    cut(&output);
    hold.store(true, Ordering::Release);
    let _ = shuttle.join().unwrap();
    assert!(silent(&witness), "le flux ouvert pour la navette a sonné");
    assert_ne!(
        output.snapshot("a").map(|(_, state)| state.status),
        Some(Status::Playing)
    );
}

#[test]
fn a_pause_during_a_shuttle_open_cancels_it() {
    cut_during_a_shuttle_open(|output| {
        assert!(output.pause_for("a").is_some());
    });
}

#[test]
fn a_stop_during_a_shuttle_open_cancels_it() {
    cut_during_a_shuttle_open(|output| {
        assert!(output.stop_for("a").is_some());
    });
}

#[test]
fn an_unload_during_a_shuttle_open_cancels_it() {
    cut_during_a_shuttle_open(|output| {
        assert!(output.unload_for("a").is_some());
    });
}

#[test]
fn a_claim_during_a_shuttle_open_cancels_it() {
    cut_during_a_shuttle_open(|output| {
        assert!(output.claim("b", "main").0);
    });
}

#[test]
fn a_page_reload_during_a_shuttle_open_cancels_it() {
    cut_during_a_shuttle_open(|output| {
        assert!(output.release_owner("main").is_some());
    });
}

#[test]
fn an_update_during_the_open_starts_the_sound_on_the_new_recipe() {
    let witness = manual();
    let output = loaded(&witness, Ramp::new(1_000_000));
    let hold = witness.hold_next_open();
    let shuttle = {
        let output = output.clone();
        in_thread(move || output.shuttle_for("a", Direction::Forward, 1, Some(10_000)))
    };
    wait_for("ouverture bloquée", || witness.open_is_waiting());
    output
        .update_for("a", Box::new(Ramp::new(1_000_000).negative()))
        .unwrap()
        .unwrap();
    assert_eq!(state_of(&output).status, Status::Loading);
    hold.store(true, Ordering::Release);
    shuttle.join().unwrap().unwrap();
    wait_for("file", || queued(&output) >= 5_000);
    let heard = witness.pull(3_000);
    assert!(
        heard[100..].iter().all(|sample| *sample < 0.0),
        "l'ancienne recette a sonné"
    );
    assert_eq!(state_of(&output).status, Status::Playing);
    output.stop();
}

// ---------------------------------------------------------------------------
// Éviction et rechargement de la page
// ---------------------------------------------------------------------------

#[test]
fn an_eviction_during_a_reverse_shuttle_reports_the_real_decreasing_position() {
    let witness = manual();
    let output = loaded(&witness, Ramp::new(2_000_000));
    output
        .shuttle_for("a", Direction::Reverse, 2, Some(1_000_000))
        .unwrap();
    wait_for("file", || queued(&output) >= 30_000);
    let pulled = pull_by_buffers(&witness, 20_000).len() as u64;
    drain_events(&output);
    assert!(output.claim("b", "main").0);
    let evicted = drain_events(&output)
        .into_iter()
        .find_map(|event| event.evicted)
        .expect("éviction");
    assert_eq!(evicted.load_id, "a");
    // Position réelle : 1 000 000 − 2 × trames livrées, à un tampon de rappel près (×2).
    let expected = 1_000_000 - 2 * pulled;
    assert!(
        evicted.position_frames.abs_diff(expected) <= 2 * 1_024,
        "{} pour {expected}",
        evicted.position_frames
    );
    assert!(evicted.position_frames < 1_000_000);
}

#[test]
fn a_page_reload_during_a_reverse_shuttle_goes_silent_and_never_blocks() {
    let witness = paced();
    let output = loaded(&witness, Ramp::new(4_000_000));
    output
        .shuttle_for("a", Direction::Reverse, 1, Some(3_000_000))
        .unwrap();
    wait_for("son", || {
        witness.recorded().iter().any(|sample| *sample != 0.0)
    });
    let started = Instant::now();
    assert!(output.release_owner("main").is_some());
    assert!(started.elapsed() < Duration::from_secs(1));
    assert!(silent(&witness));
    assert!(output.snapshot("a").is_none());
}

#[test]
fn a_page_reload_during_a_recipe_preparation_cancels_it_and_nothing_sounds() {
    let witness = manual();
    let output = loaded(&witness, Ramp::new(1_000_000));
    output.play_for("a", Some(0)).unwrap();
    wait_for("file", || queued(&output) >= 5_000);
    let (fresh, _never) = Ramp::new(1_000_000).negative().held();
    let updating = {
        let output = output.clone();
        in_thread(move || output.update_for("a", Box::new(fresh)))
    };
    std::thread::sleep(Duration::from_millis(50));
    let started = Instant::now();
    assert!(output.release_owner("main").is_some());
    assert!(
        started.elapsed() < Duration::from_secs(1),
        "fil principal retenu"
    );
    // La préparation est annulée sans que personne n'ait levé son attente.
    let outcome = updating.join().unwrap();
    assert!(matches!(outcome, Ok(None)), "{outcome:?}");
    assert!(silent(&witness));
}

// ---------------------------------------------------------------------------
// Mémoire de l'arrière
// ---------------------------------------------------------------------------

#[test]
fn the_reverse_block_stays_within_its_bound_at_every_rate() {
    for rate in [1_u32, 2, 4, 8] {
        assert!(
            producer::reverse_block_frames(rate) <= producer::MAX_REVERSE_BLOCK_FRAMES,
            "×{rate}"
        );
    }
    const { assert!(producer::MAX_REVERSE_BLOCK_FRAMES <= 8 * 44_100) };
    let witness = manual();
    let ramp = Ramp::new(2_000_000);
    let biggest = ramp.biggest.clone();
    let output = loaded(&witness, ramp);
    output
        .shuttle_for("a", Direction::Reverse, 8, Some(1_500_000))
        .unwrap();
    wait_for("file", || queued(&output) >= 40_000);
    pull_by_buffers(&witness, 40_000);
    let measured = biggest.load(Ordering::Relaxed);
    // Un bloc rendu en avant : jamais plus que la borne (au morceau de 441 trames près).
    assert!(
        measured >= producer::reverse_block_frames(8) as usize,
        "le bloc de ×8 n'a pas été mesuré : {measured}"
    );
    assert!(
        measured <= producer::MAX_REVERSE_BLOCK_FRAMES as usize + 441,
        "bloc de {measured} trames"
    );
    output.stop();
}

// ---------------------------------------------------------------------------
// Recettes sur fichiers : ouverture, source modifiée, source absente
// ---------------------------------------------------------------------------

fn scratch() -> PathBuf {
    let dir = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("target")
        .join(format!("audio-recipe-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

fn generate(ffmpeg: &Path, path: &Path, seconds: u32) {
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
        .arg(format!(
            "sine=frequency=440:sample_rate=44100:duration={seconds}"
        ))
        .arg(path)
        .output()
        .unwrap();
    assert!(output.status.success());
}

#[derive(Default)]
struct Collector(Mutex<Vec<AudioOutputEvent>>);

impl StateSink for Collector {
    fn emit(&self, event: AudioOutputEvent) {
        self.0.lock().unwrap().push(event);
    }
}

fn transport_on(witness: &WitnessBackend) -> Transport {
    let backend = witness.clone();
    Transport::with_factory(
        Box::new(move || {
            (
                Arc::new(backend.clone()) as Arc<dyn OutputBackend>,
                Some(backend),
            )
        }),
        false,
        Arc::new(Collector::default()),
    )
}

fn file_recipe(dir: &Path) -> (PathBuf, Recipe, HashMap<String, String>, PathBuf) {
    let ffmpeg = get_ffmpeg_path().expect("FFmpeg requis");
    let wav = dir.join("tone.wav");
    generate(&ffmpeg, &wav, 2);
    let recipe = recipe_from_files(
        std::slice::from_ref(&wav),
        false,
        &ffmpeg,
        &AtomicBool::new(false),
    )
    .unwrap();
    let sources = HashMap::from([("s0".to_owned(), wav.to_string_lossy().into_owned())]);
    (wav, recipe, sources, ffmpeg)
}

#[test]
fn opening_a_recipe_gives_an_exact_duration_and_the_sound_of_the_recipe() {
    let dir = scratch();
    let (_, recipe, sources, ffmpeg) = file_recipe(&dir);
    let length = recipe.length;
    let witness = paced();
    let transport = transport_on(&witness);
    assert!(transport.claim("r").applied);
    let session = RecipeSession::direct(recipe, ffmpeg, resolver_for(sources)).unwrap();
    let opened = transport.install("r", Box::new(session)).unwrap();
    assert!(!opened.superseded);
    assert!(opened.duration_exact);
    assert_eq!(opened.duration_frames, length);
    transport.play("r", None).unwrap();
    wait_for("son de la recette", || {
        witness.recorded().iter().filter(|s| s.abs() > 0.05).count() > 5_000
    });
    transport.stop("r").unwrap();
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn a_changed_source_is_the_output_code_with_its_path_and_not_a_stream_failure() {
    let dir = scratch();
    let (wav, recipe, sources, ffmpeg) = file_recipe(&dir);
    let mut bytes = std::fs::read(&wav).unwrap();
    bytes.extend_from_slice(&[1, 2, 3, 4]);
    std::fs::write(&wav, bytes).unwrap();
    let witness = paced();
    let transport = transport_on(&witness);
    transport.claim("r");
    let session = RecipeSession::direct(recipe, ffmpeg, resolver_for(sources)).unwrap();
    let error = transport.install("r", Box::new(session)).unwrap_err();
    let message = UserMessage::from(error);
    assert_eq!(message.code, codes::AUDIO_OUTPUT_SOURCE_CHANGED.to_string());
    assert_eq!(
        message.params.get("path").and_then(|path| path.as_str()),
        Some(wav.to_string_lossy().as_ref())
    );
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn an_unreadable_source_keeps_the_unreadable_code() {
    let dir = scratch();
    let (wav, recipe, sources, ffmpeg) = file_recipe(&dir);
    std::fs::remove_file(&wav).unwrap();
    let witness = paced();
    let transport = transport_on(&witness);
    transport.claim("r");
    let session = RecipeSession::direct(recipe, ffmpeg, resolver_for(sources)).unwrap();
    let message = UserMessage::from(transport.install("r", Box::new(session)).unwrap_err());
    assert_eq!(
        message.code,
        codes::AUDIO_OUTPUT_SOURCE_UNREADABLE.to_string()
    );
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn a_source_missing_from_the_dictionary_is_an_error() {
    let dir = scratch();
    let (_, recipe, mut sources, _) = file_recipe(&dir);
    assert!(check_sources(&recipe, &sources).is_ok());
    sources.clear();
    let error = check_sources(&recipe, &sources).unwrap_err();
    assert!(matches!(error, OutputError::Refused(_)), "{error:?}");
    assert_eq!(
        UserMessage::from(error).code,
        codes::UNEXPECTED_ERROR.to_string()
    );
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn an_update_session_through_the_transport_reports_applied_and_keeps_old_on_failure() {
    let witness = manual();
    let transport = transport_on(&witness);
    transport.claim("r");
    transport
        .install("r", Box::new(Ramp::new(100_000)))
        .unwrap();
    let applied = transport
        .update_session("r", Box::new(Ramp::new(50_000).negative()))
        .unwrap();
    assert!(applied.applied);
    let state = transport.state("r").unwrap().state;
    assert_eq!(state.duration_frames, 50_000);
    let failed = transport.update_session("r", Box::new(Ramp::new(10).failing()));
    assert!(failed.is_err());
    assert_eq!(transport.state("r").unwrap().state.duration_frames, 50_000);
    // Prise périmée ou inconnue : sans effet, jamais une erreur.
    let stale = transport
        .update_session("autre", Box::new(Ramp::new(10)))
        .unwrap();
    assert!(!stale.applied);
}

#[test]
fn shuttle_and_range_through_the_transport_answer_applied_false_for_a_stale_token() {
    let witness = manual();
    let transport = transport_on(&witness);
    transport.claim("r");
    transport
        .install("r", Box::new(Ramp::new(100_000)))
        .unwrap();
    assert!(
        !transport
            .shuttle("autre", Direction::Forward, 2, None)
            .unwrap()
            .applied
    );
    assert!(
        !transport
            .play_range("autre", 0, 10, ReturnTo::Start)
            .unwrap()
            .applied
    );
    assert!(
        transport
            .play_range("r", 0, 10, ReturnTo::Start)
            .unwrap()
            .applied
    );
}

#[test]
fn closing_during_wav_shuttle_reaps_the_work_copy_and_peaks() {
    use crate::services::audio_workshop::provider::cache::system_free_space;
    use crate::services::audio_workshop::provider::{CacheConfig, WorkCache};
    let dir = scratch();
    let ffmpeg = get_ffmpeg_path().expect("FFmpeg requis");
    let wav = dir.join("long.wav");
    generate(&ffmpeg, &wav, 1500);
    let recipe = recipe_from_files(
        std::slice::from_ref(&wav),
        false,
        &ffmpeg,
        &AtomicBool::new(false),
    )
    .unwrap();
    let sources = HashMap::from([("s0".into(), wav.to_string_lossy().into_owned())]);
    let cache = Arc::new(
        WorkCache::open(
            dir.join("work"),
            &ffmpeg,
            CacheConfig::default(),
            system_free_space(),
        )
        .unwrap(),
    );
    let witness = paced();
    let transport = transport_on(&witness);
    transport.claim("r");
    let stop = Arc::new(AtomicBool::new(false));
    let (ready, started) = std::sync::mpsc::channel();
    let (release, held) = std::sync::mpsc::channel();
    let peaks_worker = {
        let stop = stop.clone();
        let ffmpeg = ffmpeg.clone();
        let wav = wav.clone();
        std::thread::spawn(move || {
            // Le lecteur attend l'abandon : même une machine très rapide ne
            // peut finir le décodage avant la fermeture (le tube se remplit).
            crate::support::audio_peaks::BEFORE_READ.with_borrow_mut(|hook| {
                *hook = Some(Box::new(move || {
                    ready.send(()).unwrap();
                    held.recv_timeout(Duration::from_secs(10)).unwrap();
                }));
            });
            crate::support::audio_peaks::compute_peaks(&ffmpeg, &wav, &|| {
                if stop.load(Ordering::Acquire) {
                    let _ = release.send(());
                    true
                } else {
                    false
                }
            })
        })
    };
    started.recv_timeout(Duration::from_secs(5)).unwrap();
    transport
        .install(
            "r",
            Box::new(
                RecipeSession::new(recipe, ffmpeg, cache.clone(), resolver_for(sources)).unwrap(),
            ),
        )
        .unwrap();
    transport.shuttle("r", Direction::Forward, 1, None).unwrap();
    wait_for("son", || witness.recorded().len() > 5_000);
    assert_eq!(cache.stats().running, 1);
    transport.pause("r").unwrap();
    // Fermer abandonne la demande de pics indépendamment de la prise audio.
    stop.store(true, Ordering::Release);
    transport.unload("r").unwrap();
    assert_eq!(
        cache.stats().running,
        0,
        "copie encore en cours après unload"
    );
    let deadline = Instant::now() + UNLOAD_REAP_TIMEOUT;
    while !peaks_worker.is_finished() && Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(1));
    }
    let released = peaks_worker.is_finished();
    // Windows refuse le renommage si ffmpeg garde la source ; POSIX l'autorise.
    #[cfg(windows)]
    let renamed = std::fs::rename(&wav, dir.join("moved.wav"));
    let result = peaks_worker.join().unwrap();
    drop(transport);
    drop(cache);
    std::fs::remove_dir_all(dir).unwrap();
    assert!(released, "calcul des pics encore actif au délai de récolte");
    assert!(result.is_err(), "pics terminés sans annulation");
    #[cfg(windows)]
    renamed.unwrap();
}

#[test]
fn unloading_a_recipe_on_a_long_source_frees_it_for_an_immediate_rename() {
    use crate::services::audio_workshop::provider::cache::system_free_space;
    use crate::services::audio_workshop::provider::{CacheConfig, WorkCache};
    let dir = scratch();
    let ffmpeg = get_ffmpeg_path().expect("FFmpeg requis");
    let flac = dir.join("long.flac");
    let made = Command::new(&ffmpeg)
        .args(["-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi"])
        .args(["-i", "anullsrc=r=44100:cl=mono:d=5400", "-c:a", "flac"])
        .arg(&flac)
        .output()
        .unwrap();
    assert!(made.status.success());
    let recipe = recipe_from_files(
        std::slice::from_ref(&flac),
        false,
        &ffmpeg,
        &AtomicBool::new(false),
    )
    .unwrap();
    let sources = HashMap::from([("s0".to_owned(), flac.to_string_lossy().into_owned())]);
    let cache = Arc::new(
        WorkCache::open(
            dir.join("work"),
            &ffmpeg,
            CacheConfig::default(),
            system_free_space(),
        )
        .unwrap(),
    );
    let witness = paced();
    let transport = transport_on(&witness);
    assert!(transport.claim("r").applied);
    let session = RecipeSession::new(recipe, ffmpeg, cache.clone(), resolver_for(sources)).unwrap();
    transport.install("r", Box::new(session)).unwrap();
    transport.play("r", Some(1_000_000)).unwrap();
    wait_for("son", || witness.recorded().len() > 5_000);
    assert_eq!(cache.stats().running, 1, "copie de travail en cours");
    transport.unload("r").unwrap();
    // Contrainte native : sous Windows ffmpeg ouvre la source sans partage de suppression.
    // `unload` n'acquitte qu'après la fin de la copie de travail et des décodeurs de la
    // recette : le renommage réussit au premier essai (auparavant : marge de 300 ms).
    let moved = dir.join("moved.flac");
    let renamed = std::fs::rename(&flac, &moved);
    assert!(
        renamed.is_ok(),
        "source non libérée après unload : {renamed:?}"
    );
    drop(transport);
    drop(cache);
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn unloading_a_direct_recipe_frees_its_source_for_an_immediate_rename() {
    let dir = scratch();
    let ffmpeg = get_ffmpeg_path().expect("FFmpeg requis");
    let flac = dir.join("long.flac");
    let made = Command::new(&ffmpeg)
        .args(["-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi"])
        .args(["-i", "anullsrc=r=44100:cl=mono:d=600", "-c:a", "flac"])
        .arg(&flac)
        .output()
        .unwrap();
    assert!(made.status.success());
    let recipe = recipe_from_files(
        std::slice::from_ref(&flac),
        false,
        &ffmpeg,
        &AtomicBool::new(false),
    )
    .unwrap();
    let sources = HashMap::from([("s0".to_owned(), flac.to_string_lossy().into_owned())]);
    let witness = paced();
    let transport = transport_on(&witness);
    assert!(transport.claim("r").applied);
    let session = RecipeSession::direct(recipe, ffmpeg, resolver_for(sources)).unwrap();
    transport.install("r", Box::new(session)).unwrap();
    transport.play("r", Some(1_000_000)).unwrap();
    wait_for("son", || witness.recorded().len() > 5_000);
    transport.unload("r").unwrap();
    // Décodeurs de la recette enregistrés dans la prise : récoltés avant l'acquittement.
    let renamed = std::fs::rename(&flac, dir.join("moved.flac"));
    assert!(
        renamed.is_ok(),
        "source non libérée après unload : {renamed:?}"
    );
    drop(transport);
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn recipe_shuttle_unload_revokes_retained_copy_readers_before_reaping() {
    use crate::services::audio_workshop::provider::cache::system_free_space;
    use crate::services::audio_workshop::provider::{CacheConfig, WorkCache};
    let dir = scratch();
    let ffmpeg = get_ffmpeg_path().unwrap();
    let wav = dir.join("long.wav");
    generate(&ffmpeg, &wav, 1500);
    let recipe = recipe_from_files(
        std::slice::from_ref(&wav),
        false,
        &ffmpeg,
        &AtomicBool::new(false),
    )
    .unwrap();
    let source = recipe.sources[0].clone();
    let sources = HashMap::from([("s0".into(), wav.to_string_lossy().into_owned())]);
    let cache = Arc::new(
        WorkCache::open(
            dir.join("work"),
            &ffmpeg,
            CacheConfig::default(),
            system_free_space(),
        )
        .unwrap(),
    );
    let witness = manual();
    let output = AudioOutput::new(Arc::new(witness.clone()));
    output.claim("r", "test");
    output
        .load_for(
            "r",
            Box::new(
                RecipeSession::new(recipe, ffmpeg, cache.clone(), resolver_for(sources)).unwrap(),
            ),
        )
        .unwrap();
    let (_, kill, _opening) = output.lease_tools("r").unwrap();
    // Un lecteur de la prise peut survivre au render (copies préparées, fournisseur
    // encore détenu). Son drop ne doit plus commander la mort du décodeur.
    let retained = {
        let _registry = kill.files.install();
        cache.acquire(&source, &wav).unwrap()
    };
    output
        .shuttle_for("r", Direction::Reverse, 2, Some(1_000_000))
        .unwrap();
    wait_for("PCM navette", || {
        output.snapshot("r").unwrap().1.queued_frames >= 5_000
    });
    assert_eq!(cache.stats().running, 1);
    let exited = kill.files.process_probe();
    drop(_opening);
    output.pause_for("r").unwrap();
    output.unload_for("r").unwrap();
    let terminated = exited();
    // Windows : ffmpeg ouvre l'origine sans FILE_SHARE_DELETE ; POSIX permettrait
    // ce renommage même avec un décodeur vivant, d'où l'assertion de processus commune.
    #[cfg(windows)]
    let renamed = std::fs::rename(&wav, dir.join("moved.wav"));
    drop(retained);
    drop(output);
    drop(cache);
    std::fs::remove_dir_all(dir).unwrap();
    assert!(
        terminated,
        "décodeur vivant ou tubes non récoltés au retour d'unload"
    );
    #[cfg(windows)]
    renamed.unwrap();
}
