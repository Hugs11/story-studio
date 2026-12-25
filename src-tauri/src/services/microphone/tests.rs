//! Capture micro : chaîne complète avec des sources synthétiques (aucun vrai micro).
//! Les tests qui finalisent un FLAC ont besoin du ffmpeg embarqué : sans lui ils le
//! disent et s'arrêtent (la convention des tests de prise).
use super::failure::Failure;
use super::mono::push_mono;
use super::recovery::{recover_sessions, take_notice, RecoveryState};
use super::ring::SampleRing;
use super::source::{tone_sample, CaptureSource, StreamState, SyntheticSource};
use super::writer::{self, WriterConfig, WriterInput};
use super::*;
use crate::services::project_files::finalize::PcmProcessor;
use crate::services::project_files::RecordingJournal;
use crate::support::ffmpeg::get_ffmpeg_path;
use crate::support::user_message::codes;
use crate::support::user_message::MessageTransportAssertions as _;
use std::fs;
use std::path::Path;
use std::process::{Command, Stdio};
use std::sync::atomic::AtomicU64;
use std::sync::mpsc;
use std::time::{Duration, Instant};

const RATE: u32 = 48_000;

fn scratch(name: &str) -> PathBuf {
    static COUNTER: AtomicU64 = AtomicU64::new(0);
    let dir = std::env::temp_dir().join(format!(
        "ss_microphone_{name}_{}_{}",
        std::process::id(),
        COUNTER.fetch_add(1, Ordering::Relaxed)
    ));
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(&dir).unwrap();
    dir
}

fn ffmpeg_or_skip(test: &str) -> Option<PathBuf> {
    match get_ffmpeg_path() {
        Ok(path) => Some(path),
        Err(error) => {
            eprintln!("[préparation] {test} non exécuté : FFmpeg non résolu ({error})");
            None
        }
    }
}

fn decode(ffmpeg: &Path, flac: &Path) -> Vec<i16> {
    let out = Command::new(ffmpeg)
        .args(["-v", "error", "-nostdin", "-i"])
        .arg(flac)
        .args(["-f", "s16le", "-c:a", "pcm_s16le", "pipe:1"])
        .stdin(Stdio::null())
        .output()
        .expect("décodage");
    assert!(out.status.success() && out.stderr.is_empty());
    out.stdout
        .chunks_exact(2)
        .map(|pair| i16::from_le_bytes([pair[0], pair[1]]))
        .collect()
}

fn request(workspace: &Path) -> StartRequest {
    StartRequest {
        workspace_dir: Some(workspace.to_str().unwrap().to_string()),
        project_destination: None,
    }
}

fn recordings(workspace: &Path) -> Vec<String> {
    let mut names: Vec<String> = fs::read_dir(workspace.join("enregistrements"))
        .map(|entries| {
            entries
                .flatten()
                .map(|entry| entry.file_name().to_string_lossy().into_owned())
                .collect()
        })
        .unwrap_or_default();
    names.sort();
    names
}

/// Attend, par les événements de progression, que `target` échantillons soient écrits ;
/// rend le nombre annoncé.
fn wait_samples(events: &mpsc::Receiver<MicrophoneEvent>, target: u64) -> u64 {
    let deadline = Instant::now() + Duration::from_secs(20);
    loop {
        let left = deadline.saturating_duration_since(Instant::now());
        match events.recv_timeout(left) {
            Ok(MicrophoneEvent::Progress { samples, .. }) if samples >= target => return samples,
            Ok(_) => {}
            Err(_) => panic!("délai dépassé : {target} échantillons"),
        }
    }
}

fn fast_config() -> WriterConfig {
    WriterConfig {
        poll: Duration::from_millis(2),
        stall_timeout: Duration::from_millis(300),
        clock_jump: Duration::from_secs(60),
        progress_every: Duration::from_millis(10),
        silence_window: Duration::from_millis(100),
    }
}

fn recorder(source: SyntheticSource) -> MicrophoneRecorder {
    MicrophoneRecorder::with_config(Arc::new(source), fast_config())
}

fn start_collecting(
    recorder: &MicrophoneRecorder,
    workspace: &Path,
) -> mpsc::Receiver<MicrophoneEvent> {
    let (sender, receiver) = mpsc::channel();
    recorder
        .start(request(workspace), move |event| {
            let _ = sender.send(event);
        })
        .expect("start");
    receiver
}

fn cleaned_tone(samples: usize) -> Vec<i16> {
    let raw: Vec<i16> = (0..samples as u64).map(|i| tone_sample(i, RATE)).collect();
    let mut cleaned = Vec::new();
    let mut processor = Denoise::new();
    processor.process(&raw, &mut cleaned).unwrap();
    processor.finish(&mut cleaned).unwrap();
    assert_ne!(cleaned, raw, "le signal livré a bien été nettoyé");
    cleaned
}

#[test]
fn a_take_goes_from_the_source_to_a_cleaned_flac_sample_for_sample() {
    let Some(ffmpeg) =
        ffmpeg_or_skip("a_take_goes_from_the_source_to_a_cleaned_flac_sample_for_sample")
    else {
        return;
    };
    let workspace = scratch("flow");
    // 1 s de son livré, puis plus rien : l'arrêt arrive avant le délai de coupure.
    let recorder =
        MicrophoneRecorder::new(Arc::new(SyntheticSource::tone(RATE).stalling_after(48_000)));
    let events = start_collecting(&recorder, &workspace);
    wait_samples(&events, 48_000);

    let take = recorder.stop().expect("stop");
    assert_eq!(take.samples, 48_000);
    assert_eq!(take.sample_rate, RATE);
    assert!(take.interruption.is_none());
    let flac = PathBuf::from(&take.path);
    assert!(flac.starts_with(workspace.join("enregistrements")));
    assert_eq!(flac.extension().and_then(|e| e.to_str()), Some("flac"));
    // Pendant l'aperçu, la prise porte un nom caché et reconnaissable : jamais un média.
    let preview_name = flac.file_name().unwrap().to_string_lossy().into_owned();
    assert!(
        crate::services::project_files::is_preview_take_name(&preview_name),
        "{preview_name}"
    );
    // Le FLAC d’aperçu contient exactement le PCM nettoyé.
    assert_eq!(decode(&ffmpeg, &flac), cleaned_tone(48_000));
    // Journal et fichiers de travail ont disparu ; seule la prise reste.
    assert_eq!(recordings(&workspace).len(), 1);
    let _ = fs::remove_dir_all(&workspace);
}

#[test]
fn stop_reports_the_verified_48_khz_flac_for_44_1_khz_capture() {
    struct ChangedRate(SyntheticSource);

    impl CaptureSource for ChangedRate {
        fn sample_rate(&self) -> Result<u32, Failure> {
            Ok(RATE)
        }

        fn open(&self) -> Result<OpenedCapture, Failure> {
            self.0.open()
        }
    }

    let ffmpeg = get_ffmpeg_path().expect("FFmpeg de test");
    let workspace = scratch("resample-stop");
    let source_rate = 44_100;
    let source_samples = u64::from(source_rate / 2);
    let source = ChangedRate(
        SyntheticSource::tone(source_rate)
            .fast()
            .stalling_after(source_samples),
    );
    assert_eq!(source.sample_rate(), Ok(RATE));
    let recorder = MicrophoneRecorder::with_config(Arc::new(source), fast_config());
    recorder.prepare().unwrap();
    let (sender, events) = mpsc::channel();
    let started = recorder
        .start(request(&workspace), move |event| {
            if let MicrophoneEvent::Progress { sample_rate, .. } = &event {
                assert_eq!(*sample_rate, source_rate);
            }
            let _ = sender.send(event);
        })
        .unwrap();
    assert_eq!(started.sample_rate, source_rate);
    wait_samples(&events, source_samples);

    let take = recorder.stop().expect("FLAC rééchantillonné et vérifié");
    assert_eq!(take.sample_rate, RATE);
    assert_eq!(take.samples, 24_000);
    let flac = Path::new(&take.path);
    assert_eq!(decode(&ffmpeg, flac).len() as u64, take.samples);
    let probe = Command::new(&ffmpeg)
        .args(["-hide_banner", "-nostdin", "-i"])
        .arg(flac)
        .output()
        .unwrap();
    let info = String::from_utf8_lossy(&probe.stderr);
    assert!(info.contains("48000 Hz, mono, s16"), "{info}");
    assert_eq!(recordings(&workspace).len(), 1);
    fs::remove_dir_all(workspace).unwrap();
}

