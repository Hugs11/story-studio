//! Menus et Simplifié, au niveau du pack et sans dépendre de l'encodeur : le membre
//! audio copié est égal, octet pour octet, à la copie sans ID3 de la source ; un seul
//! membre par contenu ; des noms en `.mp3` ; chaque rôle désigne le membre de son propre
//! contenu, et le même membre pour deux rôles qui partagent un fichier. L'attente vient de `copy_mp3_without_id3`, jamais d'une table.

use serde_json::{json, Value};

use super::pack_audio::mono;
use super::*;
use crate::domain::project::Project;
use crate::native_pack::assets::audio::copy_mp3_without_id3;
use crate::native_pack::generate_native_pack_v1_with_cancel;

pub(super) fn kind_project(
    kind: &str,
    shared_mp3: &Path,
    story_audio: &Path,
    image: &Path,
) -> Project {
    let entries: Vec<_> = (0..2)
        .map(|index| {
            json!({
                "id": format!("story-{index}"), "type": "story", "name": format!("Histoire {index}"),
                "audio": story_audio, "itemAudio": shared_mp3, "itemImage": image, "image": image,
            })
        })
        .collect();
    serde_json::from_value(json!({
        "name": "Membres", "projectType": kind, "packUuid": ENTRY, "packVersion": 1,
        "rootAudio": shared_mp3, "rootImage": image, "thumbnailImage": image,
        "rootEntries": entries,
        "globalOptions": {"silenceMode": "off", "harmonizeLoudness": false, "autoNext": false, "nightMode": false},
    }))
    .unwrap()
}

fn collect_audio(value: &Value, found: &mut Vec<String>) {
    match value {
        Value::Object(map) => {
            for (key, inner) in map {
                match (key.as_str(), inner) {
                    ("audio", Value::String(name)) => found.push(name.clone()),
                    _ => collect_audio(inner, found),
                }
            }
        }
        Value::Array(items) => items.iter().for_each(|item| collect_audio(item, found)),
        _ => {}
    }
}

/// Les sons des nœuds d'étape : racine et titres (qui permettent « ok ») d'un côté,
/// histoires (qui permettent « pause ») de l'autre.
fn roles(document: &Value) -> (Vec<String>, Vec<String>) {
    let (mut roots, mut stories) = (Vec::new(), Vec::new());
    for node in document["stageNodes"].as_array().unwrap() {
        let audio = node["audio"].as_str().unwrap().to_owned();
        if node["controlSettings"]["pause"] == json!(true) {
            stories.push(audio);
        } else {
            roots.push(audio);
        }
    }
    (roots, stories)
}

