//! Parité de l'analyse d'un son avec la validation d'aujourd'hui.
//!
//! `decode_probe`, `decode_is_clean`, `run_measurement` et `classify` ne sont
//! atteignables que d'ici (`native_pack::assets` est privé) : ce module compare
//! l'analyse à leurs sorties, sur les témoins courts de l'oracle des sons, sans
//! rien recopier. Les tests ignorés rejouent la comparaison sur les sons longs et
//! sur le son du corpus qui échoue en strict et passe en permissif.

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use crate::native_pack::assets::advanced::probe::{
    classify, decode_is_clean, decode_probe, run_measurement, InvocationOutcome, ToolOperation,
};
use crate::sound_oracle::witnesses::{corpus_case_7a, long_witnesses, shared_set, wav_bytes, Pcm};
use crate::support::audio_norm::analysis::{
    analyze, AnalysisContext, AnalysisRequest, Decodability, DownmixLaw, MeasureSet, Sharing,
    SoundAnalysis,
};
use crate::support::audio_norm::{edge_envelope_args, parse_rms_envelope};
use crate::support::ffmpeg::get_ffmpeg_path;
use crate::support::tool_run::ToolOutcome;

const DEADLINE: Duration = Duration::from_secs(900);

type Item = (String, PathBuf);

fn invocation(outcome: ToolOutcome) -> InvocationOutcome {
    match outcome {
        ToolOutcome::Succeeded => InvocationOutcome::Succeeded,
        ToolOutcome::Failed => InvocationOutcome::Failed,
        other => panic!("issue permissive inattendue : {other:?}"),
    }
}

fn sha_of(path: &Path) -> [u8; 32] {
    use sha2::{Digest, Sha256};
    let mut file = std::fs::File::open(path).expect("son à analyser");
    let mut hasher = Sha256::new();
    std::io::copy(&mut file, &mut hasher).expect("lecture du son");
    hasher.finalize().into()
}

fn analyze_with_envelope(ffmpeg: &Path, path: &Path) -> Arc<SoundAnalysis> {
    let request = AnalysisRequest {
        source: path,
        content_sha256: sha_of(path),
        stream_rank: None,
        measures: MeasureSet::WITH_ENVELOPE,
        downmix: DownmixLaw::Ordinary,
        sharing: Sharing::Shared,
        deadline: std::time::Instant::now() + DEADLINE,
    };
    analyze(
        &AnalysisContext::new(ffmpeg.to_path_buf()),
        &request,
        &|| false,
    )
    .expect("analyse")
}

/// Les témoins courts de l'oracle, plus un WAV à en-tête valide et 0 échantillon.
fn short_witnesses(dir: &Path) -> Vec<Item> {
    let mut all: Vec<Item> = shared_set()
        .iter()
        .filter(|item| item.failure.is_none())
        .map(|item| (item.id.clone(), item.path.clone()))
        .collect();
    let empty = dir.join("zero-samples.wav");
    std::fs::write(
        &empty,
        wav_bytes(&Pcm {
            rate: 44_100,
            channels: 1,
            data: Vec::new(),
        }),
    )
    .unwrap();
    all.push(("zero-samples".to_string(), empty));
    all
}

/// `Clean` <=> `decode_is_clean` ; l'issue permissive (issue du lanceur et
/// données produites) <=> `decode_probe`, avec le même `classify`. Rend les
/// effectifs (propres, décodables non copiables, refusés).
fn compare_validation(ffmpeg: &Path, items: &[Item]) -> (usize, usize, usize) {
    let (mut clean, mut recovered, mut rejected) = (0, 0, 0);
    for (id, path) in items {
        let today_clean = decode_is_clean(ffmpeg, path, DEADLINE);
        let probe = decode_probe(ffmpeg, path, DEADLINE);
        let analysis = analyze_with_envelope(ffmpeg, path);
        assert_eq!(
            analysis.decodability == Decodability::Clean,
            today_clean,
            "{id} : Clean contre decode_is_clean"
        );
        let permissive = match &analysis.decodability {
            Decodability::Clean => {
                clean += 1;
                assert_eq!(probe.outcome, InvocationOutcome::Succeeded, "{id}");
                assert!(probe.produced_data(), "{id}");
                continue;
            }
            Decodability::Recovered { permissive } => {
                recovered += 1;
                permissive
            }
            Decodability::Rejected { permissive } => {
                rejected += 1;
                permissive
            }
        };
        let outcome = invocation(permissive.outcome);
        assert_eq!(outcome, probe.outcome, "{id} : issue permissive");
        assert_eq!(
            permissive.produced_data,
            probe.produced_data(),
            "{id} : données produites"
        );
        let classified = classify(
            ToolOperation::Validation,
            &outcome,
            permissive.produced_data,
        );
        assert_eq!(
            classified,
            classify(
                ToolOperation::Validation,
                &probe.outcome,
                probe.produced_data()
            ),
            "{id} : classify"
        );
        assert_eq!(
            matches!(analysis.decodability, Decodability::Recovered { .. }),
            classified.is_none(),
            "{id} : décodable non copiable <=> rien à refuser"
        );
    }
    (clean, recovered, rejected)
}

