use std::cell::RefCell;
use std::process::Command;

use serde_json::json;

use super::*;
use crate::domain::project::{Project, SilenceMode};
use crate::native_pack::{
    advanced_export::{export_advanced_pack_within, AdvancedExportError},
    generate_native_pack_v1_with_cancel,
    graph_copy::graph_copy_of_project,
    output_identity::authorize_storyteller_path,
};
use crate::services::storyteller::{send::safe_reason, write_plain_story};
use crate::support::ffmpeg::apply_no_window;
use crate::support::user_message::{codes, UserMessage};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Decision {
    Copy,
    Encode,
}

pub(super) fn ffmpeg_output(ffmpeg: &Path, args: &[&str]) -> Vec<u8> {
    let mut command = Command::new(ffmpeg);
    apply_no_window(&mut command);
    let output = command
        .args(["-nostdin", "-hide_banner", "-loglevel", "error"])
        .args(args)
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    output.stdout
}

pub(super) fn mono(ffmpeg: &Path, dir: &Path, name: &str, filter: &str, layer_ii: bool) -> PathBuf {
    let path = dir.join(format!("{name}.mp3"));
    let signal = if name == "mono_pic" {
        r"if(between(t\,2\,2.006)\,0.92\,0.298)"
    } else {
        "0.298"
    };
    let input = format!("aevalsrc={signal}*sin(2*PI*997*t):s=44100:d=4:c=mono");
    let mut args = vec!["-f", "lavfi", "-i", &input];
    if !filter.is_empty() {
        args.extend(["-af", filter]);
    }
    if layer_ii {
        args.extend(["-c:a", "mp2", "-b:a", "128k", "-f", "mp2"]);
    } else {
        args.extend([
            "-c:a",
            "libmp3lame",
            "-q:a",
            "0",
            "-id3v2_version",
            "3",
            "-write_id3v1",
            "1",
            "-metadata",
            "title=Témoin de copie",
        ]);
    }
    args.push(path.to_str().unwrap());
    ffmpeg_output(ffmpeg, &args);
    path
}

fn two_streams(ffmpeg: &Path, dir: &Path, name: &str, codec: &str) -> PathBuf {
    let path = dir.join(name);
    ffmpeg_output(
        ffmpeg,
        &[
            "-f",
            "lavfi",
            "-i",
            "aevalsrc=0.317*sin(2*PI*997*t)|0:s=44100:d=4:c=stereo",
            "-f",
            "lavfi",
            "-i",
            "aevalsrc=0|0.317*sin(2*PI*1301*t):s=44100:d=4:c=stereo",
            "-map",
            "0:a",
            "-map",
            "1:a",
            "-c:a",
            codec,
            "-disposition:a:0",
            "0",
            "-disposition:a:1",
            "default",
            path.to_str().unwrap(),
        ],
    );
    path
}

// Oracle repris du banc 0a-bis. Le corpus MPEG ne contient que des trames
// jointives entre un éventuel ID3v2.3 et un éventuel ID3v1.
fn mpeg_frames(bytes: &[u8]) -> &[u8] {
    let start = if bytes.starts_with(b"ID3") {
        10 + bytes[6..10]
            .iter()
            .fold(0, |size, byte| size * 128 + usize::from(*byte))
    } else {
        0
    };
    let end = bytes.len()
        - if bytes.len() >= 128 && &bytes[bytes.len() - 128..][..3] == b"TAG" {
            128
        } else {
            0
        };
    &bytes[start..end]
}

fn assert_decision(source: &Path, output: &[u8], expected: Decision) {
    let original = fs::read(source).unwrap();
    assert_eq!(output[0], 0xff, "{source:?}");
    assert_eq!(output[1] & 0xe0, 0xe0, "{source:?}");
    assert_eq!(mpeg_frames(output), output, "tags left in {source:?}");
    let actual = if mpeg_frames(&original) == output {
        Decision::Copy
    } else {
        assert_eq!(output[1] & 0x1e, 0x1a, "expected MPEG-1 Layer III");
        assert_eq!(output[2] & 0x0c, 0, "expected 44.1 kHz");
        assert_eq!(output[3] & 0xc0, 0xc0, "expected mono");
        Decision::Encode
    };
    assert_eq!(actual, expected, "{source:?}");
}

