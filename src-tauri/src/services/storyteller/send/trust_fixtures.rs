//! Projets enregistrés (`.mbah`) et packs témoins de l'envoi. Les sons sont les témoins
//! partagés de l'oracle des sons ; le reste est écrit ici, octet par octet. Ce fichier est
//! copié tel quel dans la copie du code d'avant pour y relever les octets littéraux.

use serde_json::{json, Value};
use std::io::Write;
use std::path::{Path, PathBuf};

pub(super) const PACK_UUID: &str = "11111111-2222-4333-8444-555566667777";

/// Le chemin d'un témoin partagé de l'oracle des sons.
pub(super) fn witness(id: &str) -> PathBuf {
    let item = crate::sound_oracle::witnesses::shared_set()
        .iter()
        .find(|item| item.id == id)
        .unwrap_or_else(|| panic!("témoin inconnu : {id}"));
    assert!(item.failure.is_none(), "témoin {id} non reproduit");
    item.path.clone()
}

pub(super) fn write_png(path: &Path) {
    let image = image::RgbImage::from_fn(320, 240, |x, y| {
        image::Rgb([(x * 255 / 320) as u8, (y * 255 / 240) as u8, 90])
    });
    image.save(path).expect("écrire l'image de témoin");
}

fn text(path: &Path) -> String {
    path.to_string_lossy().to_string()
}

fn saved(kind: &str, root: &Path, image: &Path, entries: Vec<Value>) -> Value {
    json!({
        "projectName": "Témoin", "projectType": kind, "authoringMode": "free", "schemaVersion": 4,
        "packMetadata": {"uuid": PACK_UUID, "version": 1, "description": ""},
        "rootAudio": text(root), "rootImage": text(image), "thumbnailImage": text(image),
        "nightModeAudio": null, "nightModeReturn": null, "nightModeHomeReturn": null,
        "globalOptions": {
            "autoNext": false, "nightMode": false, "endMessageAutoplay": true, "endNode": false,
            "silenceMode": "off", "harmonizeLoudness": false
        },
        "rootEntries": entries,
    })
}

/// Projet par menus (`pack`) ou Simplifié (`simple`) : une histoire par son, qui sert à la
/// fois de titre et d'histoire ; `root` est l'accueil du pack.
pub(super) fn menus_project(kind: &str, root: &Path, sounds: &[&Path], image: &Path) -> Value {
    let entries = sounds
        .iter()
        .enumerate()
        .map(|(index, sound)| {
            json!({
                "id": format!("story-{index}"), "type": "story", "name": format!("Histoire {index}"),
                "audio": text(sound), "itemAudio": text(sound),
                "itemImage": text(image), "image": text(image),
            })
        })
        .collect();
    saved(kind, root, image, entries)
}

/// Projet agrégé : un pack ZIP existant inclus tel quel, et un son racine.
pub(super) fn aggregate_project(root: &Path, zip: &Path, image: &Path) -> Value {
    saved(
        "pack",
        root,
        image,
        vec![json!({"id": "zip-0", "type": "zip", "name": "Inclus", "zipPath": text(zip)})],
    )
}

/// Pack ZIP minimal : entrée (`audios[0]`), liste (`audios[1]`), puis une histoire par son
/// restant. Les sons sont mis tels quels.
pub(super) fn included_pack(dir: &Path, name: &str, audios: &[(&str, Vec<u8>)]) -> PathBuf {
    let mut stages = vec![
        json!({"uuid":"entry","name":"Entree","squareOne":true,"audio":audios[0].0,"image":null,
          "controlSettings":{"wheel":true,"ok":true,"home":false,"pause":false,"autoplay":false},
          "okTransition":{"actionNode":"root","optionIndex":0},"homeTransition":null}),
        json!({"uuid":"list","name":"Liste","squareOne":false,"audio":audios[1].0,"image":null,
          "controlSettings":{"wheel":true,"ok":true,"home":true,"pause":false,"autoplay":false},
          "okTransition":{"actionNode":"pick","optionIndex":0},"homeTransition":null}),
    ];
    let mut options = Vec::new();
    for (index, (file, _)) in audios.iter().enumerate().skip(2) {
        options.push(format!("s{index}"));
        stages.push(
            json!({"uuid":format!("s{index}"),"name":format!("Histoire {index}"),"squareOne":false,"audio":file,"image":null,
          "controlSettings":{"wheel":false,"ok":false,"home":true,"pause":true,"autoplay":false},
          "okTransition":null,"homeTransition":{"actionNode":"root","optionIndex":0}}),
        );
    }
    let story = json!({"title":name,"version":1,"format":"v1","stageNodes":stages,
        "actionNodes":[{"id":"root","options":["list"]},{"id":"pick","options":options}]});
    write_zip(
        &dir.join(format!("{name}.zip")),
        &story,
        &audios
            .iter()
            .map(|(file, bytes)| (file.to_string(), bytes.clone()))
            .collect::<Vec<_>>(),
    )
}

