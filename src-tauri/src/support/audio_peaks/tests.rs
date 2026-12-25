use super::*;
use crate::support::ffmpeg::get_ffmpeg_path;
use crate::support::user_message::codes;
use std::path::PathBuf;
use std::sync::atomic::{AtomicUsize, Ordering};

static NEXT: AtomicUsize = AtomicUsize::new(0);

pub(super) struct Scratch(pub PathBuf);
impl Scratch {
    pub(super) fn new(label: &str) -> Self {
        let dir = std::env::temp_dir().join(format!(
            "audio-peaks-{label}-{}-{}",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::SeqCst)
        ));
        std::fs::create_dir_all(&dir).unwrap();
        Self(dir)
    }
}
impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

/// WAV PCM 16 bits stéréo à `PEAK_SAMPLE_RATE` : aucun rééchantillonnage ni
/// mélange, les pics attendus se déduisent donc exactement des échantillons.
fn write_wav(path: &std::path::Path, frames: &[(i16, i16)]) {
    let data_len = (frames.len() * 4) as u32;
    let mut bytes = Vec::new();
    bytes.extend_from_slice(b"RIFF");
    bytes.extend_from_slice(&(36 + data_len).to_le_bytes());
    bytes.extend_from_slice(b"WAVEfmt ");
    bytes.extend_from_slice(&16u32.to_le_bytes());
    bytes.extend_from_slice(&1u16.to_le_bytes());
    bytes.extend_from_slice(&2u16.to_le_bytes());
    bytes.extend_from_slice(&PEAK_SAMPLE_RATE.to_le_bytes());
    bytes.extend_from_slice(&(PEAK_SAMPLE_RATE * 4).to_le_bytes());
    bytes.extend_from_slice(&4u16.to_le_bytes());
    bytes.extend_from_slice(&16u16.to_le_bytes());
    bytes.extend_from_slice(b"data");
    bytes.extend_from_slice(&data_len.to_le_bytes());
    for (left, right) in frames {
        bytes.extend_from_slice(&left.to_le_bytes());
        bytes.extend_from_slice(&right.to_le_bytes());
    }
    std::fs::write(path, bytes).unwrap();
}

#[test]
fn accumulator_takes_min_and_max_over_both_channels_per_window() {
    let mut accumulator = PeakAccumulator::new(2);
    let frames: [(i16, i16); 5] = [(10, -50), (30, 20), (-5, 7), (-9, 100), (4, 4)];
    let mut bytes = Vec::new();
    for (l, r) in frames {
        bytes.extend_from_slice(&l.to_le_bytes());
        bytes.extend_from_slice(&r.to_le_bytes());
    }
    // Découpage volontairement désaligné sur les trames : le reste est reporté.
    accumulator.push(&bytes[..7]);
    accumulator.push(&bytes[7..]);
    let peaks = accumulator.finish(PEAK_SAMPLE_RATE);
    assert_eq!(peaks.total_samples, 5);
    assert_eq!(peaks.windows, vec![-50, 30, -9, 100, 4, 4]);
}

#[test]
fn encoding_round_trips_and_rejects_damaged_bytes() {
    let peaks = Peaks {
        sample_rate: PEAK_SAMPLE_RATE,
        window_samples: WINDOW_SAMPLES,
        total_samples: 1234,
        windows: vec![-1, 2, -3, 4],
    };
    let bytes = peaks.encode();
    assert_eq!(bytes.len(), HEADER_LEN + 8);
    assert_eq!(Peaks::decode(&bytes), Some(peaks));
    assert_eq!(Peaks::decode(&bytes[..bytes.len() - 1]), None);
    let mut other_version = bytes.clone();
    other_version[4] = 9;
    assert_eq!(Peaks::decode(&other_version), None);
    assert_eq!(Peaks::decode(b"junk"), None);
}

#[test]
fn encoding_matches_the_documented_layout() {
    // Même séquence d'octets que `scripts/audioPeaks.test.mjs`, qui la décode.
    let peaks = Peaks {
        sample_rate: 22_050,
        window_samples: 441,
        total_samples: 1000,
        windows: vec![-1, 2, -3, 4],
    };
    let hex: String = peaks.encode().iter().map(|b| format!("{b:02x}")).collect();
    assert_eq!(
        hex,
        "5353504b0100000022560000b9010000e8030000000000000200000\
         0ffff0200fdff0400"
    );
}

