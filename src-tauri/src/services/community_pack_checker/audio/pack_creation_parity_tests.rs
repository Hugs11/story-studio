//! Q2 de bout en bout : pour une même source, le gain que décide la correction du vérificateur
//! et celui que décide la création d'un pack (éditeur simplifié, même moteur que les menus pour
//! la préparation des sons) sont les mêmes : volume intégré de la sortie égal à 0,01 LU près
//! (tolérance d'arrondi de la mesure), égalité exigée.
//!
//! Le rognage de sortie du vérificateur (bords après gain) diffère de celui de la création (bords
//! mesurés) quand un bord change de classe après le gain : écart antérieur à Q2, hors lot. La
//! comparaison de gain l'écarte en retirant `edges_after_gain` côté correction (`gain_only`) ;
//! un témoin à bords nets (bords mesurés et bords après gain égaux) est comparé tel quel.
//!
//! La création passe par les points d'entrée que `generate_pack` appelle (`output_identity::for_project`
//! puis `generate_with_identity`) ; la mesure est celle de l'analyse existante (`probe_audio`).

use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

use super::*;
use crate::sound_oracle::witnesses::shared_set;
use crate::support::ffmpeg::{apply_no_window, get_ffmpeg_path};

const TOLERANCE_LU: f64 = 0.01;

/// Le son court de 0,3 s à bords reconstruits : trois clics à pleine échelle (même source que le
/// témoin `short-300ms-q35` de la non-re-correction).
fn short_witness(dir: &Path, ffmpeg: &Path) -> PathBuf {
    let path = dir.join("short-300ms-q35.wav");
    let source = r"aevalsrc=(0.0178+0.99*lt(mod(t\,0.1)\,0.001))*sin(2*PI*1000*t):s=44100:d=0.3";
    let mut cmd = Command::new(ffmpeg);
    apply_no_window(&mut cmd);
    cmd.args(["-y", "-f", "lavfi", "-i", source, "-c:a", "pcm_f32le"])
        .arg(&path)
        .stdout(Stdio::null())
        .stderr(Stdio::piped());
    let out = cmd.output().expect("ffmpeg");
    assert!(
        out.status.success(),
        "{}",
        String::from_utf8_lossy(&out.stderr)
    );
    path
}

/// Un son court (0,3 s de contenu) à silences de bord numériques de 0,1 s de chaque côté : bords
/// nets, mesurés et après gain égaux, sans gigue de seuil (le sinus n'est pas à la frontière).
fn sharp_edges_witness(dir: &Path, ffmpeg: &Path) -> PathBuf {
    let path = dir.join("short-sharp-edges.wav");
    let source = r"aevalsrc=(0.0178+0.99*lt(mod(t\,0.1)\,0.001))*sin(2*PI*1000*t):s=44100:d=0.3";
    let mut cmd = Command::new(ffmpeg);
    apply_no_window(&mut cmd);
    cmd.args(["-y", "-f", "lavfi", "-i", source])
        .args([
            "-af",
            "adelay=100:all=1,apad=pad_dur=0.1",
            "-c:a",
            "pcm_f32le",
        ])
        .arg(&path)
        .stdout(Stdio::null())
        .stderr(Stdio::piped());
    let out = cmd.output().expect("ffmpeg");
    assert!(
        out.status.success(),
        "{}",
        String::from_utf8_lossy(&out.stderr)
    );
    path
}

/// Volume intégré de la sortie du vérificateur, correction de volume forcée. `gain_only` : sans bords après gain,
/// la sortie rogne les bords mesurés comme la création.
fn checker_output(ffmpeg: &Path, source: &Path, dir: &Path, gain_only: bool) -> (f64, String) {
    let (mut item, issues) = analyze_audio_file(
        ffmpeg,
        source,
        &source.file_name().unwrap().to_string_lossy(),
        "L",
        "story",
    );
    item.edges_after_gain = probe_audio(ffmpeg, source).unwrap().edges_after_gain;
    let plan = automatic_fix_plan(&item, &issues);
    assert!(plan.fix_loudness, "le témoin règle le volume : {plan:?}");
    if gain_only {
        item.edges_after_gain = None;
    }
    let out = dir.join("checker.mp3");
    fix_audio_file(ffmpeg, source, &out, &item, plan)
        .unwrap_or_else(|err| panic!("correction du vérificateur : {err}"));
    let lufs = probe_audio(ffmpeg, &out)
        .unwrap()
        .integrated_lufs
        .expect("volume de la sortie du vérificateur");
    (
        lufs,
        format!("{plan:?} ; source {:?} LUFS", item.integrated_lufs),
    )
}

