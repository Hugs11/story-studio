//! Cache disque des analyses : à froid comme à chaud, chaque témoin rend les mêmes
//! analyses (passe A), les mêmes mesures EBU (passe B, modes génération et
//! vérificateur), le même verdict de pastille et **les mêmes avis du vérificateur**
//! que l'analyse sans cache, et la relecture à chaud ne lance aucun ffmpeg pour
//! les mesures partagées. Une passe A refusée ou récupérée n'est jamais écrite
//! sur disque : à chaud, elle est réanalysée.
//!
//! La référence externe (test ignoré) est un relevé écrit par le code d'avant le
//! cache disque : `write_the_reference_dump` lancé dans une copie propre de cet
//! état (`git archive`), jamais par le code qu'elle vérifie.

use std::fmt::Write as _;
use std::path::{Path, PathBuf};

use sha2::{Digest, Sha256};

use super::analyze_audio_with;
use crate::sound_oracle::witnesses::shared_set;
use crate::support::audio_norm::analysis::{
    analyze, loudness, AnalysisContext, AnalysisRequest, Decodability, DownmixLaw, LoudnessMode,
    LoudnessOutcome, MeasureSet, Sharing,
};
use crate::support::audio_norm::{
    build_edge_silence_filters_with_targets, measure_audio_level, EdgeMeasure,
    DEVICE_DOWNMIX_FILTER,
};
use crate::support::ffmpeg::get_ffmpeg_path;

fn never() -> bool {
    false
}

fn sha_of(path: &Path) -> [u8; 32] {
    Sha256::digest(std::fs::read(path).unwrap_or_default()).into()
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

fn request(path: &Path, sha: [u8; 32], measures: MeasureSet) -> AnalysisRequest<'_> {
    AnalysisRequest {
        source: path,
        content_sha256: sha,
        stream_rank: None,
        measures,
        downmix: DownmixLaw::Ordinary,
        sharing: Sharing::Shared,
        deadline: std::time::Instant::now() + std::time::Duration::from_secs(900),
    }
}

/// Relevé de tous les témoins courts : (texte, lancements des mesures qui se
/// gardent sur disque, lancements des passes A refusées ou récupérées, jamais
/// écrites sur disque). Ne comptent dans le deuxième ni la pastille (jamais gardée sous sa clé synthétique)
/// ni une passe B qui n'aboutit pas (échec d'outil : jamais gardé, ni en mémoire
/// ni sur disque), ni le vérificateur d'un témoin qui en a une. Le chemin des
/// témoins est retiré du texte (il change d'un processus à l'autre).
pub(super) fn dump(ctx: &AnalysisContext, ffmpeg: &Path) -> (String, u64, u64) {
    let mut out = String::new();
    let mut shared_launches = 0;
    let mut unclean_launches = 0;
    for item in shared_set().iter().filter(|item| item.failure.is_none()) {
        let path = &item.path;
        let sha = sha_of(path);
        let mut every_level_kept = true;
        writeln!(out, "== {} {}", item.id, hex(&sha)).unwrap();
        // L'enveloppe d'abord : la demande de base est ensuite servie par l'entrée
        // plus large, avec ou sans cache disque.
        for measures in [MeasureSet::WITH_ENVELOPE, MeasureSet::BASE] {
            let wanted = request(path, sha, measures);
            let before = ctx.launch_count();
            let analysed = analyze(ctx, &wanted, &never);
            let launched = ctx.launch_count() - before;
            match &analysed {
                Ok(analysis) if !matches!(analysis.decodability, Decodability::Clean) => {
                    unclean_launches += launched;
                }
                _ => shared_launches += launched,
            }
            match analysed {
                Ok(analysis) => {
                    writeln!(out, "A {measures:?} {analysis:?}").unwrap();
                    let mut filters = match analysis.edges() {
                        Some(EdgeMeasure::Measured { leading, trailing }) => {
                            build_edge_silence_filters_with_targets(leading, trailing, 0.0, 0.0)
                                .pre_filters
                        }
                        _ => Vec::new(),
                    };
                    filters.push(DEVICE_DOWNMIX_FILTER.to_string());
                    for mode in [LoudnessMode::Generation, LoudnessMode::Strict] {
                        let before = ctx.launch_count();
                        let outcome = loudness(ctx, &analysis, &wanted, &filters, mode, &never);
                        if matches!(
                            outcome,
                            LoudnessOutcome::Measured(_)
                                | LoudnessOutcome::Silent(_)
                                | LoudnessOutcome::SummaryMissing
                        ) {
                            shared_launches += ctx.launch_count() - before;
                        } else {
                            every_level_kept = false;
                        }
                        writeln!(out, "B {mode:?} {outcome:?}").unwrap();
                    }
                }
                Err(error) => writeln!(out, "A {measures:?} error {error:?}").unwrap(),
            }
        }
        let before = ctx.launch_count();
        let (checked, issues) =
            analyze_audio_with(ctx, ffmpeg, path, sha, "son.mp3", "Libellé", "story");
        writeln!(out, "C {checked:?} {issues:?}").unwrap();
        if every_level_kept {
            shared_launches += ctx.launch_count() - before;
        }
        // Pastille : clé synthétique, jamais écrite au cache partagé.
        let key: [u8; 32] = Sha256::digest([b"pastille".as_slice(), &sha].concat()).into();
        writeln!(out, "P {:?}", measure_audio_level(ctx, path, key)).unwrap();
        out = out.replace(&path.to_string_lossy().to_string(), "<témoin>");
    }
    (out, shared_launches, unclean_launches)
}

