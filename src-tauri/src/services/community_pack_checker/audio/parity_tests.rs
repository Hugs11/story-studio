//! Le vérificateur sur l'analyse unique face à la copie de référence (`legacy_probe`, copie de
//! `b87db144`) : même rapport, mêmes membres corrigés au bit, et le compte de lancements.
//!
//! Les deux côtés tournent avec le **même ffmpeg** de la machine : la comparaison est exacte
//! partout, sans empreinte de binaire à connaître.

use std::path::{Path, PathBuf};

use serde_json::{json, Value};

use super::legacy_probe;
use super::*;
use crate::sound_oracle::witnesses::shared_set;
use crate::support::audio_norm::analysis::LoudnessMeasure;
use crate::support::ffmpeg::get_ffmpeg_path;

fn witnesses() -> Vec<(String, PathBuf)> {
    shared_set()
        .iter()
        .filter(|item| item.failure.is_none())
        .map(|item| (item.id.clone(), item.path.clone()))
        .collect()
}

fn file_name(path: &Path) -> String {
    path.file_name().unwrap().to_string_lossy().to_string()
}

fn as_report(analysis: &(AudioValidationItem, Vec<PackValidationIssue>)) -> Value {
    json!({"item": analysis.0, "issues": analysis.1})
}

/// Rapport, nombre d'issues et dispositions égaux sur tous les témoins (formats, bornes,
/// courts, illisibles, MP3 abîmé, 5.1, 48 kHz, AAC, Opus, flux multiple).
#[test]
fn the_report_equals_the_reference_copy_on_every_witness() {
    let ffmpeg = get_ffmpeg_path().expect("FFmpeg requis pour la parité");
    let mut compared = 0;
    for (id, path) in witnesses() {
        let name = file_name(&path);
        let old = legacy_probe::analyze_audio_file(&ffmpeg, &path, &name, "L", "story");
        let new = analyze_audio_file(&ffmpeg, &path, &name, "L", "story");
        assert_eq!(old.1.len(), new.1.len(), "{id} : nombre d'issues");
        for (before, after) in old.1.iter().zip(&new.1) {
            assert_eq!(before.fix_disposition, after.fix_disposition, "{id}");
            assert_eq!(before.auto_fix_available, after.auto_fix_available, "{id}");
        }
        assert_eq!(as_report(&old), as_report(&new), "{id}");
        compared += 1;
    }
    assert!(compared > 25, "trop peu de témoins comparés : {compared}");
}

/// L'attente d'une correction qui règle le volume : le code d'avant (copie de référence,
/// `b87db144`) avec le gain du diagnostic imposé. Seul le gain vient d'ailleurs (mesure du diagnostic) ;
/// bords, chaîne et encodage sont ceux de la copie.
fn reference_with_diagnostic_gain(
    ffmpeg: &Path,
    input: &Path,
    output: &Path,
    item: &AudioValidationItem,
    plan: AudioFixPlan,
) -> Result<(), String> {
    let action = plan_loudness_fix(item.integrated_lufs.unwrap(), item.true_peak_db.unwrap());
    legacy_probe::fix_audio_file_with_gain(ffmpeg, input, output, item, plan, Some(action))
}

/// Témoins dont les octets du membre corrigé changent par Q2 (gain décidé sur la mesure du
/// diagnostic, plus sur la chaîne d'avant) : relevé sur la copie de référence, qui
/// règle le volume sur sa propre mesure. Tous les autres témoins corrigés en volume égalent la
/// copie au bit.
const Q2_BYTES_CHANGED: &[&str] = &[
    "dynamic-near-ceiling",
    "loud-clipped",
    "lufs-m10.0",
    "lufs-m20.0",
    "lufs-m20.5",
    "lufs-m9.5",
    "quiet-45",
    "wav-51-48k",
];

