use super::*;
use crate::support::user_message::{codes, UserMessage};
use image::{DynamicImage, ImageFormat, Rgb, RgbImage};
use std::io::{Cursor, Read};

#[test]
fn sanitizes_project_name_for_export_zip() {
    assert_eq!(
        sanitized_project_name("Nom de l'histoire !"),
        "Nom_de_l_histoire"
    );
    assert_eq!(
        sanitized_project_name("3+]RTL-mon_histoire(8_chapitres)[by_author_V1"),
        "3+]RTL-mon_histoire(8_chapitres)[by_author_V1"
    );
    assert_eq!(sanitized_project_name("///"), "story-studio");
}

#[test]
fn scoped_label_id_keeps_duplicate_names_distinct_when_ids_differ() {
    let mut labels = std::collections::HashSet::new();
    for index in 0..50 {
        let id = format!("story{index:03}-id");
        let label = scoped_label_id("root", &id, "Histoire");
        assert!(label.ends_with(&format!("#{id}")));
        assert!(labels.insert(label));
    }

    for (id, name) in [
        ("empty-id", ""),
        ("unicode-id", "Été nuit"),
        ("spaces-id", "  Nom avec espaces  "),
        ("special-id", "Nom / spécial ?"),
    ] {
        let label = scoped_label_id("root", id, name);
        assert!(
            labels.insert(label),
            "label should be unique for id/name pair {id:?}/{name:?}"
        );
    }
}

#[test]
fn scoped_label_id_keeps_ids_unique_beyond_first_eight_chars() {
    assert_ne!(
        scoped_label_id("root", "story-id-alpha", "Histoire"),
        scoped_label_id("root", "story-id-beta", "Histoire")
    );
}

#[test]
fn scoped_label_id_documents_empty_id_fallback() {
    assert_eq!(scoped_label_id("root", "", "  "), "root/(sans nom)");
    assert_eq!(scoped_label_id("root", "", "Histoire"), "root/Histoire");
}

#[test]
fn export_zip_path_adds_numeric_suffix_on_collision() {
    let base = std::env::temp_dir().join(format!("story_studio_export_name_test_{}", now_millis()));
    fs::create_dir_all(&base).expect("create test dir");

    let first = export_zip_path(&base, "Nom de l'histoire");
    assert_eq!(
        first.file_name().and_then(|value| value.to_str()),
        Some("Nom_de_l_histoire.zip")
    );

    fs::write(&first, b"test").expect("seed first zip");

    let second = export_zip_path(&base, "Nom de l'histoire");
    assert_eq!(
        second.file_name().and_then(|value| value.to_str()),
        Some("Nom_de_l_histoire-2.zip")
    );

    let _ = fs::remove_dir_all(base);
}

#[test]
fn output_preflight_creates_and_removes_its_probe() {
    let base = std::env::temp_dir().join(format!(
        "story_studio_output_preflight_test_{}",
        now_millis()
    ));

    preflight_output_directory(&base).expect("preflight output");

    let remaining = fs::read_dir(&base)
        .expect("read output dir")
        .collect::<Result<Vec<_>, _>>()
        .expect("collect output dir");
    assert!(remaining.is_empty());

    let _ = fs::remove_dir_all(base);
}

#[test]
fn output_preflight_reports_the_blocked_destination() {
    let base =
        std::env::temp_dir().join(format!("story_studio_output_blocked_test_{}", now_millis()));
    fs::write(&base, b"not a directory").expect("create blocking file");

    let error = preflight_output_directory(&base).expect_err("preflight should fail");

    assert!(crate::support::user_message::contains_code(
        &error,
        "EXPORT_DESTINATION_FOLDER_INACCESSIBLE"
    ));
    // Decode the transport: in raw JSON a Windows path has its separators escaped.
    let message: crate::support::user_message::UserMessage =
        serde_json::from_str(&error).expect("transport message");
    assert_eq!(
        message.params["output_dir"].as_str(),
        Some(base.display().to_string().as_str())
    );

    let _ = fs::remove_file(base);
}

