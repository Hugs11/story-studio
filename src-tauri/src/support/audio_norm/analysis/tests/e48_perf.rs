//! Référence exécutée depuis la source intégrale de `git show aa0fcbae`.
use super::super::mono_source::{can_skip_native, proven_mono};
use super::*;

fn bits(analysis: &SoundAnalysis) -> Option<Vec<(u64, u64)>> {
    analysis.envelope.as_ref().map(|e| {
        e.pairs()
            .into_iter()
            .map(|(t, rms)| (t.to_bits(), rms.to_bits()))
            .collect()
    })
}

#[test]
fn e48_original_pass_a_parity_on_all_short_witnesses() {
    let mut witnesses = all_witnesses();
    let dir = scratch("e48-extra-formats");
    for (name, codec, format) in [
        ("flac-24bit", "flac", "flac"),
        ("mp3-stereo", "libmp3lame", "mp3"),
    ] {
        let path = dir.join(format!("{name}.{format}"));
        let mut command = std::process::Command::new(ffmpeg());
        crate::support::ffmpeg::apply_no_window(&mut command);
        command.args(["-hide_banner", "-loglevel", "error"]);
        if codec == "flac" {
            command.args([
                "-f",
                "lavfi",
                "-i",
                "aevalsrc=0.99999*sin(2*PI*997*t)|0.1234567*sin(2*PI*431*t):s=44100:d=0.25",
            ]);
        } else {
            command.arg("-i").arg(witness("wav-stereo-44k"));
        }
        let output = command
            .args([
                "-c:a",
                codec,
                "-sample_fmt",
                if codec == "flac" { "s32" } else { "fltp" },
            ])
            .arg(&path)
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
        if codec == "flac" {
            let mut decoder = std::process::Command::new(ffmpeg());
            crate::support::ffmpeg::apply_no_window(&mut decoder);
            let decoded = decoder
                .arg("-i")
                .arg(&path)
                .args(["-f", "s32le", "-c:a", "pcm_s32le", "pipe:1"])
                .output()
                .unwrap();
            assert!(decoded.status.success());
            let samples: Vec<i32> = decoded
                .stdout
                .chunks_exact(4)
                .map(|b| i32::from_le_bytes(b.try_into().unwrap()))
                .collect();
            assert!(!samples.is_empty());
            assert!(samples.iter().all(|s| s & 0xff == 0), "FLAC 24 bits");
            assert!(
                samples.iter().any(|s| s & 0xff00 != 0),
                "précision au-delà de 16 bits"
            );
        }
        assert!(!proven_mono(&path));
        witnesses.push((name.to_string(), path));
    }
    let rejected = super::time_break::zero_sample_wav(&dir);
    assert!(proven_mono(&rejected));
    witnesses.push(("mono-rejected".to_string(), rejected));
    for (id, path) in witnesses {
        for downmix in [DownmixLaw::Ordinary, DownmixLaw::PolarityFold] {
            for envelope in [false, true] {
                for mono_sums in [false, true] {
                    let mut reference = AnalysisContext::new(ffmpeg());
                    reference.reference_pass_a = true;
                    reference.mono_enabled = false;
                    let mut candidate = AnalysisContext::new(ffmpeg());
                    candidate.mono_enabled = false;
                    let mut req = request(
                        &path,
                        MeasureSet {
                            envelope,
                            mono_sums,
                        },
                    );
                    req.downmix = downmix;
                    let before = analyze(&reference, &req, &never).unwrap();
                    let after = analyze(&candidate, &req, &never).unwrap();
                    let label = format!("{id}/{downmix:?}/{envelope}/{mono_sums}");
                    // Les adresses des décodeurs dans le détail stderr varient entre processus.
                    let issue = |a: &SoundAnalysis| match &a.decodability {
                        Decodability::Clean => (0, None),
                        Decodability::Recovered { permissive } => {
                            (1, Some((permissive.outcome, permissive.produced_data)))
                        }
                        Decodability::Rejected { permissive } => {
                            (2, Some((permissive.outcome, permissive.produced_data)))
                        }
                    };
                    assert_eq!(issue(&before), issue(&after), "{label}");
                    assert_eq!(before.stream, after.stream, "{label}");
                    assert_eq!(
                        before
                            .stream
                            .as_ref()
                            .and_then(|s| s.duration_secs)
                            .map(f64::to_bits),
                        after
                            .stream
                            .as_ref()
                            .and_then(|s| s.duration_secs)
                            .map(f64::to_bits),
                        "{label}"
                    );
                    let clip = |a: &SoundAnalysis| {
                        a.clip
                            .map(|c| (c.peak_db.to_bits(), c.peak_count, c.samples))
                    };
                    assert_eq!(clip(&before), clip(&after), "{label}");
                    assert_eq!(bits(&before), bits(&after), "{label}");
                    assert_eq!(before.mono, after.mono, "{label}");
                    assert_eq!(before.mono_assessment(), after.mono_assessment(), "{label}");
                    if id == "mono-rejected" {
                        assert_eq!(
                            after.mono_assessment().verdict,
                            crate::support::audio_norm::mono_compat::MonoVerdict::Unknown
                        );
                    }
                    assert_eq!(
                        reference.launch_count(),
                        candidate.launch_count(),
                        "{label}"
                    );
                }
            }
        }
    }
}