#[test]
fn using_a_take_renames_it_without_overwriting_anything() {
    let Some(_) = ffmpeg_or_skip("using_a_take_renames_it_without_overwriting_anything") else {
        return;
    };
    let workspace = scratch("rename");
    let recorder = recorder(SyntheticSource::tone(RATE).fast().stalling_after(4_800));
    let rec_dir = workspace.join("enregistrements");
    fs::create_dir_all(&rec_dir).unwrap();
    fs::write(rec_dir.join("mon-nom.flac"), b"un autre fichier").unwrap();

    let events = start_collecting(&recorder, &workspace);
    wait_samples(&events, 4_800);
    let take = recorder.stop().unwrap();
    let provisional = PathBuf::from(&take.path);
    assert!(provisional.is_file());

    // Un nom refusé laisse la prise en attente : on peut corriger et réessayer.
    for bad in ["../evade.flac", "x.webm"] {
        assert!(recorder.commit(bad).is_err(), "{bad}");
        assert!(provisional.is_file(), "la prise survit à un commit raté");
    }
    let final_path = PathBuf::from(recorder.commit("mon-nom.flac").unwrap());
    assert_ne!(
        final_path,
        rec_dir.join("mon-nom.flac"),
        "nom pris : un nom libre est choisi"
    );
    assert_eq!(final_path.parent(), Some(rec_dir.as_path()));
    assert_eq!(
        fs::read(rec_dir.join("mon-nom.flac")).unwrap(),
        b"un autre fichier"
    );
    assert!(!provisional.exists(), "la prise a été renommée, pas copiée");
    assert!(final_path.is_file());
    // Plus de prise en attente : un second « utiliser » est refusé.
    assert!(recorder
        .commit("autre.flac")
        .unwrap_err()
        .contains_any_code(&[codes::AUDIO_RECORDING_TAKE_MISSING]));
    let _ = fs::remove_dir_all(&workspace);
}

#[test]
fn restarting_discards_the_previous_take() {
    let Some(_) = ffmpeg_or_skip("restarting_discards_the_previous_take") else {
        return;
    };
    let workspace = scratch("retry");
    let recorder = recorder(SyntheticSource::tone(RATE).fast().stalling_after(4_800));
    let first = start_collecting(&recorder, &workspace);
    wait_samples(&first, 4_800);
    let first = PathBuf::from(recorder.stop().unwrap().path);
    assert!(first.is_file());

    let second = start_collecting(&recorder, &workspace);
    assert!(!first.exists(), "« Recommencer » supprime l'ancienne prise");
    wait_samples(&second, 4_800);
    let second = PathBuf::from(recorder.stop().unwrap().path);
    assert!(second.is_file());
    assert_eq!(recordings(&workspace).len(), 1);
    let _ = fs::remove_dir_all(&workspace);
}

#[test]
fn cancelling_leaves_no_file_whether_recording_or_listening() {
    let Some(_) = ffmpeg_or_skip("cancelling_leaves_no_file_whether_recording_or_listening") else {
        return;
    };
    let workspace = scratch("cancel");
    let recorder = recorder(SyntheticSource::tone(RATE).fast().stalling_after(4_800));
    let events = start_collecting(&recorder, &workspace);
    wait_samples(&events, 4_800);
    recorder.cancel();
    assert!(recordings(&workspace).is_empty(), "le journal est supprimé");

    let events = start_collecting(&recorder, &workspace);
    wait_samples(&events, 4_800);
    recorder.stop().unwrap();
    assert_eq!(recordings(&workspace).len(), 1);
    recorder.cancel();
    assert!(
        recordings(&workspace).is_empty(),
        "la prise écoutée est supprimée"
    );
    // Annuler sans rien en cours ne fait rien.
    recorder.cancel();
    let _ = fs::remove_dir_all(&workspace);
}

#[test]
fn a_failing_stream_stops_cleanly_and_what_was_recorded_is_kept() {
    let Some(ffmpeg) =
        ffmpeg_or_skip("a_failing_stream_stops_cleanly_and_what_was_recorded_is_kept")
    else {
        return;
    };
    let workspace = scratch("unplug");
    let recorder = recorder(
        SyntheticSource::tone(RATE)
            .fast()
            .failing_after(24_000, Failure::Disconnected),
    );
    let events = start_collecting(&recorder, &workspace);
    let interrupted = loop {
        match events
            .recv_timeout(Duration::from_secs(20))
            .expect("événement")
        {
            MicrophoneEvent::Interrupted { message } => break message,
            MicrophoneEvent::Progress { .. } => {}
        }
    };
    assert_eq!(interrupted.code, codes::AUDIO_MICROPHONE_DISCONNECTED);

    let take = recorder.stop().expect("la prise reste finalisable");
    assert_eq!(
        take.samples, 24_000,
        "aucun échantillon reçu avant la panne n'est perdu"
    );
    assert_eq!(
        take.interruption.as_ref().map(|m| m.code.as_str()),
        Some(codes::AUDIO_MICROPHONE_DISCONNECTED)
    );
    assert_eq!(decode(&ffmpeg, Path::new(&take.path)), cleaned_tone(24_000));
    let _ = fs::remove_dir_all(&workspace);
}

#[test]
fn a_source_that_goes_quiet_ends_the_take_with_a_clear_message() {
    let Some(_) = ffmpeg_or_skip("a_source_that_goes_quiet_ends_the_take_with_a_clear_message")
    else {
        return;
    };
    let workspace = scratch("stall");
    let recorder = recorder(SyntheticSource::tone(RATE).fast().stalling_after(4_800));
    let events = start_collecting(&recorder, &workspace);
    let interrupted = loop {
        match events
            .recv_timeout(Duration::from_secs(20))
            .expect("événement")
        {
            MicrophoneEvent::Interrupted { message } => break message,
            MicrophoneEvent::Progress { .. } => {}
        }
    };
    assert_eq!(interrupted.code, codes::AUDIO_MICROPHONE_SIGNAL_LOST);
    let take = recorder.stop().unwrap();
    assert_eq!(take.samples, 4_800);
    let _ = fs::remove_dir_all(&workspace);
}

fn writer_fixture(
    workspace: &Path,
    sample_rate: u32,
    ring_capacity: usize,
    config: WriterConfig,
) -> (WriterInput, Arc<SampleRing>) {
    let journal = RecordingJournal::open_in_destination_with(
        Some(workspace.to_str().unwrap()),
        None,
        "prise.flac",
        sample_rate,
        Arc::new(|_| Ok(u64::MAX / 2)),
    )
    .unwrap();
    let ring = SampleRing::new(ring_capacity);
    (
        WriterInput {
            journal,
            gate: PauseGate::new(ring.clone()),
            stream: Arc::new(StreamState::default()),
            stop: Arc::new(AtomicBool::new(false)),
            sample_rate,
            config,
        },
        ring,
    )
}