pub(super) fn archive_sound(zip: &str) -> (String, Vec<u8>) {
    let file = fs::File::open(zip).unwrap();
    let mut archive = zip::ZipArchive::new(file).unwrap();
    let sounds: Vec<_> = archive
        .file_names()
        .filter(|name| name.starts_with("assets/") && name.ends_with(".mp3"))
        .map(str::to_owned)
        .collect();
    assert_eq!(sounds.len(), 1);
    let mut bytes = Vec::new();
    std::io::Read::read_to_end(&mut archive.by_name(&sounds[0]).unwrap(), &mut bytes).unwrap();
    (sounds[0].strip_prefix("assets/").unwrap().to_owned(), bytes)
}

pub(super) fn project(source: &Path, image: &Path, off: bool) -> Project {
    let mut project: Project = serde_json::from_value(json!({
        "name": "Témoin", "projectType": "pack", "rootAudio": source, "rootImage": image,
        "packUuid": ENTRY, "packVersion": 1,
        "rootEntries": [{"id": "story", "type": "story", "name": "Témoin", "audio": source, "image": image}],
        "globalOptions": {"silenceMode": "normalize", "harmonizeLoudness": true, "autoNext": false, "nightMode": false},
    })).unwrap();
    if off {
        project.global_options.silence_mode = Some(SilenceMode::Off);
        project.global_options.harmonize_loudness = false;
    } else {
        assert_eq!(
            project.global_options.silence_mode(),
            SilenceMode::Normalize
        );
        assert!(project.global_options.harmonize_loudness);
    }
    project
}

pub(super) fn libre(project: &Project, dir: &Path) -> Result<String, UserMessage> {
    fs::create_dir(dir).unwrap();
    let staged = RefCell::new(PathBuf::new());
    let intermediates = RefCell::new(Vec::new());
    let result = generate_native_pack_v1_with_cancel(
        project,
        dir.to_str().unwrap(),
        &|event| {
            let message = UserMessage::from(event.to_owned());
            if message.code == codes::GENERATION_LOG_STAGE_DIR {
                *staged.borrow_mut() = PathBuf::from(message.params["stage_dir"].as_str().unwrap());
            }
            if message.code == codes::GENERATION_ZIP_TRANSFER_START {
                *intermediates.borrow_mut() = files(&staged.borrow().join("_analysis/outputs"));
            }
        },
        &|| false,
    )
    .map_err(UserMessage::from)?;
    let (_, bytes) = archive_sound(&result.zip_path);
    let intermediates = intermediates.into_inner();
    assert!(!intermediates.is_empty());
    assert!(
        intermediates
            .iter()
            .all(|intermediate| *intermediate == bytes),
        "the archive carries the intermediate"
    );
    Ok(result.zip_path)
}

fn files(dir: &Path) -> Vec<Vec<u8>> {
    fs::read_dir(dir)
        .unwrap()
        .map(|entry| fs::read(entry.unwrap().path()).unwrap())
        .collect()
}

pub(super) fn advanced(project: &Project, dir: &Path) -> Result<String, AdvancedExportError> {
    fs::create_dir(dir).unwrap();
    let graph = graph_copy_of_project(project).unwrap();
    let workspace = dir.join("workspace");
    let intermediates = RefCell::new(Vec::new());
    let result = export_advanced_pack_within(
        &graph.payload,
        &graph.media_bindings,
        dir,
        &AdvancedAudioOptions {
            silence_mode: project.global_options.silence_mode(),
            harmonize_loudness: project.global_options.harmonize_loudness,
            ..Default::default()
        },
        None,
        &|event| {
            if UserMessage::from(event.to_owned()).code == codes::GENERATION_MEDIA_PREPARED_SUMMARY
            {
                *intermediates.borrow_mut() = files(&workspace.join("assets/outputs"));
            }
        },
        &|| false,
        &crate::native_pack::assets::sound_facts::test_context(),
        workspace.clone(),
    )?;
    assert!(intermediates
        .into_inner()
        .contains(&archive_sound(&result.zip_path).1));
    Ok(result.zip_path)
}

