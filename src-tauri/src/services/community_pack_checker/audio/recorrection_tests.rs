//! Convergence des corrections (règle « pas de correction inutile ») : « Tout corriger »,
//! puis des réouvertures du ZIP réellement écrit, chacune avec un `AnalysisContext` neuf (cache
//! vide : un processus neuf). Une réouverture peut proposer une re-correction de volume si elle
//! rapproche vraiment le son de la fenêtre (au moins 0,5 LU, mesuré sur le membre réécrit) ; le
//! pack est stable au plus tard à la réouverture `settle_by` : plus aucune correction
//! automatique, plus de pack corrigé possible.
//!
//! Chaque pack porte un second son à corriger : la recopie des membres intacts d'un ZIP réécrit
//! est exercée aussi.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

use super::legacy_probe;
use super::*;
use crate::services::community_pack_checker::audio_regression_tests::audio_pack;
use crate::sound_oracle::witnesses::shared_set;
use crate::support::ffmpeg::{apply_no_window, get_ffmpeg_path};

fn lavfi(ffmpeg: &Path, output: &Path, source: &str, graph: &str, tail: &[&str]) {
    let mut cmd = Command::new(ffmpeg);
    apply_no_window(&mut cmd);
    cmd.args([
        "-y",
        "-f",
        "lavfi",
        "-i",
        source,
        "-filter_complex",
        graph,
        "-map",
        "[out]",
    ])
    .args(tail)
    .arg(output)
    .stdout(Stdio::null())
    .stderr(Stdio::piped());
    let out = cmd.output().expect("ffmpeg");
    assert!(
        out.status.success(),
        "{}",
        String::from_utf8_lossy(&out.stderr)
    );
}

/// Un sinus de 1 kHz de niveau `base`, avec un clic de 1 ms à pleine échelle toutes les
/// `period` secondes : intégré très bas, crête à 0 dBFS (le cas « au mieux »).
fn clicks(base: f64, period: f64, seconds: f64) -> String {
    format!(
        "aevalsrc=({base}+0.99*lt(mod(t\\,{period})\\,0.001))*sin(2*PI*1000*t):s=44100:d={seconds}"
    )
}

const PAD: &str = "[0:a]adelay=400:all=1,apad=pad_dur=0.4[out]";
const SHORT_PAD: &str = "[0:a]adelay=100:all=1,apad=pad_dur=0.1[out]";
const F32: [&str; 2] = ["-c:a", "pcm_f32le"];
const AAC: [&str; 2] = ["-c:a", "aac"];

/// Un témoin synthétique : nom, fichier, et s'il est « au mieux » sur le code d'avant.
struct Witness {
    name: &'static str,
    path: PathBuf,
    at_best: bool,
}

/// Octets du passage 0 qui changent par Q2 seul (gain décidé sur le diagnostic).
const Q2_BYTES_CHANGED_AT_PASS_0: &[&str] = &["short-300ms-q35"];

fn synthetic(dir: &Path, ffmpeg: &Path) -> Vec<Witness> {
    let make =
        |name: &'static str, ext: &str, source: String, graph: &str, tail: &[&str], at_best| {
            let path = dir.join(format!("{name}.{ext}"));
            lavfi(ffmpeg, &path, &source, graph, tail);
            Witness {
                name,
                path,
                at_best,
            }
        };
    vec![
        // Intégré -29 LUFS, crête 0 dBFS : la prévision reste à -29,5 LUFS.
        make(
            "best-effort-q45",
            "wav",
            clicks(0.0056, 0.5, 10.0),
            PAD,
            &F32,
            true,
        ),
        make(
            "best-effort-q40",
            "wav",
            clicks(0.01, 0.5, 10.0),
            PAD,
            &F32,
            true,
        ),
        // La prévision est à -22,5 LUFS : sous la fenêtre de 2,5 LU.
        make(
            "best-effort-q35",
            "wav",
            clicks(0.0178, 0.5, 10.0),
            PAD,
            &F32,
            true,
        ),
        // Conteneur non MP3.
        make(
            "best-effort-q35-m4a",
            "m4a",
            clicks(0.0178, 0.5, 10.0),
            PAD,
            &AAC,
            true,
        ),
        make(
            "best-effort-q45-m4a",
            "m4a",
            clicks(0.0056, 0.5, 10.0),
            PAD,
            &AAC,
            true,
        ),
        // Son court (0,3 s de contenu) à silences de bord numériques de 0,1 s : bords nets, sans
        // gigue de seuil d'une plateforme à l'autre ; trois clics à pleine échelle, le limiteur
        // tient la crête.
        make(
            "short-300ms-q35",
            "wav",
            clicks(0.0178, 0.1, 0.3),
            SHORT_PAD,
            &F32,
            true,
        ),
    ]
}

