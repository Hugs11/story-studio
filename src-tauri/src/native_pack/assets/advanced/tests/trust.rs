//! Confiance dans les sorties de la génération (`ExecutorOutputs`) : un son écrit par l'exécuteur
//! de cette génération est recopié sans décodage de contrôle ; tout autre son suit le chemin
//! ordinaire. Les octets produits ne changent jamais. Vrai ffmpeg, témoins partagés.

use super::*;
use crate::native_pack::assets::advanced::format::parse_mpeg_frame_header;
use crate::native_pack::assets::advanced::inventory::frames_fit_device;
use crate::native_pack::assets::advanced::plan::plan_snapshot;
use crate::native_pack::assets::advanced::report::Transformation;
use crate::native_pack::ExecutorOutputs;
use crate::sound_oracle::witnesses::shared_set;
use crate::support::audio_norm::analysis::AnalysisContext;
use sha2::{Digest, Sha256};

fn digest_of(path: &Path) -> String {
    format!("{:x}", Sha256::digest(fs::read(path).unwrap()))
}

fn witness(id: &str) -> PathBuf {
    let item = shared_set()
        .iter()
        .find(|item| item.id == id)
        .unwrap_or_else(|| panic!("témoin inconnu : {id}"));
    assert!(item.failure.is_none(), "témoin {id} non reproduit");
    item.path.clone()
}

/// Prépare un son comme l'envoi : l'octet produit, le plan, et les lancements d'analyse.
fn prepare_sound(
    ffmpeg: &Path,
    source: &Path,
    outputs: &ExecutorOutputs,
    name: &str,
) -> (Vec<u8>, Transformation, u64) {
    let scratch = Scratch::new(name);
    let ctx = AnalysisContext::new(ffmpeg.to_path_buf());
    let document = document_with(&stage(ENTRY, true, Some("sound.mp3"), None), "");
    let preparation = prepare_storyteller_assets_from_generation(
        &document,
        &[binding("sound.mp3", source)],
        &scratch.workspace(),
        ffmpeg,
        &ctx,
        outputs,
        None,
        &mut |_| {},
    )
    .expect("préparation")
    .expect("non annulée");
    let bytes = fs::read(&preparation.archive_entries[0].output_path).unwrap();
    (
        bytes,
        preparation.assets[0].transformation,
        ctx.launch_count(),
    )
}

#[test]
fn a_trusted_conforming_sound_is_copied_without_any_analysis() {
    let Some(ffmpeg) = ffmpeg_or_skip("trusted_copy") else {
        return;
    };
    let source = witness("mp3-mono-44k-conforming");
    let outputs = ExecutorOutputs::forged([digest_of(&source)]);
    let (trusted, how, launches) = prepare_sound(&ffmpeg, &source, &outputs, "trust-copy");
    assert_eq!(how, Transformation::Verbatim);
    assert_eq!(launches, 0, "aucun lancement d'analyse");
    let (ordinary, how, launches) = prepare_sound(
        &ffmpeg,
        &source,
        &ExecutorOutputs::none(),
        "trust-copy-none",
    );
    assert_eq!(how, Transformation::Verbatim);
    assert_eq!(
        launches, 1,
        "sans confiance : une passe A (le chemin d'aujourd'hui)"
    );
    assert_eq!(trusted, ordinary, "mêmes octets envoyés");
}

