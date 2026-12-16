//! Profil appareil unique : le son qui arrive sur la Lunii est le même quelle que
//! soit la destination (pack Libre, pack Avancé, envoi d'un catalogue) et quel
//! que soit le format de la source.
//!
//! Oracles indépendants du code testé : sources synthétiques dont le niveau se
//! calcule à la main (sinusoïde d'amplitude 0,2 = -16,99 dBFS efficace), vrai
//! ffmpeg, asset final relu dans l'archive ou dans le dossier de l'appareil puis
//! décodé. Le 44,1 kHz est posé au plus tard à l'encodage.

use std::path::{Path, PathBuf};

use super::pack_audio::{
    advanced, archive_sound, decoded_samples, ffmpeg_output, libre, lunii, project,
};
use super::*;

const TONE: f64 = 0.2;
const TONE_DB: f64 = -16.9897;

struct Row {
    name: &'static str,
    graph: &'static str,
    codec: &'static str,
    channels: &'static str,
    /// Niveau efficace attendu de l'asset décodé, en dBFS (`None` : silence).
    expected_db: Option<f64>,
}

fn source(ffmpeg: &Path, dir: &Path, row: &Row) -> PathBuf {
    let path = dir.join(format!(
        "{}.{}",
        row.name,
        if row.codec == "libmp3lame" {
            "mp3"
        } else {
            "wav"
        }
    ));
    let input = format!("{}:s=44100:d=4:c={}", row.graph, row.channels);
    let mut args = vec!["-f", "lavfi", "-i", &input, "-c:a", row.codec];
    if row.codec == "libmp3lame" {
        args.extend(["-q:a", "0"]);
    }
    args.push(path.to_str().unwrap());
    ffmpeg_output(ffmpeg, &args);
    path
}

fn rms_db(samples: &[f32]) -> Option<f64> {
    let middle = &samples[samples.len() / 4..samples.len() * 3 / 4];
    let mean = middle.iter().map(|s| f64::from(*s).powi(2)).sum::<f64>() / middle.len() as f64;
    (mean > 1e-9).then(|| 10.0 * mean.log10())
}

fn peak_db(samples: &[f32]) -> f64 {
    20.0 * samples
        .iter()
        .fold(0.0_f32, |p, s| p.max(s.abs()))
        .max(1e-9)
        .log10() as f64
}

/// Les trois destinations qui écrivent un MP3 de pack, plus le vérificateur
/// (testé dans son module). Rend (destination, échantillons décodés).
fn through_every_route(
    ffmpeg: &Path,
    scratch: &Scratch,
    image: &Path,
    source: &Path,
    off: bool,
) -> Vec<(&'static str, Vec<f32>)> {
    let dir = &scratch.root;
    let case =
        source.file_stem().unwrap().to_str().unwrap().to_owned() + if off { "-off" } else { "-on" };
    let project = project(source, image, off);
    let libre_zip = libre(&project, &dir.join(format!("{case}-libre"))).unwrap();
    let advanced_zip = advanced(&project, &dir.join(format!("{case}-advanced"))).unwrap();
    let catalogue = lunii(
        &libre_zip,
        Some(source),
        &dir.join(format!("{case}-catalogue")),
    )
    .unwrap();
    let decode = |name: &str, bytes: &[u8]| {
        let path = dir.join(format!("{case}-{name}.mp3"));
        fs::write(&path, bytes).unwrap();
        decoded_samples(ffmpeg, &path, None)
    };
    vec![
        ("libre", decode("libre", &archive_sound(&libre_zip).1)),
        ("avancé", decode("avance", &archive_sound(&advanced_zip).1)),
        ("catalogue", decode("catalogue", &catalogue)),
    ]
}