fn shared(id: &str) -> Witness {
    let path = shared_set()
        .iter()
        .find(|item| item.id == id)
        .unwrap_or_else(|| panic!("témoin {id}"))
        .path
        .clone();
    Witness {
        name: Box::leak(id.to_string().into_boxed_str()),
        path,
        at_best: false,
    }
}

fn context(ffmpeg: &Path) -> AnalysisContext {
    AnalysisContext::new(ffmpeg.to_path_buf())
}

/// Les membres d'un ZIP, octet par octet.
fn members(zip: &Path) -> BTreeMap<String, Vec<u8>> {
    let mut archive = ::zip::ZipArchive::new(std::fs::File::open(zip).unwrap()).unwrap();
    let mut out = BTreeMap::new();
    for index in 0..archive.len() {
        let mut file = archive.by_index(index).unwrap();
        if file.is_dir() {
            continue;
        }
        let mut bytes = Vec::new();
        std::io::Read::read_to_end(&mut file, &mut bytes).unwrap();
        out.insert(file.name().replace('\\', "/"), bytes);
    }
    out
}

/// Corrige un pack une fois, puis le rouvre (ZIP réellement écrit, `AnalysisContext` neuf).
/// `settle_by` : la réouverture au plus tard où le pack est stable. Avant elle, une réouverture
/// peut proposer des corrections automatiques (elles sont appliquées), mais toute correction de
/// volume doit rapprocher le son de la fenêtre d'au moins 0,5 LU selon la sortie prévue. À la
/// réouverture stable puis aux deux suivantes : aucune issue automatique, pas de pack corrigé
/// possible (`CHECKER_CORRECTION_UNAVAILABLE_PACK`), membres identiques octet par octet. Borne
/// dure : `settle_by` + 2 réouvertures.
fn assert_converges(ffmpeg: &Path, witness: &Witness, second: &Witness, settle_by: usize) {
    let name = witness.name;
    let dir = super::super::unique_pack_workspace("e43b_recorrection");
    std::fs::create_dir_all(&dir).unwrap();
    let first_name = format!("a-{}", file_name(&witness.path));
    let second_name = format!("b-{}", file_name(&second.path));
    let zip = audio_pack(
        &dir,
        "pack.zip",
        &[
            (first_name.as_str(), witness.path.clone()),
            (second_name.as_str(), second.path.clone()),
        ],
    );

    // Passage 0 : la correction attendue est proposée et appliquée.
    let ctx = context(ffmpeg);
    let report = super::super::analyze_pack_with_context(&zip, &zip, &|_| {}, &ctx);
    let announced = serde_json::to_string(&report.issues)
        .unwrap()
        .contains(codes::CHECKER_VOLUME_BEST_EFFORT)
        || serde_json::to_string(&report.issues)
            .unwrap()
            .contains(codes::CHECKER_VOLUME_ALREADY_AT_BEST);
    if witness.at_best {
        // Le témoin « au mieux » l'est sur le code d'avant : la copie de référence l'annonce.
        let old = legacy_probe::probe_audio(ffmpeg, &witness.path).unwrap();
        assert!(
            old.loudness_stays_quiet,
            "{name} : « au mieux » sur la copie de référence (prévision {:?})",
            old.predicted_lufs
        );
        eprintln!(
            "ATBEST {name}: copie de référence prévoit {:?} LUFS ; annonce du code courant : {announced}",
            old.predicted_lufs
        );
    }
    if witness.at_best {
        assert!(
            announced,
            "{name} : « au mieux » annoncé au passage 0 (BEST_EFFORT ou ALREADY_AT_BEST)"
        );
    }
    let out = dir.join("out-0");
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
    .unwrap_or_else(|err| panic!("{name} : correction du passage 0 refusée : {err}"));
    let mut current = PathBuf::from(&fixed.fixed_zip_path);
    let mut reference = members(&current);
    assert_eq!(reference.len(), 4, "{name} : histoire, jaquette, deux sons");
    if witness.at_best {
        // Octets du passage 0 : le membre contre la sortie du code d'avant (copie de référence :
        // son analyse, son plan, son gain mesuré sur sa propre chaîne).
        let analysed = legacy_probe::analyze_audio_file(
            ffmpeg,
            &witness.path,
            &file_name(&witness.path),
            "L",
            "story",
        );
        let plan = automatic_fix_plan(&analysed.0, &analysed.1);
        let old_out = dir.join("old-reference.mp3");
        legacy_probe::fix_audio_file(ffmpeg, &witness.path, &old_out, &analysed.0, plan)
            .unwrap_or_else(|err| panic!("{name} : copie de référence : {err}"));
        let stem = witness
            .path
            .file_stem()
            .unwrap()
            .to_string_lossy()
            .to_string();
        let member = reference
            .iter()
            .find(|(key, _)| key.contains(&stem))
            .unwrap_or_else(|| {
                panic!(
                    "{name} : membre corrigé introuvable : {:?}",
                    reference.keys()
                )
            });
        let same = std::fs::read(&old_out).unwrap() == *member.1;
        let member_path = dir.join("new-member.mp3");
        std::fs::write(&member_path, member.1).unwrap();
        let (old_lufs, new_lufs) = (
            probe_audio(ffmpeg, &old_out).unwrap().integrated_lufs,
            probe_audio(ffmpeg, &member_path).unwrap().integrated_lufs,
        );
        let removed_gain = analysed
            .0
            .integrated_lufs
            .zip(analysed.0.true_peak_db)
            .map(|(lufs, peak)| plan_loudness_fix(lufs, peak));
        eprintln!(
            "PASS0 {name}: octets identiques au code d'avant : {same} ; volume écrit {old_lufs:?} (d'avant) -> {new_lufs:?} LUFS ; gain d'avant {removed_gain:?}"
        );
        // Volume jugé inutile avec une autre correction : le gain du plan est appliqué comme avant
        // (octets identiques). Seule exception, voulue (Q2) : le court à bords nets, dont le gain
        // se décide sur la mesure du diagnostic et non plus avec les silences ajoutés que le
        // code d'avant mesurait : un peu moins fort (0,6 LU relevé), jamais plus de 0,7.
        if Q2_BYTES_CHANGED_AT_PASS_0.contains(&name) {
            assert!(
                !same,
                "{name} : Q2 change le gain, octets attendus différents"
            );
            let drop = old_lufs.unwrap() - new_lufs.unwrap();
            assert!(drop > 0.0 && drop <= 0.7, "{name} : écart Q2 {drop:.2} LU");
        } else {
            assert!(
                same,
                "{name} : octets du passage 0 différents du code d'avant"
            );
        }
    }

    let automatic_audio =
        |report: &super::super::ReportModel| -> Vec<(Option<String>, Option<String>, bool)> {
            report
                .issues
                .iter()
                .filter(|issue| issue.category == "audio")
                .filter(|issue| issue.fix_disposition == FixDisposition::Automatic)
                .map(|issue| {
                    (
                        issue.file_path.clone(),
                        issue.code.clone(),
                        issue.code.as_deref() == Some(codes::CHECKER_AUDIO_VOLUME),
                    )
                })
                .collect()
        };
    // Phase 1 : jusqu'à la stabilité, au plus tard à la réouverture `settle_by`.
    let mut stable_at = None;
    // Volume mesuré (LUFS du membre réellement écrit) avant la dernière re-correction, par son.
    let mut before_recorrection: BTreeMap<String, f64> = BTreeMap::new();
    let mut previous_zip: Option<PathBuf> = None;
    for pass in 1..=settle_by {
        let ctx = context(ffmpeg);
        let report = super::super::analyze_pack_with_context(&current, &current, &|_| {}, &ctx);
        // La re-correction du tour d'avant était utile en fait : le membre réécrit, mesuré à
        // part (analyse du fichier écrit, pas la prévision ni la règle qui a décidé), est plus
        // près de la fenêtre d'au moins 0,5 LU.
        for (stem, before) in std::mem::take(&mut before_recorrection) {
            let after = member_level(ffmpeg, &current, &stem, &dir);
            let gained =
                distance_to_validation_window(before) - distance_to_validation_window(after);
            eprintln!("RECORRECTION {name} {stem} avant la réouverture {pass} : {before:.2} -> {after:.2} LUFS");
            assert!(
                gained >= MIN_VOLUME_GAIN_TOWARD_WINDOW_LU,
                "{name} : {stem}, la re-correction n'a rapproché de la fenêtre que de {gained:.2} LU ({before:.2} -> {after:.2} LUFS)"
            );
        }
        let automatic = automatic_audio(&report);
        if automatic.is_empty() {
            stable_at = Some(pass);
            reference = members(&current);
            assert_unavailable(&current, &dir, &ctx, name, pass);
            break;
        }
        assert!(
            pass < settle_by,
            "{name} : pas stable à la réouverture {settle_by} : {automatic:?}"
        );
        for (file, _, _) in automatic.iter().filter(|entry| entry.2) {
            let stem = Path::new(file.as_deref().unwrap())
                .file_stem()
                .unwrap()
                .to_string_lossy()
                .to_string();
            let level = member_level(ffmpeg, &current, &stem, &dir);
            before_recorrection.insert(stem, level);
        }
        let out = dir.join(format!("out-{pass}"));
        std::fs::create_dir_all(&out).unwrap();
        let fixed = super::super::create_fixed_pack_with_context(
            &current,
            &current,
            Some(&out),
            None,
            None,
            &|_| {},
            None,
            &ctx,
        )
        .unwrap_or_else(|err| panic!("{name} : correction de la réouverture {pass} : {err}"));
        previous_zip = Some(current.clone());
        current = PathBuf::from(&fixed.fixed_zip_path);
    }
    let stable_at = stable_at.unwrap_or_else(|| panic!("{name} : jamais stable"));
    // Les membres que la dernière correction n'a pas réécrits sont ceux du ZIP d'avant, octet
    // par octet (recopie des membres intacts d'un ZIP réécrit) ; ceux qu'elle a réécrits (le son
    // re-corrigé) sont différents.
    if let Some(previous) = previous_zip {
        let (before, after) = (members(&previous), reference.clone());
        assert_eq!(
            before.keys().collect::<Vec<_>>(),
            after.keys().collect::<Vec<_>>(),
            "{name} : mêmes membres d'une correction à l'autre"
        );
        let unchanged = before.iter().filter(|(key, bytes)| after[*key] == **bytes);
        assert!(
            unchanged.count() >= 2,
            "{name} : histoire et second son recopiés à l'identique"
        );
    }
    // Phase 2 : deux réouvertures de plus. Le pack corrigé est impossible à chaque contexte neuf
    // et aucune correction automatique n'est reproposée : rien n'est réécrit, le ZIP reste le même
    // fichier octet par octet.
    let stable_bytes = std::fs::read(&current).unwrap();
    for extra in 1..=2 {
        let pass = stable_at + extra;
        let ctx = context(ffmpeg);
        let report = super::super::analyze_pack_with_context(&current, &current, &|_| {}, &ctx);
        let automatic = automatic_audio(&report);
        assert!(
            automatic.is_empty(),
            "{name} : réouverture {pass}, correction automatique reproposée après la stabilité : {automatic:?}"
        );
        assert_unavailable(&current, &dir, &ctx, name, pass);
        assert!(
            std::fs::read(&current).unwrap() == stable_bytes,
            "{name} : réouverture {pass}, le ZIP a changé"
        );
    }
    let _ = std::fs::remove_dir_all(dir);
}

