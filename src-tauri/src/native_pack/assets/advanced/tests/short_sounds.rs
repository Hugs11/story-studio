//! Sons plus courts qu'un bloc EBU (400 ms) : mesurés sur leur propre durée.
//!
//! ebur128 n'intègre que des blocs complets : mesuré sur moins de 400 ms, un son
//! sort à −70 LUFS quel que soit son niveau, et recevait +56 dB puis 49 à 52 dB
//! de limitation. Les attentes sont écrites à la main (sinus 997 Hz mono 0 dBFS
//! = −3,01 LUFS, donc amplitude 0,5 = −9,03 LUFS et amplitude 0,005 = −49,04 LUFS ;
//! cible −14), les témoins fabriqués ici, le niveau de sortie lu sur le fichier
//! décodé. L'ancien comportement est rejoué par une commande ffmpeg écrite en dur.

use std::fs;
use std::process::Command;

use super::loudness_parity::both_editors;
use super::pack_audio::{decoded_samples, ffmpeg_output};
use super::*;
use crate::domain::project::SilenceMode;
use crate::native_pack::assets::audio::loudness_measure_filters;
use crate::support::audio_norm::{
    build_loudness_filters, measure_edge_silence, measure_loudness_for_generation,
    plan_loudness_fix, refine_short_signal, EdgeMeasure, LoudnessAction, LoudnessMeasure,
    DEVICE_DOWNMIX_FILTER, EDGE_SILENCE_SEC,
};
use crate::support::ffmpeg::apply_no_window;

/// Niveau de crête d'un fichier décodé, en dBFS.
fn decoded_peak_db(ffmpeg: &Path, bytes: &[u8], scratch: &Scratch, name: &str) -> f64 {
    let path = scratch.root.join(name);
    fs::write(&path, bytes).unwrap();
    let samples = decoded_samples(ffmpeg, &path, None);
    20.0 * f64::from(
        samples
            .iter()
            .fold(0.0_f32, |p, s| p.max(s.abs()))
            .max(1e-9),
    )
    .log10()
}

/// Gain du filtre `volume=…dB` d'une chaîne, s'il y en a un.
fn volume_gain(filters: &str) -> Option<f64> {
    let tail = filters.split("volume=").nth(1)?;
    tail.split("dB").next()?.parse().ok()
}

/// L'ancienne mesure, écrite en dur : une seule passe ebur128, aucun bourrage.
/// Rend (intégré, crête vraie) lus dans le résumé final.
fn old_first_pass(ffmpeg: &Path, source: &Path, pre_filters: &[String]) -> (f64, f64) {
    let mut filters = pre_filters.to_vec();
    filters.push("ebur128=peak=true".to_string());
    let mut command = Command::new(ffmpeg);
    apply_no_window(&mut command);
    let output = command
        .args(["-hide_banner", "-nostats", "-i"])
        .arg(source)
        .args([
            "-map",
            "0:a:0",
            "-af",
            &filters.join(","),
            "-f",
            "null",
            "-",
        ])
        .output()
        .unwrap();
    let stderr = String::from_utf8_lossy(&output.stderr).into_owned();
    let summary = stderr.rsplit("Summary:").next().unwrap();
    let value = |prefix: &str| -> f64 {
        summary
            .lines()
            .map(str::trim)
            .find(|line| line.starts_with(prefix))
            .and_then(|line| line.split(':').nth(1))
            .and_then(|rest| rest.split_whitespace().next())
            .and_then(|number| number.parse().ok())
            .unwrap_or_else(|| panic!("{prefix} absent : {summary}"))
    };
    (value("I:"), value("Peak:"))
}

fn write_wav(scratch: &Scratch, name: &str, samples: &[i16]) -> PathBuf {
    scratch.write_source("src", name, &wav_bytes(samples))
}

/// Les filtres de mesure que la génération par menus composerait pour ce son
/// avec les silences éteints.
fn menus_measure_filters(ffmpeg: &Path, source: &Path) -> Vec<String> {
    let edges = match measure_edge_silence(ffmpeg, source).unwrap() {
        EdgeMeasure::Measured { leading, trailing } => Some((leading, trailing)),
        _ => None,
    };
    loudness_measure_filters(
        edges,
        EDGE_SILENCE_SEC,
        EDGE_SILENCE_SEC,
        crate::support::audio_norm::analysis::DownmixLaw::Ordinary,
    )
}

