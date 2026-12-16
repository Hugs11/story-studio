use super::callback::{fade_in_gain, ramp_frames, CallbackCore, Shared, FADE_IN, FADE_OUT};
use super::signal::Notification;
use super::witness::WitnessBackend;
use super::*;

fn callback(rate: u32, channels: usize) -> (Arc<Shared>, Arc<FrameRing>, CallbackCore) {
    let shared = Shared::new();
    let ring = Arc::new(FrameRing::new(2048, channels));
    let callback = CallbackCore::new(
        shared.clone(),
        ring.clone(),
        Arc::new(AtomicBool::new(false)),
        0,
        channels,
        rate,
    );
    (shared, ring, callback)
}

#[test]
fn signal_uses_open_stream_rate_channels_and_counts_frames_without_playback() {
    for (rate, channels) in [(48_000, 2), (44_100, 1), (96_000, 6)] {
        let backend = WitnessBackend::new(rate, channels);
        let output = AudioOutput::with_guard(Arc::new(backend.clone()), false);
        for (notification, duration_ms) in [(Notification::Done, 460), (Notification::Error, 410)] {
            let before = output.state();
            output.play_notification(notification).unwrap();
            let anchor = output.shared.anchor();
            let finished = output.shared.finished.load(Ordering::Relaxed);
            let frames = rate as usize * duration_ms / 1000;
            let samples = backend.pull(frames + 10);
            assert_eq!(samples.len(), (frames + 10) * channels);
            assert!(samples[..frames * channels].iter().any(|s| s.abs() > 0.01));
            assert!(samples[frames * channels..].iter().all(|s| *s == 0.0));
            for frame in samples.chunks_exact(channels) {
                assert!(frame.iter().all(|s| *s == frame[0]));
            }
            let after = output.state();
            assert_eq!(after.signal_frames - before.signal_frames, frames as u64);
            assert_eq!(
                serde_json::to_value(&after).unwrap()["signalFrames"],
                after.signal_frames
            );
            assert_eq!(after.position_frames, before.position_frames);
            assert_eq!(after.status, Status::Stopped);
            assert_eq!(output.shared.anchor(), anchor);
            assert_eq!(output.shared.finished.load(Ordering::Relaxed), finished);
            assert_eq!(after.underrun_frames, 0);
        }
        assert_eq!(backend.opens(), 1);
    }
}

#[test]
fn signal_is_added_after_fade_out_clipped_and_never_enters_last_or_anchor() {
    let rate = 48_000;
    let (shared, ring, mut core) = callback(rate, 2);
    ring.push(0, &[0.99, -0.99]);
    core.fill(&mut [0.0; 2], None);
    let anchor = shared.anchor();
    let finished = shared.finished.load(Ordering::Relaxed);
    shared.invalidate_with_fade_in(false);
    shared.signal.trigger(Notification::Error);
    let fade = ramp_frames(FADE_OUT, rate);
    let mut out = vec![0.0; fade * 2];
    core.fill(&mut out, None);

    // Référence indépendante : même signal sur une sortie silencieuse, sans fondu.
    let (reference, _, mut silent) = callback(rate, 2);
    reference.signal.trigger(Notification::Error);
    let mut signal = vec![0.0; out.len()];
    silent.fill(&mut signal, None);
    for (i, (mixed, beep)) in out.chunks_exact(2).zip(signal.chunks_exact(2)).enumerate() {
        let gain = (fade - i) as f32 / fade as f32;
        assert_eq!(mixed[0], (0.99 * gain + beep[0]).clamp(-1.0, 1.0));
        assert_eq!(mixed[1], (-0.99 * gain + beep[1]).clamp(-1.0, 1.0));
    }
    assert!(out.iter().all(|s| (-1.0..=1.0).contains(s)));
    assert_eq!(shared.anchor(), anchor);
    assert_eq!(shared.finished.load(Ordering::Relaxed), finished);
    // Une nouvelle invalidation ne rejoue pas le bip via `last`.
    shared.invalidate_with_fade_in(false);
    let mut rest = vec![0.0; 48_000];
    core.fill(&mut rest, None);
    assert!(rest[40_000..].iter().all(|s| *s == 0.0));
    assert_eq!(shared.anchor(), anchor);
    assert_eq!(shared.signal.frames.load(Ordering::Relaxed), 19_680);
}