#[test]
fn a_buffer_overflow_stops_the_take_after_writing_everything_that_fit() {
    let workspace = scratch("overflow");
    let (input, ring) = writer_fixture(&workspace, RATE, 1_000, fast_config());
    assert!(ring.push(&vec![7_i16; 600]));
    assert!(
        !ring.push(&vec![8_i16; 600]),
        "le tampon plein abandonne le bloc"
    );
    let outcome = writer::run(input, &mut |_| {});
    assert_eq!(
        outcome.interruption.as_ref().map(|m| m.code.as_str()),
        Some(codes::AUDIO_MICROPHONE_BUFFER_OVERFLOW)
    );
    assert_eq!(outcome.journal.sample_count(), 600);
    outcome.journal.cancel();
    let _ = fs::remove_dir_all(&workspace);
}

#[test]
fn stopping_while_the_writer_is_busy_still_drains_the_buffer() {
    let workspace = scratch("drain");
    let (input, ring) = writer_fixture(&workspace, RATE, 100_000, fast_config());
    assert!(ring.push(&vec![3_i16; 50_000]));
    input.stop.store(true, Ordering::Release);
    let outcome = writer::run(input, &mut |_| {});
    assert!(outcome.interruption.is_none());
    assert_eq!(outcome.journal.sample_count(), 50_000);
    outcome.journal.cancel();
    let _ = fs::remove_dir_all(&workspace);
}

#[test]
fn a_system_sleep_jump_of_the_wall_clock_stops_the_take() {
    let workspace = scratch("sleep");
    let config = WriterConfig {
        clock_jump: Duration::ZERO,
        ..fast_config()
    };
    let (input, ring) = writer_fixture(&workspace, RATE, 10_000, config);
    assert!(ring.push(&[1_i16; 100]));
    let outcome = writer::run(input, &mut |_| {});
    assert_eq!(
        outcome.interruption.as_ref().map(|m| m.code.as_str()),
        Some(codes::AUDIO_MICROPHONE_SIGNAL_LOST)
    );
    assert_eq!(
        outcome.journal.sample_count(),
        100,
        "ce qui était reçu est écrit"
    );
    outcome.journal.cancel();
    let _ = fs::remove_dir_all(&workspace);
}

#[test]
fn a_real_write_failure_interrupts_the_take_with_its_message() {
    // `/dev/full` répond ENOSPC à toute écriture : la prise s'arrête, sans panique.
    if !Path::new("/dev/full").exists() {
        return;
    }
    let workspace = scratch("devfull");
    let (mut input, ring) = writer_fixture(&workspace, RATE, 10_000, fast_config());
    let full = fs::OpenOptions::new()
        .write(true)
        .open("/dev/full")
        .unwrap();
    input.journal.swap_file_for_test(full);
    assert!(ring.push(&vec![5_i16; 500]));
    let outcome = writer::run(input, &mut |_| {});
    assert_eq!(
        outcome.interruption.as_ref().map(|m| m.code.as_str()),
        Some(codes::AUDIO_RECORDING_STOPPED_NO_SPACE)
    );
    let _ = fs::remove_dir_all(&workspace);
}

#[test]
fn a_muted_microphone_is_reported_and_a_live_one_is_not() {
    let Some(_) = ffmpeg_or_skip("a_muted_microphone_is_reported_and_a_live_one_is_not") else {
        return;
    };
    for (silent, label) in [(true, "mute"), (false, "live")] {
        let workspace = scratch(label);
        let source = if silent {
            SyntheticSource::tone(RATE)
                .fast()
                .silent()
                .stalling_after(9_600)
        } else {
            SyntheticSource::tone(RATE).fast().stalling_after(9_600)
        };
        let recorder = recorder(source);
        let events = start_collecting(&recorder, &workspace);
        let mut flagged = false;
        let deadline = Instant::now() + Duration::from_secs(5);
        let mut reached = false;
        while Instant::now() < deadline {
            match events.recv_timeout(Duration::from_millis(300)) {
                Ok(MicrophoneEvent::Progress {
                    silent, samples, ..
                }) => {
                    flagged |= silent;
                    reached |= samples >= 9_600;
                }
                Ok(_) => {}
                Err(_) => break,
            }
        }
        assert!(reached, "{label}");
        assert_eq!(flagged, silent, "{label}");
        recorder.cancel();
        let _ = fs::remove_dir_all(&workspace);
    }
}

#[test]
fn the_synthetic_clipping_mode_reports_clipping_in_progress() {
    let workspace = scratch("clipping");
    let source = super::source::select_source("com.hugs11.story-studio.e2e", Some("clipping"));
    let recorder = MicrophoneRecorder::with_config(source, fast_config());
    let events = start_collecting(&recorder, &workspace);
    let deadline = Instant::now() + Duration::from_secs(3);
    let reported = loop {
        match events.recv_timeout(deadline.saturating_duration_since(Instant::now())) {
            Ok(MicrophoneEvent::Progress {
                clipping: true,
                silent,
                ..
            }) => break !silent,
            Ok(MicrophoneEvent::Progress { .. }) => {}
            _ => break false,
        }
    };
    recorder.cancel();
    let _ = fs::remove_dir_all(&workspace);
    assert!(reported, "la source saturée doit avertir");
}

fn clipping_progress(
    sample_rate: u32,
    pcm: &[i16],
    checkpoints: &[usize],
) -> Vec<writer::Progress> {
    let workspace = scratch("clipping-window");
    let config = WriterConfig {
        progress_every: Duration::ZERO,
        ..fast_config()
    };
    let (input, ring) = writer_fixture(&workspace, sample_rate, pcm.len(), config);
    let stop = input.stop.clone();
    let mut checkpoints = checkpoints.iter().copied().chain([pcm.len()]);
    let mut end = checkpoints.next().unwrap();
    assert!(push_mono(&pcm[..end], 1, &ring));
    let mut events = Vec::new();
    let outcome = writer::run(input, &mut |progress| {
        // Attendre le progrès à chaque borne avant de fournir la suite de la prise.
        if progress.samples == end as u64 {
            if let Some(next) = checkpoints.next() {
                assert!(push_mono(&pcm[end..next], 1, &ring));
                end = next;
            } else {
                stop.store(true, Ordering::Release);
            }
        }
        events.push(progress);
    });
    let samples = outcome.journal.sample_count();
    outcome.journal.cancel();
    let _ = fs::remove_dir_all(&workspace);
    assert_eq!(samples, pcm.len() as u64);
    assert!(outcome.interruption.is_none());
    events
}

#[test]
fn an_isolated_clip_is_ignored_and_sustained_clipping_expires() {
    for sample_rate in [RATE, 44_100] {
        let rate = sample_rate as usize;
        let mut pcm = vec![1_i16; 3 * rate];
        pcm[0] = i16::MAX;
        let active_from = rate + rate / 100;
        pcm[rate..active_from].fill(i16::MIN);
        let events = clipping_progress(
            sample_rate,
            &pcm,
            &[rate, active_from, 2 * rate, 2 * rate + 1],
        );
        assert!(!events.is_empty());
        let mut states = Vec::new();
        for progress in events {
            let samples = progress.samples as usize;
            let expected = (active_from..=2 * rate).contains(&samples);
            assert_eq!(
                progress.clipping, expected,
                "à {sample_rate} Hz, après {samples} trames"
            );
            if states.last() != Some(&progress.clipping) {
                states.push(progress.clipping);
            }
        }
        assert_eq!(states, [false, true, false], "à {sample_rate} Hz");
    }
}