/// Écrit le relevé sans cache disque dans `STORY_STUDIO_E4_5A_REFERENCE_OUT`.
#[test]
#[ignore = "écrit la référence ; à lancer dans une copie du code d'avant le cache disque"]
fn write_the_reference_dump() {
    let target = std::env::var_os("STORY_STUDIO_E4_5A_REFERENCE_OUT")
        .map(PathBuf::from)
        .expect("STORY_STUDIO_E4_5A_REFERENCE_OUT");
    let ffmpeg = get_ffmpeg_path().expect("FFmpeg requis");
    let (text, _, _) = dump(&AnalysisContext::new(ffmpeg.clone()), &ffmpeg);
    std::fs::write(target, text).expect("écriture de la référence");
}

// --- Fin de la partie copiée dans la copie de référence (le texte du relevé y est
// le même ; seul le compte des lancements, inutilisé là-bas, y est plus grossier). ---

fn disk_dir(name: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "story_studio_disk_parity_{}_{}_{name}",
        std::process::id(),
        crate::support::ffmpeg::now_millis()
    ));
    let _ = std::fs::remove_dir_all(&dir);
    dir
}

/// Les adresses mémoire qu'ffmpeg imprime dans ses diagnostics (`[in#0 @
/// 000002b81114ac80]`) changent à chaque processus : elles sont masquées pour
/// comparer deux relevés. Les valeurs gardées sont, elles, comparées au bit par
/// les tests de relecture (`analysis/tests/disk.rs`).
fn without_addresses(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(at) = rest.find("@ ") {
        let context = &rest[..at];
        out.push_str(&rest[..at + 2]);
        rest = &rest[at + 2..];
        let prefix = if rest.starts_with("0x") { 2 } else { 0 };
        let digits = rest[prefix..]
            .bytes()
            .take_while(u8::is_ascii_hexdigit)
            .count();
        // FFmpeg sous Linux peut imprimer une adresse hexadécimale sans zéros en tête.
        let short_ffmpeg_address = prefix != 0
            && digits > 0
            && rest[prefix + digits..].starts_with(']')
            && context
                .rsplit_once('[')
                .is_some_and(|(_, name)| !name.contains([']', '\n']));
        if digits >= 8 || short_ffmpeg_address {
            out.push_str("<adresse>");
            rest = &rest[prefix + digits..];
        }
    }
    out.push_str(rest);
    out
}