// La route projet part du ZIP généré. Pour le catalogue, le même document
// référence le son brut, comme dans un pack communautaire non conforme.
pub(super) fn lunii(zip: &str, source: Option<&Path>, dir: &Path) -> Result<Vec<u8>, UserMessage> {
    fs::create_dir(dir).unwrap();
    let authorized = authorize_storyteller_path(Path::new(zip), None).unwrap();
    let (sound_ref, sound) = archive_sound(zip);
    let extracted = dir.join("extrait.mp3");
    fs::write(&extracted, &sound).unwrap();
    let document = authorized.document();
    let sound_ref = document
        .stage_nodes
        .iter()
        .find_map(|stage| {
            stage
                .audio
                .value()
                .filter(|reference| reference.ends_with(&sound_ref))
        })
        .unwrap();
    let mut bindings = vec![binding(sound_ref, source.unwrap_or(&extracted))];
    let image_ref = document
        .stage_nodes
        .iter()
        .find_map(|stage| stage.image.value())
        .unwrap();
    let image_member = if image_ref.starts_with("assets/") {
        image_ref.clone()
    } else {
        format!("assets/{image_ref}")
    };
    let image = crate::services::pack_reader::get_pack_asset(zip, &image_member).unwrap();
    let image_path = dir.join("extrait.png");
    fs::write(&image_path, image).unwrap();
    bindings.push(binding(image_ref, &image_path));
    let output_dir = dir.join("plain");
    fs::create_dir(&output_dir).unwrap();
    let plain = write_plain_story(
        &authorized,
        &bindings,
        &output_dir,
        &dir.join("cache"),
        &std::sync::atomic::AtomicBool::new(false),
    )
    .map_err(safe_reason)?;
    let mut sounds = files(&plain.path.join("sf/000"));
    assert_eq!(sounds.len(), 1);
    let output = sounds.pop().unwrap();
    if source.is_none() {
        assert_eq!(
            output, sound,
            "the project route must keep the sound from the archive"
        );
    }
    Ok(output)
}

pub(super) fn decoded_samples(ffmpeg: &Path, path: &Path, stream: Option<&str>) -> Vec<f32> {
    let mut args = vec!["-i", path.to_str().unwrap()];
    if let Some(stream) = stream {
        args.extend(["-map", stream]);
    }
    args.extend(["-ar", "44100", "-ac", "1", "-f", "f32le", "pipe:1"]);
    ffmpeg_output(ffmpeg, &args)
        .chunks_exact(4)
        .map(|bytes| f32::from_le_bytes(bytes.try_into().unwrap()))
        .collect()
}

fn dominant_tone(ffmpeg: &Path, path: &Path, stream: Option<&str>) -> usize {
    // Count positive crossings over one second, away from silence and delay.
    let samples = decoded_samples(ffmpeg, path, stream);
    let samples = &samples[samples.len() / 2..];
    samples[..=44_100]
        .windows(2)
        .filter(|pair| pair[0] <= 0.0 && pair[1] > 0.0)
        .count()
}

fn assert_first_track(ffmpeg: &Path, path: &Path, bytes: &[u8]) {
    fs::write(path, bytes).unwrap();
    let tone = dominant_tone(ffmpeg, path, Some("0:a:0"));
    assert!(
        tone.abs_diff(997) <= 2,
        "selected {tone} Hz instead of 997 Hz"
    );
}