/// Nombre d'échantillons que la seconde passe compte (avant bourrage) : la
/// commande réelle de `refine_short_signal` est exécutée, sa sortie lue.
fn short_pass_samples(ffmpeg: &Path, source: &Path, filters: &[String]) -> u64 {
    let first = LoudnessMeasure {
        integrated_lufs: -70.0,
        true_peak_db: -20.0,
        loudness_range_lu: 0.0,
    };
    let mut samples = None;
    refine_short_signal(first, source, filters, |args| {
        let mut command = Command::new(ffmpeg);
        apply_no_window(&mut command);
        let output = command.args(args).output().unwrap();
        let stderr = String::from_utf8_lossy(&output.stderr).into_owned();
        samples = stderr
            .lines()
            .filter_map(|line| line.split("Number of samples:").nth(1))
            .next_back()
            .and_then(|n| n.trim().parse::<u64>().ok());
        Ok::<_, String>(Some(stderr))
    })
    .unwrap();
    samples.expect("Number of samples absent")
}

const ALL_MODES: [SilenceMode; 3] = [SilenceMode::Add, SilenceMode::Normalize, SilenceMode::Off];

/// Sinus fort de 0,3 s (−9,03 LUFS, crête −6,02 dBFS) : gain −4,97 sans limiteur,
/// aucun avis, crête de sortie −11,0 ; les deux éditeurs livrent les mêmes octets.
#[test]
fn strong_short_tone_is_measured_on_its_own_duration() {
    let Some(ffmpeg) = ffmpeg_or_skip("short_sounds_strong") else {
        return;
    };
    let scratch = Scratch::new("sons-courts-fort");
    let source = write_wav(&scratch, "fort.wav", &tone(997.0, 0.3, 0.5));

    // L'ancien défaut, par la commande d'origine recopiée : −70 LUFS, puis le
    // plan en tire +56 dB et 50 dB de limitation.
    let (old_lufs, old_peak) = old_first_pass(&ffmpeg, &source, &[DEVICE_DOWNMIX_FILTER.into()]);
    assert_eq!(
        old_lufs, -70.0,
        "fixture : l'ancienne mesure plafonne à −70"
    );
    let LoudnessAction::GainLimit {
        gain_db,
        expected_limiting_db,
    } = plan_loudness_fix(old_lufs, old_peak)
    else {
        panic!("l'ancien plan limitait fortement");
    };
    assert!(gain_db >= 50.0 && expected_limiting_db >= 49.0);

    for mode in ALL_MODES {
        let outputs = both_editors(&ffmpeg, &source, mode, true);
        let gain = volume_gain(&outputs.graph_filters).unwrap_or_else(|| {
            panic!("{mode:?} : un gain est attendu : {}", outputs.graph_filters)
        });
        assert!(
            (gain - (-4.97)).abs() <= 0.3,
            "{mode:?} : gain {gain} dB, attendu −4,97"
        );
        assert!(
            !outputs.graph_filters.contains("alimiter"),
            "{mode:?} : un gain à la baisse n'a pas besoin de limiteur : {}",
            outputs.graph_filters
        );
        assert!(outputs.graph_notice.is_none(), "{mode:?}");
        assert!(outputs.menus_warnings.is_empty(), "{mode:?}");
        assert!(
            outputs.menus == outputs.graph,
            "{mode:?} : octets différents"
        );
        let peak = decoded_peak_db(
            &ffmpeg,
            &outputs.menus,
            &scratch,
            &format!("fort-{mode:?}.mp3"),
        );
        assert!(
            (peak - (-11.0)).abs() <= 0.5,
            "{mode:?} : crête de sortie {peak} dBFS, attendu −11,0"
        );
    }
}

/// Sinus faible de 0,3 s (−49,04 LUFS, crête −46,02) : +35,04 dB, crête de sortie
/// −11 (aucun limiteur), avis « presque muet » justifié.
#[test]
fn weak_short_tone_is_boosted_to_the_target_with_the_near_mute_notice() {
    let Some(ffmpeg) = ffmpeg_or_skip("short_sounds_weak") else {
        return;
    };
    let scratch = Scratch::new("sons-courts-faible");
    let source = write_wav(&scratch, "faible.wav", &tone(997.0, 0.3, 0.005));
    for mode in ALL_MODES {
        let outputs = both_editors(&ffmpeg, &source, mode, true);
        let gain = volume_gain(&outputs.graph_filters).expect("un gain est attendu");
        assert!((gain - 35.04).abs() <= 0.3, "{mode:?} : gain {gain} dB");
        assert!(
            !outputs.graph_filters.contains("alimiter"),
            "{mode:?} : {}",
            outputs.graph_filters
        );
        let (code, initial) = outputs.graph_notice.clone().expect("avis attendu");
        assert_eq!(code, "AUDIO_NEAR_MUTE_BOOST", "{mode:?}");
        assert!((initial - (-49.0)).abs() <= 0.3, "{mode:?} : {initial}");
        assert_eq!(
            outputs.menus_warnings,
            vec!["AUDIO_NEAR_MUTE_BOOST".to_string()],
            "{mode:?}"
        );
        assert!(
            outputs.menus == outputs.graph,
            "{mode:?} : octets différents"
        );
    }
}