/// Un pack stable ne produit plus de pack corrigé.
fn assert_unavailable(zip: &Path, dir: &Path, ctx: &AnalysisContext, name: &str, pass: usize) {
    let out = dir.join(format!("unavailable-{pass}"));
    std::fs::create_dir_all(&out).unwrap();
    match super::super::create_fixed_pack_with_context(
        zip,
        zip,
        Some(&out),
        None,
        None,
        &|_| {},
        None,
        ctx,
    ) {
        Ok(fixed) => panic!(
            "{name} : réouverture {pass}, un nouveau pack corrigé est produit : {}",
            fixed.fixed_zip_path
        ),
        Err(err) => assert!(
            err.contains(codes::CHECKER_CORRECTION_UNAVAILABLE_PACK),
            "{name} : réouverture {pass}, erreur inattendue : {err}"
        ),
    }
}

/// Volume intégré (analyse du fichier) du membre de `zip` de nom `stem`.
fn member_level(ffmpeg: &Path, zip: &Path, stem: &str, dir: &Path) -> f64 {
    let (key, bytes) = members(zip)
        .into_iter()
        .find(|(key, _)| Path::new(key).file_stem().is_some_and(|s| s == stem))
        .unwrap_or_else(|| panic!("membre {stem} absent de {}", zip.display()));
    let path = dir.join(format!("level-{}", file_name(Path::new(&key))));
    std::fs::write(&path, bytes).unwrap();
    probe_audio(ffmpeg, &path)
        .unwrap()
        .integrated_lufs
        .unwrap_or_else(|| panic!("volume de {stem} non mesurable"))
}