#[test]
fn pack_audio_characterization() {
    let Some(ffmpeg) = ffmpeg_or_skip("pack_audio_characterization") else {
        return;
    };
    let scratch = Scratch::new("pack-audio");
    let dir = &scratch.root;
    let image = scratch.write_source("image", "cover.png", &png_bytes(320, 240, 9));
    let ok = mono(
        &ffmpeg,
        dir,
        "mono_bords_ok",
        "adelay=400,apad=pad_dur=0.4",
        false,
    );
    let peak = mono(&ffmpeg, dir, "mono_pic", "", false);
    let shifted = mono(
        &ffmpeg,
        dir,
        "mono_bords_decales",
        "adelay=130,apad=pad_dur=0.75",
        false,
    );
    let layer_ii = mono(
        &ffmpeg,
        dir,
        "mono_couche_II",
        "adelay=400,apad=pad_dur=0.4",
        true,
    );
    let aac = two_streams(&ffmpeg, dir, "deux_aac.m4a", "aac");
    let opus = two_streams(&ffmpeg, dir, "deux_opus.webm", "libopus");

    let tagged = fs::read(&ok).unwrap();
    assert!(tagged.starts_with(b"ID3"));
    assert_eq!(&tagged[tagged.len() - 128..][..3], b"TAG");
    assert_eq!(mpeg_frames(&fs::read(&layer_ii).unwrap())[1] & 0x06, 0x04);

    let template = libre(&project(&ok, &image, true), &dir.join("template")).unwrap();
    use Decision::{Copy, Encode};
    for (source, off, expected) in [
        (&ok, false, [Copy, Copy, Copy]),
        (&peak, false, [Encode, Encode, Copy]),
        (&shifted, false, [Encode, Encode, Copy]),
        (&layer_ii, false, [Encode, Encode, Encode]),
        (&aac, false, [Encode, Encode, Encode]),
        (&opus, false, [Encode, Encode, Encode]),
        (&ok, true, [Copy, Copy, Copy]),
        (&peak, true, [Copy, Copy, Copy]),
    ] {
        let project = project(source, &image, off);
        let case = format!("{}-{off}", source.file_stem().unwrap().to_str().unwrap());
        let libre = libre(&project, &dir.join(format!("{case}-libre"))).unwrap();
        let advanced = advanced(&project, &dir.join(format!("{case}-advanced"))).unwrap();
        let catalogue = lunii(
            &template,
            Some(source),
            &dir.join(format!("{case}-catalogue")),
        )
        .unwrap();
        let multiflux = source == &aac || source == &opus;
        let check_track = dir.join("selected.mp3");
        if multiflux {
            let default = dominant_tone(&ffmpeg, source, None);
            assert!(default.abs_diff(1301) <= 2);
            assert_first_track(&ffmpeg, &check_track, &catalogue);
        }
        for (route, zip, decision) in [
            ("libre", libre, expected[0]),
            ("advanced", advanced, expected[1]),
        ] {
            let audio = archive_sound(&zip).1;
            assert_decision(source, &audio, decision);
            if multiflux {
                assert_first_track(&ffmpeg, &check_track, &audio);
            }
            if off || multiflux {
                lunii(&zip, None, &dir.join(format!("{case}-lunii-{route}"))).unwrap();
            }
        }
        assert_decision(source, &catalogue, expected[2]);
        eprintln!("{case}: {expected:?}");
    }
}

// Changement voulu : en mode `Add` sans aucune durée à ajouter, aucun
// traitement n'est effectif, le son conforme est donc copié (avant : encodé).
#[test]
fn pack_audio_add_silence_with_null_durations_copies_the_sound() {
    let Some(ffmpeg) = ffmpeg_or_skip("pack_audio_add_silence_null_durations") else {
        return;
    };
    let scratch = Scratch::new("pack-audio-add-null");
    let dir = &scratch.root;
    let image = scratch.write_source("image", "cover.png", &png_bytes(320, 240, 9));
    let source = mono(
        &ffmpeg,
        dir,
        "mono_bords_decales",
        "adelay=130,apad=pad_dur=0.75",
        false,
    );

    let mut project = project(&source, &image, true);
    project.global_options.silence_mode = Some(SilenceMode::Add);
    project.global_options.add_silence_duration_sec =
        crate::domain::project::AudioEdgeSilenceDuration::uniform(0.0);
    let zip = libre(&project, &dir.join("libre")).unwrap();
    assert_decision(&source, &archive_sound(&zip).1, Decision::Copy);

    let options = AdvancedAudioOptions {
        silence_mode: SilenceMode::Add,
        leading_silence_sec: 0.0,
        trailing_silence_sec: 0.0,
        ..Default::default()
    };
    let header = super::super::format::parse_mpeg_frame_header(&fs::read(&source).unwrap());
    let plan = super::super::plan::plan_snapshot(
        &ffmpeg,
        &source,
        header,
        &options,
        DEFAULT_TOOL_DEADLINE,
    )
    .unwrap();
    assert!(
        matches!(plan, ConversionPlan::AudioVerbatim { .. }),
        "{plan:?}"
    );

    // Une durée non nulle redemande bien un encodage.
    let options = AdvancedAudioOptions {
        leading_silence_sec: 0.4,
        ..options
    };
    let plan = super::super::plan::plan_snapshot(
        &ffmpeg,
        &source,
        header,
        &options,
        DEFAULT_TOOL_DEADLINE,
    )
    .unwrap();
    assert!(matches!(plan, ConversionPlan::AudioEncode { .. }));
}