#[test]
fn clipping_counts_both_bursts_in_the_last_second() {
    let mut pcm = vec![1_i16; 52_561];
    pcm[4_560..4_800].fill(i16::MAX); // 95 à 100 ms.
    pcm[48_000..48_240].fill(i16::MIN); // 1 000 à 1 005 ms.

    // La première trame saturée sort de la fenêtre juste après 1 095 ms.
    let events = clipping_progress(48_000, &pcm, &[48_239, 48_240, 52_560]);
    assert!(
        events
            .iter()
            .any(|progress| progress.samples == 48_240 && progress.clipping),
        "à 1 005 ms, les 480 trames saturées représentent 1 % de la dernière seconde"
    );
    for progress in events {
        assert_eq!(
            progress.clipping,
            (48_240..=52_560).contains(&progress.samples),
            "après {} trames",
            progress.samples
        );
    }
}

#[test]
fn a_muted_but_saturated_take_reports_silence_and_clipping_together() {
    // Deux canaux saturés en opposition de phase : la moyenne mono vaut 0 et la crête brute 1.
    let workspace = scratch("silent-clipping");
    let config = WriterConfig {
        progress_every: Duration::ZERO,
        silence_window: Duration::from_secs(2),
        ..fast_config()
    };
    let total = 48_000 * 2 + 4_800;
    let (input, ring) = writer_fixture(&workspace, 48_000, total, config);
    let stop = input.stop.clone();
    let frames = vec![
        super::ring::CapturedFrame {
            pcm: 0,
            clipped: true
        };
        total
    ];
    assert!(ring.push_captured(frames.into_iter()));
    let mut events = Vec::new();
    let outcome = writer::run(input, &mut |progress| {
        if progress.samples == total as u64 {
            stop.store(true, Ordering::Release);
        }
        events.push(progress);
    });
    outcome.journal.cancel();
    let _ = fs::remove_dir_all(&workspace);
    let last = events.last().expect("au moins un progrès");
    assert_eq!(last.samples, total as u64);
    assert!(last.silent && last.clipping, "{last:?}");
}

#[test]
fn clipping_is_reported_in_a_take_shorter_than_100_ms() {
    let mut pcm = vec![1_i16; 2_940];
    pcm[2_499..].fill(i16::MAX);
    let events = clipping_progress(44_100, &pcm, &[2_939]);
    assert_eq!(
        events.last().map(|event| (event.samples, event.clipping)),
        Some((2_940, true))
    );
    for progress in events {
        assert_eq!(
            progress.clipping,
            progress.samples == 2_940,
            "après {} trames",
            progress.samples
        );
    }
}

#[test]
fn a_refused_or_missing_microphone_fails_at_the_start_and_leaves_nothing() {
    for (failure, code) in [
        (
            Failure::PermissionDenied,
            codes::AUDIO_MICROPHONE_PERMISSION_DENIED,
        ),
        (Failure::NotFound, codes::AUDIO_MICROPHONE_NOT_FOUND),
        (Failure::Busy, codes::AUDIO_MICROPHONE_BUSY),
    ] {
        let workspace = scratch("refused");
        let recorder = recorder(SyntheticSource::refused(failure));
        let error = recorder.start(request(&workspace), |_| {}).unwrap_err();
        assert!(error.contains_any_code(&[code]));
        assert!(
            recordings(&workspace).is_empty(),
            "aucun fichier après un refus"
        );
        let _ = fs::remove_dir_all(&workspace);
    }
}

/// Source dont le flux s'ouvre mais ne démarre pas.
struct FailsToStart;
impl CaptureSource for FailsToStart {
    fn sample_rate(&self) -> Result<u32, Failure> {
        Ok(RATE)
    }
    fn open(&self) -> Result<OpenedCapture, Failure> {
        let mut opened = SyntheticSource::tone(RATE).open()?;
        opened.start = Box::new(|| Err(Failure::Open("driver".into())));
        Ok(opened)
    }
}

#[test]
fn a_stream_that_cannot_start_removes_the_journal_it_just_created() {
    let workspace = scratch("nostart");
    let recorder = MicrophoneRecorder::new(Arc::new(FailsToStart));
    let error = recorder.start(request(&workspace), |_| {}).unwrap_err();
    assert!(error.contains_any_code(&[codes::AUDIO_MICROPHONE_OPEN_FAILED]));
    assert!(recordings(&workspace).is_empty());
    let _ = fs::remove_dir_all(&workspace);
}

#[test]
fn start_needs_a_workspace_and_stop_needs_a_recording() {
    let recorder = recorder(SyntheticSource::tone(RATE));
    let error = recorder
        .start(
            StartRequest {
                workspace_dir: None,
                project_destination: None,
            },
            |_| {},
        )
        .unwrap_err();
    assert!(error.contains_any_code(&[codes::AUDIO_RECORDING_WORKSPACE_REQUIRED]));
    assert!(recorder
        .stop()
        .unwrap_err()
        .contains_any_code(&[codes::AUDIO_MICROPHONE_NOT_RECORDING]));
}

/// Joue les gestes dans l'ordre : `true` met en pause, `false` reprend, puis du son arrive.
fn play_gestures(gate: &PauseGate, ring: &SampleRing, steps: &[(bool, &[i16])]) {
    for (paused, sound) in steps {
        gate.set_paused(*paused);
        assert!(ring.push(sound));
    }
}

fn journal_samples(mut journal: RecordingJournal) -> Vec<i16> {
    let bytes = journal.read_locked_bytes_for_test().unwrap();
    journal.cancel();
    // En-tête : 16 octets, nom, CRC32 ; puis des blocs « nombre, CRC32, échantillons ».
    let mut at = 20 + usize::from(u16::from_le_bytes([bytes[14], bytes[15]]));
    let mut samples = Vec::new();
    while at < bytes.len() {
        let count = u32::from_le_bytes(bytes[at..at + 4].try_into().unwrap()) as usize;
        at += 8;
        samples.extend(
            bytes[at..at + count * 2]
                .chunks_exact(2)
                .map(|pair| i16::from_le_bytes([pair[0], pair[1]])),
        );
        at += count * 2;
    }
    samples
}

#[test]
fn pauses_keep_exactly_the_sound_outside_them_even_with_a_late_writer() {
    let workspace = scratch("pause");
    let (input, ring) = writer_fixture(&workspace, RATE, 100_000, fast_config());
    let stop = input.stop.clone();
    // Même niveau de part et d'autre : le raccord n'a rien à adoucir.
    play_gestures(
        &input.gate,
        &ring,
        &[
            (false, &[5; 20_000]),
            (true, &[99; 3_000]),
            // Double clic : la seconde demande ne change rien.
            (true, &[98; 10]),
            (false, &[5; 700]),
            (false, &[5; 1]),
            (true, &[97; 15_000]),
            (false, &[]),
            (true, &[96; 5]),
            (false, &[5; 40]),
        ],
    );
    stop.store(true, Ordering::Release);
    let outcome = writer::run(input, &mut |_| {});
    assert!(outcome.interruption.is_none());
    assert_eq!(outcome.journal.sample_count(), 20_741);
    assert_eq!(journal_samples(outcome.journal), vec![5_i16; 20_741]);
    let _ = fs::remove_dir_all(&workspace);
}

#[test]
fn the_joint_after_a_pause_has_no_step_and_only_touches_five_milliseconds() {
    let workspace = scratch("pause-joint");
    let (input, ring) = writer_fixture(&workspace, RATE, 100_000, fast_config());
    play_gestures(
        &input.gate,
        &ring,
        &[
            (false, &[12_000; 1_000]),
            (true, &[i16::MIN; 1_000]),
            (false, &[-12_000; 1_000]),
        ],
    );
    input.stop.store(true, Ordering::Release);
    let samples = journal_samples(writer::run(input, &mut |_| {}).journal);
    assert_eq!(samples.len(), 2_000);
    assert_eq!(samples[..1_000], [12_000; 1_000]);
    assert_eq!(samples[1_240..], [-12_000; 760]);
    let step = samples
        .windows(2)
        .map(|pair| (i32::from(pair[0]) - i32::from(pair[1])).abs())
        .max();
    assert!(step <= Some(101), "{step:?}");
    let _ = fs::remove_dir_all(&workspace);
}

