use super::*;
use crate::domain::project::SilenceMode;
use crate::support::audio_norm::analysis::{AnalysisContext, DownmixLaw};
use crate::support::audio_norm::{measure_audio_level, EDGE_SILENCE_SEC};

#[test]
fn quiet_fold_keeps_near_mute_notice_in_every_generator() {
    let ffmpeg = get_ffmpeg_path().unwrap();
    let scratch = Scratch::new("quiet-fold-notice");
    let source = scratch.root.join("quiet.wav");
    super::pack_audio::ffmpeg_output(
        &ffmpeg,
        &[
            "-f",
            "lavfi",
            "-i",
            "aevalsrc=0.005*sin(2*PI*997*t)|-0.005*sin(2*PI*997*t):s=44100:d=5",
            "-c:a",
            "pcm_f32le",
            source.to_str().unwrap(),
        ],
    );
    let cover = scratch.write_source("src", "cover.png", &png_bytes(320, 240, 11));
    for kind in ["pack", "simple", "graph"] {
        let ctx = AnalysisContext::new(ffmpeg.clone());
        let mut project = super::menus_pack::kind_project("pack", &source, &source, &cover);
        project.global_options.harmonize_loudness = true;
        let out = scratch.root.join(kind);
        fs::create_dir(&out).unwrap();
        let warnings = if kind == "graph" {
            let graph = crate::native_pack::graph_copy::graph_copy_of_project(&project).unwrap();
            crate::native_pack::advanced_export::export_advanced_pack_with_cancel(
                &graph.payload,
                &graph.media_bindings,
                &out,
                &AdvancedAudioOptions {
                    harmonize_loudness: true,
                    ..Default::default()
                },
                None,
                None,
                None,
                None,
                &|_| {},
                &|| false,
                &ctx,
            )
            .unwrap()
            .audio_warnings
        } else {
            project.project_type = Some(kind.to_string());
            crate::native_pack::generate_native_pack_v1_with_analysis(
                &project,
                out.to_str().unwrap(),
                &|_| {},
                &|| false,
                &ctx,
            )
            .unwrap()
            .warnings
        };
        for code in ["AUDIO_MONO_FOLDED", "AUDIO_NEAR_MUTE_BOOST"] {
            assert!(
                warnings.iter().any(|warning| warning.code == code),
                "{kind}: {code}"
            );
        }
    }
}