/// Les membres corrigés sont égaux au bit à la copie de référence quand la correction ne règle
/// pas le volume : l'encodage est le même. Quand elle règle le volume, le gain se décide
/// désormais sur la mesure du diagnostic (mesure du diagnostic) : le membre égale alors la copie de
/// référence au gain du diagnostic imposé (jamais le code testé), et la liste des témoins dont
/// les octets diffèrent de la copie qui mesure son propre gain est exactement
/// `Q2_BYTES_CHANGED`.
#[test]
fn the_corrected_members_equal_the_reference_copy_bit_for_bit() {
    let ffmpeg = get_ffmpeg_path().expect("FFmpeg requis pour la parité");
    let dir = super::super::unique_pack_workspace("e43_parity_fix");
    std::fs::create_dir_all(&dir).unwrap();
    let (mut fixed, mut with_volume, mut diverged) = (0, 0, Vec::new());
    for (id, path) in witnesses() {
        let name = file_name(&path);
        let (item, issues) = analyze_audio_file(&ffmpeg, &path, &name, "L", "story");
        let plan = automatic_fix_plan(&item, &issues);
        if !plan.has_operations() {
            continue;
        }
        let (before, after) = (
            dir.join(format!("old-{id}.mp3")),
            dir.join(format!("new-{id}.mp3")),
        );
        let old = legacy_probe::fix_audio_file(&ffmpeg, &path, &before, &item, plan);
        let new = fix_audio_file(&ffmpeg, &path, &after, &item, plan);
        if plan.fix_loudness {
            let expected = dir.join(format!("expected-{id}.mp3"));
            let reference = reference_with_diagnostic_gain(&ffmpeg, &path, &expected, &item, plan);
            assert_eq!(
                reference.is_ok(),
                new.is_ok(),
                "{id} : {reference:?} / {new:?}"
            );
            if new.is_ok() {
                with_volume += 1;
                assert_eq!(
                    std::fs::read(&expected).unwrap(),
                    std::fs::read(&after).unwrap(),
                    "{id} : le gain suit la mesure du diagnostic"
                );
                if old.is_ok() && std::fs::read(&before).unwrap() != std::fs::read(&after).unwrap()
                {
                    diverged.push(id.clone());
                }
            }
            assert_eq!(
                old.is_ok(),
                new.is_ok(),
                "{id} : la copie qui mesure son gain et le code courant refusent la même correction : {old:?} / {new:?}"
            );
            continue;
        }
        assert_eq!(old.is_ok(), new.is_ok(), "{id} : {old:?} / {new:?}");
        if old.is_ok() {
            assert_eq!(
                std::fs::read(&before).unwrap(),
                std::fs::read(&after).unwrap(),
                "{id} : octets"
            );
            fixed += 1;
        }
    }
    eprintln!(
        "E43B volumes comparés : {with_volume} ; octets changés (volume réglé sur le diagnostic) : {diverged:?}"
    );
    let _ = std::fs::remove_dir_all(dir);
    diverged.sort();
    assert_eq!(
        diverged, Q2_BYTES_CHANGED,
        "les témoins dont les octets changent par Q2 sont ceux du relevé"
    );
    assert!(fixed >= 8, "trop peu de corrections sans volume : {fixed}");
    assert!(
        with_volume >= WITH_VOLUME_COMPARED,
        "trop peu de volumes comparés : {with_volume}"
    );
}

/// Nombre de témoins corrigés en volume comparés.
const WITH_VOLUME_COMPARED: usize = 8;

/// Témoins dont la prévision change par Q2 (gain décidé sur la mesure du diagnostic) : relevé
/// sur la copie de référence.
const Q2_PREDICTION_CHANGED: &[&str] = &[
    "wav-51-48k",
    "loud-clipped",
    "quiet-45",
    "dynamic-near-ceiling",
    "lufs-m20.0",
    "lufs-m20.5",
    "lufs-m10.0",
    "lufs-m9.5",
];

/// Témoins dont le volume, hors fenêtre, n'est plus une correction automatique : la sortie prévue
/// ne rapproche pas le son de la fenêtre d'au moins 0,5 LU. Aucun témoin du jeu
/// partagé ; les témoins synthétiques sont dans `recorrection_tests`.
const VOLUME_BEST_EFFORT_NOW: &[&str] = &[];