#[test]
fn ffmpeg_peaks_match_a_known_signal() {
    let ffmpeg = get_ffmpeg_path().expect("FFmpeg required");
    let scratch = Scratch::new("signal");
    let rate = PEAK_SAMPLE_RATE as usize;
    // 1 s : 0,5 s de niveaux constants (G 1000, D -3000) puis du silence avec
    // une impulsion à 20000 ; plus 100 échantillons pour une fenêtre partielle.
    let mut frames = vec![(1000i16, -3000i16); rate / 2];
    frames.extend(vec![(0, 0); rate / 2 + 100]);
    let spike = rate / 2 + 441 * 3 + 5;
    frames[spike] = (20000, 0);
    let input = scratch.0.join("signal.wav");
    write_wav(&input, &frames);

    let peaks = compute_peaks(&ffmpeg, &input, &|| false).unwrap();
    assert_eq!(peaks.sample_rate, PEAK_SAMPLE_RATE);
    assert_eq!(peaks.total_samples, frames.len() as u64);
    let windows: Vec<&[i16]> = peaks.windows.chunks(2).collect();
    // 22 150 échantillons : 50 fenêtres pleines de 441 et une fenêtre partielle.
    assert_eq!(windows.len(), 51);
    // 0,5 s = 11 025 échantillons = 25 fenêtres exactes.
    assert!(windows[..25].iter().all(|w| w == &[-3000, 1000]));
    let spike_window = spike / 441;
    assert_eq!(windows[spike_window], &[0, 20000]);
    assert_eq!(windows[25], &[0, 0]);
    assert_eq!(windows[50], &[0, 0]);
}

#[test]
fn unreadable_file_gives_a_coded_error() {
    let ffmpeg = get_ffmpeg_path().expect("FFmpeg required");
    let scratch = Scratch::new("bad");
    let input = scratch.0.join("not-audio.mp3");
    std::fs::write(&input, b"this is not an audio file").unwrap();
    let error = compute_peaks(&ffmpeg, &input, &|| false).unwrap_err();
    assert!(error.contains(codes::AUDIO_PEAKS_FAILED), "{error}");
}

/// La forme d'onde de chaque format commun a la durée du son.
#[test]
fn every_common_format_gives_peaks() {
    use crate::support::media_formats::{tests as formats, AUDIO_EXTENSIONS};
    let ffmpeg = get_ffmpeg_path().expect("FFmpeg required");
    let scratch = Scratch::new("formats");
    let mut verified = 0;
    for ext in AUDIO_EXTENSIONS {
        let Some(input) = formats::make_real_audio(&scratch.0, ext, 1.0) else {
            continue;
        };
        let peaks = compute_peaks(&ffmpeg, &input, &|| false)
            .unwrap_or_else(|error| panic!("{ext} : {error}"));
        let seconds = peaks.total_samples as f64 / f64::from(PEAK_SAMPLE_RATE);
        assert!((0.9..1.2).contains(&seconds), "{ext} : {seconds}");
        assert!(peaks.windows.iter().any(|peak| *peak > 1_000), "{ext} muet");
        verified += 1;
    }
    assert!(verified >= formats::PRODUCED_FORMATS_MIN, "{verified}");
}

#[test]
fn a_video_without_sound_gives_a_coded_error() {
    let ffmpeg = get_ffmpeg_path().expect("FFmpeg required");
    let scratch = Scratch::new("mute-video");
    let input = crate::support::media_formats::tests::make_silent_video(&scratch.0);
    let error = compute_peaks(&ffmpeg, &input, &|| false).unwrap_err();
    assert!(error.contains(codes::AUDIO_PEAKS_FAILED), "{error}");
    assert!(error.contains("does not contain any stream"), "{error}");
}

/// Une vidéo à deux pistes son montre la première, celle qu'on écoute et qu'on génère,
/// même si la seconde a plus de canaux.
#[test]
fn peaks_describe_the_first_audio_track() {
    let ffmpeg = get_ffmpeg_path().expect("FFmpeg required");
    let scratch = Scratch::new("tracks");
    let input = scratch.0.join("deux-pistes.mov");
    let mut command = std::process::Command::new(&ffmpeg);
    crate::support::ffmpeg::apply_no_window(&mut command);
    let output = command
        .args([
            "-v",
            "error",
            "-f",
            "lavfi",
            "-i",
            "sine=frequency=440:duration=1",
        ])
        .args(["-f", "lavfi", "-i", "anullsrc=r=44100:cl=5.1:d=1"])
        .args(["-map", "0:a", "-map", "1:a", "-c:a", "pcm_s16le"])
        .arg(&input)
        .output()
        .unwrap();
    assert!(output.status.success(), "{output:?}");
    let peaks = compute_peaks(&ffmpeg, &input, &|| false).unwrap();
    assert!(peaks.windows.iter().any(|peak| *peak > 1_000));
}

