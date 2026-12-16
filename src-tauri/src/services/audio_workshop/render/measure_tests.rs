//! Équivalence de la mesure d'inspection (`Source::inspect`) avec le code
//! d'origine. Les valeurs attendues ont été relevées avec la boucle par trame
//! de `7a2ee084` (avant sa réécriture), sur des WAV écrits octet par octet ici :
//! mêmes octets sur les trois OS, donc mêmes empreintes. Elles ne sont jamais
//! recalculées par le code vérifié : un écart d'un seul repère ferait passer des
//! recettes enregistrées en `DecodeChanged`.

use std::fs;
use std::path::Path;
use std::sync::atomic::AtomicBool;

use super::super::recipe::Source;
use super::super::source::SourceStatus;
use super::ffmpeg_tests::{ffmpeg, Scratch};

/// Bruit déterministe (LCG) d'amplitude `level`, plus des impulsions.
fn signal(
    frames: usize,
    channels: usize,
    silent_until: usize,
    level: f32,
    impulses: &[(usize, usize, f32)],
) -> Vec<f32> {
    let mut state = 0x2545_f491_4f6c_dd1du64;
    let mut samples = Vec::with_capacity(frames * channels);
    for frame in 0..frames {
        for _ in 0..channels {
            state = state
                .wrapping_mul(6_364_136_223_846_793_005)
                .wrapping_add(1_442_695_040_888_963_407);
            let noise = ((state >> 40) as f32 / (1u64 << 24) as f32) * 2.0 - 1.0;
            samples.push(if frame < silent_until {
                0.0
            } else {
                noise * level
            });
        }
    }
    for &(frame, channel, value) in impulses {
        samples[frame * channels + channel] = value;
    }
    samples
}

/// WAV PCM s16 (`float == false`) ou IEEE f32, sans bloc de métadonnées.
fn write_wav(path: &Path, rate: u32, channels: u16, float: bool, samples: &[f32]) {
    let width: u16 = if float { 4 } else { 2 };
    let data_len = samples.len() as u32 * u32::from(width);
    let mut bytes = Vec::with_capacity(44 + data_len as usize);
    bytes.extend_from_slice(b"RIFF");
    bytes.extend_from_slice(&(36 + data_len).to_le_bytes());
    bytes.extend_from_slice(b"WAVEfmt ");
    bytes.extend_from_slice(&16u32.to_le_bytes());
    bytes.extend_from_slice(&(if float { 3u16 } else { 1u16 }).to_le_bytes());
    bytes.extend_from_slice(&channels.to_le_bytes());
    bytes.extend_from_slice(&rate.to_le_bytes());
    bytes.extend_from_slice(&(rate * u32::from(channels) * u32::from(width)).to_le_bytes());
    bytes.extend_from_slice(&(channels * width).to_le_bytes());
    bytes.extend_from_slice(&(width * 8).to_le_bytes());
    bytes.extend_from_slice(b"data");
    bytes.extend_from_slice(&data_len.to_le_bytes());
    for &sample in samples {
        if float {
            bytes.extend_from_slice(&sample.to_le_bytes());
        } else {
            let value = (sample * 32767.0).round().clamp(-32768.0, 32767.0) as i16;
            bytes.extend_from_slice(&value.to_le_bytes());
        }
    }
    fs::write(path, bytes).unwrap();
}

struct Case {
    name: &'static str,
    rate: u32,
    channels: u16,
    float: bool,
    frames: usize,
    silent_until: usize,
    level: f32,
    impulses: &'static [(usize, usize, f32)],
}

const CASES: &[Case] = &[
    // Court, mono, début silencieux sur plus d'un quart, deux pics ex æquo.
    Case {
        name: "short-mono-silent-start.wav",
        rate: 44_100,
        channels: 1,
        float: false,
        frames: 13_231,
        silent_until: 5_000,
        level: 0.25,
        impulses: &[(6_000, 0, 0.7), (6_500, 0, 0.7), (12_000, 0, -0.9)],
    },
    // Stéréo 48 kHz en f32 : rééchantillonnée, pic sur le seul canal droit.
    Case {
        name: "stereo-48k-f32.wav",
        rate: 48_000,
        channels: 2,
        float: true,
        frames: 72_001,
        silent_until: 0,
        level: 0.3,
        impulses: &[(1_920, 1, 0.8), (30_000, 0, -0.6), (71_000, 1, 0.95)],
    },
    // Trois canaux ramenés en stéréo, longueur non multiple de 4.
    Case {
        name: "three-channels.wav",
        rate: 44_100,
        channels: 3,
        float: false,
        frames: 22_051,
        silent_until: 0,
        level: 0.2,
        impulses: &[(5_512, 2, 0.5), (5_513, 0, 0.6), (16_538, 1, -0.75)],
    },
    // Long (3 min) en stéréo, premier quart silencieux, pics sur les frontières.
    Case {
        name: "long-stereo.wav",
        rate: 44_100,
        channels: 2,
        float: false,
        frames: 7_938_000,
        silent_until: 1_984_500,
        level: 0.4,
        impulses: &[
            (1_984_500, 0, 0.85),
            (3_968_999, 1, -0.9),
            (3_969_000, 0, 0.9),
            (7_937_999, 1, 0.99),
        ],
    },
];