/// La sonde complète, `predicted_lufs` (prévision du volume après correction) comprise, égale
/// la référence sur tous les témoins, à froid (contexte neuf) puis à chaud (second appel dans le
/// même contexte : aperçu servi par le cache). Même ffmpeg des deux côtés : égalité exacte.
#[test]
fn the_full_probe_with_its_prediction_equals_the_reference_cold_and_warm() {
    let ffmpeg = get_ffmpeg_path().expect("FFmpeg requis pour la parité");
    let (mut compared, mut predicted) = (0, 0);
    for (id, path) in witnesses() {
        let sha = sha256_of_file(&path);
        let old = legacy_probe::probe_audio(&ffmpeg, &path);
        let ctx = AnalysisContext::new(ffmpeg.clone());
        for temperature in ["à froid", "à chaud"] {
            let new = probe_audio_with(&ctx, &ffmpeg, &path, sha);
            match (&old, &new) {
                (Ok(old), Ok(new)) => {
                    // Q2 : la prévision décide son gain sur la mesure du diagnostic ; elle peut donc
                    // différer de la copie de référence, pour les seuls témoins nommés. Tout le
                    // reste est égal, exactement. `volume_correction_useless` (règle « pas de
                    // correction inutile ») n'existe pas dans la copie : sa valeur est attendue.
                    let (mut old_rest, mut new_rest) = (old.clone(), new.clone());
                    if Q2_PREDICTION_CHANGED.contains(&id.as_str()) {
                        for probe in [&mut old_rest, &mut new_rest] {
                            probe.predicted_lufs = None;
                            probe.loudness_stays_quiet = false;
                        }
                    } else {
                        assert_eq!(old.predicted_lufs, new.predicted_lufs, "{id} {temperature}");
                    }
                    assert_eq!(
                        new.volume_correction_useless,
                        VOLUME_BEST_EFFORT_NOW.contains(&id.as_str()),
                        "{id} {temperature} : volume sans correction automatique"
                    );
                    new_rest.volume_correction_useless = false;
                    assert_eq!(
                        format!("{old_rest:?}"),
                        format!("{new_rest:?}"),
                        "{id} {temperature}"
                    );
                    if let Some(measured) = new.predicted_lufs {
                        // La prévision est la mesure de la sortie du plan pris sur le diagnostic,
                        // l'aperçu mesuré ici par la copie de référence.
                        let edges = forecast_edges(new);
                        let action = plan_loudness_fix(
                            new.integrated_lufs.unwrap(),
                            new.true_peak_db.unwrap(),
                        );
                        let preview =
                            correction_chain(&edges, Some(&action), DownmixLaw::Ordinary).preview;
                        let reference =
                            legacy_probe::measure_output_preview(&ffmpeg, &path, &preview);
                        assert_eq!(reference, Some(measured), "{id} {temperature} : prévision");
                        assert_eq!(
                            new.loudness_stays_quiet,
                            measured < crate::support::audio_norm::VALIDATION_WINDOW_LUFS.0
                        );
                        if temperature == "à froid" {
                            predicted += 1;
                        }
                    }
                }
                (Err(_), Err(_)) => {}
                _ => panic!("{id} {temperature} : succès d'un seul côté"),
            }
        }
        compared += 1;
    }
    assert!(compared > 25, "trop peu de témoins comparés : {compared}");
    assert!(
        predicted >= 5,
        "trop peu de prévisions comparées : {predicted}"
    );
}

fn witness(id: &str) -> PathBuf {
    shared_set()
        .iter()
        .find(|item| item.id == id)
        .unwrap_or_else(|| panic!("témoin {id}"))
        .path
        .clone()
}

fn context() -> AnalysisContext {
    AnalysisContext::new(get_ffmpeg_path().expect("FFmpeg requis"))
}

