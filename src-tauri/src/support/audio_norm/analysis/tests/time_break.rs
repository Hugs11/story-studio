//! Témoins créés par les tests (la référence de l'oracle n'a ni rupture de
//! temps ni WAV sans échantillon) : un Matroska dont les horodatages sautent,
//! un WAV à en-tête valide et 0 échantillon.

use std::process::{Command, Stdio};

use super::*;
use crate::support::audio_norm::{edges_from_envelope, measure_edge_envelope};
use crate::support::ffmpeg::apply_no_window;

/// Un son de 3 s dont les horodatages sautent de 2 s après la première
/// seconde. Le saut doit être visible dans les `pts_time` : le test le vérifie
/// lui-même au lieu de le supposer.
pub(super) fn time_break_witness(dir: &Path) -> PathBuf {
    let path = dir.join("time-break.mka");
    let mut command = Command::new(ffmpeg());
    apply_no_window(&mut command);
    let output = command
        .args([
            "-hide_banner",
            "-nostats",
            "-v",
            "error",
            "-y",
            "-f",
            "lavfi",
            "-i",
            "sine=d=3:f=440",
            "-af",
            "asetpts='if(gt(N,44100),PTS+88200,PTS)'",
            "-c:a",
            "pcm_s16le",
            "-f",
            "matroska",
        ])
        .arg(&path)
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .output()
        .expect("lancement de ffmpeg");
    assert!(
        output.status.success(),
        "témoin à rupture de temps non créé : {}",
        String::from_utf8_lossy(&output.stderr)
    );
    path
}

/// Un WAV mono 44,1 kHz dont l'en-tête est valide et dont la section `data` est vide.
pub(super) fn zero_sample_wav(dir: &Path) -> PathBuf {
    let path = dir.join("zero-samples.wav");
    std::fs::write(
        &path,
        wav_bytes(&Pcm {
            rate: 44_100,
            channels: 1,
            data: Vec::new(),
        }),
    )
    .expect("écriture du WAV vide");
    path
}

#[test]
fn the_time_break_witness_really_jumps_in_the_printed_times() {
    let dir = scratch("time-break");
    let path = time_break_witness(&dir);
    let pairs = measure_edge_envelope(&ffmpeg(), &path).expect("enveloppe d'aujourd'hui");
    let widest_gap = pairs
        .windows(2)
        .map(|pair| pair[1].0 - pair[0].0)
        .fold(0.0_f64, f64::max);
    assert!(
        widest_gap > 1.0,
        "aucun saut de temps visible dans les pts_time (écart max {widest_gap} s)"
    );
}

#[test]
fn envelope_and_edges_match_today_on_a_time_break() {
    let dir = scratch("time-break-parity");
    let path = time_break_witness(&dir);
    let ctx = AnalysisContext::new(ffmpeg());
    let analysis = analyze_now(&ctx, &path, MeasureSet::WITH_ENVELOPE);
    let today = measure_edge_envelope(&ffmpeg(), &path).expect("enveloppe d'aujourd'hui");
    let got = analysis.envelope.as_ref().expect("enveloppe").pairs();
    assert_eq!(today.len(), got.len());
    for (a, b) in today.iter().zip(&got) {
        assert_eq!(
            (a.0.to_bits(), a.1.to_bits()),
            (b.0.to_bits(), b.1.to_bits())
        );
    }
    assert_eq!(analysis.edges(), Some(edges_from_envelope(&today)));
}

#[test]
fn a_zero_sample_wav_is_not_clean() {
    let dir = scratch("zero-samples");
    let path = zero_sample_wav(&dir);
    let ctx = AnalysisContext::new(ffmpeg());
    let analysis = analyze_now(&ctx, &path, MeasureSet::WITH_ENVELOPE);
    match &analysis.decodability {
        Decodability::Rejected { permissive } => {
            assert!(!permissive.produced_data, "aucun échantillon produit");
        }
        other => panic!("un WAV sans échantillon ne peut pas être propre : {other:?}"),
    }
    assert_eq!(ctx.launch_count(), 2, "strict, puis permissif");
}