#[test]
fn a_microphone_lost_during_a_pause_ends_the_take_as_usual() {
    for (unplugged, code) in [
        (true, codes::AUDIO_MICROPHONE_DISCONNECTED),
        (false, codes::AUDIO_MICROPHONE_SIGNAL_LOST),
    ] {
        let workspace = scratch("pause-lost");
        let (input, ring) = writer_fixture(&workspace, RATE, 10_000, fast_config());
        play_gestures(&input.gate, &ring, &[(false, &[5; 600]), (true, &[9; 500])]);
        if unplugged {
            input.stream.report(Failure::Disconnected);
        }
        let outcome = writer::run(input, &mut |_| {});
        assert_eq!(outcome.interruption.map(|m| m.code).as_deref(), Some(code));
        assert_eq!(journal_samples(outcome.journal), vec![5_i16; 600]);
        let _ = fs::remove_dir_all(&workspace);
    }
}

#[test]
fn a_crash_during_a_pause_recovers_everything_before_it() {
    let ffmpeg = get_ffmpeg_path().expect("FFmpeg de test");
    let workspace = scratch("pause-crash");
    let durable = scratch("pause-crash-durable");
    let (input, ring) = writer_fixture(&workspace, RATE, 100_000, fast_config());
    let tone: Vec<i16> = (0..24_000).map(|i| tone_sample(i, RATE)).collect();
    play_gestures(&input.gate, &ring, &[(false, &tone), (true, &[9; 9_600])]);
    input.stop.store(true, Ordering::Release);
    // Le journal n'est ni terminé ni annulé : l'état que laisse un plantage.
    drop(writer::run(input, &mut |_| {}));
    let notice = take_notice(&RecoveryState::default(), Some(&workspace), &durable, None);
    assert_eq!(notice.recovered.len(), 1);
    assert_eq!(
        decode(&ffmpeg, Path::new(&notice.recovered[0].path)),
        cleaned_tone(24_000)
    );
    let _ = fs::remove_dir_all(&workspace);
    let _ = fs::remove_dir_all(&durable);
}

#[test]
fn a_paused_take_stops_counting_resumes_and_can_be_stopped_or_cancelled() {
    get_ffmpeg_path().expect("FFmpeg de test");
    /// Dernier nombre d'échantillons annoncé pendant 200 ms.
    fn last_count(events: &mpsc::Receiver<MicrophoneEvent>) -> Option<u64> {
        std::thread::sleep(Duration::from_millis(200));
        events.try_iter().fold(None, |_, event| match event {
            MicrophoneEvent::Progress { samples, .. } => Some(samples),
            MicrophoneEvent::Interrupted { message } => panic!("{message:?}"),
        })
    }
    let workspace = scratch("pause-recorder");
    let recorder = recorder(SyntheticSource::tone(RATE));
    let refused = |result: Result<(), String>| {
        result
            .unwrap_err()
            .contains_any_code(&[codes::AUDIO_MICROPHONE_NOT_RECORDING])
    };
    assert!(refused(recorder.set_paused(true)));

    let events = start_collecting(&recorder, &workspace);
    let seen = wait_samples(&events, 4_800);
    recorder.set_paused(true).unwrap();
    let kept = last_count(&events).unwrap_or(seen);
    assert_eq!(last_count(&events), None, "plus rien ne bouge en pause");
    recorder.set_paused(false).unwrap();
    let seen = wait_samples(&events, kept + 4_800);
    recorder.set_paused(true).unwrap();
    let kept = last_count(&events).unwrap_or(seen);
    // Arrêter pendant la pause donne la prise normale, de la durée affichée.
    let take = recorder.stop().unwrap();
    assert_eq!(take.samples, kept);
    assert!(take.interruption.is_none());
    // Reprendre une prise finie : refusé, la prise reste là.
    assert!(refused(recorder.set_paused(false)));
    assert!(Path::new(&take.path).is_file());

    let events = start_collecting(&recorder, &workspace);
    wait_samples(&events, 480);
    recorder.set_paused(true).unwrap();
    recorder.cancel();
    assert!(recordings(&workspace).is_empty(), "l'abandon supprime tout");
    let _ = fs::remove_dir_all(&workspace);
}

/// Journal laissé par un plantage : écrit, jamais terminé, verrou libéré.
fn crashed_journal(workspace: &Path, samples: usize) {
    let mut journal = RecordingJournal::open_in_destination_with(
        Some(workspace.to_str().unwrap()),
        None,
        "perdu.flac",
        RATE,
        Arc::new(|_| Ok(u64::MAX / 2)),
    )
    .unwrap();
    let pcm: Vec<i16> = (0..samples as u64).map(|i| tone_sample(i, RATE)).collect();
    journal.append(&pcm).unwrap();
}

#[test]
fn recording_recovery_runs_before_the_session_purge_and_saves_the_orphans_take() {
    let Some(ffmpeg) = ffmpeg_or_skip(
        "recording_recovery_runs_before_the_session_purge_and_saves_the_orphans_take",
    ) else {
        return;
    };
    let cache = scratch("purge-cache");
    let data = scratch("purge-data");
    let sessions = cache.join(crate::support::temp::SESSION_WORKSPACES_DIR);
    let orphan = sessions.join(format!(
        "{}7_1_0",
        crate::support::temp::SESSION_WORKSPACE_PREFIX
    ));
    let with_project = sessions.join(format!(
        "{}8_1_0",
        crate::support::temp::SESSION_WORKSPACE_PREFIX
    ));
    crashed_journal(&orphan, 4_800);
    crashed_journal(&with_project, 2_400);
    fs::write(
        with_project.join(crate::support::temp::SESSION_RECOVERY_FILE),
        b"{}",
    )
    .unwrap();

    let state = RecoveryState::default();
    // La « purge » ramène l'âge limite à zéro : toute session sans reprise disparaît.
    crate::recover_recordings_then_clean_cache(&state, &cache, Some(&data), || {
        crate::support::temp::cleanup_orphan_session_workspaces(&sessions, Duration::ZERO)
    });

    assert!(!orphan.exists(), "la session sans reprise est purgée");
    assert!(
        with_project.exists(),
        "la session qui garde une reprise reste"
    );
    let durable = data.join(super::recovery::RECOVERED_DIR);
    let rescued: Vec<PathBuf> = fs::read_dir(&durable)
        .unwrap()
        .flatten()
        .map(|e| e.path())
        .collect();
    assert_eq!(
        rescued.len(),
        2,
        "les prises des deux sessions ont été mises à l'abri"
    );
    let mut lengths: Vec<usize> = rescued
        .iter()
        .map(|path| {
            let pcm = decode(&ffmpeg, path);
            assert_eq!(pcm, cleaned_tone(pcm.len()));
            pcm.len()
        })
        .collect();
    lengths.sort();
    assert_eq!(lengths, vec![2_400, 4_800]);
    // Même une session qui garde une reprise de projet ne garde pas la prise : aucun projet
    // ne la référence, et un refus de la reprise supprimerait la session.
    assert!(recordings(&with_project).is_empty());

    // Rangement dans l'emplacement de travail, et compte rendu rendu une seule fois.
    let workspace = scratch("purge-workspace");
    let notice = take_notice(&state, Some(&workspace), &durable, None);
    assert_eq!(notice.recovered.len(), 2);
    let in_workspace = recordings(&workspace);
    assert_eq!(
        in_workspace.len(),
        2,
        "les prises sont rangées dans l'emplacement de travail"
    );
    assert!(
        fs::read_dir(&durable).unwrap().next().is_none(),
        "plus rien dans le dossier durable"
    );
    assert!(take_notice(&state, Some(&workspace), &durable, None)
        .recovered
        .is_empty());
    for dir in [cache, data, workspace] {
        let _ = fs::remove_dir_all(dir);
    }
}