/// Le même bruitage de 0,3 s entouré de 0,8 s de silence : le rognage fait le son
/// court, le résultat est celui du témoin nu dans les trois modes.
#[test]
fn short_sound_between_silences_gets_the_same_gain() {
    let Some(ffmpeg) = ffmpeg_or_skip("short_sounds_surrounded") else {
        return;
    };
    let scratch = Scratch::new("sons-courts-entoure");
    let mut samples = silence(0.8);
    samples.extend(tone(997.0, 0.3, 0.5));
    samples.extend(silence(0.8));
    let source = write_wav(&scratch, "entoure.wav", &samples);
    // Durée réellement mesurée : celle que la génération rogne (bords détectés par
    // fenêtres de 1 024 échantillons puis gardes de 20 ms, environ 361 ms pour
    // 300 ms de son). Le gain attendu en découle : −4,97 + 10·log10(N / 13 230).
    let filters = menus_measure_filters(&ffmpeg, &source);
    let n = short_pass_samples(&ffmpeg, &source, &filters);
    assert!(n > 13_230 && n < 17_640, "N = {n}");
    let expected = -4.97 + 10.0 * (n as f64 / 13_230.0).log10();
    for mode in ALL_MODES {
        let outputs = both_editors(&ffmpeg, &source, mode, true);
        let gain = volume_gain(&outputs.graph_filters)
            .unwrap_or_else(|| panic!("{mode:?} : {}", outputs.graph_filters));
        assert!(
            (gain - expected).abs() <= 0.3,
            "{mode:?} : gain {gain} dB, attendu {expected} (N = {n})"
        );
        assert!(!outputs.graph_filters.contains("alimiter"), "{mode:?}");
        assert!(outputs.graph_notice.is_none() && outputs.menus_warnings.is_empty());
        assert!(
            outputs.menus == outputs.graph,
            "{mode:?} : octets différents"
        );
    }
}

/// Un son d'au moins un bloc garde ses octets : l'oracle rejoue l'ancienne chaîne
/// (mesure à une passe, plan inchangé, encodage recopié) et aucune seconde passe
/// n'est lancée.
#[test]
fn sounds_of_at_least_one_block_keep_their_bytes() {
    let Some(ffmpeg) = ffmpeg_or_skip("short_sounds_unchanged") else {
        return;
    };
    let scratch = Scratch::new("sons-courts-inchanges");
    let mut title = silence(0.5);
    title.extend(tone(440.0, 1.2, 0.39));
    title.extend(silence(0.5));
    let cases = [
        (
            "bloc",
            write_wav(&scratch, "bloc.wav", &tone(997.0, 0.5, 0.5)),
        ),
        ("titre", write_wav(&scratch, "titre.wav", &title)),
    ];
    for (name, source) in cases {
        let filters = menus_measure_filters(&ffmpeg, &source);
        let (lufs, peak) = old_first_pass(&ffmpeg, &source, &filters);
        assert!(lufs > -70.0, "{name} : fixture mesurable, obtenu {lufs}");
        let mut second_passes = 0;
        let measure = LoudnessMeasure {
            integrated_lufs: lufs,
            true_peak_db: peak,
            loudness_range_lu: 0.0,
        };
        let kept = refine_short_signal(measure, &source, &filters, |_| {
            second_passes += 1;
            Ok::<_, String>(None)
        })
        .unwrap();
        assert_eq!((kept, second_passes), (measure, 0), "{name}");

        let action = plan_loudness_fix(lufs, peak);
        let mut chain = vec!["aformat=channel_layouts=mono".to_string()];
        chain.extend(build_loudness_filters(&action));
        let reference = scratch.root.join(format!("{name}-ancien.mp3"));
        // Encodage du graphe d'avant la correction, écrit en dur.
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
                &chain.join(","),
                "-f",
                "mp3",
                reference.to_str().unwrap(),
            ],
        );
        let expected = fs::read(&reference).unwrap();
        let outputs = both_editors(&ffmpeg, &source, SilenceMode::Off, true);
        assert!(
            outputs.menus == expected,
            "{name} : menus ≠ ancien encodage"
        );
        assert!(
            outputs.graph == expected,
            "{name} : graphe ≠ ancien encodage"
        );
    }
}