/// L'enveloppe de la passe A égale ce que lit la mesure du graphe.
fn compare_envelope(ffmpeg: &Path, items: &[Item]) -> usize {
    let mut compared = 0;
    for (id, path) in items {
        let run = run_measurement(ffmpeg, &edge_envelope_args(path), DEADLINE);
        if run.outcome != InvocationOutcome::Succeeded {
            continue;
        }
        let today = parse_rms_envelope(&run.stderr);
        let analysis = analyze_with_envelope(ffmpeg, path);
        let got = analysis.envelope.as_ref().expect("enveloppe").pairs();
        assert_eq!(today.len(), got.len(), "{id}");
        assert!(
            today
                .iter()
                .zip(&got)
                .all(|(a, b)| a.0.to_bits() == b.0.to_bits() && a.1.to_bits() == b.1.to_bits()),
            "{id}"
        );
        compared += 1;
    }
    compared
}

#[test]
fn clean_is_decode_is_clean_and_the_permissive_issue_is_decode_probe_with_the_same_classify() {
    let ffmpeg = get_ffmpeg_path().expect("FFmpeg requis pour la parité");
    let dir = std::env::temp_dir().join(format!(
        "story_studio_analysis_parity_{}_{}",
        std::process::id(),
        crate::support::ffmpeg::now_millis()
    ));
    std::fs::create_dir_all(&dir).unwrap();
    let (clean, recovered, rejected) = compare_validation(&ffmpeg, &short_witnesses(&dir));
    assert!(clean > 20, "trop peu de sons propres : {clean}");
    assert!(
        recovered >= 1,
        "le MP3 abîmé doit être décodable en permissif"
    );
    assert!(rejected >= 3, "empty-0b, random-bytes, truncated-header…");
    let _ = std::fs::remove_dir_all(dir);
}

#[test]
fn the_envelope_equals_what_the_graph_measurement_reads() {
    let ffmpeg = get_ffmpeg_path().expect("FFmpeg requis pour la parité");
    let items: Vec<Item> = shared_set()
        .iter()
        .filter(|item| item.failure.is_none())
        .map(|item| (item.id.clone(), item.path.clone()))
        .collect();
    let compared = compare_envelope(&ffmpeg, &items);
    assert!(compared > 20, "trop peu de témoins comparés : {compared}");
}

/// Les lignes de `-v error` (ce que montrait `decode_probe`), sans les adresses
/// d'objet ffmpeg, qui changent d'un lancement à l'autre.
fn without_addresses(text: &str) -> Vec<String> {
    text.lines()
        .map(|line| {
            let mut out = String::new();
            let mut rest = line;
            while let Some(at) = rest.find(" @ ") {
                out.push_str(&rest[..at]);
                let after = &rest[at + 3..];
                let end = after.find(']').unwrap_or(after.len());
                rest = &after[end..];
                out.push_str(" @ ADDR");
            }
            out.push_str(rest);
            out.trim().to_string()
        })
        .filter(|line| !line.is_empty())
        .collect()
}

#[test]
fn the_refusal_detail_has_the_error_line_of_decode_probe_and_no_measure_line() {
    for id in [
        "empty-0b",
        "random-bytes",
        "truncated-header",
        "mp3-damaged-middle",
    ] {
        let item = shared_set()
            .iter()
            .find(|item| item.id == id)
            .unwrap_or_else(|| panic!("témoin inconnu : {id}"));
        assert!(item.failure.is_none(), "témoin {id} non reproduit");
        let path = item.path.clone();
        let ffmpeg = get_ffmpeg_path().expect("FFmpeg requis pour la parité");
        let analysis = analyze_with_envelope(&ffmpeg, &path);
        let detail = match &analysis.decodability {
            Decodability::Rejected { permissive } | Decodability::Recovered { permissive } => {
                permissive.detail.clone()
            }
            Decodability::Clean => panic!("{id} : un témoin abîmé ne peut pas être propre"),
        };
        assert!(
            !detail.contains("astats") && !detail.contains("ametadata"),
            "{id} : le détail porte une ligne de mesure : {detail}"
        );
        let probe = decode_probe(&ffmpeg, &path, Duration::from_secs(60));
        let wanted = without_addresses(&probe.stderr);
        let kept = without_addresses(&detail);
        let last = wanted
            .last()
            .unwrap_or_else(|| panic!("{id} : decode_probe n'écrit aucune erreur"));
        assert!(
            kept.contains(last),
            "{id} : la ligne d'erreur de decode_probe manque (attendue : {last} ; détail : {detail})"
        );
    }
}

/// Lancé à la main, machine au repos : `SOUND_ORACLE_WITNESSES` est le
/// dossier des témoins de la référence (les trois sons longs y sont).
#[test]
#[ignore = "sons longs : SOUND_ORACLE_WITNESSES, lancé à la main"]
fn long_witnesses_keep_the_validation_and_envelope_parity() {
    let ffmpeg = get_ffmpeg_path().expect("FFmpeg requis pour la parité");
    let items = long_witnesses();
    let (clean, _, rejected) = compare_validation(&ffmpeg, &items);
    assert_eq!((clean, rejected), (3, 0), "les sons longs sont propres");
    assert_eq!(compare_envelope(&ffmpeg, &items), 3);
}

/// Le vrai cas 7a du corpus : strict en échec, permissif en succès.
#[test]
#[ignore = "corpus local : SOUND_ORACLE_CASE_7A, lancé à la main"]
fn the_corpus_case_7a_is_recovered_exactly_like_decode_probe() {
    let ffmpeg = get_ffmpeg_path().expect("FFmpeg requis pour la parité");
    let items = vec![("corpus-7a".to_string(), corpus_case_7a())];
    let (clean, recovered, rejected) = compare_validation(&ffmpeg, &items);
    assert_eq!(
        (clean, recovered, rejected),
        (0, 1, 0),
        "le son du cas 7a doit être décodable mais pas copiable"
    );
    assert_eq!(compare_envelope(&ffmpeg, &items), 1);
}
