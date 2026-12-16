use super::*;

#[test]
fn folded_correction_uses_the_measured_law_and_is_not_corrected_again() {
    let ffmpeg = crate::support::ffmpeg::get_ffmpeg_path().unwrap();
    let dir = super::super::unique_pack_workspace("folded_fix");
    std::fs::create_dir_all(&dir).unwrap();
    for (name, duration, rate, ratio, codec) in [
        ("short", 0.3, 44100, 1.0, "pcm_f32le"),
        ("opposed", 5.0, 44100, 1.0, "pcm_f32le"),
        ("unequal", 5.0, 44100, 0.9, "pcm_f32le"),
        ("48k", 1.0, 48000, 1.0, "pcm_f32le"),
        ("mp3", 5.0, 44100, 0.99, "libmp3lame"),
        ("aac", 5.0, 44100, 1.0, "aac"),
        ("dither", 5.0, 44100, 1.0, "pcm_s16le"),
    ] {
        let ext = match codec {
            "aac" => "m4a",
            "libmp3lame" => "mp3",
            _ => "wav",
        };
        let input = dir.join(format!("{name}.{ext}"));
        let amplitude = if name == "dither" { 0.005 } else { 0.2 };
        let signal = format!("aevalsrc={amplitude}*sin(2*PI*997*t)|-{ratio}*{amplitude}*sin(2*PI*997*t):s={rate}:d={duration}");
        let made = Command::new(&ffmpeg)
            .args(["-v", "error", "-f", "lavfi", "-i"])
            .arg(signal)
            .args([
                "-af",
                "aresample=dither_method=triangular",
                "-c:a",
                codec,
                "-b:a",
                "128k",
            ])
            .arg(&input)
            .output()
            .unwrap();
        assert!(
            made.status.success(),
            "{name}: {}",
            String::from_utf8_lossy(&made.stderr)
        );
        let (item, issues) =
            analyze_audio_file(&ffmpeg, &input, &format!("source.{ext}"), "Titre", "story");
        assert_eq!(item.downmix, DownmixLaw::PolarityFold, "{name}");
        assert!(
            issues.iter().any(|issue| issue
                .technical_details
                .as_deref()
                .is_some_and(|text| text.contains(codes::CHECKER_MONO_FOLD_PROPOSED))),
            "{name}"
        );
        assert!(!issues.iter().any(|issue| issue
            .technical_details
            .as_deref()
            .is_some_and(|text| text.contains(codes::AUDIO_MONO_VANISHES))));
        let plan = automatic_fix_plan(&item, &issues);
        assert!(plan.has_operations(), "{name}");
        let output = dir.join(format!("{name}-folded.mp3"));
        fix_audio_file(&ffmpeg, &input, &output, &item, plan).unwrap();
        let (again, after) = analyze_audio_file(&ffmpeg, &output, "output.mp3", "Titre", "story");
        assert!(
            !automatic_fix_plan(&again, &after).has_operations(),
            "{name}: {after:?}"
        );
        let raw = probe_audio(&ffmpeg, &input).unwrap();
        let predicted = if plan.fix_loudness {
            raw.predicted_lufs
        } else {
            // Même au bon niveau, la conversion de format doit être prévue et vérifiée.
            let action = item
                .true_peak_db
                .map(|peak| plan_loudness_fix(TARGET_LUFS, peak));
            let preview =
                correction_chain(&fix_edges(&item, plan), action.as_ref(), item.downmix).preview;
            measure_output_preview(&ffmpeg, &input, &preview)
        }
        .expect(name);
        assert!(
            (again.integrated_lufs.unwrap() - predicted).abs() <= 0.3,
            "{name}: prévision {predicted}, écrit {:?}",
            again.integrated_lufs
        );
    }
}