fn file_name(path: &Path) -> String {
    path.file_name().unwrap().to_string_lossy().to_string()
}

/// Convergence des 6 témoins « au mieux » (le court de 0,3 s compris). La sortie d'une
/// correction « au mieux » a ses crêtes ramenées au plafond du limiteur : la réouverture suivante
/// la relève vraiment (6 à 12 LU), puis le son est stable (au plus tard à la 2e réouverture, la
/// 3e pour les deux « -q45 », la 4e pour le court de 0,3 s). Chaque re-correction doit rapprocher d'au moins 0,5 LU de la
/// fenêtre ; ensuite, deux réouvertures de plus ne changent aucun membre.
#[test]
fn the_at_best_witnesses_converge_and_then_stay_identical() {
    let ffmpeg = get_ffmpeg_path().expect("FFmpeg requis");
    let dir = super::super::unique_pack_workspace("e43b_converge");
    std::fs::create_dir_all(&dir).unwrap();
    let second = shared("wav-stereo-44k");
    for witness in synthetic(&dir, &ffmpeg) {
        // Réouverture de la stabilité : 2 ; 4 pour le court de 0,3 s.
        let settle_by = match witness.name {
            "short-300ms-q35" => 4,
            _ => 2,
        };
        assert_converges(&ffmpeg, &witness, &second, settle_by);
    }
    let _ = std::fs::remove_dir_all(dir);
}