/// Raccord : à 0,39 s et 0,41 s, même niveau (−9,03 LUFS), même gain à ±0,3 dB.
#[test]
fn the_gain_has_no_step_at_the_block_boundary() {
    let Some(ffmpeg) = ffmpeg_or_skip("short_sounds_junction") else {
        return;
    };
    let scratch = Scratch::new("sons-courts-raccord");
    let mut gains = Vec::new();
    for (name, seconds) in [("039", 0.39), ("041", 0.41)] {
        let source = write_wav(&scratch, &format!("{name}.wav"), &tone(997.0, seconds, 0.5));
        let measure =
            measure_loudness_for_generation(&ffmpeg, &source, &[DEVICE_DOWNMIX_FILTER.into()])
                .unwrap();
        assert!(
            (measure.integrated_lufs - (-9.03)).abs() <= 0.3,
            "{name} : {}",
            measure.integrated_lufs
        );
        gains.push(
            match plan_loudness_fix(measure.integrated_lufs, measure.true_peak_db) {
                LoudnessAction::Gain { gain_db } | LoudnessAction::GainLimit { gain_db, .. } => {
                    gain_db
                }
                other => panic!("{name} : {other:?}"),
            },
        );
    }
    assert!((gains[0] - gains[1]).abs() <= 0.3, "{gains:?}");
}

/// Source à 48 kHz : même gain que le témoin à 44,1 kHz.
#[test]
fn a_48k_source_gets_the_same_gain() {
    let Some(ffmpeg) = ffmpeg_or_skip("short_sounds_48k") else {
        return;
    };
    let scratch = Scratch::new("sons-courts-48k");
    let source = scratch.root.join("fort48.wav");
    ffmpeg_output(
        &ffmpeg,
        &[
            "-f",
            "lavfi",
            "-i",
            "aevalsrc=0.5*sin(2*PI*997*t):s=48000:d=0.3:c=mono",
            "-c:a",
            "pcm_s16le",
            source.to_str().unwrap(),
        ],
    );
    let reference = write_wav(&scratch, "fort44.wav", &tone(997.0, 0.3, 0.5));
    let gain_of = |path: &Path| {
        let measure =
            measure_loudness_for_generation(&ffmpeg, path, &[DEVICE_DOWNMIX_FILTER.into()])
                .unwrap();
        match plan_loudness_fix(measure.integrated_lufs, measure.true_peak_db) {
            LoudnessAction::Gain { gain_db } => gain_db,
            other => panic!("{other:?}"),
        }
    };
    let (gain48, gain44) = (gain_of(&source), gain_of(&reference));
    assert!((gain48 - (-4.97)).abs() <= 0.3, "{gain48}");
    assert!((gain48 - gain44).abs() <= 0.3, "{gain48} / {gain44}");
}

/// Rien n'est étendu à tout −70 : un son long à −80 dBFS garde sa mesure d'avant
/// (plancher, crête finie), le silence numérique reste silencieux.
#[test]
fn long_sounds_at_the_floor_and_silence_are_untouched() {
    let Some(ffmpeg) = ffmpeg_or_skip("short_sounds_floor") else {
        return;
    };
    let scratch = Scratch::new("sons-courts-plancher");
    let filters = [DEVICE_DOWNMIX_FILTER.to_string()];
    let weak = write_wav(&scratch, "moins80.wav", &tone(997.0, 2.0, 0.0001));
    let (old_lufs, old_peak) = old_first_pass(&ffmpeg, &weak, &filters);
    assert_eq!(old_lufs, -70.0, "fixture : sous le plancher");
    let measure = measure_loudness_for_generation(&ffmpeg, &weak, &filters).unwrap();
    assert_eq!(measure.integrated_lufs, old_lufs);
    assert_eq!(measure.true_peak_db, old_peak);
    assert!(measure.true_peak_db.is_finite());

    // La seconde passe est bornée à un bloc : un long son y compte exactement
    // 17 640 échantillons (jamais le fichier entier), un son court son vrai nombre.
    assert_eq!(short_pass_samples(&ffmpeg, &weak, &filters), 17_640);
    let short = write_wav(&scratch, "court.wav", &tone(997.0, 0.3, 0.5));
    assert_eq!(short_pass_samples(&ffmpeg, &short, &filters), 13_230);

    let digital = write_wav(&scratch, "silence.wav", &silence(1.0));
    assert!(measure_loudness_for_generation(&ffmpeg, &digital, &filters)
        .unwrap()
        .is_silent());
}