/// Compte de lancements par son (processus d'analyse de `ctx`, hors `Command` de l'aperçu
/// WAV et de l'encodage) : son conforme A + B ; volume à corriger A, B du diagnostic, B de
/// la chaîne de correction, puis A + B de l'aperçu (+ le WAV, hors compteur : 6 processus,
/// contre 9 avant) ; une seconde analyse du même pack ne lance aucune passe du son source ;
/// la correction, dans la même session, mesure son gain dans le cache.
#[test]
fn launches_per_sound_are_counted() {
    let ffmpeg = get_ffmpeg_path().expect("FFmpeg requis");
    let conforming = witness("mp3-mono-44k-conforming");
    let ctx = context();
    let sha = sha256_of_file(&conforming);
    analyze_audio_with(&ctx, &ffmpeg, &conforming, sha, "c.mp3", "L", "story");
    assert_eq!(ctx.launch_count(), 2, "son conforme : A + B");

    let quiet = witness("quiet-45");
    let ctx = context();
    let sha = sha256_of_file(&quiet);
    let (item, issues) = analyze_audio_with(&ctx, &ffmpeg, &quiet, sha, "q.wav", "L", "story");
    let first = ctx.launch_count();
    assert_eq!(
        first, 4,
        "volume à corriger : A, B (la mesure du gain est celle du diagnostic, Q2), A + B de l'aperçu"
    );

    analyze_audio_with(&ctx, &ffmpeg, &quiet, sha, "q.wav", "L", "story");
    assert_eq!(
        ctx.launch_count(),
        first,
        "seconde analyse : aucune passe A ni B"
    );

    let plan = automatic_fix_plan(&item, &issues);
    assert!(plan.fix_loudness);
    let dir = super::super::unique_pack_workspace("e43_launches");
    std::fs::create_dir_all(&dir).unwrap();
    fix_audio_with(&ctx, &ffmpeg, &quiet, sha, &dir.join("o.mp3"), &item, plan).unwrap();
    assert_eq!(
        ctx.launch_count(),
        first,
        "créer le pack corrigé : la mesure du gain sort du cache"
    );
    let _ = std::fs::remove_dir_all(dir);
}

/// Seule une mesure complète donne des valeurs : le reste, `ShortRetryFailed` compris, donne
/// « volume non mesurable » (jamais un faux « presque muet » à −70 LUFS).
#[test]
fn only_a_complete_measure_gives_values() {
    let measure = LoudnessMeasure {
        integrated_lufs: -23.0,
        true_peak_db: -4.0,
        loudness_range_lu: 5.0,
    };
    assert_eq!(
        measured_values(LoudnessOutcome::Measured(measure)),
        Some((-23.0, -4.0))
    );
    for outcome in [
        LoudnessOutcome::ShortRetryFailed,
        LoudnessOutcome::SummaryMissing,
        LoudnessOutcome::Silent(measure),
        LoudnessOutcome::ToolFailed {
            tail: String::new(),
        },
        LoudnessOutcome::NotLaunched,
        LoudnessOutcome::TimedOut,
        LoudnessOutcome::Interrupted,
        LoudnessOutcome::Cancelled,
        LoudnessOutcome::OutputLimit,
        LoudnessOutcome::Internal,
    ] {
        assert_eq!(measured_values(outcome.clone()), None, "{outcome:?}");
    }
}

/// Une erreur d'outil n'est pas un fait sur le média : ffmpeg non lançable, délai, sortie trop
/// longue, panique ou source disparue donnent une seule issue « mesure impossible », sans
/// correction automatique (la sonde vide d'avant en donnait 7, toutes fausses sur le média).
#[test]
fn a_tool_error_is_an_unmeasurable_issue_without_automatic_fix() {
    for error in [
        AnalysisError::TimedOut,
        AnalysisError::OutputLimit,
        AnalysisError::Internal,
        AnalysisError::SourceGone,
        AnalysisError::Interrupted,
        AnalysisError::NotLaunched,
    ] {
        let (item, issues) = audio_analysis_outcome(Err(error), "a.mp3", "L", "story");
        assert_eq!(issues.len(), 1, "{error:?}");
        assert_eq!(
            issues[0].code.as_deref(),
            Some(codes::CHECKER_AUDIO_UNMEASURABLE)
        );
        assert!(!issues[0].auto_fix_available, "{error:?}");
        assert_eq!(item.status, "error", "{error:?}");
        assert!(!item.auto_fix_available, "{error:?}");
        assert!(
            !automatic_fix_plan(&item, &issues).has_operations(),
            "{error:?}"
        );
    }
}

