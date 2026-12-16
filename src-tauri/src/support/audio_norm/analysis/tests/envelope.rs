//! Enveloppe compacte : aller-retour exact contre `parse_rms_envelope`, sur des
//! textes synthétiques puis sur le `stderr` réel des témoins.

use super::*;
use crate::support::audio_norm::parse_rms_envelope;
use crate::support::tool_run::{
    run, LaunchCounter, StderrPolicy, StdoutPolicy, ToolInvocation, ToolLimits, ToolOutcome,
    MEASUREMENT_STDERR_LIMIT,
};

/// Le texte que `ametadata=print` écrit : deux lignes par fenêtre.
fn text(windows: &[(&str, &str)]) -> String {
    let mut out = String::from("Input #0, wav, from 'x.wav':\n");
    for (index, (time, rms)) in windows.iter().enumerate() {
        out.push_str(&format!(
            "[Parsed_ametadata_2 @ 000001d0a1b2c3d4] frame:{index:<4} pts:{:<8} pts_time:{time}\n",
            index * 1024
        ));
        out.push_str(&format!(
            "[Parsed_ametadata_2 @ 000001d0a1b2c3d4] lavfi.astats.Overall.RMS_level={rms}\n"
        ));
    }
    out
}

/// Égalité au bit, paire par paire (`NaN` et `-0.0` compris).
fn assert_same(expected: &[(f64, f64)], got: &[(f64, f64)], label: &str) {
    assert_eq!(expected.len(), got.len(), "{label} : nombre de fenêtres");
    for (index, (a, b)) in expected.iter().zip(got).enumerate() {
        assert_eq!(a.0.to_bits(), b.0.to_bits(), "{label} : temps {index}");
        assert_eq!(a.1.to_bits(), b.1.to_bits(), "{label} : RMS {index}");
    }
}

fn round_trip(label: &str, stderr: &str) -> CompactEnvelope {
    let reference = parse_rms_envelope(stderr);
    let envelope = CompactEnvelope::parse(stderr);
    assert_same(&reference, &envelope.pairs(), label);
    assert_eq!(envelope.len(), reference.len(), "{label}");
    envelope
}

/// `%.6g` : six chiffres significatifs, zéros de fin retirés.
fn g6(value: f64) -> String {
    if value == 0.0 {
        return "0".to_string();
    }
    let integer_digits = value.abs().log10().floor() as i32 + 1;
    let decimals = (6 - integer_digits).max(0) as usize;
    let text = format!("{value:.decimals$}");
    if text.contains('.') {
        text.trim_end_matches('0').trim_end_matches('.').to_string()
    } else {
        text
    }
}

#[test]
fn plain_windows_round_trip_in_the_compact_form() {
    let stderr = text(&[
        ("0", "-43.200000"),
        ("0.023220", "-inf"),
        ("0.046440", "-12.000000"),
        ("0.0696599", "-0.000001"),
    ]);
    let envelope = round_trip("simple", &stderr);
    assert!(
        envelope.is_compact(),
        "7 décimales avant 0,1 s : le temps réel de ffmpeg"
    );
    let compact = round_trip(
        "simple compact",
        &text(&[("0", "-43.2"), ("0.02322", "-inf"), ("0.04644", "-12")]),
    );
    assert!(compact.is_compact());
}

#[test]
fn negative_times_and_exponent_forms_stay_compact() {
    let stderr = text(&[
        ("-0.023220", "-30.5"),
        ("-1e-05", "-31"),
        ("2.5e-05", "-32.125"),
        ("0.00001", "-33"),
        ("0.046440", "-34"),
    ]);
    let envelope = round_trip("négatifs et exponentiels", &stderr);
    assert!(envelope.is_compact());
}

#[test]
fn more_than_nine_decimals_fall_back_for_the_whole_envelope() {
    let stderr = text(&[("0", "-40"), ("0.1234567891", "-41"), ("0.2", "-42")]);
    let envelope = round_trip("dix décimales", &stderr);
    assert!(!envelope.is_compact());
    let rms = text(&[("0", "-40.1234567"), ("0.1", "-41")]);
    assert!(!round_trip("RMS à sept décimales", &rms).is_compact());
}

#[test]
fn nan_and_infinite_rms_follow_the_reader_of_today() {
    let stderr = text(&[
        ("0", "nan"),
        ("0.02322", "-inf"),
        ("0.04644", "-nan"),
        ("0.06966", "abc"),
        ("0.09288", "-20"),
    ]);
    let envelope = round_trip("nan, -inf, illisible", &stderr);
    assert!(envelope
        .pairs()
        .iter()
        .take(4)
        .all(|(_, rms)| *rms == f64::NEG_INFINITY));
    // +inf n'est pas la sentinelle de -inf : repli exact.
    let positive = round_trip("inf", &text(&[("0", "inf"), ("0.02322", "-20")]));
    assert!(!positive.is_compact());
}