#[test]
fn a_corrected_pack_is_not_corrected_again_for_the_bound_and_edge_witnesses() {
    let ffmpeg = get_ffmpeg_path().expect("FFmpeg requis");
    let second = shared("quiet-45");
    for id in [
        "lufs-m20.0",
        "lufs-m19.5",
        "lufs-m20.5",
        "lufs-m10.0",
        "lufs-m10.5",
        "lufs-m9.5",
        "dynamic-near-ceiling",
        "edges-missing",
        "wav-stereo-48k",
        "short-350ms-edges",
        "best-effort",
    ] {
        assert_converges(&ffmpeg, &shared(id), &second, 1);
    }
}

/// La décision « pas de correction inutile » : fonction pure.
#[test]
fn a_volume_correction_is_useful_only_when_it_gets_half_a_lu_closer_to_the_window() {
    // Fenêtre de validation : -20,0 .. -10,0 LUFS.
    // Dans la fenêtre : jamais utile.
    assert!(!volume_correction_is_useful(-15.0, Some(-15.0)));
    // Rapproche de 5 LU : utile.
    assert!(volume_correction_is_useful(-30.0, Some(-25.0)));
    // Rapproche de 0,5 LU pile : utile ; de 0,4 : inutile.
    assert!(volume_correction_is_useful(-30.0, Some(-29.5)));
    assert!(!volume_correction_is_useful(-30.0, Some(-29.6)));
    // Trop fort : atténuer rapproche de la fenêtre par le haut.
    assert!(volume_correction_is_useful(-5.0, Some(-12.0)));
    assert!(!volume_correction_is_useful(-5.0, Some(-4.8)));
    // Sortie qui éloigne.
    assert!(!volume_correction_is_useful(-30.0, Some(-31.0)));
    // Aperçu impossible : la correction reste proposée, comme avant.
    assert!(volume_correction_is_useful(-30.0, None));
}