/// Relevé avec `7a2ee084` : (débit natif, canaux, trames natives, longueur,
/// décodeur, repères, SHA-256, taille, SHA-256 des bords).
type Expected = (
    u32,
    u16,
    u64,
    u64,
    &'static str,
    [Option<u64>; 4],
    &'static str,
    u64,
    &'static str,
);

const EXPECTED: [Expected; 4] = [
    (
        44_100,
        1,
        13_231,
        13_231,
        "pcm_s16le",
        [None, Some(6_000), Some(6_956), Some(12_000)],
        "498b53fdf4a6f583f664066bece85e3c7b85327556eb642240dd34946ac46f6a",
        26_506,
        "c8dda78958e4855c8acab6f6a366415981cd343a9ccdde132604b681af0021c8",
    ),
    (
        48_000,
        2,
        72_001,
        66_151,
        "pcm_f32le",
        [Some(1_764), Some(27_562), Some(44_127), Some(65_231)],
        "9fbc04402d391ba4ce65f1c149571f3cf7ef988117cd10b7d72bab95657aa583",
        576_052,
        "06333cd5f3ad32ecb0f8a1df68255f19f65eb95741ebd0631c70a6e3d6dff048",
    ),
    (
        44_100,
        3,
        22_051,
        22_051,
        "pcm_s16le",
        [Some(508), Some(5_513), Some(16_538), Some(18_920)],
        "a8682914530914bb496c4e6c904809115a3436b96a1cb7b7d5d5c507187eadb8",
        132_350,
        "f4c8c12497c220b465bf0ef78057ff730af05963fc6be39c05a4fcd6fdce97a6",
    ),
    (
        44_100,
        2,
        7_938_000,
        7_938_000,
        "pcm_s16le",
        [None, Some(3_968_999), Some(3_969_000), Some(7_937_999)],
        "17a2c909e0e625815b1f4fb05cf3d4e80ea79b1e6661c6f29119ff6631023ec8",
        31_752_044,
        "37db9a62835060db96b3cc398d353e53d9fb15bb21a3a02f2526a675666ae898",
    ),
];

#[test]
fn inspection_keeps_the_measurements_of_the_original_loop() {
    let ffmpeg = ffmpeg();
    let scratch = Scratch::new();
    let cancelled = AtomicBool::new(false);
    for (case, expected) in CASES.iter().zip(EXPECTED) {
        let path = scratch.file(case.name);
        let samples = signal(
            case.frames,
            usize::from(case.channels),
            case.silent_until,
            case.level,
            case.impulses,
        );
        write_wav(&path, case.rate, case.channels, case.float, &samples);
        let source = Source::inspect("s".into(), &path, 0, &ffmpeg, &cancelled).unwrap();
        assert_eq!(
            (
                source.native_rate,
                source.channels,
                source.native_length,
                source.length,
                source.decode.decoder.as_str(),
                source.decode.position_markers,
                source.identity.sha256.as_str(),
                source.identity.quick_key.size,
                source.identity.quick_key.edges_sha256.as_str(),
            ),
            expected,
            "{}",
            case.name
        );
        assert_eq!(source.decode.profile, "v1");
        // Un autre décodeur remesure avec les repères attendus : même verdict qu'avant.
        let mut changed = source.clone();
        changed.decode.ffmpeg.version = "previous-build".into();
        assert_eq!(
            changed.check(&path, &ffmpeg, &cancelled).unwrap(),
            SourceStatus::CompatibleDecoder,
            "{}",
            case.name
        );
        if let Some(marker) = changed.decode.position_markers.iter_mut().flatten().last() {
            *marker -= 1;
            assert_eq!(
                changed.check(&path, &ffmpeg, &cancelled).unwrap(),
                SourceStatus::DecodeChanged,
                "{}",
                case.name
            );
        }
    }
}

/// Chronométrage (profil de la commande lancée) : `cargo test --lib
/// inspection_timing -- --ignored --nocapture`. Mêmes sons que le banc du
/// diagnostic : MP3 stéréo 48 kHz, 192 kbit/s, 15 s et 8 min.
#[test]
#[ignore = "banc de mesure, pas un contrôle"]
fn inspection_timing() {
    use std::time::Instant;
    let ffmpeg = ffmpeg();
    let scratch = Scratch::new();
    let cancelled = AtomicBool::new(false);
    for seconds in [15, 480] {
        let path = scratch.file(&format!("bench-{seconds}.mp3"));
        super::ffmpeg_tests::generate(
            &ffmpeg,
            &format!("sine=f=440:r=48000:d={seconds},pan=stereo|c0=c0|c1=c0"),
            &["-c:a", "libmp3lame", "-b:a", "192k"],
            &path,
        );
        for pass in 1..=2 {
            let started = Instant::now();
            Source::inspect("s".into(), &path, 0, &ffmpeg, &cancelled).unwrap();
            println!(
                "TIMING {seconds} s pass {pass}: {} ms",
                started.elapsed().as_millis()
            );
        }
    }
}