#[test]
fn a_forged_trust_on_a_stereo_48k_mp3_still_re_encodes_with_the_same_bytes() {
    let Some(ffmpeg) = ffmpeg_or_skip("forged_stereo_mp3") else {
        return;
    };
    let scratch = Scratch::new("forged-source");
    let stereo = scratch.root.join("stereo-48k.mp3");
    let status = std::process::Command::new(&ffmpeg)
        .args(["-hide_banner", "-nostats", "-v", "error", "-y", "-i"])
        .arg(witness("wav-stereo-48k"))
        .args([
            "-ac",
            "2",
            "-ar",
            "48000",
            "-c:a",
            "libmp3lame",
            "-b:a",
            "128k",
        ])
        .arg(&stereo)
        .status()
        .expect("ffmpeg lancé");
    assert!(status.success());
    assert!(
        !frames_fit_device(&stereo).unwrap(),
        "un MP3 stéréo 48 kHz ne tient pas sur la Lunii"
    );
    let forged = ExecutorOutputs::forged([digest_of(&stereo)]);
    let (trusted, how, launches) = prepare_sound(&ffmpeg, &stereo, &forged, "forged-stereo");
    assert_eq!(how, Transformation::Reencoded);
    assert!(launches >= 1, "le son est analysé comme avant");
    let (ordinary, _, _) = prepare_sound(
        &ffmpeg,
        &stereo,
        &ExecutorOutputs::none(),
        "forged-stereo-none",
    );
    assert_eq!(trusted, ordinary, "mêmes octets que sans confiance");
}

#[test]
fn a_known_digest_of_a_file_that_fails_the_predicate_takes_todays_path() {
    let Some(ffmpeg) = ffmpeg_or_skip("forged_wav") else {
        return;
    };
    let wav = witness("wav-stereo-48k");
    assert!(!frames_fit_device(&wav).unwrap());
    let forged = ExecutorOutputs::forged([digest_of(&wav)]);
    let (trusted, how, launches) = prepare_sound(&ffmpeg, &wav, &forged, "forged-wav");
    assert_eq!(how, Transformation::Reencoded);
    assert!(launches >= 1);
    let (ordinary, _, _) =
        prepare_sound(&ffmpeg, &wav, &ExecutorOutputs::none(), "forged-wav-none");
    assert_eq!(trusted, ordinary);
}

#[test]
fn an_unknown_digest_is_never_trusted() {
    let Some(ffmpeg) = ffmpeg_or_skip("unknown_digest") else {
        return;
    };
    let source = witness("mp3-mono-44k-conforming");
    let other = ExecutorOutputs::forged(["0".repeat(64)]);
    let (_, how, launches) = prepare_sound(&ffmpeg, &source, &other, "unknown-digest");
    assert_eq!(how, Transformation::Verbatim);
    assert_eq!(launches, 1, "empreinte inconnue : chemin d'aujourd'hui");
}

/// Le plan de confiance (`AudioVerbatim { silent: false }`) est celui que `plan_audio` rend avec
/// les options neutres pour un son `Clean` qui vérifie le prédicat : pour une sortie copiée
/// (MP3 conforme) comme pour une sortie encodée (WAV stéréo 48 kHz converti).
#[test]
fn the_trust_plan_is_the_neutral_plan_of_a_clean_sound_that_fits() {
    let Some(ffmpeg) = ffmpeg_or_skip("trust_plan") else {
        return;
    };
    let copied = witness("mp3-mono-44k-conforming");
    let scratch = Scratch::new("trust-plan");
    let document = document_with(&stage(ENTRY, true, Some("sound.mp3"), None), "");
    let encoded = prepare_storyteller_assets(
        &document,
        &[binding("sound.mp3", &witness("wav-stereo-48k"))],
        &scratch.workspace(),
        &ffmpeg,
        &AnalysisContext::new(ffmpeg.clone()),
        None,
        &mut |_| {},
    )
    .unwrap()
    .unwrap()
    .archive_entries[0]
        .output_path
        .clone();
    for (label, output) in [("copiée", copied), ("encodée", encoded)] {
        assert!(frames_fit_device(&output).unwrap(), "sortie {label}");
        let header = parse_mpeg_frame_header(&fs::read(&output).unwrap());
        let plan = plan_snapshot(
            &ffmpeg,
            &output,
            header,
            &AdvancedAudioOptions::default(),
            Duration::from_secs(60),
        )
        .expect("plan");
        assert_eq!(
            plan,
            ConversionPlan::AudioVerbatim { silent: false },
            "sortie {label}"
        );
    }
}
