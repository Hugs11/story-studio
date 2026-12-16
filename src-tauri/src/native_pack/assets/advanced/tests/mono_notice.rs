//! Détection seule : mêmes packs et mêmes sons, avis commun aux quatre routes.
use super::*;
use crate::domain::project::SilenceMode;
use crate::native_pack::advanced_export::export_advanced_pack_with_cancel;
use crate::native_pack::graph_copy::graph_copy_of_project;
use crate::support::audio_norm::analysis::AnalysisContext;
use crate::support::audio_norm::mono_compat::MonoVerdict;
use crate::support::user_message::{codes, UserMessage};

fn media_members(path: &str) -> std::collections::BTreeMap<String, Vec<u8>> {
    use std::io::Read;
    let mut zip = zip::ZipArchive::new(fs::File::open(path).unwrap()).unwrap();
    let mut members = std::collections::BTreeMap::new();
    for index in 0..zip.len() {
        let mut member = zip.by_index(index).unwrap();
        if member.name().starts_with("assets/") || member.name() == "thumbnail.png" {
            let mut bytes = Vec::new();
            member.read_to_end(&mut bytes).unwrap();
            members.insert(member.name().to_string(), bytes);
        }
    }
    assert!(members.keys().any(|name| name.ends_with(".mp3")));
    members
}

#[test]
fn folding_changes_pack_bytes_in_menus_simple_graph_and_send() {
    let ffmpeg = get_ffmpeg_path().expect("ffmpeg requis");
    let scratch = Scratch::new("mono-notice");
    let source = scratch.root.join("opposed.wav");
    super::pack_audio::ffmpeg_output(
        &ffmpeg,
        &[
            "-f",
            "lavfi",
            "-i",
            "aevalsrc=0.2*sin(2*PI*997*t)|-0.2*sin(2*PI*997*t):s=48000:d=1",
            "-c:a",
            "pcm_f32le",
            source.to_str().unwrap(),
        ],
    );
    let cover = scratch.write_source("src", "cover.png", &png_bytes(320, 240, 11));
    let mut contexts = [
        AnalysisContext::new(ffmpeg.clone()),
        AnalysisContext::new(ffmpeg),
    ];
    contexts[0].mono_enabled = false;
    for kind in ["pack", "simple"] {
        for harmonize in [false, true] {
            let mut project = super::menus_pack::kind_project(kind, &source, &source, &cover);
            project.global_options.harmonize_loudness = harmonize;
            let mut before = None;
            for (index, ctx) in contexts.iter().enumerate() {
                let out = scratch.root.join(format!("{kind}-{harmonize}-{index}"));
                fs::create_dir(&out).unwrap();
                let result = crate::native_pack::generate_native_pack_v1_with_analysis(
                    &project,
                    out.to_str().unwrap(),
                    &|_| {},
                    &|| false,
                    ctx,
                )
                .unwrap();
                // Les menus tirent de nouveaux UUID de navigation à chaque
                // génération (builder/core.rs, story.rs, menu.rs), même sans
                // détecteur. Comparer tous les médias et leurs noms au bit.
                let bytes = media_members(&result.zip_path);
                if index == 0 {
                    before = Some(bytes);
                } else {
                    assert_ne!(
                        before.as_ref().unwrap(),
                        &bytes,
                        "{kind} : médias au bit, harmonisation={harmonize}"
                    );
                    assert!(!result.warnings.is_empty());
                    assert!(result
                        .warnings
                        .iter()
                        .all(|w| w.code == codes::AUDIO_MONO_FOLDED));
                }
            }
        }
    }
    let project = super::menus_pack::kind_project("pack", &source, &source, &cover);
    let graph = graph_copy_of_project(&project).unwrap();
    let mut before_graph = None;
    let mut before_send = None;
    for (index, ctx) in contexts.iter().enumerate() {
        let out = scratch.root.join(format!("graph-{index}"));
        fs::create_dir(&out).unwrap();
        let result = export_advanced_pack_with_cancel(
            &graph.payload,
            &graph.media_bindings,
            &out,
            &AdvancedAudioOptions {
                silence_mode: SilenceMode::Off,
                ..Default::default()
            },
            None,
            None,
            None,
            None,
            &|_| {},
            &|| false,
            ctx,
        )
        .unwrap();
        let bytes = fs::read(&result.zip_path).unwrap();
        if index == 0 {
            before_graph = Some(bytes);
        } else {
            assert_ne!(
                before_graph.as_ref().unwrap(),
                &bytes,
                "graphe : ZIP au bit"
            );
            assert!(!result.audio_warnings.is_empty());
            assert!(result
                .audio_warnings
                .iter()
                .all(|w| w.code == codes::AUDIO_MONO_FOLDED));
        }
        let authorized = crate::native_pack::output_identity::authorize_storyteller_path(
            Path::new(&result.zip_path),
            None,
        )
        .unwrap();
        // Les liaisons d'origine gardent ici la stéréo : route d'un pack du catalogue.
        // Le document relu porte les noms des membres exportés, pas les
        // références du graphe d'auteur.
        let document = authorized.document();
        let audio_ref = document
            .stage_nodes
            .iter()
            .find_map(|s| s.audio.value())
            .unwrap();
        let image_ref = document
            .stage_nodes
            .iter()
            .find_map(|s| s.image.value())
            .unwrap();
        let send_bindings = [binding(audio_ref, &source), binding(image_ref, &cover)];
        let plain_dir = scratch.root.join(format!("send-{index}"));
        fs::create_dir(&plain_dir).unwrap();
        let plain = crate::services::storyteller::write_plain_story_observed(
            &authorized,
            &send_bindings,
            ctx,
            &plain_dir,
            &scratch.root.join("cache"),
            &std::sync::atomic::AtomicBool::new(false),
            &mut |_| {},
        )
        .unwrap();
        let mut sounds = fs::read_dir(plain.path.join("sf/000"))
            .unwrap()
            .map(|e| fs::read(e.unwrap().path()).unwrap())
            .collect::<Vec<_>>();
        sounds.sort();
        if index == 0 {
            before_send = Some(sounds);
        } else {
            assert_ne!(
                before_send.as_ref().unwrap(),
                &sounds,
                "envoi : sons au bit"
            );
            assert!(!plain.notices.is_empty());
            assert!(plain
                .notices
                .iter()
                .all(|n| n.code == codes::AUDIO_MONO_FOLDED));
        }
    }
    let report =
        crate::support::audio_norm::measure_audio_level(&contexts[1], &source, [23; 32]).unwrap();
    assert_eq!(report.mono_notice, MonoVerdict::Fold.notice_code());
    assert!(report.mono_notice.is_some());
    // Les avis de l'envoi restent des messages typés et traduisibles.
    let notice = UserMessage::new(codes::AUDIO_MONO_FOLDED).param("label", "Titre");
    assert_eq!(
        crate::services::storyteller::send::safe_reason(notice).code,
        codes::AUDIO_MONO_FOLDED
    );
}