fn rows() -> Vec<Row> {
    let sin = |f: u32| format!("{TONE}*sin(2*PI*{f}*t)");
    // `Box::leak` : les graphes sont des littéraux de test, construits une fois.
    let leak = |text: String| -> &'static str { Box::leak(text.into_boxed_str()) };
    let same = leak(format!("aevalsrc={}|{}", sin(997), sin(997)));
    let two_tones = leak(format!("aevalsrc={}|{}", sin(997), sin(1301)));
    let opposed = leak(format!("aevalsrc={}|-{}", sin(997), sin(997)));
    let centre = leak(format!("aevalsrc=0|0|{}|0|0|0", sin(997)));
    let one = leak(format!("aevalsrc={}", sin(997)));
    let mut rows = Vec::new();
    for (suffix, codec) in [("s16", "pcm_s16le"), ("f32", "pcm_f32le")] {
        let tag = |name: &'static str| -> &'static str { leak(format!("{name}_{suffix}")) };
        rows.push(Row {
            name: tag("mono"),
            graph: one,
            codec,
            channels: "mono",
            expected_db: Some(TONE_DB),
        });
        rows.push(Row {
            name: tag("correlee"),
            graph: same,
            codec,
            channels: "stereo",
            expected_db: Some(TONE_DB),
        });
        rows.push(Row {
            name: tag("decorrelee"),
            graph: two_tones,
            codec,
            channels: "stereo",
            expected_db: Some(TONE_DB - 3.0103),
        });
        rows.push(Row {
            name: tag("opposition"),
            graph: opposed,
            codec,
            channels: "stereo",
            // Fold : (G−D)/2 = G, au niveau de la source, pour ce Fold exact.
            expected_db: Some(TONE_DB),
        });
        rows.push(Row {
            name: tag("centre51"),
            graph: centre,
            codec,
            channels: "5.1",
            expected_db: Some(TONE_DB - 10.6531),
        });
    }
    rows.push(Row {
        name: "correlee_mp3",
        graph: same,
        codec: "libmp3lame",
        channels: "stereo",
        expected_db: Some(TONE_DB),
    });
    rows
}

/// Matrice de caractérisation, harmonisation et silences éteints : seule la loi
/// de rabattement agit. Chaque ligne est imprimée avant toute assertion, pour
/// pouvoir être rejouée sur l'état d'avant.
#[test]
fn device_profile_downmix_law_is_the_same_on_every_route() {
    let Some(ffmpeg) = ffmpeg_or_skip("device_profile_downmix_law") else {
        return;
    };
    let scratch = Scratch::new("device-profile");
    let image = scratch.write_source("image", "cover.png", &png_bytes(320, 240, 9));
    let mut failures = Vec::new();
    for row in rows() {
        let source = source(&ffmpeg, &scratch.root, &row);
        let routes = through_every_route(&ffmpeg, &scratch, &image, &source, true);
        for (route, samples) in routes {
            let level = rms_db(&samples);
            eprintln!(
                "MATRICE {:<16} {:<9} rms={:?} crête={:.2}",
                row.name,
                route,
                level.map(|l| (l * 100.0).round() / 100.0),
                peak_db(&samples)
            );
            match (level, row.expected_db) {
                (None, None) => {}
                (Some(level), Some(expected)) if (level - expected).abs() <= 0.3 => {}
                other => failures.push(format!("{} / {route} : {other:?}", row.name)),
            }
        }
    }
    assert!(failures.is_empty(), "{failures:#?}");
}

/// Témoin « -3 LU stéréo » : une stéréo s16 dont le rabattement (L+R)/2 est à
/// -17 LUFS doit être remontée à la cible (-14), comme une source flottante. Avant,
/// la mesure se faisait en (L+R)/racine(2) (-14, dans la bande morte, aucun gain)
/// alors que l'encodeur rabattait en (L+R)/2 : le pack sortait à -17.
/// Les silences de bord restent posés (mode « normaliser »).
#[test]
fn device_profile_stereo_integer_reaches_the_target_like_float() {
    let Some(ffmpeg) = ffmpeg_or_skip("device_profile_stereo_target") else {
        return;
    };
    let scratch = Scratch::new("device-profile-target");
    let image = scratch.write_source("image", "cover.png", &png_bytes(320, 240, 9));
    let sin = format!("{TONE}*sin(2*PI*997*t)");
    let graph: &'static str = Box::leak(format!("aevalsrc={sin}|{sin}").into_boxed_str());
    let mut failures = Vec::new();
    for (name, codec) in [("cible_s16", "pcm_s16le"), ("cible_f32", "pcm_f32le")] {
        let row = Row {
            name,
            graph,
            codec,
            channels: "stereo",
            expected_db: None,
        };
        let source = source(&ffmpeg, &scratch.root, &row);
        for (route, samples) in through_every_route(&ffmpeg, &scratch, &image, &source, false) {
            let level = rms_db(&samples);
            // Sinusoïde : LUFS = RMS dBFS - 0,0 ; cible -14 à ±0,5.
            let edge_rms = rms_db(&samples[..8000].repeat(4)).unwrap_or(-120.0);
            eprintln!("TEMOIN {name} {route} rms={level:?} bord={edge_rms:.1}");
            // L envoi d un catalogue n harmonise ni ne pose de silences : il ne fait que le
            // rabattement, au niveau de la source (-17) ; seuls les packs visent -14.
            let (target, edge_ok) = if route == "catalogue" {
                (TONE_DB, true)
            } else {
                (-14.0, edge_rms <= -60.0)
            };
            if !level.is_some_and(|l| (l - target).abs() <= 0.5) || !edge_ok {
                failures.push(format!("{name} / {route} : {level:?}, bord {edge_rms:.1}"));
            }
        }
    }
    assert!(failures.is_empty(), "{failures:#?}");
}