fn quiet_probe(codec: &str, predicted: f64) -> AudioProbe {
    AudioProbe {
        codec: Some(codec.into()),
        sample_rate: Some(44_100),
        channels: Some("mono".into()),
        duration_secs: Some(10.0),
        leading_silence_secs: Some(0.4),
        trailing_silence_secs: Some(0.4),
        integrated_lufs: Some(-29.0),
        true_peak_db: Some(0.0),
        predicted_lufs: Some(predicted),
        loudness_stays_quiet: true,
        volume_correction_useless: !volume_correction_is_useful(-29.0, Some(predicted)),
        ..Default::default()
    }
}

/// Le diagnostic : un volume que la correction ne rapprocherait pas de la fenêtre n'est plus une
/// correction automatique à lui seul. Seul : « déjà au mieux », aucun gain. Avec une autre
/// correction (format) : le gain du plan est appliqué comme avant, ligne « au mieux ».
#[test]
fn a_useless_volume_correction_is_announced_at_best() {
    let volume_of = |issues: &[PackValidationIssue]| {
        issues
            .iter()
            .find(|issue| issue.code.as_deref() == Some(codes::CHECKER_AUDIO_VOLUME))
            .cloned()
            .expect("volume annoncé")
    };
    // Un MP3 conforme, volume « au mieux » : plus aucune correction automatique.
    let (item, issues) = analyze_audio_probe(quiet_probe("mp3", -29.3), "quiet.mp3", "Q", "story");
    let volume = volume_of(&issues);
    assert!(!volume.auto_fix_available);
    assert_ne!(volume.fix_disposition, FixDisposition::Automatic);
    assert!(volume
        .auto_fix_description
        .as_deref()
        .is_some_and(|text| text.contains(codes::CHECKER_VOLUME_ALREADY_AT_BEST)));
    assert!(!item.auto_fix_available);
    assert!(!automatic_fix_plan(&item, &issues).has_operations());

    // Même son, correction utile (6 LU) : proposée comme avant.
    let (item, issues) = analyze_audio_probe(quiet_probe("mp3", -23.0), "quiet.mp3", "Q", "story");
    assert!(item.auto_fix_available);
    assert!(automatic_fix_plan(&item, &issues).fix_loudness);

    // Un WAV : la correction du format est proposée avec le gain du plan, comme avant ; la ligne
    // de volume, non automatique à elle seule, dit « au mieux » (vrai : le gain est appliqué).
    let (item, issues) =
        analyze_audio_probe(quiet_probe("pcm_f32le", -29.3), "quiet.wav", "Q", "story");
    assert!(item.auto_fix_available);
    let volume = volume_of(&issues);
    assert_ne!(volume.fix_disposition, FixDisposition::Automatic);
    let text = volume.auto_fix_description.as_deref().unwrap_or_default();
    assert!(text.contains(codes::CHECKER_VOLUME_BEST_EFFORT), "{text}");
    assert!(!text.contains(codes::CHECKER_VOLUME_ALREADY_AT_BEST));
    let plan = automatic_fix_plan(&item, &issues);
    assert!(plan.fix_format_or_channels && plan.fix_loudness, "{plan:?}");
}