#[test]
fn an_unreadable_time_token_drops_the_pair_like_today() {
    let stderr = text(&[("0", "-20"), ("abc", "-21"), ("0.04644", "-22")]);
    let envelope = round_trip("temps illisible", &stderr);
    assert_eq!(envelope.len(), 2);
    let broken = text(&[("0", "-20"), ("nan", "-21"), ("0.04644", "-22")]);
    assert!(!round_trip("temps nan", &broken).is_compact());
}

#[test]
fn negative_zero_and_huge_values_fall_back() {
    assert!(!round_trip("-0", &text(&[("-0", "-20"), ("0.02322", "-21")])).is_compact());
    assert!(!round_trip("énorme", &text(&[("0", "-3e9"), ("0.02322", "-21")])).is_compact());
}

#[test]
fn a_gap_wider_than_an_i32_of_microseconds_falls_back() {
    // 5000 s d'écart : 5e9 µs, au-delà d'un i32.
    let stderr = text(&[("0", "-20"), ("5000", "-21"), ("5000.02322", "-22")]);
    let envelope = round_trip("grand écart", &stderr);
    assert!(!envelope.is_compact());
}

#[test]
fn a_sound_longer_than_seventy_two_minutes_stays_compact_in_eight_bytes_per_window() {
    // 2 h de fenêtres de 1024 échantillons à 44,1 kHz, temps `%.6g` : au-delà de
    // 71 min, un entier absolu en microsecondes ne tient plus dans un i32.
    let window = 1024.0 / 44_100.0;
    let count = (2.0 * 3600.0 / window) as usize;
    let times: Vec<String> = (0..count).map(|index| g6(index as f64 * window)).collect();
    let rms: Vec<String> = (0..count)
        .map(|index| format!("{:.6}", -20.0 - (index % 97) as f64 * 0.123_457))
        .collect();
    let windows: Vec<(&str, &str)> = times
        .iter()
        .zip(&rms)
        .map(|(time, rms)| (time.as_str(), rms.as_str()))
        .collect();
    let stderr = text(&windows);
    let envelope = round_trip("2 h", &stderr);
    assert!(envelope.is_compact(), "2 h doivent tenir en écarts i32");
    assert!(envelope.pairs().last().unwrap().0 > 7000.0);
    assert!(
        envelope.weight() <= count * 8 + 256,
        "8 octets par fenêtre : {} octets pour {count} fenêtres",
        envelope.weight()
    );
}

#[test]
fn an_empty_text_gives_an_empty_envelope() {
    let envelope = round_trip("vide", "");
    assert_eq!(envelope.len(), 0);
    assert!(envelope.pairs().is_empty());
}

/// Le `stderr` réel de la commande d'enveloppe d'aujourd'hui, pour chaque
/// témoin court : la forme compacte relit exactement ce que relit
/// `parse_rms_envelope`.
#[test]
fn real_stderr_of_every_witness_round_trips() {
    let ffmpeg = ffmpeg();
    let mut compared = 0;
    for (id, path) in all_witnesses() {
        let report = run(
            &ToolInvocation {
                program: ffmpeg.clone(),
                args: crate::support::audio_norm::edge_envelope_args(&path),
            },
            &ToolLimits {
                deadline: Duration::from_secs(120),
                stderr: StderrPolicy::Bounded {
                    max_bytes: MEASUREMENT_STDERR_LIMIT,
                },
                stdout: StdoutPolicy::Discard,
                on_first_output: None,
            },
            &never,
            &LaunchCounter::new(),
        );
        if report.outcome != ToolOutcome::Succeeded {
            continue;
        }
        let envelope = round_trip(&id, &report.stderr);
        assert!(
            envelope.is_compact(),
            "{id} : un son réel tient en 8 octets par fenêtre"
        );
        compared += 1;
    }
    assert!(compared > 20, "trop peu de témoins comparés : {compared}");
}

#[test]
fn the_first_windows_ffmpeg_really_prints_stay_compact() {
    // `%.6g` : sept décimales avant 0,1 s. Un entier en microsecondes ne les tient pas.
    let stderr = text(&[
        ("0", "-21.091524"),
        ("0.02322", "-21.031823"),
        ("0.0464399", "-21.133336"),
        ("0.0696599", "-21.008072"),
        ("0.0928798", "-21.135888"),
        ("0.1161", "-21.027280"),
    ]);
    assert!(round_trip("premières fenêtres", &stderr).is_compact());
}
