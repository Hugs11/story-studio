//! Parité des membres : A de aa0fcbae exécutée, pas de valeurs issues de la candidate.
use super::*;
use crate::domain::project::SilenceMode;
use crate::sound_oracle::witnesses::shared_set;
use crate::support::audio_norm::analysis::AnalysisContext;
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::io::Read;

// Le constructeur menus tire ses UUID de navigation à chaque génération,
// même sur aa0fcbae. Seuls ces identifiants et leurs références sont renommés ;
// tous les autres champs de story.json restent comparés. Les autres membres
// (médias, recette, vignette) sont hachés sur leurs octets bruts.
fn stable_story(bytes: &[u8]) -> Vec<u8> {
    use serde_json::value::RawValue;
    type Object<'a> = BTreeMap<&'a str, &'a RawValue>;
    let text = std::str::from_utf8(bytes).unwrap();
    let story: Object<'_> = serde_json::from_str(text).unwrap();
    assert_eq!(
        serde_json::from_str::<String>(story["uuid"].get()).unwrap(),
        ENTRY
    );
    let stages: Vec<Object<'_>> = serde_json::from_str(story["stageNodes"].get()).unwrap();
    let actions: Vec<Object<'_>> = serde_json::from_str(story["actionNodes"].get()).unwrap();
    let mut ids = BTreeMap::new();
    for (kind, key, nodes) in [
        ("stageNodes", "uuid", &stages),
        ("actionNodes", "id", &actions),
    ] {
        for (index, node) in nodes.iter().enumerate() {
            let id: String = serde_json::from_str(node[key].get()).unwrap();
            if id != ENTRY {
                uuid::Uuid::parse_str(&id).unwrap();
                assert!(ids.insert(id, format!("{kind}-{index}")).is_none());
            }
        }
    }
    let mut replacements = Vec::new();
    let mut rename = |raw: &RawValue| {
        let id: String = serde_json::from_str(raw.get()).unwrap();
        if let Some(stable) = ids.get(&id) {
            // RawValue emprunte le texte initial : seuls ces intervalles sont remplacés.
            let at = raw.get().as_ptr() as usize - text.as_ptr() as usize;
            replacements.push((at, raw.get().len(), serde_json::to_string(stable).unwrap()));
        }
    };
    for stage in &stages {
        rename(stage["uuid"]);
        for key in ["okTransition", "homeTransition"] {
            if let Some(raw) = stage.get(key).filter(|raw| raw.get() != "null") {
                let transition: Object<'_> = serde_json::from_str(raw.get()).unwrap();
                rename(transition["actionNode"]);
            }
        }
    }
    for action in &actions {
        rename(action["id"]);
        let options: Vec<&RawValue> = serde_json::from_str(action["options"].get()).unwrap();
        for option in options {
            if option.get() != "null" {
                rename(option);
            }
        }
    }
    replacements.sort_by_key(|(at, _, _)| *at);
    let mut stable = text.to_string();
    for (at, len, replacement) in replacements.into_iter().rev() {
        stable.replace_range(at..at + len, &replacement);
    }
    stable.into_bytes()
}

#[test]
fn e48_story_comparison_preserves_raw_text_outside_navigation_ids() {
    let first = "11111111-1111-4111-8111-111111111111";
    let second = "22222222-2222-4222-8222-222222222222";
    let story = |id| {
        format!(
            r#"{{"uuid":"{ENTRY}","stageNodes":[{{"uuid":"{id}","name":"a/b","okTransition":{{"actionNode":"{id}","optionIndex":0}}}}],"actionNodes":[]}}"#
        )
    };
    let original = story(first);
    let stable = stable_story(original.as_bytes());
    assert_eq!(stable, stable_story(story(second).as_bytes()));
    for changed in [
        original.replace(",", ", "),
        original.replace(r#""name":"a/b""#, r#""name":"a\/b""#),
        original.replace(r#""name":"a/b""#, &format!(r#""name":"{first}""#)),
        original.replace(r#""name":"a/b""#, r#""name":"a/b","name":"a/b""#),
        original.replace(
            &format!(r#""uuid":"{first}","name":"a/b""#),
            &format!(r#""name":"a/b","uuid":"{first}""#),
        ),
    ] {
        assert_ne!(stable, stable_story(changed.as_bytes()));
    }
    // Une chaîne hors navigation égale à un UUID ne doit pas être neutralisée.
    assert_ne!(
        stable_story(original.replace("a/b", first).as_bytes()),
        stable_story(story(second).replace("a/b", second).as_bytes()),
    );
}

fn members(path: &str) -> BTreeMap<String, String> {
    let mut archive = zip::ZipArchive::new(fs::File::open(path).unwrap()).unwrap();
    (0..archive.len())
        .map(|index| {
            let mut member = archive.by_index(index).unwrap();
            let mut bytes = Vec::new();
            member.read_to_end(&mut bytes).unwrap();
            if member.name() == "story.json" {
                bytes = stable_story(&bytes);
            }
            (
                member.name().to_string(),
                format!("{:x}", Sha256::digest(bytes)),
            )
        })
        .collect()
}

#[test]
fn e48_harmonized_menus_and_simple_pack_members_match_original_pass_a() {
    let scratch = Scratch::new("e48-packs");
    let ffmpeg = get_ffmpeg_path().unwrap();
    let image = scratch.write_source("src", "cover.png", &png_bytes(320, 240, 11));
    let source = |id| {
        let item = shared_set().iter().find(|item| item.id == id).unwrap();
        assert!(item.failure.is_none());
        item.path.clone()
    };
    // PCM mono à encoder et MP3 conforme : deux rôles, harmonisation et bords.
    let wav = source("wav-mono-44k");
    let mp3 = source("mp3-mono-44k-conforming");
    for kind in ["pack", "simple"] {
        let mut project = super::menus_pack::kind_project(kind, &mp3, &wav, &image);
        project.global_options.silence_mode = Some(SilenceMode::Normalize);
        project.global_options.harmonize_loudness = true;
        let mut captured = Vec::new();
        for reference in [true, false] {
            let mut context = AnalysisContext::new(ffmpeg.clone());
            context.reference_pass_a = reference;
            let out = scratch.root.join(format!("{kind}-{reference}"));
            fs::create_dir_all(&out).unwrap();
            let result = crate::native_pack::generate_native_pack_v1_with_analysis(
                &project,
                out.to_str().unwrap(),
                &|_| {},
                &|| false,
                &context,
            )
            .unwrap();
            captured.push((
                members(&result.zip_path),
                format!("{:?}", result.warnings),
                context.launch_count(),
            ));
        }
        assert_eq!(
            captured[0], captured[1],
            "{kind}: membres, avis et lancements"
        );
    }
}