/// Mono inchangé au bit près : un son mono harmonisé (gain seul, silences éteints) sort avec
/// exactement les octets du graphe d'avant le profil appareil (`aformat=channel_layouts=mono`
/// à la place du rabattement), fixé par la commande ffmpeg d'origine rejouée ici. Le gain est
/// mesuré sur le même son, par la même mesure.
#[test]
fn device_profile_mono_is_bit_identical_to_the_graph_before_the_profile() {
    use crate::support::audio_norm::{
        build_loudness_filters, measure_loudness_for_generation, plan_loudness_fix, LoudnessAction,
    };

    let Some(ffmpeg) = ffmpeg_or_skip("device_profile_mono_bit_identical") else {
        return;
    };
    let scratch = Scratch::new("device-profile-mono");
    let image = scratch.write_source("image", "cover.png", &png_bytes(320, 240, 9));
    let mut failures = Vec::new();
    // 0,17 de crête à 440 Hz : environ -19,1 LUFS, soit un gain proche de +5,1 dB.
    for (name, codec, rate, amplitude) in [
        ("mono48_f32", "pcm_f32le", 48_000, 0.17),
        ("mono48_f32_fort", "pcm_f32le", 48_000, 0.08),
        ("mono48_s16", "pcm_s16le", 48_000, 0.17),
        ("mono44_f32", "pcm_f32le", 44_100, 0.17),
        ("mono32_f32", "pcm_f32le", 32_000, 0.17),
    ] {
        let source = scratch.root.join(format!("{name}.wav"));
        let input = format!("aevalsrc={amplitude}*sin(2*PI*440*t):s={rate}:d=4:c=mono");
        ffmpeg_output(
            &ffmpeg,
            &[
                "-f",
                "lavfi",
                "-i",
                &input,
                "-c:a",
                codec,
                source.to_str().unwrap(),
            ],
        );
        let old_downmix = "aformat=channel_layouts=mono".to_string();
        let measure =
            measure_loudness_for_generation(&ffmpeg, &source, std::slice::from_ref(&old_downmix))
                .unwrap();
        let action = plan_loudness_fix(measure.integrated_lufs, measure.true_peak_db);
        assert!(
            matches!(
                action,
                LoudnessAction::Gain { .. } | LoudnessAction::GainLimit { .. }
            ),
            "{name} : le témoin doit recevoir un gain ({action:?})"
        );
        let mut filters = vec![old_downmix];
        filters.extend(build_loudness_filters(&action));
        let reference = scratch.root.join(format!("{name}-ancien.mp3"));
        // Arguments du graphe parent (`git show 07b04e85^`), écrits en dur : ni `mp3_encode_args`
        // ni l'option de rabattement d'aujourd'hui.
        let filter_chain = filters.join(",");
        ffmpeg_output(
            &ffmpeg,
            &[
                "-y",
                "-i",
                source.to_str().unwrap(),
                "-ac",
                "1",
                "-ar",
                "44100",
                "-c:a",
                "libmp3lame",
                "-q:a",
                "5",
                "-map_metadata",
                "-1",
                "-id3v2_version",
                "0",
                "-map",
                "0:a:0",
                "-af",
                &filter_chain,
                "-f",
                "mp3",
                reference.to_str().unwrap(),
            ],
        );
        let expected = fs::read(&reference).unwrap();

        let mut project = project(&source, &image, false);
        project.global_options.silence_mode = Some(crate::domain::project::SilenceMode::Off);
        let libre_zip = libre(&project, &scratch.root.join(format!("{name}-libre"))).unwrap();
        let advanced_zip =
            advanced(&project, &scratch.root.join(format!("{name}-advanced"))).unwrap();
        for (route, zip) in [("libre", libre_zip), ("avancé", advanced_zip)] {
            let actual = archive_sound(&zip).1;
            eprintln!(
                "MONO {name} {route} gain={action:?} octets={} attendu={}",
                actual.len(),
                expected.len()
            );
            if actual != expected {
                failures.push(format!("{name} / {route}"));
            }
        }
    }
    assert!(failures.is_empty(), "{failures:#?}");
}