fn sample_stamp(path: &std::path::Path) -> SourceStamp {
    SourceStamp::of(path).unwrap()
}

fn payload(total: u64) -> Vec<u8> {
    Peaks {
        sample_rate: PEAK_SAMPLE_RATE,
        window_samples: WINDOW_SAMPLES,
        total_samples: total,
        windows: vec![-1, 1],
    }
    .encode()
}

#[test]
fn cache_hits_then_misses_when_the_file_changes() {
    let scratch = Scratch::new("cache");
    let source = scratch.0.join("source.wav");
    std::fs::write(&source, b"v1").unwrap();
    let cache = PeaksCache::new(scratch.0.join("cache"));
    let stamp = sample_stamp(&source);
    assert!(cache.load(&stamp).is_none());
    cache.store(&stamp, &payload(1));
    assert_eq!(cache.load(&stamp), Some(payload(1)));

    // Taille différente.
    std::fs::write(&source, b"version two").unwrap();
    let changed_size = sample_stamp(&source);
    assert!(cache.load(&changed_size).is_none());

    // Même taille, date différente.
    cache.store(&changed_size, &payload(2));
    assert_eq!(cache.load(&changed_size), Some(payload(2)));
    let file = std::fs::OpenOptions::new()
        .write(true)
        .open(&source)
        .unwrap();
    file.set_modified(std::time::SystemTime::now() - std::time::Duration::from_secs(3600))
        .unwrap();
    assert!(cache.load(&sample_stamp(&source)).is_none());
}

#[test]
fn cache_ignores_a_corrupted_entry() {
    let scratch = Scratch::new("corrupt");
    let source = scratch.0.join("source.wav");
    std::fs::write(&source, b"v1").unwrap();
    let cache = PeaksCache::new(scratch.0.join("cache"));
    let stamp = sample_stamp(&source);
    cache.store(&stamp, &payload(1));
    let entry = std::fs::read_dir(scratch.0.join("cache"))
        .unwrap()
        .next()
        .unwrap()
        .unwrap()
        .path();
    let mut bytes = std::fs::read(&entry).unwrap();
    bytes.truncate(bytes.len() - 3);
    std::fs::write(&entry, bytes).unwrap();
    assert!(cache.load(&stamp).is_none());
}

#[test]
fn cache_purge_drops_the_least_recently_used_entries_over_the_limit() {
    let scratch = Scratch::new("purge");
    let entry_len = (payload(1).len() + 4 + 32 + 8 + 8) as u64;
    let cache = PeaksCache::with_limit(scratch.0.join("cache"), entry_len * 2);
    let mut stamps = Vec::new();
    for index in 0..3 {
        let source = scratch.0.join(format!("source-{index}.wav"));
        std::fs::write(&source, b"x").unwrap();
        let stamp = sample_stamp(&source);
        cache.store(&stamp, &payload(1));
        // Date de dernier usage strictement croissante.
        let entry = std::fs::read_dir(scratch.0.join("cache"))
            .unwrap()
            .flatten()
            .map(|e| e.path())
            .find(|p| {
                let name = p.file_name().unwrap().to_string_lossy().into_owned();
                !stamps
                    .iter()
                    .any(|(_, known): &(SourceStamp, String)| known == &name)
            })
            .unwrap();
        let file = std::fs::OpenOptions::new()
            .write(true)
            .open(&entry)
            .unwrap();
        file.set_modified(
            std::time::SystemTime::now() - std::time::Duration::from_secs(100 - index),
        )
        .unwrap();
        stamps.push((
            stamp,
            entry.file_name().unwrap().to_string_lossy().into_owned(),
        ));
    }
    cache.purge();
    assert!(
        cache.load(&stamps[0].0).is_none(),
        "le plus ancien est purgé"
    );
    assert!(cache.load(&stamps[1].0).is_some());
    assert!(cache.load(&stamps[2].0).is_some());
}