#[test]
fn completed_zip_is_transferred_without_leaving_a_partial_file() {
    let base =
        std::env::temp_dir().join(format!("story_studio_zip_transfer_test_{}", now_millis()));
    let local_dir = base.join("local");
    let output_dir = base.join("output");
    fs::create_dir_all(&local_dir).expect("create local dir");
    let local_zip = local_dir.join("assembled.zip");
    let contents = b"completed local zip";
    fs::write(&local_zip, contents).expect("write local zip");

    let final_path = transfer_completed_zip(&local_zip, &output_dir, "Pack réseau", &|| false)
        .expect("transfer zip");

    assert_eq!(
        final_path.file_name().and_then(|name| name.to_str()),
        Some("Pack_réseau.zip")
    );
    assert_eq!(fs::read(&final_path).expect("read final zip"), contents);
    assert!(fs::read_dir(&output_dir)
        .expect("read output dir")
        .all(|entry| !entry
            .expect("output entry")
            .file_name()
            .to_string_lossy()
            .ends_with(".partial")));

    let _ = fs::remove_dir_all(base);
}

#[test]
fn completed_zip_transfer_preserves_an_existing_export() {
    let base =
        std::env::temp_dir().join(format!("story_studio_zip_collision_test_{}", now_millis()));
    let output_dir = base.join("output");
    fs::create_dir_all(&output_dir).expect("create output dir");
    let existing = output_dir.join("Pack.zip");
    fs::write(&existing, b"existing").expect("write existing zip");
    let local_zip = base.join("assembled.zip");
    fs::write(&local_zip, b"new").expect("write local zip");

    let final_path =
        transfer_completed_zip(&local_zip, &output_dir, "Pack", &|| false).expect("transfer zip");

    assert_eq!(
        final_path.file_name().and_then(|name| name.to_str()),
        Some("Pack-2.zip")
    );
    assert_eq!(fs::read(existing).expect("read existing zip"), b"existing");
    assert_eq!(fs::read(final_path).expect("read new zip"), b"new");

    let _ = fs::remove_dir_all(base);
}

#[test]
fn cancelled_zip_transfer_removes_the_partial_file() {
    let base = std::env::temp_dir().join(format!("story_studio_zip_cancel_test_{}", now_millis()));
    let output_dir = base.join("output");
    let local_zip = base.join("assembled.zip");
    fs::create_dir_all(&base).expect("create base dir");
    fs::write(&local_zip, vec![42_u8; 1024]).expect("write local zip");

    let error = transfer_completed_zip(&local_zip, &output_dir, "Pack", &|| true)
        .expect_err("transfer should be cancelled");

    // L'annulation est typée à la source (reprise B-01) : le transfert ne la
    // confond plus avec une panne d'écriture.
    assert_eq!(error, TransferError::Cancelled);
    let message: UserMessage = serde_json::from_str(&error.into_message()).unwrap();
    assert_eq!(message.code, codes::GENERATION_CANCELLED);
    assert_eq!(message.detail.as_deref(), Some("Génération annulée."));
    assert!(fs::read_dir(&output_dir)
        .expect("read output dir")
        .next()
        .is_none());

    let _ = fs::remove_dir_all(base);
}