#[test]
fn recovery_notice_keeps_a_take_in_its_projects_folder_and_reports_once() {
    let Some(_) =
        ffmpeg_or_skip("recovery_notice_keeps_a_take_in_its_projects_folder_and_reports_once")
    else {
        return;
    };
    let workspace = scratch("notice");
    let durable = scratch("notice-durable");
    let id = uuid::Uuid::new_v4().to_string();
    let folder = crate::services::project_files::resolve_project_folder(
        workspace.to_str().unwrap(),
        "Mon projet",
        &id,
        true,
    )
    .unwrap();
    let mut journal = RecordingJournal::open_in_destination_with(
        Some(workspace.to_str().unwrap()),
        Some(&crate::services::project_files::ProjectMediaDestination {
            folder,
            work_id: id,
        }),
        "histoire.flac",
        RATE,
        Arc::new(|_| Ok(u64::MAX / 2)),
    )
    .unwrap();
    journal.append(&vec![100_i16; 4_800]).unwrap();
    drop(journal);

    let state = RecoveryState::default();
    let notice = take_notice(&state, Some(&workspace), &durable, None);
    assert_eq!(notice.recovered.len(), 1);
    assert_eq!(notice.recovered[0].folder.as_deref(), Some("Mon projet"));
    assert_eq!(notice.recovered[0].name, "histoire.flac");
    assert!(Path::new(&notice.recovered[0].path).is_file());
    let again = take_notice(&state, Some(&workspace), &durable, None);
    assert_eq!(again, super::recovery::RecoveryNotice::default());
    let _ = fs::remove_dir_all(&workspace);
    let _ = fs::remove_dir_all(&durable);
}

#[test]
fn an_unreadable_journal_is_reported_once_and_set_aside() {
    let workspace = scratch("foreign");
    let durable = scratch("foreign-durable");
    let rec = workspace.join("enregistrements");
    fs::create_dir_all(&rec).unwrap();
    let foreign = rec.join(".prise-etranger.ssrec");
    fs::write(&foreign, b"ceci n'est pas un journal").unwrap();

    let state = RecoveryState::default();
    let notice = take_notice(&state, Some(&workspace), &durable, None);
    assert_eq!(notice.unreadable, vec![".prise-etranger.ssrec".to_string()]);
    assert!(!foreign.exists());
    assert!(
        rec.join(".prise-etranger.ssrec.illisible").is_file(),
        "conservé, jamais détruit"
    );
    // Un autre lancement ne le reprend plus.
    let later = take_notice(&RecoveryState::default(), Some(&workspace), &durable, None);
    assert!(later.unreadable.is_empty() && later.failed.is_empty());
    let _ = fs::remove_dir_all(&workspace);
    let _ = fs::remove_dir_all(&durable);
}

#[test]
fn recovery_leaves_the_journal_of_a_live_recording_alone() {
    let Some(_) = ffmpeg_or_skip("recovery_leaves_the_journal_of_a_live_recording_alone") else {
        return;
    };
    let workspace = scratch("live");
    let durable = scratch("live-durable");
    let recorder = recorder(SyntheticSource::tone(RATE).fast().stalling_after(4_800));
    let events = start_collecting(&recorder, &workspace);
    wait_samples(&events, 4_800);

    let notice = take_notice(&RecoveryState::default(), Some(&workspace), &durable, None);
    assert!(
        notice.recovered.is_empty(),
        "la prise vivante n'est pas finalisée"
    );
    // La prise continue et se termine normalement.
    let take = recorder.stop().expect("la prise vivante était intacte");
    assert_eq!(take.samples, 4_800);
    let _ = fs::remove_dir_all(&workspace);
    let _ = fs::remove_dir_all(&durable);
}

/// Le modal lit ces champs par leur nom : la forme JSON des événements et des retours
/// est un contrat avec `src/components/RecordModal/`.
#[test]
fn ipc_payloads_keep_the_shape_the_modal_reads() {
    use serde_json::json;
    let progress = MicrophoneEvent::Progress {
        samples: 480,
        sample_rate: 48_000,
        silent: false,
        clipping: true,
    };
    assert_eq!(
        serde_json::to_value(progress).unwrap(),
        json!({ "kind": "progress", "samples": 480, "sampleRate": 48_000, "silent": false, "clipping": true })
    );
    let interrupted = MicrophoneEvent::Interrupted {
        message: Failure::Disconnected.message(),
    };
    let value = serde_json::to_value(interrupted).unwrap();
    assert_eq!(value["kind"], "interrupted");
    assert_eq!(
        value["message"]["code"],
        codes::AUDIO_MICROPHONE_DISCONNECTED
    );
    let stopped = StoppedTake {
        path: "/w/enregistrements/rec_1.flac".into(),
        samples: 96_000,
        sample_rate: 48_000,
        interruption: None,
    };
    assert_eq!(
        serde_json::to_value(stopped).unwrap(),
        json!({ "path": "/w/enregistrements/rec_1.flac", "samples": 96_000, "sampleRate": 48_000, "interruption": null })
    );
    let notice = super::recovery::RecoveryNotice {
        recovered: vec![super::recovery::RecoveredTake {
            name: "a.flac".into(),
            path: "/w/a.flac".into(),
            folder: Some("P".into()),
            in_app: false,
            dir: "/w".into(),
        }],
        unreadable: vec!["x".into()],
        failed: vec![],
    };
    assert_eq!(
        serde_json::to_value(notice).unwrap(),
        json!({ "recovered": [{ "name": "a.flac", "path": "/w/a.flac", "folder": "P", "inApp": false, "dir": "/w" }], "unreadable": ["x"], "failed": [] })
    );
}

#[test]
fn an_overflow_is_reported_even_if_the_stop_comes_right_after() {
    let workspace = scratch("overflow-stop");
    let (input, ring) = writer_fixture(&workspace, RATE, 1_000, fast_config());
    assert!(ring.push(&[7_i16; 600]));
    assert!(!ring.push(&[8_i16; 600]));
    // Le tampon libéré n'accepte plus rien : pas de trou au milieu de la prise.
    let mut out = [0_i16; 300];
    assert_eq!(ring.pop_into(&mut out), 300);
    assert!(!ring.push(&[9_i16; 10]));
    input.stop.store(true, Ordering::Release);
    let outcome = writer::run(input, &mut |_| {});
    assert_eq!(
        outcome.interruption.as_ref().map(|m| m.code.as_str()),
        Some(codes::AUDIO_MICROPHONE_BUFFER_OVERFLOW)
    );
    assert_eq!(
        outcome.journal.sample_count(),
        300,
        "le reste de l'anneau est écrit, sans la suite"
    );
    outcome.journal.cancel();
    let _ = fs::remove_dir_all(&workspace);
}

