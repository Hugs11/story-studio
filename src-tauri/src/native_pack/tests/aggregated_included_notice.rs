//! Avis d'agrégation : un pack inclus dont des sons ne sont pas au format de la
//! Lunii reste tel quel dans le ZIP (aucun octet ne change) et le bilan dit
//! qu'ils seront convertis à l'envoi. Les entrées sont écrites en Rust, sans ffmpeg.

use super::*;
use crate::support::audio_norm::analysis::AnalysisContext;
use serde_json::json;
use sha2::{Digest, Sha256};
use std::io::Read;

const CODE: &str = "AUDIO_INCLUDED_PACK_CONVERTED";

struct Scratch(std::path::PathBuf);
impl Scratch {
    fn new() -> Self {
        let path = std::env::temp_dir().join(format!("included-notice-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&path).expect("dossier");
        Self(path)
    }
    fn path(&self) -> &Path {
        &self.0
    }
}
impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

/// MP3 de `frames` trames MPEG-1 couche III 128 kbit/s 44,1 kHz, mono ou stéréo
/// (charge quasi nulle : seuls les en-têtes comptent pour la règle de copie).
fn mp3_frames(frames: usize, mono: bool, seed: u8) -> Vec<u8> {
    let mut bytes = Vec::new();
    for index in 0..frames {
        let mut frame = vec![0_u8; 417];
        frame[..4].copy_from_slice(&[0xff, 0xfb, 0x90, if mono { 0xc0 } else { 0x00 }]);
        frame[4] = seed;
        frame[5] = index as u8;
        bytes.extend_from_slice(&frame);
    }
    bytes
}

/// WAV PCM 16 bits stéréo 48 kHz, silence : un format que l'envoi convertit.
fn wav_stereo_48k() -> Vec<u8> {
    let data = vec![0_u8; 48_000 / 10 * 4];
    let mut out = Vec::new();
    out.extend_from_slice(b"RIFF");
    out.extend_from_slice(&(36 + data.len() as u32).to_le_bytes());
    out.extend_from_slice(b"WAVEfmt ");
    out.extend_from_slice(&16_u32.to_le_bytes());
    out.extend_from_slice(&1_u16.to_le_bytes());
    out.extend_from_slice(&2_u16.to_le_bytes());
    out.extend_from_slice(&48_000_u32.to_le_bytes());
    out.extend_from_slice(&(48_000_u32 * 4).to_le_bytes());
    out.extend_from_slice(&4_u16.to_le_bytes());
    out.extend_from_slice(&16_u16.to_le_bytes());
    out.extend_from_slice(b"data");
    out.extend_from_slice(&(data.len() as u32).to_le_bytes());
    out.extend_from_slice(&data);
    out
}

/// Pack ZIP minimal : couverture (`audios[0]`), liste (`audios[1]`), puis une histoire
/// `s1…` par son restant.
fn included_pack(dir: &Path, name: &str, audios: &[(&str, Vec<u8>)]) -> String {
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
    let path = dir.join(format!("{name}.zip"));
    let mut writer = zip::ZipWriter::new(fs::File::create(&path).expect("zip"));
    let stored =
        zip::write::SimpleFileOptions::default().compression_method(zip::CompressionMethod::Stored);
    writer.start_file("story.json", stored).expect("story");
    writer
        .write_all(story.to_string().as_bytes())
        .expect("story bytes");
    for (file, bytes) in audios {
        writer
            .start_file(format!("assets/{file}"), stored)
            .expect("asset");
        writer.write_all(bytes).expect("asset bytes");
    }
    writer.finish().expect("finish");
    path.to_string_lossy().to_string()
}

/// Agrégat sans son racine : une image de couverture, puis les packs inclus.
fn aggregate_project(dir: &Path, packs: &[(&str, &str)]) -> Project {
    let image = dir.join("root.png");
    // En 4:3 : une image carrée reçoit désormais des bandes noires, ce qui n'est pas le sujet ici.
    // La vignette, écrite à sa taille d'origine, garde l'image de la référence.
    image::RgbImage::from_pixel(4, 3, image::Rgb([32, 64, 96]))
        .save(&image)
        .expect("image racine");
    let thumbnail = dir.join("thumbnail.png");
    write_test_png(&thumbnail);
    let entries: Vec<_> = packs
        .iter()
        .map(|(name, zip)| json!({"id":format!("z-{name}"),"type":"zip","name":name,"zipPath":zip}))
        .collect();
    serde_json::from_value(json!({
        "name":"Agrégat","projectType":"pack","packUuid":"aaaaaaaa-2222-4333-8444-555566667777",
        "rootImage":image,"thumbnailImage":thumbnail,
        "globalOptions":{"autoNext":false,"nightMode":false,"silenceMode":"off","harmonizeLoudness":false},
        "rootEntries":entries
    }))
    .expect("projet")
}

/// Préparation des médias seule : c'est elle qui porte les avis, et elle n'exige pas de
/// son racine (la génération complète en exige un).
fn prepare(project: &Project, analysis: &AnalysisContext) -> Vec<NativeGenerationWarning> {
    crate::native_pack::assets::pipeline::prepare_native_pack_assets_report_with_cancel(
        project,
        &|_| {},
        &|| false,
        analysis,
    )
    .expect("médias préparés")
    .warnings
}

/// Les avis du code : (libellé, `count`).
fn included_notices(warnings: &[NativeGenerationWarning]) -> Vec<(String, String)> {
    warnings
        .iter()
        .filter(|warning| warning.code == CODE)
        .map(|warning| {
            let value: serde_json::Value =
                serde_json::from_str(&warning.message).expect("message transport");
            assert_eq!(value["code"], CODE);
            assert_eq!(value["params"]["label"], warning.label.as_str());
            assert_eq!(warning.gain_db, 0.0);
            assert!(warning.initial_integrated_lufs.is_none());
            (
                warning.label.clone(),
                value["params"]["count"]
                    .as_str()
                    .expect("count")
                    .to_string(),
            )
        })
        .collect()
}

#[test]
fn an_included_pack_with_two_non_conforming_sounds_gives_one_notice_with_count_two() {
    let dir = Scratch::new();
    let zip = included_pack(
        dir.path(),
        "Mon pack",
        &[
            ("cover.mp3", mp3_frames(4, true, 1)),
            ("list.mp3", mp3_frames(4, true, 101)),
            ("a.wav", wav_stereo_48k()),
            ("b.mp3", mp3_frames(4, false, 2)),
        ],
    );
    let project = aggregate_project(dir.path(), &[("Mon pack", &zip)]);
    let warnings = prepare(&project, &AnalysisContext::for_tests());
    assert_eq!(
        included_notices(&warnings),
        [("Mon pack".to_string(), "2".to_string())]
    );
}

#[test]
fn a_fully_conforming_included_pack_gives_no_notice() {
    let dir = Scratch::new();
    let zip = included_pack(
        dir.path(),
        "Conforme",
        &[
            ("cover.mp3", mp3_frames(4, true, 1)),
            ("list.mp3", mp3_frames(4, true, 102)),
            ("a.mp3", mp3_frames(4, true, 2)),
        ],
    );
    let project = aggregate_project(dir.path(), &[("Conforme", &zip)]);
    let warnings = prepare(&project, &AnalysisContext::for_tests());
    assert!(included_notices(&warnings).is_empty());
}

#[test]
fn two_included_packs_give_two_notices_in_entry_order() {
    let dir = Scratch::new();
    let first = included_pack(
        dir.path(),
        "Premier",
        &[
            ("cover.mp3", mp3_frames(4, true, 1)),
            ("list.mp3", mp3_frames(4, true, 103)),
            ("a.wav", wav_stereo_48k()),
        ],
    );
    let second = included_pack(
        dir.path(),
        "Second",
        &[
            ("cover.mp3", mp3_frames(4, true, 3)),
            ("list.mp3", mp3_frames(4, true, 104)),
            ("a.mp3", mp3_frames(4, false, 4)),
            ("b.mp3", mp3_frames(5, false, 5)),
        ],
    );
    let project = aggregate_project(dir.path(), &[("Premier", &first), ("Second", &second)]);
    let warnings = prepare(&project, &AnalysisContext::for_tests());
    assert_eq!(
        included_notices(&warnings),
        [
            ("Premier".to_string(), "1".to_string()),
            ("Second".to_string(), "2".to_string())
        ]
    );
}

/// Limite documentée : un MP3 aux en-têtes de trames conformes mais abîmé au milieu
/// ne se voit qu'au décodage. Pas d'avis ici (aucun ffmpeg à l'agrégation) ; l'envoi
/// le réencode.
#[test]
fn a_damaged_middle_mp3_alone_gives_no_notice() {
    let dir = Scratch::new();
    let mut damaged = mp3_frames(6, true, 1);
    for byte in &mut damaged[417 * 3 + 4..417 * 4] {
        *byte = 0xa5;
    }
    let zip = included_pack(
        dir.path(),
        "Abime",
        &[
            ("cover.mp3", mp3_frames(4, true, 9)),
            ("list.mp3", mp3_frames(4, true, 105)),
            ("a.mp3", damaged),
        ],
    );
    let project = aggregate_project(dir.path(), &[("Abime", &zip)]);
    let warnings = prepare(&project, &AnalysisContext::for_tests());
    assert!(included_notices(&warnings).is_empty());
}

#[test]
fn aggregating_without_root_sound_launches_no_process() {
    let dir = Scratch::new();
    let zip = included_pack(
        dir.path(),
        "Mon pack",
        &[
            ("cover.mp3", mp3_frames(4, true, 1)),
            ("list.mp3", mp3_frames(4, true, 106)),
            ("a.wav", wav_stereo_48k()),
            ("b.mp3", mp3_frames(4, false, 2)),
        ],
    );
    let project = aggregate_project(dir.path(), &[("Mon pack", &zip)]);
    let analysis = AnalysisContext::for_tests();
    prepare(&project, &analysis);
    assert_eq!(analysis.launch_count(), 0);
}

fn sha(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

/// `story.json` à identifiants aléatoires près : chaque UUID est remplacé par son rang
/// de première apparition (parcours en ordre de clés), le reste est inchangé.
fn normalized_story(bytes: &[u8]) -> Vec<u8> {
    fn walk(value: &mut serde_json::Value, seen: &mut Vec<String>) {
        match value {
            serde_json::Value::String(text) if uuid::Uuid::parse_str(text).is_ok() => {
                let rank = seen
                    .iter()
                    .position(|known| known == text)
                    .unwrap_or_else(|| {
                        seen.push(text.clone());
                        seen.len() - 1
                    });
                *text = format!("uuid-{rank}");
            }
            serde_json::Value::Array(items) => items.iter_mut().for_each(|v| walk(v, seen)),
            serde_json::Value::Object(map) => map.values_mut().for_each(|v| walk(v, seen)),
            _ => {}
        }
    }
    let mut value: serde_json::Value = serde_json::from_slice(bytes).expect("story.json");
    // L'identité du pack est celle du projet : elle est fixe et reste lisible.
    walk(
        &mut value,
        &mut vec!["aaaaaaaa-2222-4333-8444-555566667777".to_string()],
    );
    serde_json::to_vec(&value).expect("story.json normalisé")
}

/// (nom, SHA-256) de chaque membre du ZIP, par ordre alphabétique ; `story.json` normalisé.
fn archive_listing(zip_path: &str) -> Vec<(String, String)> {
    let mut archive = zip::ZipArchive::new(fs::File::open(zip_path).expect("zip")).expect("zip");
    let mut listing = Vec::new();
    for index in 0..archive.len() {
        let mut entry = archive.by_index(index).expect("membre");
        let mut bytes = Vec::new();
        entry.read_to_end(&mut bytes).expect("octets");
        if entry.name() == "story.json" {
            bytes = normalized_story(&bytes);
        }
        listing.push((entry.name().to_string(), sha(&bytes)));
    }
    listing.sort();
    listing
}

/// Agrégat complet de deux packs inclus (couverture mono conforme, WAV stéréo 48 kHz,
/// MP3 stéréo, MP3 conforme, son partagé par les deux packs), son racine MP3 mono.
fn full_aggregate(dir: &Scratch) -> NativePackGenerationResult {
    let first = included_pack(
        dir.path(),
        "Premier",
        &[
            ("cover.mp3", mp3_frames(4, true, 1)),
            ("list.mp3", mp3_frames(4, true, 107)),
            ("a.wav", wav_stereo_48k()),
            ("b.mp3", mp3_frames(4, false, 2)),
            ("c.mp3", mp3_frames(5, true, 3)),
        ],
    );
    let second = included_pack(
        dir.path(),
        "Second",
        &[
            ("cover.mp3", mp3_frames(4, true, 1)),
            ("list.mp3", mp3_frames(4, true, 108)),
            ("d.mp3", mp3_frames(6, true, 4)),
        ],
    );
    let mut project = aggregate_project(dir.path(), &[("Premier", &first), ("Second", &second)]);
    let root = dir.path().join("root.mp3");
    fs::write(&root, mp3_frames(40, true, 7)).expect("son racine");
    project.root_audio = Some(root.to_string_lossy().to_string());
    generate_native_pack_v1_with_analysis(
        &project,
        dir.path().join("out").to_str().expect("utf8"),
        &|_| {},
        &|| false,
        &AnalysisContext::for_tests(),
    )
    .expect("agrégat généré")
}

/// Membres de l'agrégat complet de `full_aggregate` (empreintes SHA-256, ordre alphabétique,
/// `story.json` à UUID normalisés) relevés sur une copie propre de cb64763e, avant l'avis :
/// test temporaire `dump_archive_listing_for_reference` (même fixture, `eprintln!` du
/// résultat de `archive_listing`), lancé par
/// `cargo test --lib dump_archive_listing -- --nocapture` dans `src-tauri`.
/// L'avis n'ajoute aucun octet : le ZIP reste identique, WAV et MP3 stéréo compris.
const LISTING_AT_CB64763E: &[(&str, &str)] = &[
    (
        "assets/282d3be9fc8dbe2c572055fd53c4f2348d4542ee.mp3",
        "9daa506e942679854d57a44945441980b29f4628f5b693e2227032d1c4486f9b",
    ),
    (
        "assets/33e501f3db60b5cf47247aa5e5f39d9e29a0e0e1.mp3",
        "2e8c54f3dac4ca70820f6978488de7fd2ac77fdfe077f5012c98dfa0bc8a090a",
    ),
    (
        "assets/763bd39411fc12e2cc9db8f6e3a47bf0e608d74a.mp3",
        "5fa98c6e261df9bc1b9fa1d81aadcd9ae6b0ab271224f000b0da9e09ba8df341",
    ),
    (
        "assets/8d4479ad9a6c973b203277200270595a2a35859d.wav",
        "3ac1bdf363578593c029ce12bf607ba277901c9c959ad7fed11b05d0edaadb06",
    ),
    (
        "assets/8f0af65e0f31b28e4d7b626e94f9bdd18c607064.png",
        "d32fc28eada0e00aeea06bcd6f9d93c42ef390829fd9ca23979788400cdaa735",
    ),
    (
        "assets/9ef78852c3f4c456638544d3bb410a62e2f46d79.mp3",
        "78bfeff5f01475caa1ae8ebc3ecd3837d89381bfe05eb15ea56a3b6161438c54",
    ),
    (
        "assets/ad7c5f5e574ff595d8e67bc64884eb470fc38932.mp3",
        "4618e6ccfd3da1e822718aa199af7a705abe2bb539a0354867f8ed393ed58722",
    ),
    (
        "assets/d6adb8a1fdeeaeb526e1c7d6274d973949aeb257.mp3",
        "4c75abd508e350bd811f5450de266201c07454bbc9a987e1407b96922cc3523a",
    ),
    (
        "assets/f9aeae39c24f8e10ae4960bec312c0aa4fcf1fc7.mp3",
        "d524df04a8f1414171635f3bc8b8da0118bfba27dd6fa18c664f80eba6c13495",
    ),
    (
        "story.json",
        "7a47e4b6a0fbbc8e322872dcca2449c2faf2dcd36c7d3e6fdd587ac8b5ea59d1",
    ),
    (
        "thumbnail.png",
        "ce1e633830405cda6c0f0e330ff9c4a0548a0c5fc2918373328382fe69cba686",
    ),
];

#[test]
fn the_aggregated_zip_members_and_story_json_are_those_of_the_code_before_the_notice() {
    let dir = Scratch::new();
    let result = full_aggregate(&dir);
    let expected: Vec<(String, String)> = LISTING_AT_CB64763E
        .iter()
        .map(|(name, digest)| (name.to_string(), digest.to_string()))
        .collect();
    assert_eq!(archive_listing(&result.zip_path), expected);
    // Les sons non conformes y sont, tels quels : un WAV stéréo 48 kHz et deux MP3 stéréo.
    assert!(expected.iter().any(|(name, _)| name.ends_with(".wav")));
    assert_eq!(
        included_notices(&result.warnings),
        [("Premier".to_string(), "2".to_string()),]
    );
}