#[test]
fn pack_audio_zero_gain_with_limiter_is_encoded_without_silence_changes() {
    let Some(ffmpeg) = ffmpeg_or_skip("pack_audio_zero_gain_with_limiter") else {
        return;
    };
    let scratch = Scratch::new("pack-audio-limiter");
    let dir = &scratch.root;
    let image = scratch.write_source("image", "cover.png", &png_bytes(320, 240, 9));
    let source = mono(&ffmpeg, dir, "mono_pic", "", false);
    let mut project = project(&source, &image, true);
    project.global_options.harmonize_loudness = true;

    let options = AdvancedAudioOptions {
        harmonize_loudness: true,
        ..Default::default()
    };
    let header = super::super::format::parse_mpeg_frame_header(&fs::read(&source).unwrap());
    let plan = super::super::plan::plan_snapshot(
        &ffmpeg,
        &source,
        header,
        &options,
        DEFAULT_TOOL_DEADLINE,
    )
    .unwrap();
    let ConversionPlan::AudioEncode { filters, .. } = plan else {
        panic!("an active limiter requires an encode");
    };
    assert!(filters.contains("volume=0dB,alimiter="), "{filters}");

    for zip in [
        libre(&project, &dir.join("libre")).unwrap(),
        advanced(&project, &dir.join("advanced")).unwrap(),
    ] {
        let bytes = archive_sound(&zip).1;
        assert_decision(&source, &bytes, Decision::Encode);
        let prepared = dir.join("prepared.mp3");
        fs::write(&prepared, bytes).unwrap();
        let peak = decoded_samples(&ffmpeg, &prepared, Some("0:a:0"))
            .into_iter()
            .map(f32::abs)
            .fold(0.0, f32::max);
        assert!(peak < 0.89, "decoded peak {peak} exceeds −1 dBFS");
    }
}

#[test]
fn pack_audio_unreadable_content_is_refused_with_a_cause() {
    let Some(ffmpeg) = ffmpeg_or_skip("pack_audio_unreadable_content") else {
        return;
    };
    let scratch = Scratch::new("pack-audio-refusal");
    let dir = &scratch.root;
    let image = scratch.write_source("image", "cover.png", &png_bytes(320, 240, 9));
    let valid = mono(
        &ffmpeg,
        dir,
        "mono_bords_ok",
        "adelay=400,apad=pad_dur=0.4",
        false,
    );
    let template = libre(&project(&valid, &image, true), &dir.join("template")).unwrap();
    let damaged = scratch.write_source("damaged", "damaged.mp3", &[0xff, 0xfb, 0x90, 0xc0]);
    let project = project(&damaged, &image, false);

    let error = libre(&project, &dir.join("libre")).unwrap_err();
    assert_eq!(error.code, codes::GENERATION_AUDIO_CONTENT_REFUSED);
    assert!(error.params.contains_key("label"));
    let error = advanced(&project, &dir.join("advanced")).unwrap_err();
    let AdvancedExportError::MediaUnavailable { entries } = error else {
        panic!("expected a media refusal, got {error:?}");
    };
    assert_eq!(entries[0].cause, MediaCause::Undecodable);
    let error = lunii(&template, Some(&damaged), &dir.join("catalogue")).unwrap_err();
    assert!(matches!(
        error.code.as_str(),
        codes::STORYTELLER_SOUND_UNREADABLE | codes::STORYTELLER_SOUND_UNREADABLE_UNNAMED
    ));
    let fr: serde_json::Value =
        serde_json::from_str(include_str!("../../../../../../src/locales/fr/rust.json")).unwrap();
    let message = fr[&error.code].as_str().unwrap();
    assert!(message.contains("fichier est abîmé"));
    assert!(!message.contains("Réessaie"));
}