#[test]
fn a_slow_write_is_not_mistaken_for_a_system_sleep() {
    use std::time::SystemTime;
    let (wall, mono) = (SystemTime::now(), Instant::now());
    let limit = Duration::from_secs(5);
    // Écriture de 8 s : les deux horloges avancent de 8 s.
    assert!(!writer::slept(
        wall,
        wall + Duration::from_secs(8),
        mono,
        mono + Duration::from_secs(8),
        limit
    ));
    // Veille de 8 s : l'horloge murale avance, la monotone presque pas.
    assert!(writer::slept(
        wall,
        wall + Duration::from_secs(8),
        mono,
        mono + Duration::from_millis(20),
        limit
    ));
    // Horloge murale remise en arrière : jamais une veille.
    assert!(!writer::slept(
        wall + Duration::from_secs(9),
        wall,
        mono,
        mono + Duration::from_secs(1),
        limit
    ));
}

#[test]
fn a_take_left_in_preview_by_a_crash_is_surfaced_with_a_visible_name() {
    let Some(_) =
        ffmpeg_or_skip("a_take_left_in_preview_by_a_crash_is_surfaced_with_a_visible_name")
    else {
        return;
    };
    let workspace = scratch("preview-crash");
    let durable = scratch("preview-crash-durable");
    let recorder = recorder(SyntheticSource::tone(RATE).fast().stalling_after(4_800));
    let events = start_collecting(&recorder, &workspace);
    wait_samples(&events, 4_800);
    let preview = PathBuf::from(recorder.stop().unwrap().path);
    // Une prise en aperçu dans ce processus n'est jamais reprise.
    let live = recorder.pending_path();
    assert_eq!(live.as_deref(), Some(preview.as_path()));
    let none = take_notice(
        &RecoveryState::default(),
        Some(&workspace),
        &durable,
        live.as_deref(),
    );
    assert!(none.recovered.is_empty() && preview.is_file());
    // Après un plantage (autre processus, plus de prise vivante), elle est rangée et signalée.
    let notice = take_notice(&RecoveryState::default(), Some(&workspace), &durable, None);
    assert_eq!(notice.recovered.len(), 1);
    assert!(notice.recovered[0]
        .name
        .starts_with("enregistrement-récupéré-"));
    assert!(!preview.exists());
    assert!(Path::new(&notice.recovered[0].path).is_file());
    let _ = fs::remove_dir_all(&workspace);
    let _ = fs::remove_dir_all(&durable);
}

#[test]
fn recovery_leaves_a_saved_projects_live_preview_available_to_commit() {
    let ffmpeg = get_ffmpeg_path().expect("FFmpeg de test");
    let workspace = crate::support::paths::without_verbatim_prefix(
        scratch("project-live-preview").canonicalize().unwrap(),
    );
    let durable = scratch("project-live-preview-durable");
    let recorder = recorder(SyntheticSource::tone(RATE).fast().stalling_after(4_800));
    let (tx, events) = mpsc::channel();
    let mut request = request(&workspace);
    request.project_destination = Some(crate::services::project_files::ProjectMediaDestination {
        folder: "Azuro".into(),
        work_id: uuid::Uuid::new_v4().to_string(),
    });
    recorder
        .start(request, move |event| {
            let _ = tx.send(event);
        })
        .unwrap();
    wait_samples(&events, 4_800);
    let preview = PathBuf::from(recorder.stop().unwrap().path);
    let live = recorder.pending_path();
    let notice = take_notice(
        &RecoveryState::default(),
        Some(&workspace),
        &durable,
        live.as_deref(),
    );
    assert!(notice.recovered.is_empty() && preview.is_file());
    let committed = recorder.commit("histoire.flac").unwrap();
    let project = workspace.join("enregistrements").join("Azuro");
    assert_eq!(preview.parent(), Some(project.as_path()));
    let expected = project.join("histoire.flac");
    assert_eq!(Path::new(&committed), expected);
    assert_eq!(decode(&ffmpeg, &expected).len(), 4_800);
    fs::remove_dir_all(workspace).unwrap();
    fs::remove_dir_all(durable).unwrap();
}

/// Même geste que le test précédent, mais l'emplacement de travail est réglé sur un lien
/// symbolique (macOS : /var → /private/var ; Fedora Atomic : /home → /var/home) : l'aperçu
/// en cours, rangé sous la forme canonique, ne doit pas être pris pour une prise à récupérer.
#[cfg(unix)]
#[test]
fn recovery_leaves_a_live_preview_available_under_a_symlinked_workspace() {
    let ffmpeg = get_ffmpeg_path().expect("FFmpeg de test");
    let base = crate::support::paths::without_verbatim_prefix(
        scratch("symlinked-live-preview").canonicalize().unwrap(),
    );
    let real = base.join("reel");
    fs::create_dir_all(&real).unwrap();
    let workspace = base.join("lien");
    std::os::unix::fs::symlink(&real, &workspace).unwrap();
    let durable = scratch("symlinked-live-preview-durable");
    let recorder = recorder(SyntheticSource::tone(RATE).fast().stalling_after(4_800));
    let (tx, events) = mpsc::channel();
    let mut request = request(&workspace);
    request.project_destination = Some(crate::services::project_files::ProjectMediaDestination {
        folder: "Azuro".into(),
        work_id: uuid::Uuid::new_v4().to_string(),
    });
    recorder
        .start(request, move |event| {
            let _ = tx.send(event);
        })
        .unwrap();
    wait_samples(&events, 4_800);
    let preview = PathBuf::from(recorder.stop().unwrap().path);
    let live = recorder.pending_path();
    let notice = take_notice(
        &RecoveryState::default(),
        Some(&workspace),
        &durable,
        live.as_deref(),
    );
    assert!(
        notice.recovered.is_empty(),
        "aperçu pris pour une prise récupérée : {notice:?}"
    );
    assert!(preview.is_file());
    let committed = recorder.commit("histoire.flac").unwrap();
    let expected = real
        .join("enregistrements")
        .join("Azuro")
        .join("histoire.flac");
    assert_eq!(Path::new(&committed), expected);
    assert_eq!(decode(&ffmpeg, &expected).len(), 4_800);
    fs::remove_dir_all(base).unwrap();
    fs::remove_dir_all(durable).unwrap();
}

/// Prise sans projet : le journal est ouvert sous le chemin brut de l'emplacement de travail
/// (ici un lien), alors que le balayage est canonique. L'aperçu en cours doit rester en place.
#[cfg(unix)]
#[test]
fn recovery_leaves_a_projectless_live_preview_available_under_a_symlinked_workspace() {
    let base = crate::support::paths::without_verbatim_prefix(
        scratch("symlinked-projectless-preview")
            .canonicalize()
            .unwrap(),
    );
    let real = base.join("reel");
    fs::create_dir_all(&real).unwrap();
    let workspace = base.join("lien");
    std::os::unix::fs::symlink(&real, &workspace).unwrap();
    let durable = scratch("symlinked-projectless-preview-durable");
    let recorder = recorder(SyntheticSource::tone(RATE).fast().stalling_after(4_800));
    let (tx, events) = mpsc::channel();
    recorder
        .start(request(&workspace), move |event| {
            let _ = tx.send(event);
        })
        .unwrap();
    wait_samples(&events, 4_800);
    let preview = PathBuf::from(recorder.stop().unwrap().path);
    let live = recorder.pending_path();
    let notice = take_notice(
        &RecoveryState::default(),
        Some(&workspace),
        &durable,
        live.as_deref(),
    );
    assert!(
        notice.recovered.is_empty(),
        "aperçu pris pour une prise récupérée : {notice:?}"
    );
    assert!(preview.is_file());
    fs::remove_dir_all(base).unwrap();
    fs::remove_dir_all(durable).unwrap();
}