/// Pack de catalogue minimal : une racine (couverture et son) qui mène à une histoire.
pub(super) fn catalogue_pack(dir: &Path, sound: &[u8], image: &Path) -> PathBuf {
    let story = json!({
        "format": "v1", "version": 1, "title": "Pack catalogue",
        "stageNodes": [
            {"uuid": "5d6e7f80-9a1b-4c2d-8e3f-4a5b6c7d8e9f", "name": "Racine", "squareOne": true,
             "image": "cover.png", "audio": "root.mp3",
             "controlSettings": {"wheel": true, "ok": true, "home": false, "pause": false, "autoplay": false},
             "okTransition": {"actionNode": "7a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d", "optionIndex": 0}},
            {"uuid": "9c8b7a60-5d4e-4f3a-9b2c-1d0e9f8a7b6c", "name": "Histoire", "audio": "story.mp3",
             "controlSettings": {"wheel": false, "ok": false, "home": true, "pause": true, "autoplay": false}}
        ],
        "actionNodes": [{"id": "7a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d", "options": ["9c8b7a60-5d4e-4f3a-9b2c-1d0e9f8a7b6c"]}]
    });
    write_zip(
        &dir.join("catalogue.zip"),
        &story,
        &[
            (
                "cover.png".to_string(),
                std::fs::read(image).expect("image"),
            ),
            ("root.mp3".to_string(), sound.to_vec()),
            ("story.mp3".to_string(), sound.to_vec()),
        ],
    )
}

fn write_zip(path: &Path, story: &Value, assets: &[(String, Vec<u8>)]) -> PathBuf {
    let mut writer = zip::ZipWriter::new(std::fs::File::create(path).expect("zip"));
    let stored =
        zip::write::SimpleFileOptions::default().compression_method(zip::CompressionMethod::Stored);
    writer.start_file("story.json", stored).expect("story");
    writer
        .write_all(story.to_string().as_bytes())
        .expect("story bytes");
    for (file, bytes) in assets {
        writer
            .start_file(format!("assets/{file}"), stored)
            .expect("asset");
        writer.write_all(bytes).expect("asset bytes");
    }
    writer.finish().expect("finish");
    path.to_owned()
}

/// Projet Avancé (graphe) : l'écran d'entrée porte `audio` et `image`.
pub(super) fn graph_project(audio: &Path, image: &Path) -> Value {
    use crate::native_pack::persistence::{
        create_advanced_document, decode_authoring_payload, encode_authoring_payload,
        AdvancedMediaBinding, MediaBindingStatus,
    };
    use crate::native_pack::Presence;
    let mut next = 0x4000_0000_u128;
    let mut draw = || {
        next += 1;
        let mut bytes = [0_u8; 16];
        bytes.copy_from_slice(&next.to_be_bytes());
        bytes[6] = (bytes[6] & 0x0f) | 0x40;
        bytes[8] = (bytes[8] & 0x3f) | 0x80;
        uuid::Uuid::from_bytes(bytes)
    };
    let created = create_advanced_document("Témoin graphe", &mut draw).expect("document créé");
    let mut decoded = decode_authoring_payload(&created).expect("document relu");
    let entry = &mut decoded.document.stage_nodes[0];
    entry.control_settings.value_mut().expect("contrôles").ok = Presence::Value(false);
    entry.audio = Presence::Value("titre.wav".to_string());
    entry.image = Presence::Value("image.png".to_string());
    let payload = encode_authoring_payload(&decoded).expect("charge réencodée");
    let bind = |asset_ref: &str, path: &Path| {
        serde_json::to_value(AdvancedMediaBinding {
            asset_ref: asset_ref.to_string(),
            path: Some(text(path)),
            status: MediaBindingStatus::Resolved,
        })
        .expect("liaison")
    };
    json!({
        "schemaVersion": 4, "authoringMode": "advanced", "projectType": "advanced",
        "projectName": "Témoin", "packMetadata": {"uuid": PACK_UUID, "version": 1, "description": ""},
        "rootEntries": [],
        "globalOptions": {"silenceMode": "normalize", "harmonizeLoudness": true},
        "authoring": {"payload": payload, "mediaBindings": [bind("titre.wav", audio), bind("image.png", image)]},
    })
}

/// Écrit le projet dans un dossier neuf de `dir` et rend le chemin du fichier.
pub(super) fn save(dir: &Path, name: &str, project: &Value) -> PathBuf {
    let folder = dir.join(format!("{name}-saved"));
    std::fs::create_dir_all(&folder).expect("dossier du projet");
    let file = folder.join("Temoin.mbah");
    std::fs::write(&file, serde_json::to_vec_pretty(project).expect("json")).expect("projet");
    file
}
