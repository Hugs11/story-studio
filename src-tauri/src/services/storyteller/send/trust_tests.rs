//! Envoi d'un projet : les sons que l'exécuteur de la génération vient d'écrire sont recopiés
//! sans décodage de contrôle ; les membres d'un pack inclus, eux, passent par l'analyse comme
//! avant ; et les octets envoyés à la Lunii ne changent pas. Vrai ffmpeg, témoins partagés.

use super::trust_fixtures::*;
use super::*;
use crate::services::storyteller::oracle_route;
use crate::support::audio_norm::analysis::AnalysisContext;
use sha2::{Digest, Sha256};

#[test]
fn catalogue_mbah_menus_graph_and_zip_install_and_read_back_on_lunii_v2() {
    use crate::services::storyteller::{cipher::DeviceCipher, repatriate};
    use crate::services::storyteller_device::{self as driver, Outcome};
    use std::io::Read;

    fn contents(zip: &Path) -> (crate::native_pack::StoryDocument, Vec<String>) {
        let raw = output_identity::read_story_text(zip).unwrap();
        let document = crate::native_pack::decode_story_document(&raw)
            .unwrap()
            .document;
        let mut zip = zip::ZipArchive::new(fs::File::open(zip).unwrap()).unwrap();
        let mut assets = Vec::new();
        for i in 0..zip.len() {
            let mut member = zip.by_index(i).unwrap();
            if member.name().starts_with("assets/") && !member.is_dir() {
                let mut bytes = Vec::new();
                member.read_to_end(&mut bytes).unwrap();
                assets.push(sha256(&bytes));
            }
        }
        assets.sort();
        (document, assets)
    }

    let base = Scratch::new(&crate::support::paths::canonical_temp_dir()).unwrap();
    let sources = base.0.join("sources");
    fs::create_dir(&sources).unwrap();
    let image = sources.join("image.png");
    write_png(&image);
    let sound = sources.join("sound.wav");
    // One second of PCM: no dependency on the sound oracle's larger corpus.
    let mut wav = Vec::new();
    wav.extend(b"RIFF");
    wav.extend((36 + 44100 * 2u32).to_le_bytes());
    wav.extend(b"WAVEfmt ");
    wav.extend(16u32.to_le_bytes());
    wav.extend(1u16.to_le_bytes());
    wav.extend(1u16.to_le_bytes());
    wav.extend(44100u32.to_le_bytes());
    wav.extend(88200u32.to_le_bytes());
    wav.extend(2u16.to_le_bytes());
    wav.extend(16u16.to_le_bytes());
    wav.extend(b"data");
    wav.extend(88200u32.to_le_bytes());
    for i in 0..44100 {
        wav.extend(
            (((i as f64 * 440. * std::f64::consts::TAU / 44100.).sin() * 6000.) as i16)
                .to_le_bytes(),
        );
    }
    fs::write(&sound, &wav).unwrap();
    let selections = [
        (
            "menus",
            save(
                &sources,
                "v2-menus",
                &menus_project("pack", &sound, &[&sound], &image),
            ),
        ),
        (
            "graph",
            save(&sources, "v2-graph", &graph_project(&sound, &image)),
        ),
        ("zip", catalogue_pack(&sources, &wav, &image)),
    ];
    // Provenance: only the original fixtures above, before catalogue scanning or
    // preparation (trust_fixtures.rs read with git show b7325106:src-tauri/src/
    // services/storyteller/send/trust_fixtures.rs). Menus: accueil -> titre -> histoire,
    // playback has Pause/Home, with Home returning to the title and no auto-next.
    // Graph: the saved authoring payload;
    // ZIP: its original story.json. No generated pack is used as an oracle.
    let menus_expected: crate::native_pack::StoryDocument =
        serde_json::from_value(serde_json::json!({"stageNodes": [
            {"uuid":"cover", "squareOne":true, "audio":"sound", "image":"image",
             "controlSettings":{"wheel":true,"ok":true,"home":false,"pause":false,"autoplay":false},
             "okTransition":{"actionNode":"titles","optionIndex":0}},
            {"uuid":"title", "audio":"sound", "image":"image",
             "controlSettings":{"wheel":true,"ok":true,"home":true,"pause":false,"autoplay":false},
             "okTransition":{"actionNode":"play","optionIndex":0}},
            {"uuid":"story", "audio":"sound",
             "controlSettings":{"wheel":false,"ok":false,"home":true,"pause":true,"autoplay":false},
             "homeTransition":{"actionNode":"titles","optionIndex":0}}
        ], "actionNodes":[
            {"id":"titles","options":["title"]},
            {"id":"play","options":["story"]}
        ]}))
        .unwrap();
    let graph_source: serde_json::Value =
        serde_json::from_slice(&fs::read(&selections[1].1).unwrap()).unwrap();
    let graph_expected = crate::native_pack::persistence::decode_authoring_payload(
        graph_source["authoring"]["payload"].as_str().unwrap(),
    )
    .unwrap()
    .document;
    let zip_expected = contents(&selections[2].1).0;

    // Independent reference conversions of the ORIGINAL media, never the
    // preparation's outputs or argument builders. The 440 Hz PCM has no edge
    // silence; EBU R128 measures -18.4 LUFS, hence +4.4 dB for the graph's -14
    // LUFS target, with its requested 400 ms edges. Menus and ZIP keep the level.
    assert_eq!(
        sha256(&wav),
        "14ba18ce4132aaaf71332554c3d1376bce672a42152039163803ce020c2c5223"
    );
    let ffmpeg = crate::support::ffmpeg::get_ffmpeg_path().expect("FFmpeg requis");
    let reference_audio = |name: &str, filters: &str| {
        let output = sources.join(format!("{name}.mp3"));
        let result = std::process::Command::new(&ffmpeg)
            .args(["-y", "-i"])
            .arg(&sound)
            .args([
                "-ac",
                "1",
                "-ar",
                "44100",
                "-rematrix_maxval",
                "1.0",
                "-c:a",
                "libmp3lame",
                "-q:a",
                "5",
                "-map_metadata",
                "-1",
                "-id3v2_version",
                "0",
                "-map",
                "0:a:0",
                "-af",
                filters,
                "-f",
                "mp3",
            ])
            .arg(&output)
            .output()
            .unwrap();
        assert!(
            result.status.success(),
            "{}",
            String::from_utf8_lossy(&result.stderr)
        );
        sha256(&fs::read(output).unwrap())
    };
    let unchanged_audio = reference_audio("reference-level", "aformat=channel_layouts=mono");
    let graph_audio = reference_audio(
        "reference-graph",
        "aformat=channel_layouts=mono,volume=4.4dB,adelay=400,apad=pad_dur=0.4",
    );
    // Source gradient from write_png: R=x*255/320, G=y*255/240, B=90.
    // SHA-256 of its reference BMP: source RGB converted to luminance by image,
    // then a standalone Node calculation (minimum squared error in 16 levels,
    // BI_RLE4 shortest row packets). No application image preparation was called.
    let image_digest =
        "c2cae3288a68efdb383f162823ec353187c4a75f4a642d20057e17698e4c34f0".to_string();
    let mut media_expected = vec![image_digest.clone(), unchanged_audio];
    media_expected.sort();
    let mut graph_media_expected = vec![image_digest, graph_audio];
    graph_media_expected.sort();
    let expectations = [
        (menus_expected, media_expected.clone()),
        (graph_expected, graph_media_expected),
        (zip_expected, media_expected),
    ];
    let ctx =
        AnalysisContext::new(crate::support::ffmpeg::get_ffmpeg_path().expect("FFmpeg requis"));
    let catalogue = catalogue::CatalogueState::default();
    let store = catalogue
        .store(&base.0.join("data"), &base.0.join("catalogue-cache"))
        .unwrap();
    store.add_source(&sources, 0).unwrap();
    let receipt = store
        .start_scan(
            None,
            uuid::Uuid::new_v4().to_string(),
            store.list_sources().unwrap().sources_revision,
            base.0.join("catalogue-cache"),
            base.0.join("data"),
            Arc::new(|_, _| {}),
        )
        .unwrap();
    let started = std::time::Instant::now();
    loop {
        let progress = store.get_operation(&receipt.operation_id).unwrap();
        if !matches!(
            progress.status.as_str(),
            "queued" | "running" | "cancelling"
        ) {
            assert_eq!(progress.status, "success");
            break;
        }
        assert!(started.elapsed() < crate::test_support::timeout());
        std::thread::sleep(std::time::Duration::from_millis(5));
    }
    let app = tauri::test::mock_builder()
        .manage(catalogue)
        .manage(crate::support::audio_norm::analysis::SoundAnalysisState::with_context(ctx.clone()))
        .build(tauri::test::mock_context(tauri::test::noop_assets()))
        .unwrap();
    for ((kind, selected), (expected, expected_assets)) in selections.into_iter().zip(expectations)
    {
        let [work, scratch, plain_dir, cache] = folders(&base.0, kind);
        let cancel = AtomicBool::new(false);
        let exemplar_id = store.read_snapshot(|c| {
            c.query_row("SELECT id FROM exemplar WHERE json_extract(anchor_json, '$.path')=?1 AND retired=0",
                [selected.to_string_lossy().as_ref()], |row| row.get::<_, String>(0))
        }).unwrap();
        let selection = Selection {
            exemplar_id,
            expected_revision: store.list_sources().unwrap().catalogue_revision,
            replace: None,
        };
        let mut target = resolve_selection(&store, &[selection]).remove(0).unwrap();
        assert_eq!(target.path, selected);
        let plain = if kind == "zip" {
            write_catalogue_pack_in(&target, Some(&*store), &plain_dir, &cache, &cancel, &ctx)
        } else {
            project_plain_story(
                app.handle(),
                &store,
                &mut target,
                &scratch,
                &plain_dir,
                &cache,
                &cancel,
                AudioEdgeSilenceDefaults::default(),
                &mut |_| {},
            )
        }
        .unwrap_or_else(|error| panic!("{kind}: {error:?}"));
        let root = work.join("device");
        fs::create_dir_all(root.join(".content")).unwrap();
        let (md, _) = driver::tests::v2_md_with_key();
        fs::write(root.join(".md"), &md).unwrap();
        fs::write(root.join(".pi"), []).unwrap();
        let encrypted = DeviceCipher::for_writing(&root)
            .unwrap()
            .encrypt_story(&plain, &scratch, &cancel)
            .unwrap();
        let device = Device::open(&root, &work).unwrap();
        assert_eq!(
            device
                .apply_with_catalogue(
                    Action::Install {
                        story: encrypted,
                        position: None,
                        cancel: Arc::new(AtomicBool::new(false)),
                        progress: None
                    },
                    &NativeVolumes,
                    Some(&*store),
                )
                .unwrap(),
            Outcome::Complete,
            "{kind}"
        );
        assert_eq!(fs::read(root.join(".pi")).unwrap(), plain.uuid.as_bytes());
        let inventory = driver::inspect(&root, &NativeVolumes, Some(&*store)).unwrap();
        assert!(inventory
            .stories
            .iter()
            .any(|story| story.uuid == Some(plain.uuid) && story.complete));
        // Read the installed bytes without asking to import a second catalogue
        // copy of the very source we selected above.
        let installed = driver::story_path(&root, plain.uuid);
        let recovered = repatriate::reconstruct(
            &root,
            installed.strip_prefix(&root).unwrap(),
            plain.uuid,
            &cache,
            None,
            &cancel,
            |_| {},
        )
        .unwrap();
        let (actual, assets) = contents(&recovered);
        assert!(
            crate::native_pack::fidelity_judge::compare_documents_structural(&expected, &actual)
                .faithful,
            "{kind}"
        );
        assert_eq!(assets, expected_assets, "{kind}: media bytes");
        assert_eq!(fs::read(root.join(".md")).unwrap(), md);
    }
}