#[test]
fn writes_catalog_thumbnail_as_png_even_when_source_is_jpeg() {
    let base =
        std::env::temp_dir().join(format!("story_studio_thumbnail_png_test_{}", now_millis()));
    fs::create_dir_all(&base).expect("create test dir");

    let thumbnail_source = base.join("source-thumbnail.jpg");
    let image = DynamicImage::ImageRgb8(RgbImage::from_pixel(4, 4, Rgb([12, 34, 56])));
    let mut jpeg_bytes = Vec::new();
    image
        .write_to(&mut Cursor::new(&mut jpeg_bytes), ImageFormat::Jpeg)
        .expect("encode jpeg thumbnail");
    fs::write(&thumbnail_source, jpeg_bytes).expect("write thumbnail source");

    let report = report_for(
        CanonicalProject {
            name: "Thumbnail Test".to_string(),
            project_type: "pack".to_string(),
            pack_version: 1,
            pack_description: String::new(),
            root_audio: None,
            root_image: None,
            thumbnail_image: Some(thumbnail_source.to_string_lossy().to_string()),
            night_mode_audio: None,
            night_mode_return: None,
            night_mode_home_return: None,
            native_graph: None,
            options: CanonicalOptions {
                ritual: None,
                silence_mode: crate::domain::project::SilenceMode::Off,
                harmonize_loudness: true,
                auto_next: false,
                night_mode: false,
                end_message_autoplay: true,
            },
            entries: Vec::new(),

            shared_entries: Vec::new(),
        },
        Vec::new(),
        Vec::new(),
    );
    let document = StoryDocument {
        title: Presence::Value("Thumbnail Test".to_string()),
        version: Presence::Value(1),
        description: Presence::Value(String::new()),
        format: Presence::Value("v1".to_string()),
        night_mode_available: Presence::Value(false),
        action_nodes: Vec::new(),
        stage_nodes: Vec::new(),
        uuid: Presence::Absent,
        factory_disabled: Presence::Absent,
    };

    let zip_path = write_native_pack_archive(&report, &document, &base.join("out"))
        .expect("write zip")
        .zip_path;
    let file = fs::File::open(&zip_path).expect("open generated zip");
    let mut archive = zip::ZipArchive::new(file).expect("read generated zip");
    assert!(archive.by_name("thumbnail.jpg").is_err());
    let mut thumbnail = archive.by_name("thumbnail.png").expect("thumbnail.png");
    let mut png_bytes = Vec::new();
    thumbnail
        .read_to_end(&mut png_bytes)
        .expect("read thumbnail.png");
    assert!(png_bytes.starts_with(b"\x89PNG\r\n\x1a\n"));

    let _ = fs::remove_dir_all(base);
}