#[test]
fn folded_generation_encodes_the_fold_and_the_checker_accepts_the_mp3() {
    let ffmpeg = get_ffmpeg_path().unwrap();
    for (name, rate, seconds, ratio, codec) in [
        ("short", 44100, 0.3, 1.0, "pcm_f32le"),
        ("opposed", 44100, 5.0, 1.0, "pcm_f32le"),
        ("unequal", 44100, 5.0, 0.9, "pcm_f32le"),
        ("48k", 48000, 1.0, 1.0, "pcm_f32le"),
        ("mp3", 44100, 5.0, 0.99, "libmp3lame"),
        ("aac", 44100, 5.0, 1.0, "aac"),
        ("dither", 44100, 5.0, 1.0, "pcm_s16le"),
    ] {
        let scratch = Scratch::new(name);
        let ext = match codec {
            "aac" => "m4a",
            "libmp3lame" => "mp3",
            _ => "wav",
        };
        let source = scratch.root.join(format!("source.{ext}"));
        let amplitude = if name == "dither" { 0.005 } else { 0.2 };
        let signal = format!("aevalsrc={amplitude}*sin(2*PI*997*t)|-{ratio}*{amplitude}*sin(2*PI*997*t):s={rate}:d={seconds}");
        super::pack_audio::ffmpeg_output(
            &ffmpeg,
            &[
                "-f",
                "lavfi",
                "-i",
                &signal,
                "-af",
                "aresample=dither_method=triangular",
                "-c:a",
                codec,
                "-b:a",
                "128k",
                source.to_str().unwrap(),
            ],
        );
        let document = document_with(&stage(ENTRY, true, Some("sound.wav"), None), "");
        let prepared = prepare(
            &document,
            &[binding("sound.wav", &source)],
            &scratch,
            &ffmpeg,
        )
        .unwrap();
        let output = &prepared.archive_entries[0].output_path;
        // Oracle indépendant du constructeur de filtres : loi littérale du plan 17.2.
        let expected = scratch.root.join("expected.mp3");
        super::pack_audio::ffmpeg_output(
            &ffmpeg,
            &[
                "-i",
                source.to_str().unwrap(),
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
                "pan=mono|c0=0.5*c0-0.5*c1",
                "-f",
                "mp3",
                expected.to_str().unwrap(),
            ],
        );
        assert_eq!(
            fs::read(output).unwrap(),
            fs::read(expected).unwrap(),
            "{name}"
        );
        let report =
            measure_audio_level(&AnalysisContext::new(ffmpeg.clone()), &source, [7; 32]).unwrap();
        let written =
            measure_audio_level(&AnalysisContext::new(ffmpeg.clone()), output, [8; 32]).unwrap();
        assert_eq!(report.mono_notice, Some("AUDIO_MONO_FOLDED"), "{name}");
        assert!(
            (report.integrated_lufs.unwrap() - written.integrated_lufs.unwrap()).abs() <= 0.3,
            "{name}: source {report:?}, MP3 {written:?}"
        );
        let cover = scratch.write_source("src", "cover.png", &png_bytes(320, 240, 11));
        let mut project = super::menus_pack::kind_project("pack", &source, &source, &cover);
        project.global_options.silence_mode = Some(SilenceMode::Normalize);
        project.global_options.harmonize_loudness = true;
        let out = scratch.root.join("pack");
        fs::create_dir(&out).unwrap();
        let generated = crate::native_pack::generate_native_pack_v1_with_analysis(
            &project,
            out.to_str().unwrap(),
            &|_| {},
            &|| false,
            &AnalysisContext::new(ffmpeg.clone()),
        )
        .unwrap();
        let checked =
            crate::services::community_pack_checker::analyze_pack(Path::new(&generated.zip_path));
        assert!(
            checked
                .audio_items
                .iter()
                .all(|item| !item.auto_fix_available),
            "{name}: {:?}",
            checked.issues
        );
        assert!(generated
            .warnings
            .iter()
            .any(|warning| warning.code == "AUDIO_MONO_FOLDED"));
        if name == "opposed" {
            if let Some(dir) = std::env::var_os("E47_LISTEN_DIR") {
                let dir = PathBuf::from(dir);
                fs::create_dir_all(&dir).unwrap();
                fs::copy(&source, dir.join("opposed-source.wav")).unwrap();
                fs::copy(&generated.zip_path, dir.join("folded-pack.zip")).unwrap();
                use std::io::Read;
                let mut zip =
                    zip::ZipArchive::new(fs::File::open(&generated.zip_path).unwrap()).unwrap();
                for i in 0..zip.len() {
                    let mut member = zip.by_index(i).unwrap();
                    if member.name().ends_with(".mp3") {
                        let mut bytes = Vec::new();
                        member.read_to_end(&mut bytes).unwrap();
                        fs::write(dir.join("folded.mp3"), bytes).unwrap();
                        break;
                    }
                }
            }
        }
        let plan = super::super::plan::plan_snapshot(
            &ffmpeg,
            &source,
            None,
            &AdvancedAudioOptions {
                silence_mode: SilenceMode::Normalize,
                harmonize_loudness: true,
                leading_silence_sec: EDGE_SILENCE_SEC,
                trailing_silence_sec: EDGE_SILENCE_SEC,
            },
            std::time::Duration::from_secs(30),
        )
        .unwrap();
        assert!(matches!(
            plan,
            super::super::plan::ConversionPlan::AudioEncode {
                downmix: DownmixLaw::PolarityFold,
                ..
            }
        ));
    }
}