#[test]
fn a_copied_member_is_the_source_frames_and_shared_files_share_one_member() {
    let Some(ffmpeg) = ffmpeg_or_skip("menus_pack") else {
        return;
    };
    let scratch = Scratch::new("menus-pack");
    let image = scratch.write_source("src", "cover.png", &png_bytes(320, 240, 11));
    // MP3 conforme portant ID3v2 et ID3v1 : copié sans ses étiquettes.
    let mp3 = mono(&ffmpeg, &scratch.sources(), "copy_src", "", false);
    let wav = scratch.write_source("src", "tone.wav", &wav_bytes(&tone(440.0, 0.6, 0.5)));
    let expected_copy = scratch.root.join("expected-copy.mp3");
    copy_mp3_without_id3(&mp3, &expected_copy).unwrap();
    let expected_copy = std::fs::read(&expected_copy).unwrap();
    assert_ne!(
        expected_copy,
        std::fs::read(&mp3).unwrap(),
        "étiquettes retirées"
    );

    for kind in ["pack", "simple"] {
        let out = scratch.root.join(format!("out-{kind}"));
        std::fs::create_dir_all(&out).unwrap();
        let result = generate_native_pack_v1_with_cancel(
            &kind_project(kind, &mp3, &wav, &image),
            out.to_str().unwrap(),
            &|_| {},
            &|| false,
        )
        .unwrap_or_else(|error| panic!("{kind} : {error}"));
        let mut archive =
            zip::ZipArchive::new(std::fs::File::open(&result.zip_path).unwrap()).unwrap();
        let sounds: Vec<String> = archive
            .file_names()
            .filter(|name| {
                name.starts_with("assets/") && !name.ends_with(".png") && !name.ends_with(".bmp")
            })
            .map(str::to_owned)
            .collect();
        let audio_members: Vec<&String> = sounds
            .iter()
            .filter(|name| name.ends_with(".mp3"))
            .collect();
        assert_eq!(
            audio_members.len(),
            2,
            "{kind} : un membre par contenu : {sounds:?}"
        );
        assert!(
            sounds.iter().all(|name| name.ends_with(".mp3")),
            "{kind} : {sounds:?}"
        );
        let mut copied = 0;
        let mut copied_name: Option<String> = None;
        for name in &audio_members {
            let mut bytes = Vec::new();
            std::io::Read::read_to_end(&mut archive.by_name(name).unwrap(), &mut bytes).unwrap();
            if bytes == expected_copy {
                copied += 1;
                copied_name = Some((*name).clone());
            }
        }
        assert_eq!(
            copied, 1,
            "{kind} : le membre copié égale la source sans ID3"
        );
        let mut story = String::new();
        std::io::Read::read_to_string(&mut archive.by_name("story.json").unwrap(), &mut story)
            .unwrap();
        let document: Value = serde_json::from_str(&story).unwrap();
        let mut referenced = Vec::new();
        collect_audio(&document, &mut referenced);
        let names: std::collections::BTreeSet<&str> =
            referenced.iter().map(String::as_str).collect();
        assert_eq!(names.len(), 2, "{kind} : {referenced:?}");
        // Chaque rôle désigne le membre de son contenu : celui dont les octets sont la
        // source sans ID3 pour le MP3 (racine et titres), l'autre pour le WAV (histoires).
        let copied_member = copied_name.expect("membre copié");
        let encoded_member = audio_members
            .iter()
            .find(|name| ***name != copied_member)
            .expect("membre encodé");
        let (root_audio, story_audio) = roles(&document);
        let short = |member: &str| member.strip_prefix("assets/").unwrap().to_owned();
        assert!(
            root_audio.iter().all(|name| *name == short(&copied_member)),
            "{kind} : racine et titres : {root_audio:?}"
        );
        assert!(
            story_audio
                .iter()
                .all(|name| *name == short(encoded_member)),
            "{kind} : histoires : {story_audio:?}"
        );
        // Le Simplifié ne garde que la première histoire : cover + une histoire.
        let (roots, stories) = if kind == "pack" { (3, 2) } else { (1, 1) };
        assert_eq!(
            (root_audio.len(), story_audio.len()),
            (roots, stories),
            "{kind}"
        );
    }
}

#[test]
fn simple_roles_sharing_one_file_share_one_member() {
    let Some(ffmpeg) = ffmpeg_or_skip("menus_pack_shared") else {
        return;
    };
    let scratch = Scratch::new("menus-pack-shared");
    let image = scratch.write_source("src", "cover.png", &png_bytes(320, 240, 11));
    let mp3 = mono(&ffmpeg, &scratch.sources(), "copy_src", "", false);
    let expected_copy = scratch.root.join("expected-copy.mp3");
    copy_mp3_without_id3(&mp3, &expected_copy).unwrap();
    let expected_copy = std::fs::read(&expected_copy).unwrap();
    // Le même fichier pour la racine et pour l'histoire du Simplifié.
    let out = scratch.root.join("out");
    std::fs::create_dir_all(&out).unwrap();
    let result = generate_native_pack_v1_with_cancel(
        &kind_project("simple", &mp3, &mp3, &image),
        out.to_str().unwrap(),
        &|_| {},
        &|| false,
    )
    .unwrap();
    let mut archive = zip::ZipArchive::new(std::fs::File::open(&result.zip_path).unwrap()).unwrap();
    let members: Vec<String> = archive
        .file_names()
        .filter(|name| name.starts_with("assets/") && name.ends_with(".mp3"))
        .map(str::to_owned)
        .collect();
    assert_eq!(
        members.len(),
        1,
        "un seul membre pour un seul contenu : {members:?}"
    );
    let mut bytes = Vec::new();
    std::io::Read::read_to_end(&mut archive.by_name(&members[0]).unwrap(), &mut bytes).unwrap();
    assert_eq!(bytes, expected_copy, "copie de la source sans ID3");
    let mut story = String::new();
    std::io::Read::read_to_string(&mut archive.by_name("story.json").unwrap(), &mut story).unwrap();
    let (root_audio, story_audio) = roles(&serde_json::from_str(&story).unwrap());
    let member = members[0].strip_prefix("assets/").unwrap();
    assert_eq!(
        (root_audio, story_audio),
        (vec![member.to_owned()], vec![member.to_owned()])
    );
}