/// Test de non-régression du writer Libre après l'extraction de `pack_zip`.
///
/// L'assemblage du ZIP est désormais partagé avec l'export avancé. Ce test fige
/// ce que le pack Libre contient et dans quel ordre : `story.json` d'abord, les
/// médias sous `assets/` **plats et dédupliqués par nom**, la couverture en
/// sidecar — et rien d'autre. Une modification du module commun qui changerait
/// la forme de l'archive Libre échoue ici.
#[test]
fn the_libre_archive_keeps_its_exact_shape_after_the_shared_extraction() {
    let base = std::env::temp_dir().join(format!("story_studio_libre_shape_{}", now_millis()));
    fs::create_dir_all(&base).expect("create test dir");

    let cover_source = base.join("cover.png");
    let cover = DynamicImage::ImageRgb8(RgbImage::from_pixel(4, 4, Rgb([9, 9, 9])));
    let mut png_bytes = Vec::new();
    cover
        .write_to(&mut Cursor::new(&mut png_bytes), ImageFormat::Png)
        .expect("encode cover");
    fs::write(&cover_source, png_bytes).expect("write cover source");

    // Deux rôles distincts partagent un même nom staged : l'archive n'en écrit
    // qu'un, exactement comme avant l'extraction.
    let staged = base.join("stage").join("aaaa1111.mp3");
    fs::create_dir_all(staged.parent().expect("stage dir")).expect("create stage dir");
    fs::write(&staged, b"audio-bytes").expect("write staged asset");
    let shared = |role: &str| PreparedAsset {
        role: role.to_string(),
        source_path: staged.to_string_lossy().to_string(),
        source_kind: "test".to_string(),
        staged_asset_name: "aaaa1111.mp3".to_string(),
        staged_asset_path: staged.to_string_lossy().to_string(),
        transformed: false,
        deduplicated: false,
    };

    let report = report_for(
        CanonicalProject {
            name: "Forme Libre".to_string(),
            project_type: "pack".to_string(),
            pack_version: 1,
            pack_description: String::new(),
            root_audio: None,
            root_image: None,
            thumbnail_image: Some(cover_source.to_string_lossy().to_string()),
            night_mode_audio: None,
            night_mode_return: None,
            night_mode_home_return: None,
            native_graph: None,
            options: CanonicalOptions {
                ritual: None,
                silence_mode: crate::domain::project::SilenceMode::Off,
                harmonize_loudness: true,
                auto_next: false,
                night_mode: false,
                end_message_autoplay: true,
            },
            entries: Vec::new(),
            shared_entries: Vec::new(),
        },
        vec![shared("root/storyAudio"), shared("root/itemAudio")],
        Vec::new(),
    );
    let document = StoryDocument {
        title: Presence::Value("Forme Libre".to_string()),
        version: Presence::Value(1),
        description: Presence::Value(String::new()),
        format: Presence::Value("v1".to_string()),
        night_mode_available: Presence::Value(false),
        action_nodes: Vec::new(),
        stage_nodes: Vec::new(),
        uuid: Presence::Absent,
        factory_disabled: Presence::Absent,
    };

    let zip_path = write_native_pack_archive(&report, &document, &base.join("out"))
        .expect("write zip")
        .zip_path;
    assert_eq!(
        zip_path.file_name().and_then(|name| name.to_str()),
        Some("Forme_Libre.zip"),
        "le nom d'archive reste celui du projet assaini"
    );

    let file = fs::File::open(&zip_path).expect("open generated zip");
    let mut archive = zip::ZipArchive::new(file).expect("read generated zip");
    let names: Vec<String> = (0..archive.len())
        .map(|index| archive.by_index(index).expect("entry").name().to_string())
        .collect();
    assert_eq!(
        names,
        vec![
            "story.json".to_string(),
            "assets/aaaa1111.mp3".to_string(),
            "thumbnail.png".to_string(),
        ],
        "ordre et contenu exacts de l'archive Libre"
    );

    let mut asset_bytes = Vec::new();
    archive
        .by_name("assets/aaaa1111.mp3")
        .expect("asset")
        .read_to_end(&mut asset_bytes)
        .expect("read asset");
    assert_eq!(asset_bytes, b"audio-bytes");

    let _ = fs::remove_dir_all(base);
}

#[test]
fn processed_audio_output_name_stays_short_for_deep_roles() {
    let role = "root/Deep Path Pack#packid01/Level 01 Branch#branch01/Level 02 Branch#branch02/Level 03 Branch#branch03/Level 04 Branch#branch04/deep-audio-item#asset001/storyAudio";
    let output_name = processed_audio_output_name(role);

    assert!(output_name.ends_with(".mp3"));
    assert!(output_name.len() < 120);
    assert!(!output_name.contains('/'));
    assert!(!output_name.contains('\\'));
}

#[test]
fn detects_native_compatible_mp3_header() {
    let compatible = [0xff, 0xfb, 0x90, 0xc0];
    let stereo = [0xff, 0xfb, 0x90, 0x00];
    let forty_eight_khz = [0xff, 0xfb, 0x94, 0xc0];

    assert!(mp3_header_is_native_compatible(&compatible));
    assert!(!mp3_header_is_native_compatible(&stereo));
    assert!(!mp3_header_is_native_compatible(&forty_eight_khz));
}

#[test]
fn detects_mp3_frame_after_id3_header() {
    let mut bytes = b"ID3\x04\0\0\0\0\0\x05abcde".to_vec();
    bytes.extend_from_slice(&[0xff, 0xfb, 0x90, 0xc0]);

    assert!(mp3_header_is_native_compatible(&bytes));
}