/// Froid puis chaud (contexte neuf sur le même dossier : un redémarrage),
/// comparés au relevé sans cache disque.
type Dump = (String, u64, u64);

fn cold_and_warm(ffmpeg: &Path, dir: &Path) -> (Dump, Dump) {
    let cold_ctx = AnalysisContext::new(ffmpeg.to_path_buf()).with_disk_cache(dir.to_path_buf());
    let cold = dump(&cold_ctx, ffmpeg);
    let warm_ctx = AnalysisContext::new(ffmpeg.to_path_buf()).with_disk_cache(dir.to_path_buf());
    let warm = dump(&warm_ctx, ffmpeg);
    (cold, warm)
}

#[test]
fn cold_and_warm_disk_cache_give_the_uncached_results_and_notices() {
    let ffmpeg = get_ffmpeg_path().expect("FFmpeg requis");
    let (reference, _, _) = dump(&AnalysisContext::new(ffmpeg.clone()), &ffmpeg);
    let reference = without_addresses(&reference);
    let dir = disk_dir("self");
    let ((cold, cold_launches, _), (warm, warm_launches, warm_unclean)) =
        cold_and_warm(&ffmpeg, &dir);
    assert!(cold_launches > 0, "à froid, les témoins sont analysés");
    assert_eq!(
        without_addresses(&cold),
        reference,
        "à froid = sans cache disque"
    );
    assert_eq!(
        without_addresses(&warm),
        reference,
        "à chaud = sans cache disque"
    );
    assert_eq!(
        warm_launches, 0,
        "à chaud : aucun ffmpeg pour les mesures partagées"
    );
    assert!(
        warm_unclean > 0,
        "à chaud : les sons refusés ou récupérés sont réanalysés"
    );
    let _ = std::fs::remove_dir_all(&dir);
}

/// La même comparaison contre le relevé du code d'avant
/// (`STORY_STUDIO_E4_5A_REFERENCE`, écrit par `write_the_reference_dump`).
#[test]
#[ignore = "demande le relevé écrit par la copie du code d'avant le cache disque"]
fn cold_and_warm_disk_cache_match_the_reference_of_the_code_before() {
    let reference = std::env::var_os("STORY_STUDIO_E4_5A_REFERENCE")
        .map(PathBuf::from)
        .expect("STORY_STUDIO_E4_5A_REFERENCE");
    let reference =
        without_addresses(&std::fs::read_to_string(reference).expect("lecture de la référence"));
    let ffmpeg = get_ffmpeg_path().expect("FFmpeg requis");
    let dir = disk_dir("reference");
    let ((cold, _, _), (warm, warm_launches, warm_unclean)) = cold_and_warm(&ffmpeg, &dir);
    assert_eq!(
        without_addresses(&cold),
        reference,
        "à froid = code d'avant"
    );
    assert_eq!(
        without_addresses(&warm),
        reference,
        "à chaud = code d'avant"
    );
    assert_eq!(warm_launches, 0);
    assert!(warm_unclean > 0);
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn without_addresses_handles_windows_and_posix_addresses() {
    assert_eq!(
        without_addresses("[a @ 000002b81114ac80] [b @ 0x55d1c2a3b4c0] @ 0x12345678"),
        "[a @ <adresse>] [b @ <adresse>] @ <adresse>"
    );
    assert_eq!(
        without_addresses("[mp3 @ 0x7df5000] [in#0 @ 0xabc000] Invalid data"),
        "[mp3 @ <adresse>] [in#0 @ <adresse>] Invalid data"
    );
    assert_eq!(
        without_addresses("@ 0x1 / @ 0x1234567 / @ 1234567 / @ texte"),
        "@ 0x1 / @ 0x1234567 / @ 1234567 / @ texte"
    );
}