#[test]
fn e48_proof_reads_supplied_snapshot_and_all_mp3_frames() {
    let dir = scratch("e48-proof");
    let mono = witness("wav-mono-44k");
    let mp3 = witness("mp3-mono-44k-conforming");
    for source in [&mono, &mp3] {
        assert!(proven_mono(source));
        assert!(!can_skip_native(source, Some(1), true));
        assert!(!can_skip_native(source, None, false));
        assert!(can_skip_native(source, None, true));
        // Shared garantit l'identité : le SHA fourni n'est pas recalculé.
        let context = AnalysisContext::new(ffmpeg());
        let mut req = request(source, MeasureSet::WITH_ENVELOPE);
        req.content_sha256 = [0; 32];
        let snapshot = analyze(&context, &req, &never).unwrap();
        assert!(snapshot.mono.is_none(), "instantané : aucun tube PCM natif");
        req.sharing = Sharing::LocalOnly;
        let live = analyze(&AnalysisContext::new(ffmpeg()), &req, &never).unwrap();
        let mut reference = AnalysisContext::new(ffmpeg());
        reference.reference_pass_a = true;
        let original = analyze(&reference, &req, &never).unwrap();
        assert_eq!(live.mono, original.mono);
        assert_eq!(live.mono_assessment(), original.mono_assessment());
        assert_eq!(snapshot.stream, live.stream);
        assert_eq!(snapshot.clip, live.clip);
        assert_eq!(bits(&snapshot), bits(&live));
    }

    // Une première trame mono valide ne suffit pas : la dernière devient stéréo.
    let mut bytes = std::fs::read(&mp3).unwrap();
    let span = crate::native_pack::mpeg_audio_span(&mp3).unwrap().unwrap();
    let mut at = span.start as usize;
    let mut last = at;
    let rates = [
        0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 0,
    ];
    while at < span.end as usize {
        last = at;
        at += 144 * rates[(bytes[at + 2] >> 4) as usize] * 1000 / 44100
            + ((bytes[at + 2] >> 1) & 1) as usize;
    }
    bytes[last + 3] &= 0x3f;
    let mixed = dir.join("mixed.mp3");
    std::fs::write(&mixed, bytes).unwrap();
    assert!(!proven_mono(&mixed));
    assert!(!can_skip_native(&mixed, None, true));
    let bad_label = dir.join("mono.wav");
    std::fs::copy(witness("wav-stereo-44k"), &bad_label).unwrap();
    assert!(!proven_mono(&bad_label));
    for path in [&mixed, &bad_label] {
        let mut reference = AnalysisContext::new(ffmpeg());
        reference.reference_pass_a = true;
        let candidate = AnalysisContext::new(ffmpeg());
        let before = analyze_now(&reference, path, MeasureSet::WITH_ENVELOPE);
        let after = analyze_now(&candidate, path, MeasureSet::WITH_ENVELOPE);
        assert_eq!(before.stream, after.stream);
        assert_eq!(before.clip, after.clip);
        assert_eq!(bits(&before), bits(&after));
        assert_eq!(before.mono, after.mono);
        assert_eq!(before.mono_assessment(), after.mono_assessment());
        assert_eq!(reference.launch_count(), candidate.launch_count());
    }
}

#[test]
fn e48_proven_mono_satisfies_memory_and_disk_cache() {
    let dir = scratch("e48-mono-cache");
    for id in ["wav-mono-44k", "mp3-mono-44k-conforming"] {
        let path = witness(id);
        let cache = dir.join(id);
        let cold = AnalysisContext::new(ffmpeg()).with_disk_cache(cache.clone());
        let before = analyze_now(&cold, &path, MeasureSet::WITH_ENVELOPE);
        assert!(before.measures.mono_sums);
        assert!(before.mono.is_none());
        assert_eq!(before, analyze_now(&cold, &path, MeasureSet::WITH_ENVELOPE));
        assert_eq!(cold.launch_count(), 1);
        let warm = AnalysisContext::new(ffmpeg()).with_disk_cache(cache);
        assert_eq!(before, analyze_now(&warm, &path, MeasureSet::WITH_ENVELOPE));
        assert_eq!(warm.launch_count(), 0);
    }
}