#[test]
fn builds_audio_filters_with_shared_normalizer() {
    let no_silence = CanonicalOptions {
        ritual: None,
        silence_mode: crate::domain::project::SilenceMode::Off,
        harmonize_loudness: true,
        auto_next: false,
        night_mode: false,
        end_message_autoplay: true,
    };
    let with_silence = CanonicalOptions {
        ritual: None,
        silence_mode: crate::domain::project::SilenceMode::Add,
        harmonize_loudness: true,
        auto_next: false,
        night_mode: false,
        end_message_autoplay: true,
    };

    assert_eq!(audio_filters(&no_silence), "aformat=channel_layouts=mono");
    assert_eq!(
        audio_filters(&with_silence),
        "aformat=channel_layouts=mono,adelay=400,apad=pad_dur=0.4"
    );
}

#[test]
fn builds_audio_filters_with_gain_limiter_before_silence() {
    let with_silence = CanonicalOptions {
        ritual: None,
        silence_mode: crate::domain::project::SilenceMode::Add,
        harmonize_loudness: true,
        auto_next: false,
        night_mode: false,
        end_message_autoplay: true,
    };

    assert_eq!(
        audio_filters_with_action(
            &with_silence,
            crate::support::audio_norm::EDGE_SILENCE_SEC,
            &crate::support::audio_norm::LoudnessAction::GainLimit {
                gain_db: 4.0,
                expected_limiting_db: 2.0,
            },
        ),
        "aformat=channel_layouts=mono,volume=4dB,alimiter=limit=0.794328:level=disabled,adelay=400,apad=pad_dur=0.4"
    );
}

#[test]
fn builds_audio_filters_with_configured_silence_duration() {
    let with_silence = CanonicalOptions {
        ritual: None,
        silence_mode: crate::domain::project::SilenceMode::Add,
        harmonize_loudness: true,
        auto_next: false,
        night_mode: false,
        end_message_autoplay: true,
    };

    assert_eq!(
        audio_filters_with_duration(&with_silence, 1.0),
        "aformat=channel_layouts=mono,adelay=1000,apad=pad_dur=1"
    );
}

#[test]
fn generation_result_serializes_the_frontend_warning_contract() {
    let value = serde_json::to_value(NativePackGenerationResult {
        zip_path: "/tmp/pack.zip".to_string(),
        warnings: vec![NativeGenerationWarning {
            code: "AUDIO_STRONG_LIMITING".to_string(),
            role: "root/Histoire#id/storyAudio".to_string(),
            label: "Histoire".to_string(),
            message: "Traitement audio fort.".to_string(),
            initial_integrated_lufs: Some(-32.0),
            final_integrated_lufs: Some(-14.2),
            gain_db: 18.0,
            expected_limiting_db: 20.0,
        }],
        gate_observations: Vec::new(),
        // Un témoin interne rempli : il ne doit laisser aucune clé dans le contrat.
        outputs: crate::native_pack::ExecutorOutputs::forged(["ab".repeat(32)]),
    })
    .expect("serialize generation result");

    assert_eq!(value["zipPath"], "/tmp/pack.zip");
    assert_eq!(value["warnings"][0]["code"], "AUDIO_STRONG_LIMITING");
    assert_eq!(value["warnings"][0]["finalIntegratedLufs"], -14.2);
    assert_eq!(value["warnings"][0]["expectedLimitingDb"], 20.0);
    // Le résultat porte les observations, vides comprises : une clé
    // absente ferait lire « aucun contrôle branché » là où il n'y a rien à dire.
    assert_eq!(value["gateObservations"], serde_json::json!([]));
    let mut keys: Vec<&String> = value.as_object().unwrap().keys().collect();
    keys.sort();
    assert_eq!(keys, ["gateObservations", "warnings", "zipPath"]);
}