/// Pack de témoins dont un à corriger, contexte **partagé** par l'analyse et la correction :
/// le rapport audio du pack et les membres du ZIP corrigé (octets) égalent la copie de
/// référence (`legacy_probe`, copie de `b87db144`) exécutée sur chaque son avec le même ffmpeg.
/// Même ffmpeg des deux côtés : comparaison exacte sur toute machine (pas d'empreinte de binaire
/// à connaître, contrairement aux littéraux de `tests_literal`). La réanalyse de la correction
/// et la mesure du gain sortent du cache : aucun lancement de plus.
#[test]
fn a_pack_report_and_corrected_members_equal_the_reference_copy_with_a_shared_context() {
    use super::super::audio_regression_tests::audio_pack;
    let ffmpeg = get_ffmpeg_path().expect("FFmpeg requis pour la parité");
    let ids = [
        "mp3-mono-44k-conforming",
        "quiet-45",
        "short-350ms-edges",
        "loud-clipped",
    ];
    let files: Vec<(String, PathBuf)> = ids
        .iter()
        .map(|id| {
            let path = witness(id);
            (file_name(&path), path)
        })
        .collect();
    let dir = super::super::unique_pack_workspace("e43_pack_parity");
    std::fs::create_dir_all(&dir).unwrap();
    let pack_files: Vec<(&str, PathBuf)> = files
        .iter()
        .map(|(name, path)| (name.as_str(), path.clone()))
        .collect();
    let zip = audio_pack(&dir, "pack.zip", &pack_files);

    let ctx = context();
    let report = super::super::analyze_pack_with_context(&zip, &zip, &|_| {}, &ctx);
    let analysed = ctx.launch_count();
    let mut to_fix = Vec::new();
    for (name, path) in &files {
        let file_path = format!("assets/{name}");
        let item = report
            .audio_items
            .iter()
            .find(|item| item.file_path == file_path)
            .unwrap_or_else(|| panic!("{name} : absent du rapport"));
        let old =
            legacy_probe::analyze_audio_file(&ffmpeg, path, name, &item.label, &item.item_type);
        let issues: Vec<_> = report
            .issues
            .iter()
            .filter(|issue| {
                issue.category == "audio" && issue.file_path.as_deref() == Some(file_path.as_str())
            })
            .cloned()
            .collect();
        assert_eq!(
            as_report(&old),
            json!({"item": item, "issues": issues}),
            "{name}"
        );
        let plan = automatic_fix_plan(item, &issues);
        if plan.has_operations() {
            to_fix.push((name.clone(), path.clone(), old.0, plan));
        }
    }
    assert!(!to_fix.is_empty(), "aucun témoin à corriger dans le pack");

    let out = dir.join("out");
    std::fs::create_dir_all(&out).unwrap();
    let fixed = super::super::create_fixed_pack_with_context(
        &zip,
        &zip,
        Some(&out),
        None,
        None,
        &|_| {},
        None,
        &ctx,
    )
    .expect("pack corrigé");
    assert_eq!(
        ctx.launch_count(),
        analysed,
        "la correction réanalyse et mesure le gain dans le cache de la session"
    );
    let mut archive =
        ::zip::ZipArchive::new(std::fs::File::open(&fixed.fixed_zip_path).unwrap()).unwrap();
    for (name, path, item, plan) in to_fix {
        let reference = dir.join(format!("ref-{name}.mp3"));
        if plan.fix_loudness {
            // Q2 : le gain suit la mesure du diagnostic : la copie de référence, gain imposé.
            reference_with_diagnostic_gain(&ffmpeg, &path, &reference, &item, plan)
        } else {
            legacy_probe::fix_audio_file(&ffmpeg, &path, &reference, &item, plan)
        }
        .unwrap_or_else(|err| panic!("{name} : référence refusée : {err}"));
        let stem = name
            .rsplit_once('.')
            .map_or(name.as_str(), |(stem, _)| stem);
        let mut bytes = Vec::new();
        std::io::Read::read_to_end(
            &mut archive
                .by_name(&format!("assets/{stem}.mp3"))
                .unwrap_or_else(|_| panic!("{name} : membre corrigé absent")),
            &mut bytes,
        )
        .unwrap();
        assert_eq!(
            bytes,
            std::fs::read(&reference).unwrap(),
            "{name} : octets du membre"
        );
    }
    let _ = std::fs::remove_dir_all(dir);
}