/// Volume intégré du récit d'un pack créé à partir de `source`.
fn creation_output(ffmpeg: &Path, source: &Path, dir: &Path) -> f64 {
    let media = dir.join("media");
    std::fs::create_dir_all(&media).unwrap();
    let title = media.join("titre.wav");
    crate::commands::generation::ui_projects_tests::write_tone_wav(&title, 0);
    let cover = media.join("couverture.png");
    crate::commands::generation::ui_projects_tests::write_flat_png(&cover, 0);
    let mut project: serde_json::Value = serde_json::from_str(include_str!(
        "../../../../../scripts/fixtures/ui-built-projects/simple.json"
    ))
    .unwrap();
    project["rootAudio"] = title.to_string_lossy().into();
    project["rootImage"] = cover.to_string_lossy().into();
    project["thumbnailImage"] = cover.to_string_lossy().into();
    project["rootEntries"][0]["audio"] = source.to_string_lossy().into();
    let project = crate::commands::generation::parse_project_json(&project.to_string())
        .expect("projet lisible");
    let output = dir.join("sortie");
    std::fs::create_dir_all(&output).unwrap();
    let identity = crate::native_pack::output_identity::for_project(&project, None).unwrap();
    let analysis = AnalysisContext::new(ffmpeg.to_path_buf());
    let result = crate::native_pack::generate_with_identity(
        &project,
        output.to_str().unwrap(),
        &|_| {},
        &|| false,
        &identity,
        &analysis,
    )
    .unwrap_or_else(|err| panic!("création du pack refusée : {err}"));
    let pack: serde_json::Value = serde_json::from_str(
        &crate::services::pack_reader::load_pack_zip(&result.zip_path).unwrap(),
    )
    .unwrap();
    let story = pack["stageNodes"]
        .as_array()
        .and_then(|nodes| nodes.iter().find(|n| n["name"] == "histoire"))
        .unwrap_or_else(|| panic!("étape histoire : {pack:#}"));
    let asset = story["audio"].as_str().expect("audio du récit");
    let bytes = super::super::zip_doc::read_zip_entry_bytes(
        Path::new(&result.zip_path),
        &format!("assets/{asset}"),
    )
    .or_else(|_| super::super::zip_doc::read_zip_entry_bytes(Path::new(&result.zip_path), asset))
    .unwrap_or_else(|err| panic!("membre {asset} : {err}"));
    let member = dir.join("creation.mp3");
    std::fs::write(&member, bytes).unwrap();
    probe_audio(ffmpeg, &member)
        .unwrap()
        .integrated_lufs
        .expect("volume de la sortie de la création")
}

fn assert_same_volume(name: &str, source: &Path, root: &Path, ffmpeg: &Path, gain_only: bool) {
    let dir = root.join(name);
    std::fs::create_dir_all(&dir).unwrap();
    let (checker, detail) = checker_output(ffmpeg, source, &dir, gain_only);
    let creation = creation_output(ffmpeg, source, &dir);
    eprintln!("Q2 {name}: vérificateur {checker:.2} LUFS, création {creation:.2} LUFS ({detail})");
    assert!(
        (checker - creation).abs() <= TOLERANCE_LU,
        "{name} : vérificateur {checker:.2} LUFS, création {creation:.2} LUFS ({detail})"
    );
}

#[test]
fn the_checker_and_the_pack_creation_give_the_same_volume_on_a_measured_edges_witness() {
    let ffmpeg = get_ffmpeg_path().expect("FFmpeg requis");
    let root = super::super::unique_pack_workspace("e43b_q2_quiet");
    std::fs::create_dir_all(&root).unwrap();
    let path = shared_set()
        .iter()
        .find(|item| item.id == "quiet-45")
        .expect("témoin quiet-45")
        .path
        .clone();
    assert_same_volume("quiet-45", &path, &root, &ffmpeg, false);
    let _ = std::fs::remove_dir_all(&root);
}

/// Le court de 0,3 s à bords reconstruits dont les bords mesurés tiennent à la gigue du seuil :
/// seul le gain est comparé (bords après gain retirés côté correction).
#[test]
fn the_checker_and_the_pack_creation_decide_the_same_gain_on_the_short_rebuilt_edges_witness() {
    let ffmpeg = get_ffmpeg_path().expect("FFmpeg requis");
    let root = super::super::unique_pack_workspace("e43b_q2_short");
    std::fs::create_dir_all(&root).unwrap();
    let path = short_witness(&root, &ffmpeg);
    assert_same_volume("short-300ms-q35", &path, &root, &ffmpeg, true);
    let _ = std::fs::remove_dir_all(&root);
}

/// Le court à bords nets : comparé tel quel, avec ses bords après gain.
#[test]
fn the_checker_and_the_pack_creation_give_the_same_volume_on_the_short_sharp_edges_witness() {
    let ffmpeg = get_ffmpeg_path().expect("FFmpeg requis");
    let root = super::super::unique_pack_workspace("e43b_q2_sharp");
    std::fs::create_dir_all(&root).unwrap();
    let path = sharp_edges_witness(&root, &ffmpeg);
    // Les bords sont nets : mesurés près de 0,1 s, et les bords après gain sont les mêmes.
    let probe = probe_audio(&ffmpeg, &path).unwrap();
    let (lead, trail) = (
        probe.leading_silence_secs.unwrap(),
        probe.trailing_silence_secs.unwrap(),
    );
    let (gain_lead, gain_trail) = probe.edges_after_gain.expect("bords après gain");
    for (measured, expected) in [
        (lead, 0.1),
        (trail, 0.1),
        (gain_lead, lead),
        (gain_trail, trail),
    ] {
        assert!(
            (measured - expected).abs() < 0.02,
            "bords nets attendus : {lead} {trail} / {gain_lead} {gain_trail}"
        );
    }
    assert_same_volume("short-sharp-edges", &path, &root, &ffmpeg, false);
    assert_same_volume("short-sharp-edges-gain-only", &path, &root, &ffmpeg, true);
    let _ = std::fs::remove_dir_all(&root);
}