#[test]
fn signal_is_added_after_fade_in_and_preserves_delivered() {
    let (shared, ring, mut core) = callback(44_100, 1);
    shared.invalidate_with_fade_in(true);
    ring.push(1, &[0.5; 100]);
    shared.signal.trigger(Notification::Done);
    let mut out = [0.0; 100];
    core.fill(&mut out, None);
    let (reference, _, mut silent) = callback(44_100, 1);
    reference.signal.trigger(Notification::Done);
    let mut signal = [0.0; 100];
    silent.fill(&mut signal, None);
    let fade = ramp_frames(FADE_IN, 44_100);
    for i in 0..100 {
        let gain = if i < fade { fade_in_gain(i, fade) } else { 1.0 };
        assert_eq!(out[i], 0.5 * gain + signal[i]);
    }
    assert_eq!(shared.anchor().delivered, 100);
    assert_eq!(shared.anchor().frames, 0);
    assert_eq!(shared.finished.load(Ordering::Relaxed), 0);
}

#[test]
fn signal_retrigger_replaces_the_pattern_and_clips_both_polarities() {
    let (shared, ring, mut core) = callback(44_100, 1);
    shared.signal.trigger(Notification::Done);
    let mut previous = [0.0; 200];
    core.fill(&mut previous, None);
    shared.signal.trigger(Notification::Error);
    ring.push(0, &[1.0; 1000]);
    let mut out = [0.0; 1000];
    core.fill(&mut out, None);
    assert!(out.contains(&1.0));
    let (reference, _, mut silent) = callback(44_100, 1);
    reference.signal.trigger(Notification::Error);
    let mut signal = [0.0; 1000];
    silent.fill(&mut signal, None);
    // C2 : le nouveau motif suit une rampe de 5 ms (220 trames à 44,1 kHz).
    // L'écrêtage reste vérifié sur chaque échantillon, rampe comprise.
    for i in 0..1000 {
        let expected = if i < 220 {
            previous[199] * (1.0 - (i + 1) as f32 / 220.0)
        } else {
            signal[i - 220]
        };
        assert_eq!(out[i], (1.0 + expected).clamp(-1.0, 1.0));
    }
    ring.push(0, &[-1.0; 1000]);
    core.fill(&mut out, None);
    assert!(out.contains(&-1.0));
    assert!(out.iter().all(|s| (-1.0..=1.0).contains(s)));
}

#[test]
fn signal_idle_policy_releases_and_next_notification_reopens() {
    let backend = WitnessBackend::new(48_000, 2);
    let output = AudioOutput::with_guard(Arc::new(backend.clone()), false);
    output.claim("signal-test", "test");
    let before = output.state();
    output.play_notification(Notification::Done).unwrap();
    let anchor = output.shared.anchor();
    backend.pull(24_000);
    let after = output.state();
    assert_eq!(after.status, before.status);
    assert_ne!(after.status, Status::Ended);
    assert_eq!(after.position_frames, before.position_frames);
    assert_eq!(output.shared.anchor(), anchor);
    let now = Instant::now();
    assert!(!output.release_idle(now + Duration::from_secs(29)));
    assert!(output.release_idle(now + Duration::from_secs(31)));
    assert!(!backend.is_open());
    output.play_notification(Notification::Error).unwrap();
    assert_eq!(backend.opens(), 2);
    assert!(backend.pull(1000).iter().any(|s| *s != 0.0));
}

#[test]
fn signal_open_failure_does_not_change_transport_or_leave_a_pending_beep() {
    let backend = WitnessBackend::new(44_100, 1);
    let output = AudioOutput::with_guard(Arc::new(backend.clone()), false);
    backend.fail_next_open();
    assert!(output.play_notification(Notification::Error).is_err());
    assert_eq!(output.state().status, Status::Stopped);
    output.warm().unwrap();
    assert!(backend.pull(22_050).iter().all(|s| *s == 0.0));
    assert_eq!(output.state().signal_frames, 0);
}

#[test]
fn signal_is_silent_on_lost_or_suspended_streams_and_not_replayed_on_reopen() {
    for suspend in [false, true] {
        let shared = Shared::new();
        let lost = Arc::new(AtomicBool::new(false));
        let ring = Arc::new(FrameRing::new(1, 1));
        let mut core = CallbackCore::new(shared.clone(), ring.clone(), lost.clone(), 0, 1, 44_100);
        shared.signal.trigger(Notification::Done);
        core.fill(&mut [0.0; 100], None);
        if suspend {
            shared.suspend_epoch.store(1, Ordering::Relaxed);
        } else {
            lost.store(true, Ordering::Relaxed);
        }
        shared.signal.trigger(Notification::Error);
        let mut out = [1.0; 100];
        core.fill(&mut out, None);
        assert_eq!(out, [0.0; 100]);
        assert_eq!(shared.signal.frames.load(Ordering::Relaxed), 100);
        let mut reopened = CallbackCore::new(
            shared.clone(),
            ring,
            Arc::new(AtomicBool::new(false)),
            u32::from(suspend),
            1,
            44_100,
        );
        reopened.fill(&mut out, None);
        assert_eq!(out, [0.0; 100]);
    }
}