/// Windows : l'emplacement de travail est réglé dans une autre casse que sur le disque (NTFS
/// l'accepte, `Path ==` compare la casse). L'aperçu d'une prise de projet, rangé sous la forme
/// canonique, ne doit pas être pris pour une prise à récupérer.
#[cfg(windows)]
#[test]
fn recovery_leaves_a_live_preview_available_under_a_differently_cased_workspace() {
    let real = crate::support::paths::without_verbatim_prefix(
        scratch("cased-live-preview").canonicalize().unwrap(),
    );
    let workspace = PathBuf::from(real.to_string_lossy().to_lowercase());
    assert_ne!(
        workspace, real,
        "la casse doit différer pour que le test vaille"
    );
    assert!(workspace.is_dir());
    let durable = scratch("cased-live-preview-durable");
    let recorder = recorder(SyntheticSource::tone(RATE).fast().stalling_after(4_800));
    let (tx, events) = mpsc::channel();
    let mut request = request(&workspace);
    request.project_destination = Some(crate::services::project_files::ProjectMediaDestination {
        folder: "Azuro".into(),
        work_id: uuid::Uuid::new_v4().to_string(),
    });
    recorder
        .start(request, move |event| {
            let _ = tx.send(event);
        })
        .unwrap();
    wait_samples(&events, 4_800);
    let preview = PathBuf::from(recorder.stop().unwrap().path);
    let live = recorder.pending_path();
    let notice = take_notice(
        &RecoveryState::default(),
        Some(&workspace),
        &durable,
        live.as_deref(),
    );
    assert!(
        notice.recovered.is_empty(),
        "aperçu pris pour une prise récupérée : {notice:?}"
    );
    assert!(preview.is_file());
    fs::remove_dir_all(real).unwrap();
    fs::remove_dir_all(durable).unwrap();
}

#[test]
fn a_crashed_recording_is_recovered_under_a_visible_name() {
    let Some(_) = ffmpeg_or_skip("a_crashed_recording_is_recovered_under_a_visible_name") else {
        return;
    };
    let workspace = scratch("crash-name");
    let durable = scratch("crash-name-durable");
    let mut journal = RecordingJournal::open_in_destination_with(
        Some(workspace.to_str().unwrap()),
        None,
        &crate::services::project_files::preview_take_name(),
        RATE,
        Arc::new(|_| Ok(u64::MAX / 2)),
    )
    .unwrap();
    journal.append(&[100_i16; 4_800]).unwrap();
    drop(journal);
    let notice = take_notice(&RecoveryState::default(), Some(&workspace), &durable, None);
    assert_eq!(notice.recovered.len(), 1);
    assert!(notice.recovered[0]
        .name
        .starts_with("enregistrement-récupéré-"));
    assert_eq!(recordings(&workspace).len(), 1);
    let _ = fs::remove_dir_all(&workspace);
    let _ = fs::remove_dir_all(&durable);
}

#[test]
fn the_notice_waits_for_the_launch_recovery_of_the_sessions() {
    let Some(_) = ffmpeg_or_skip("the_notice_waits_for_the_launch_recovery_of_the_sessions") else {
        return;
    };
    let cache = scratch("race-cache");
    let data = scratch("race-data");
    let workspace = scratch("race-workspace");
    let sessions = cache.join(crate::support::temp::SESSION_WORKSPACES_DIR);
    crashed_journal(
        &sessions.join(format!(
            "{}9_1_0",
            crate::support::temp::SESSION_WORKSPACE_PREFIX
        )),
        4_800,
    );
    let state = RecoveryState::default();
    state.expect_sessions();
    let (sender, receiver) = mpsc::channel();
    let (waiting, durable) = (state.clone(), data.join(super::recovery::RECOVERED_DIR));
    let ws = workspace.clone();
    std::thread::spawn(move || {
        let _ = sender.send(take_notice(&waiting, Some(&ws), &durable, None));
    });
    assert!(
        receiver.recv_timeout(Duration::from_millis(300)).is_err(),
        "le compte rendu attend les sessions"
    );
    super::recovery::recover_sessions(
        &state,
        &sessions,
        &data.join(super::recovery::RECOVERED_DIR),
    );
    let notice = receiver
        .recv_timeout(Duration::from_secs(30))
        .expect("compte rendu");
    assert_eq!(
        notice.recovered.len(),
        1,
        "la prise de la session est signalée"
    );
    for dir in [cache, data, workspace] {
        let _ = fs::remove_dir_all(dir);
    }
}

#[test]
fn a_refused_session_is_deleted_only_after_its_take_was_rescued() {
    let Some(_) = ffmpeg_or_skip("a_refused_session_is_deleted_only_after_its_take_was_rescued")
    else {
        return;
    };
    let cache = scratch("refused-cache");
    let data = scratch("refused-data");
    let sessions = cache.join(crate::support::temp::SESSION_WORKSPACES_DIR);
    let session = sessions.join(format!(
        "{}6_1_0",
        crate::support::temp::SESSION_WORKSPACE_PREFIX
    ));
    crashed_journal(&session, 4_800);
    fs::write(
        session.join(crate::support::temp::SESSION_RECOVERY_FILE),
        b"{}",
    )
    .unwrap();
    let durable = data.join(super::recovery::RECOVERED_DIR);
    let state = RecoveryState::default();
    state.expect_sessions();
    // « Ignorer » la reprise pendant que la récupération du lancement tourne encore.
    let (sender, receiver) = mpsc::channel();
    let (waiting, root, target) = (state.clone(), sessions.clone(), session.clone());
    std::thread::spawn(move || {
        let removed = waiting.after_sessions(|| {
            crate::support::temp::cleanup_session_workspace(&root, target.to_str().unwrap())
        });
        let _ = sender.send(removed);
    });
    assert!(
        receiver.recv_timeout(Duration::from_millis(300)).is_err(),
        "la suppression attend la récupération"
    );
    assert!(session.exists());
    recover_sessions(&state, &sessions, &durable);
    receiver
        .recv_timeout(Duration::from_secs(30))
        .expect("suppression")
        .expect("session supprimée");
    assert!(!session.exists(), "la session refusée est supprimée");
    let rescued: Vec<PathBuf> = fs::read_dir(&durable)
        .unwrap()
        .flatten()
        .map(|entry| entry.path())
        .filter(|path| path.is_file())
        .collect();
    assert_eq!(rescued.len(), 1, "la prise est sortie de la session avant");
    for dir in [cache, data] {
        let _ = fs::remove_dir_all(dir);
    }
}

#[test]
fn without_a_workspace_a_rescued_take_is_told_once_with_its_folder() {
    let Some(_) = ffmpeg_or_skip("without_a_workspace_a_rescued_take_is_told_once_with_its_folder")
    else {
        return;
    };
    let cache = scratch("noworkspace-cache");
    let data = scratch("noworkspace-data");
    let sessions = cache.join(crate::support::temp::SESSION_WORKSPACES_DIR);
    crashed_journal(
        &sessions.join(format!(
            "{}5_1_0",
            crate::support::temp::SESSION_WORKSPACE_PREFIX
        )),
        4_800,
    );
    let durable = data.join(super::recovery::RECOVERED_DIR);
    let state = RecoveryState::default();
    recover_sessions(&state, &sessions, &durable);
    let notice = take_notice(&state, None, &durable, None);
    assert_eq!(notice.recovered.len(), 1);
    assert!(notice.recovered[0].in_app);
    assert!(
        Path::new(&notice.recovered[0].path).is_file(),
        "jamais perdue"
    );
    // Au lancement suivant, elle n'est pas annoncée de nouveau.
    let next = RecoveryState::default();
    recover_sessions(&next, &sessions, &durable);
    assert!(take_notice(&next, None, &durable, None)
        .recovered
        .is_empty());
    for dir in [cache, data] {
        let _ = fs::remove_dir_all(dir);
    }
}