/// Les deux écritures de la loi de rabattement donnent les mêmes octets : le rabattement
/// explicite des mesures (`aresample=ochl=mono:rematrix_maxval=1.0`, commande de 5b écrite en dur)
/// et celui de l'encodage (`aformat` + `-rematrix_maxval 1.0`, via `mp3_encode_args` et
/// `audio_filter_chain_for`). Verrou si FFmpeg change de version.
#[test]
fn device_profile_both_downmix_expressions_encode_the_same_bytes() {
    use crate::native_pack::assets::audio::{audio_filter_chain_for, mp3_encode_args};
    use crate::support::audio_norm::LoudnessAction;

    let Some(ffmpeg) = ffmpeg_or_skip("device_profile_both_expressions") else {
        return;
    };
    let scratch = Scratch::new("device-profile-expressions");
    let sin = |f: u32| format!("0.17*sin(2*PI*{f}*t)");
    let stereo = format!("aevalsrc={}|{}", sin(440), sin(660));
    let surround = format!(
        "aevalsrc={}|{}|{}|{}|{}|{}",
        sin(300),
        sin(400),
        sin(500),
        sin(60),
        sin(700),
        sin(800)
    );
    let cases: Vec<(&str, &String, &str, &str, u32)> = vec![
        ("st_f32_48", &stereo, "stereo", "pcm_f32le", 48_000),
        ("st_s16_48", &stereo, "stereo", "pcm_s16le", 48_000),
        ("st_f32_44", &stereo, "stereo", "pcm_f32le", 44_100),
        ("st_s16_44", &stereo, "stereo", "pcm_s16le", 44_100),
        ("c51_f32_48", &surround, "5.1", "pcm_f32le", 48_000),
        ("c51_s16_48", &surround, "5.1", "pcm_s16le", 48_000),
    ];
    let mut failures = Vec::new();
    for (name, graph, channels, codec, rate) in cases {
        let source = scratch.root.join(format!("{name}.wav"));
        let input = format!("{graph}:s={rate}:d=3:c={channels}");
        ffmpeg_output(
            &ffmpeg,
            &[
                "-f",
                "lavfi",
                "-i",
                &input,
                "-c:a",
                codec,
                source.to_str().unwrap(),
            ],
        );
        for (label, action) in [
            ("sans-gain", LoudnessAction::None),
            ("gain", LoudnessAction::Gain { gain_db: 3.0 }),
        ] {
            let chain = audio_filter_chain_for(
                crate::domain::project::SilenceMode::Off,
                0.0,
                0.0,
                &action,
                None,
                crate::support::audio_norm::analysis::DownmixLaw::Ordinary,
            );
            let current = scratch.root.join(format!("{name}-{label}-courant.mp3"));
            let args = mp3_encode_args(&source, &current, &chain);
            let args: Vec<&str> = args.iter().map(String::as_str).collect();
            ffmpeg_output(&ffmpeg, &args);

            // Commande de 5b, en dur : rabattement explicite, sans option de sortie.
            let explicit = if matches!(action, LoudnessAction::None) {
                "aresample=ochl=mono:rematrix_maxval=1.0"
            } else {
                "aresample=ochl=mono:rematrix_maxval=1.0,volume=3dB"
            };
            let reference = scratch.root.join(format!("{name}-{label}-5b.mp3"));
            ffmpeg_output(
                &ffmpeg,
                &[
                    "-y",
                    "-i",
                    source.to_str().unwrap(),
                    "-ac",
                    "1",
                    "-ar",
                    "44100",
                    "-c:a",
                    "libmp3lame",
                    "-q:a",
                    "5",
                    "-map_metadata",
                    "-1",
                    "-id3v2_version",
                    "0",
                    "-map",
                    "0:a:0",
                    "-af",
                    explicit,
                    "-f",
                    "mp3",
                    reference.to_str().unwrap(),
                ],
            );
            if fs::read(&current).unwrap() != fs::read(&reference).unwrap() {
                failures.push(format!("{name} / {label}"));
            }
        }
    }
    assert!(failures.is_empty(), "{failures:#?}");
}