fn sha256(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

fn context() -> Option<AnalysisContext> {
    match crate::support::ffmpeg::get_ffmpeg_path() {
        Ok(path) => Some(AnalysisContext::new(path)),
        Err(error) => {
            eprintln!("[envoi] test non exécuté : FFmpeg non résolu ({error})");
            None
        }
    }
}

/// Ce qu'un envoi a écrit pour la Lunii : les membres `sf/000/*` (nom, SHA-256) et les
/// lancements d'analyse de toute la séance, génération comprise.
struct Sent {
    members: Vec<(String, String)>,
    launches: u64,
}

fn sound_members(story: &Path) -> Vec<(String, String)> {
    let mut members: Vec<(String, String)> = fs::read_dir(story.join("sf").join("000"))
        .expect("dossier des sons")
        .map(|entry| {
            let path = entry.unwrap().path();
            (
                path.file_name().unwrap().to_string_lossy().to_string(),
                sha256(&fs::read(&path).unwrap()),
            )
        })
        .collect();
    members.sort();
    members
}

/// Les sous-dossiers d'un envoi, dans `base`, sous un nom neuf.
fn folders(base: &Path, name: &str) -> [PathBuf; 4] {
    ["work", "scratch", "plain", "cache"].map(|part| {
        let dir = base.join(format!("{name}-{part}"));
        fs::create_dir_all(&dir).unwrap();
        dir
    })
}

fn send(base: &Path, project: &Path, name: &str, trusted: bool) -> Option<Sent> {
    let ctx = context()?;
    let [work, scratch, plain, cache] = folders(base, name);
    let cancel = AtomicBool::new(false);
    let send = if trusted {
        oracle_route::send_project_file
    } else {
        oracle_route::send_project_file_without_trust
    };
    let story = send(project, &work, &scratch, &plain, &cache, &cancel, &ctx)
        .unwrap_or_else(|error| panic!("envoi {name} : {error:?}"));
    Some(Sent {
        members: sound_members(&story.path),
        launches: ctx.launch_count(),
    })
}

/// La génération seule (sans relecture de l'archive) : ses lancements, et les sons écrits.
fn generated(
    base: &Path,
    project: &Path,
    name: &str,
) -> Option<(u64, crate::native_pack::ExecutorOutputs)> {
    let ctx = context()?;
    let [work, scratch, _, _] = folders(base, name);
    let (_, outputs) = oracle_route::generate_project_file(
        project,
        &work,
        &scratch,
        &AtomicBool::new(false),
        &ctx,
    )
    .unwrap_or_else(|error| panic!("génération {name} : {error:?}"));
    Some((ctx.launch_count(), outputs))
}

/// Les projets témoins dont tous les sons sont générés : menus (MP3 conforme, WAV stéréo
/// 48 kHz, son court), Simplifié et graphe.
fn generated_sound_projects(base: &Path) -> Vec<(&'static str, PathBuf)> {
    let image = base.join("image.png");
    write_png(&image);
    let (mp3, wav, short) = (
        witness("mp3-mono-44k-conforming"),
        witness("wav-stereo-48k"),
        witness("short-350ms-edges"),
    );
    vec![
        (
            "menus",
            save(
                base,
                "menus",
                &menus_project("pack", &mp3, &[&mp3, &wav, &short], &image),
            ),
        ),
        (
            "simple",
            save(
                base,
                "simple",
                &menus_project("simple", &mp3, &[&wav, &short], &image),
            ),
        ),
        ("graph", save(base, "graph", &graph_project(&wav, &image))),
    ]
}

/// Le projet agrégé du témoin 7a : un son racine, et un pack inclus qui porte un WAV stéréo
/// 48 kHz, un MP3 conforme et `mp3-damaged-middle`. Rend aussi les octets du MP3 abîmé.
fn aggregate(base: &Path) -> (PathBuf, Vec<u8>, Vec<u8>) {
    let image = base.join("image.png");
    write_png(&image);
    let conforming = fs::read(witness("mp3-mono-44k-conforming")).unwrap();
    let damaged = fs::read(witness("mp3-damaged-middle")).unwrap();
    let zip = included_pack(
        base,
        "inclus",
        &[
            ("entree.mp3", conforming.clone()),
            ("liste.mp3", conforming.clone()),
            ("stereo.wav", fs::read(witness("wav-stereo-48k")).unwrap()),
            ("propre.mp3", conforming.clone()),
            ("abime.mp3", damaged.clone()),
        ],
    );
    let project = aggregate_project(&witness("mp3-mono-44k-conforming"), &zip, &image);
    (save(base, "agrege", &project), conforming, damaged)
}

/// Relevé des membres `sf/000/*` (projet, membre, SHA-256) sur le code d'avant : commit
/// `35de1609` (`git archive`, copie `old-35de`), commande `cargo test --lib old_survey
/// -- --nocapture` (test temporaire, jamais commité, chaîne de `run()` : generate_project,
/// authorize_storyteller_path, extract_bindings, write_plain_story_observed), le 2026-11-26,
/// ffmpeg de SHA-256 `REFERENCE_FFMPEG_SHA256` (Windows x64, 8.1 essentials gyan.dev).
const REFERENCE_FFMPEG_SHA256: &str =
    "1a65d5b0b10d8d9a81d2824a3538046a40ed3607c906b335a166add87613f705";

const REFERENCE_MEMBERS: [(&str, &str, &str); 9] = [
    (
        "menus",
        "00000000",
        "e8a200fb9e5c9e78d195ea40d52749885939154d5c4cdfddd85577143f264310",
    ),
    (
        "menus",
        "00000001",
        "3d50f1de0ef51518c2daaaacb6e88c2c0b5269b78e438d505a07efe917ea2d96",
    ),
    (
        "menus",
        "00000002",
        "6fcbe4997a0fb670a108524defb783cc3dd3a52397d5664bbd85b177bb880dd9",
    ),
    (
        "simple",
        "00000000",
        "e8a200fb9e5c9e78d195ea40d52749885939154d5c4cdfddd85577143f264310",
    ),
    (
        "simple",
        "00000001",
        "3d50f1de0ef51518c2daaaacb6e88c2c0b5269b78e438d505a07efe917ea2d96",
    ),
    (
        "graph",
        "00000000",
        "0ba0b79486062545c929de7b3a838cbf1f37c37a3e7709f5909e4c877b2d29ec",
    ),
    (
        "aggregate",
        "00000000",
        "e8a200fb9e5c9e78d195ea40d52749885939154d5c4cdfddd85577143f264310",
    ),
    (
        "aggregate",
        "00000001",
        "3d50f1de0ef51518c2daaaacb6e88c2c0b5269b78e438d505a07efe917ea2d96",
    ),
    (
        "aggregate",
        "00000002",
        "60d3b88c80244c3ddf14535e1ff869a8db178655d12ebcd8a210d59c17d3bc33",
    ),
];

/// Le ffmpeg de cette machine est-il celui du relevé (identité par SHA-256) ?
fn reference_ffmpeg() -> bool {
    crate::support::ffmpeg::get_ffmpeg_path()
        .ok()
        .and_then(|path| fs::read(path).ok())
        .is_some_and(|bytes| sha256(&bytes) == REFERENCE_FFMPEG_SHA256)
}

fn base() -> Scratch {
    Scratch::new(&crate::support::paths::canonical_temp_dir()).unwrap()
}

/// Compte de lancements à l'envoi d'un projet : 0 pour les sons générés (menus, Simplifié,
/// graphe). Les lancements de l'envoi sont ceux de la séance moins ceux de la génération seule.
#[test]
fn the_sounds_a_project_send_generates_cost_no_analysis() {
    let base = base();
    for (name, project) in generated_sound_projects(&base.0) {
        let Some((generation, outputs)) = generated(&base.0, &project, &format!("{name}-gen"))
        else {
            return;
        };
        assert!(!outputs.is_empty(), "{name} : l'exécuteur a écrit des sons");
        let trusted = send(&base.0, &project, &format!("{name}-trusted"), true).unwrap();
        let ordinary = send(&base.0, &project, &format!("{name}-ordinary"), false).unwrap();
        eprintln!(
            "[envoi] {name} : génération {generation}, envoi avec confiance {}, sans {}",
            trusted.launches, ordinary.launches
        );
        assert_eq!(
            trusted.launches, generation,
            "{name} : aucun lancement d'analyse pour les sons générés"
        );
        assert!(ordinary.launches > generation, "{name} : le témoin analyse");
    }
}

/// Les octets envoyés à la Lunii ne changent pas : mêmes membres `sf/000/*` avec et sans
/// confiance, sur la même machine, pour les quatre projets témoins.
#[test]
fn the_members_sent_are_the_same_with_and_without_trust() {
    let base = base();
    let mut projects = generated_sound_projects(&base.0);
    projects.push(("aggregate", aggregate(&base.0).0));
    for (name, project) in projects {
        let Some(trusted) = send(&base.0, &project, &format!("{name}-trusted"), true) else {
            return;
        };
        let ordinary = send(&base.0, &project, &format!("{name}-ordinary"), false).unwrap();
        eprintln!("[envoi] {name} : {} membres sonores", trusted.members.len());
        assert!(!trusted.members.is_empty(), "{name}");
        assert_eq!(trusted.members, ordinary.members, "{name}");
        // Littéraux relevés sur le code d'avant : au bit près avec le ffmpeg du relevé.
        if reference_ffmpeg() {
            let wanted: Vec<(String, String)> = REFERENCE_MEMBERS
                .iter()
                .filter(|row| row.0 == name)
                .map(|row| (row.1.to_string(), row.2.to_string()))
                .collect();
            assert_eq!(trusted.members, wanted, "{name} : octets du code d'avant");
        } else {
            eprintln!("[envoi] autre ffmpeg que celui du relevé : octets comparés au même envoi sans confiance");
        }
    }
}

/// Témoin 7a : `mp3-damaged-middle` dans un pack inclus. Son empreinte n'entre pas dans les
/// sorties de l'exécuteur, le membre est réencodé à l'envoi (ses octets ne sont pas envoyés
/// tels quels), le MP3 conforme du même pack est recopié, et les membres importés passent par
/// l'analyse comme sans confiance.
#[test]
fn an_included_pack_member_is_never_trusted_and_the_damaged_one_is_re_encoded() {
    let base = base();
    let (project, conforming, damaged) = aggregate(&base.0);
    let Some((generation, outputs)) = generated(&base.0, &project, "agg-gen") else {
        return;
    };
    assert!(
        !outputs.digests().contains(&sha256(&damaged)),
        "l'empreinte du membre abîmé n'est pas une sortie de l'exécuteur"
    );
    let trusted = send(&base.0, &project, "agg-trusted", true).unwrap();
    let ordinary = send(&base.0, &project, "agg-ordinary", false).unwrap();
    let sent: Vec<&String> = trusted.members.iter().map(|(_, sha)| sha).collect();
    assert!(
        !sent.contains(&&sha256(&damaged)),
        "le membre abîmé est réencodé, pas recopié"
    );
    assert!(
        sent.contains(&&sha256(&conforming)),
        "le MP3 conforme du pack inclus est recopié"
    );
    eprintln!(
        "[envoi] agrégat : génération {generation}, envoi avec confiance {}, sans {}",
        trusted.launches, ordinary.launches
    );
    // Les membres importés sont analysés comme avant : le WAV (1) et le MP3 abîmé (2). Le MP3
    // conforme du pack a les octets du son racine, déjà analysés à la génération.
    assert_eq!(trusted.launches, ordinary.launches);
    assert!(
        trusted.launches >= generation + 3,
        "les membres importés restent analysés ({} contre {generation})",
        trusted.launches
    );
}

/// Envoi d'un pack du catalogue, MP3 conforme : un lancement d'analyse, avant comme après.
#[test]
fn a_catalogue_pack_with_a_conforming_mp3_costs_one_launch() {
    let Some(ctx) = context() else {
        return;
    };
    let base = base();
    let image = base.0.join("image.png");
    write_png(&image);
    let sound = fs::read(witness("mp3-mono-44k-conforming")).unwrap();
    let zip = catalogue_pack(&base.0, &sound, &image);
    let [_, _, plain, cache] = folders(&base.0, "catalogue");
    oracle_route::send_zip(&zip, &plain, &cache, &AtomicBool::new(false), &ctx)
        .expect("envoi du pack");
    assert_eq!(ctx.launch_count(), 1);
}

/// Les `.mp3` de l'archive, par SHA-256 de leurs octets.
fn zip_audio_digests(zip: &Path) -> std::collections::BTreeSet<String> {
    use std::io::Read;
    let mut archive = zip::ZipArchive::new(fs::File::open(zip).unwrap()).unwrap();
    let mut digests = std::collections::BTreeSet::new();
    for index in 0..archive.len() {
        let mut entry = archive.by_index(index).unwrap();
        if entry.name().starts_with("assets/") && entry.name().ends_with(".mp3") {
            let mut bytes = Vec::new();
            entry.read_to_end(&mut bytes).unwrap();
            digests.insert(sha256(&bytes));
        }
    }
    digests
}

/// L'ensemble des sorties de l'exécuteur est exactement celui des sons de l'archive : menus,
/// Simplifié et graphe (tous les sons sont générés) ; pour l'agrégat, le seul son racine, et
/// aucun membre du pack inclus (WAV, abîmé), sauf octets identiques à ceux d'une sortie.
#[test]
fn the_executor_outputs_are_exactly_the_generated_audio_members_of_the_archive() {
    let Some(ctx) = context() else {
        return;
    };
    let base = base();
    let cancel = AtomicBool::new(false);
    let mut projects = generated_sound_projects(&base.0);
    let (aggregate_file, conforming, _) = aggregate(&base.0);
    projects.push(("aggregate", aggregate_file));
    for (name, project) in projects {
        let [work, scratch, _, _] = folders(&base.0, &format!("{name}-exact"));
        let (zip, outputs) =
            oracle_route::generate_project_file(&project, &work, &scratch, &cancel, &ctx)
                .unwrap_or_else(|error| panic!("génération {name} : {error:?}"));
        let wanted = if name == "aggregate" {
            std::collections::BTreeSet::from([sha256(&conforming)])
        } else {
            zip_audio_digests(&zip)
        };
        assert!(!wanted.is_empty(), "{name}");
        assert_eq!(outputs.digests(), &wanted, "{name}");
    }
}

#[test]
fn fingerprint_failure_on_inactive_media_does_not_refuse_project_send() {
    let target_root = std::env::current_dir().unwrap().join("target");
    let base = Scratch::new(&target_root).unwrap();
    let image = base.0.join("image.png");
    write_png(&image);
    let sound = base.0.join("sound.wav");
    let mut wav = Vec::new();
    wav.extend(b"RIFF");
    wav.extend(8856u32.to_le_bytes());
    wav.extend(b"WAVEfmt ");
    wav.extend(16u32.to_le_bytes());
    wav.extend(1u16.to_le_bytes());
    wav.extend(1u16.to_le_bytes());
    wav.extend(44100u32.to_le_bytes());
    wav.extend(88200u32.to_le_bytes());
    wav.extend(2u16.to_le_bytes());
    wav.extend(16u16.to_le_bytes());
    wav.extend(b"data");
    wav.extend(8820u32.to_le_bytes());
    wav.extend(vec![0u8; 8820]);
    fs::write(&sound, wav).unwrap();
    let ctx = AnalysisContext::new(crate::support::ffmpeg::get_ffmpeg_path().expect("FFmpeg"));
    let app = tauri::test::mock_builder()
        .manage(crate::support::audio_norm::analysis::SoundAnalysisState::with_context(ctx))
        .build(tauri::test::mock_context(tauri::test::noop_assets()))
        .unwrap();
    let store = Store::open(&base.0.join("data"), &base.0.join("catalogue-cache")).unwrap();
    let mut raw = menus_project("pack", &sound, &[&sound], &image);
    // Auto-next disables the ending prompt, which remains in the fingerprint.
    raw["globalOptions"]["autoNext"] = true.into();
    raw["rootEntries"][0]["afterPlaybackPromptAudio"] = base.0.to_string_lossy().to_string().into();
    let path = save(&base.0, "inactive", &raw);
    let lease = store
        .project_access("open", Some(path.to_string_lossy().into()), None, None)
        .unwrap()["token"]
        .as_str()
        .unwrap()
        .to_owned();
    store
        .project_access("saved", None, Some(lease.clone()), None)
        .unwrap();
    let choice = store
        .project_access(
            "sendSelection",
            Some(path.to_string_lossy().into()),
            Some(lease),
            None,
        )
        .unwrap();
    let mut target = open_project_target(&store, choice["selection"].as_str().unwrap()).unwrap();
    let (prepared, options) =
        prepare_input(raw, &path, &store, AudioEdgeSilenceDefaults::default()).unwrap();
    assert!(version::input(&prepared, &options, &path, &store).is_err());
    let [_, scratch, plain, cache] = folders(&base.0, "inactive");
    let result = project_plain_story(
        app.handle(),
        &store,
        &mut target,
        &scratch,
        &plain,
        &cache,
        &AtomicBool::new(false),
        AudioEdgeSilenceDefaults::default(),
        &mut |_| {},
    )
    .unwrap();
    assert!(result.input.is_none());
    assert!(result.path.join("ni").is_file());
}
