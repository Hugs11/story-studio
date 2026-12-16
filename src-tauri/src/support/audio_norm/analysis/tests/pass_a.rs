//! Passe A : forme de la commande, lecture du bon résumé `astats`, informations
//! de flux, parité avec les mesures d'aujourd'hui, nombre de lancements.

use super::*;
use crate::support::audio_norm::{
    edge_envelope_args, edges_from_envelope, measure_edge_envelope, parse_rms_envelope,
    DEVICE_DOWNMIX_FILTER, DEVICE_DOWNMIX_S16_FILTER,
};
use crate::support::tool_run::{
    run, LaunchCounter, StderrPolicy, StdoutPolicy, ToolInvocation, ToolLimits,
    MEASUREMENT_STDERR_LIMIT,
};

use super::super::pass_a;
use super::super::stream_info::read_stream_info;
use super::time_break::{time_break_witness, zero_sample_wav};

fn args_for(with_envelope: bool, strict: bool, rank: Option<u32>) -> Vec<String> {
    pass_a::args(
        Path::new("source.wav"),
        rank,
        DownmixLaw::Ordinary,
        with_envelope,
        strict,
    )
}

fn after<'a>(args: &'a [String], flag: &str) -> Vec<&'a str> {
    args.iter()
        .enumerate()
        .filter(|(_, arg)| *arg == flag)
        .filter_map(|(index, _)| args.get(index + 1))
        .map(String::as_str)
        .collect()
}

#[test]
fn with_the_envelope_the_command_has_two_branches_after_one_downmix() {
    let args = args_for(true, true, None);
    assert!(args.iter().any(|arg| arg == "-xerror"));
    let graph = after(&args, "-filter_complex");
    assert_eq!(graph.len(), 1);
    let graph = graph[0];
    assert!(graph.starts_with(&format!("[0:a:0]{DEVICE_DOWNMIX_FILTER},asplit=2[")));
    assert_eq!(graph.matches("asplit").count(), 1);
    assert!(graph.contains("asetnsamples=n=1024:p=0,astats=metadata=1:reset=1:measure_perchannel=none:measure_overall=RMS_level,ametadata=print:key=lavfi.astats.Overall.RMS_level"));
    assert!(graph.contains("aformat=sample_fmts=s16,astats@clip=length=0:metadata=0:measure_perchannel=none:measure_overall=Peak_level+Peak_count+Number_of_samples"));
    assert_eq!(after(&args, "-map").len(), 2);
    assert_eq!(after(&args, "-f"), ["null", "null"]);
    assert!(!args.iter().any(|arg| arg == "-v"), "verbosité par défaut");
}

#[test]
fn without_the_envelope_there_is_one_branch_and_no_split() {
    let args = args_for(false, false, Some(2));
    assert!(!args.iter().any(|arg| arg == "-xerror"));
    assert!(!args.iter().any(|arg| arg.contains("asplit")));
    assert!(!args.iter().any(|arg| arg == "-filter_complex"));
    assert_eq!(after(&args, "-map"), ["0:a:2"]);
    let filter = after(&args, "-af");
    assert_eq!(filter.len(), 1);
    assert!(filter[0].starts_with(DEVICE_DOWNMIX_S16_FILTER));
    assert!(filter[0].contains("astats@clip=length=0:metadata=0"));
    assert!(!filter[0].contains("ametadata"));
}

/// Garde-fou : la branche enveloppe garde le filtre de la commande d'aujourd'hui,
/// avec les seules statistiques calculées restreintes au RMS lu par l'enveloppe.
#[test]
fn the_envelope_branch_is_todays_envelope_filter() {
    let today = after(&edge_envelope_args(Path::new("x.wav")), "-af")
        .first()
        .map(|filter| filter.to_string())
        .expect("-af");
    let branch = format!("{DEVICE_DOWNMIX_FILTER},asetnsamples=n=1024:p=0,astats=metadata=1:reset=1,ametadata=print:key=lavfi.astats.Overall.RMS_level");
    assert_eq!(today, branch);
    let graph = args_for(true, true, None);
    let graph = after(&graph, "-filter_complex")[0].to_string();
    let rms_only = today.replace(
        "reset=1,ametadata",
        "reset=1:measure_perchannel=none:measure_overall=RMS_level,ametadata",
    );
    assert!(graph.contains(&rms_only[DEVICE_DOWNMIX_FILTER.len() + 1..]));
}

fn analysis_of(id: &str, measures: MeasureSet) -> Arc<SoundAnalysis> {
    analyze_now(&AnalysisContext::new(ffmpeg()), &witness(id), measures)
}

#[test]
fn a_clean_sound_gives_all_the_facts_in_one_launch() {
    let ctx = AnalysisContext::new(ffmpeg());
    let analysis = analyze_now(&ctx, &witness("wav-stereo-44k"), MeasureSet::WITH_ENVELOPE);
    assert_eq!(analysis.decodability, Decodability::Clean);
    let stream = analysis.stream.as_ref().expect("flux");
    assert_eq!(stream.codec.as_deref(), Some("pcm_s16le"));
    assert_eq!(stream.sample_rate, Some(44_100));
    assert_eq!(stream.channel_name.as_deref(), Some("stereo"));
    assert_eq!(stream.channel_count, Some(2));
    assert!(stream.duration_secs.is_some_and(|secs| secs > 0.5));
    let clip = analysis.clip.expect("écrêtage");
    assert!(clip.samples > 0);
    assert!(analysis.envelope.as_ref().is_some_and(|e| e.len() > 0));
    assert!(analysis.mono.is_some());
    assert_eq!(ctx.launch_count(), 1);
}

#[test]
fn without_the_envelope_still_one_launch_and_no_envelope() {
    let ctx = AnalysisContext::new(ffmpeg());
    let analysis = analyze_now(&ctx, &witness("wav-stereo-44k"), MeasureSet::BASE);
    assert!(analysis.envelope.is_none());
    assert!(analysis.clip.is_some());
    assert_eq!(
        analysis.measures,
        MeasureSet {
            mono_sums: true,
            ..MeasureSet::BASE
        }
    );
    assert_eq!(ctx.launch_count(), 1);
}

#[test]
fn a_damaged_sound_costs_two_launches_and_keeps_the_permissive_facts() {
    let ctx = AnalysisContext::new(ffmpeg());
    let analysis = analyze_now(
        &ctx,
        &witness("mp3-damaged-middle"),
        MeasureSet::WITH_ENVELOPE,
    );
    match &analysis.decodability {
        Decodability::Recovered { permissive } => {
            assert_eq!(
                permissive.outcome,
                crate::support::tool_run::ToolOutcome::Succeeded
            );
            assert!(permissive.produced_data);
        }
        other => panic!("un MP3 abîmé se décode en permissif : {other:?}"),
    }
    assert!(analysis.clip.is_some_and(|clip| clip.samples > 0));
    assert_eq!(ctx.launch_count(), 2);
}

#[test]
fn undecodable_media_are_rejected_not_errors() {
    for id in ["empty-0b", "random-bytes", "truncated-header"] {
        let ctx = AnalysisContext::new(ffmpeg());
        let analysis = analyze_now(&ctx, &witness(id), MeasureSet::WITH_ENVELOPE);
        match &analysis.decodability {
            Decodability::Rejected { permissive } => {
                assert!(!permissive.produced_data, "{id}");
            }
            other => panic!("{id} : {other:?}"),
        }
        assert!(
            analysis.clip.is_none(),
            "{id} : pas d'écrêtage sans échantillon"
        );
    }
}

#[test]
fn the_clip_summary_is_the_one_of_the_clip_branch_not_the_envelope_branch() {
    for id in ["loud-clipped", "near-silent", "quiet-45", "wav-stereo-48k"] {
        let with = analysis_of(id, MeasureSet::WITH_ENVELOPE);
        let without = analysis_of(id, MeasureSet::BASE);
        assert_eq!(
            with.clip, without.clip,
            "{id} : avec et sans branche enveloppe"
        );
        assert!(with.clip.is_some(), "{id}");
    }
    let clipped = analysis_of("loud-clipped", MeasureSet::WITH_ENVELOPE);
    assert!(clipped
        .clip
        .unwrap()
        .clipped_samples()
        .is_some_and(|n| n > 0));
}

#[test]
fn stream_facts_come_from_the_input_block_not_the_output_block() {
    // Entrée FLAC stéréo, sortie `null` en PCM mono : le bloc Output ne doit pas parler.
    let flac = analysis_of("flac-stereo-44k", MeasureSet::WITH_ENVELOPE);
    let stream = flac.stream.as_ref().unwrap();
    assert_eq!(stream.codec.as_deref(), Some("flac"));
    assert_eq!(stream.channel_name.as_deref(), Some("stereo"));
    assert_eq!(stream.channel_count, Some(2));
    let surround = analysis_of("wav-51-48k", MeasureSet::WITH_ENVELOPE);
    let stream = surround.stream.as_ref().unwrap();
    assert_eq!(stream.sample_rate, Some(48_000));
    assert_eq!(stream.channel_count, Some(6));
}

#[test]
fn synthetic_blocks_are_read_by_rank_and_never_from_the_output() {
    let stderr = "\
Input #0, matroska,webm, from 'x.mka':
  Duration: 00:01:02.50, start: 0.000000, bitrate: 128 kb/s
  Stream #0:0: Video: mjpeg, yuvj420p, 300x300, 25 fps
  Stream #0:1(eng): Audio: opus, 48000 Hz, 5.1(side), fltp
  Stream #0:2(fra): Audio: mp3 (mp3float), 22050 Hz, mono, fltp, 64 kb/s
Stream mapping:
  Stream #0:1 -> #0:0 (opus -> pcm_s16le)
Output #0, null, to 'pipe:':
  Stream #0:0: Audio: pcm_s16le, 44100 Hz, stereo, s16, 1411 kb/s
";
    let first = read_stream_info(stderr, 0).unwrap();
    assert_eq!(first.codec.as_deref(), Some("opus"));
    assert_eq!(first.sample_rate, Some(48_000));
    assert_eq!(first.channel_count, Some(6));
    assert_eq!(first.duration_secs, Some(62.5));
    let second = read_stream_info(stderr, 1).unwrap();
    assert_eq!(second.codec.as_deref(), Some("mp3"));
    assert_eq!(second.sample_rate, Some(22_050));
    assert_eq!(second.channel_name.as_deref(), Some("mono"));
    assert_eq!(second.channel_count, Some(1));
    let missing = read_stream_info(stderr, 2).unwrap();
    assert_eq!(missing.codec, None);
    assert!(read_stream_info(
        "Output #0, null\n  Stream #0:0: Audio: pcm_s16le, 44100 Hz, mono\n",
        0
    )
    .is_none());
}

#[test]
fn the_stream_rank_selects_the_audio_stream() {
    let path = witness("multi-stream");
    let ctx = AnalysisContext::new(ffmpeg());
    let mut first = request(&path, MeasureSet::WITH_ENVELOPE);
    first.stream_rank = Some(0);
    let mut second = request(&path, MeasureSet::WITH_ENVELOPE);
    second.stream_rank = Some(1);
    let one = analyze(&ctx, &first, &never).unwrap();
    let two = analyze(&ctx, &second, &never).unwrap();
    assert_eq!(ctx.launch_count(), 2, "le rang est dans la clé");
    assert_ne!(
        one.envelope.as_ref().unwrap().len(),
        two.envelope.as_ref().unwrap().len(),
        "les deux flux n'ont pas la même durée"
    );
    // Le flux de rang 1 : même enveloppe que la commande d'aujourd'hui patchée sur 0:a:1.
    let mut args = edge_envelope_args(&path);
    let map = args.iter().position(|arg| arg == "-map").unwrap() + 1;
    args[map] = "0:a:1".to_string();
    let reference = run(
        &ToolInvocation {
            program: ffmpeg(),
            args,
        },
        &ToolLimits {
            deadline: Duration::from_secs(60),
            stderr: StderrPolicy::Bounded {
                max_bytes: MEASUREMENT_STDERR_LIMIT,
            },
            stdout: StdoutPolicy::Discard,
            on_first_output: None,
        },
        &never,
        &LaunchCounter::new(),
    );
    let expected = parse_rms_envelope(&reference.stderr);
    let got = two.envelope.as_ref().unwrap().pairs();
    assert_eq!(expected.len(), got.len());
    assert!(expected
        .iter()
        .zip(&got)
        .all(|(a, b)| a.0.to_bits() == b.0.to_bits() && a.1.to_bits() == b.1.to_bits()));
}

/// Les paires de la passe A égalent celles de `measure_edge_envelope`, et les
/// bords qui en découlent aussi, sur chaque témoin court.
#[test]
fn envelope_pairs_and_edges_equal_todays_on_every_witness() {
    let ffmpeg = ffmpeg();
    let mut compared = 0;
    for (id, path) in all_witnesses() {
        let Ok(today) = measure_edge_envelope(&ffmpeg, &path) else {
            continue;
        };
        let analysis = analyze_now(
            &AnalysisContext::new(ffmpeg.clone()),
            &path,
            MeasureSet::WITH_ENVELOPE,
        );
        let got = analysis.envelope.as_ref().expect("enveloppe").pairs();
        assert_eq!(today.len(), got.len(), "{id} : fenêtres");
        for (a, b) in today.iter().zip(&got) {
            assert_eq!(
                (a.0.to_bits(), a.1.to_bits()),
                (b.0.to_bits(), b.1.to_bits()),
                "{id}"
            );
        }
        assert_eq!(analysis.edges(), Some(edges_from_envelope(&today)), "{id}");
        compared += 1;
    }
    assert!(compared > 20, "trop peu de témoins comparés : {compared}");
}

#[test]
fn mono_sums_are_supported_and_mono_needs_no_sums() {
    let ctx = AnalysisContext::new(ffmpeg());
    let path = witness("wav-mono-44k");
    let mut wanted = request(&path, MeasureSet::BASE);
    wanted.measures.mono_sums = true;
    let analysis = analyze(&ctx, &wanted, &never).unwrap();
    assert!(analysis.mono.is_none());
    assert_eq!(
        analysis.mono_assessment().verdict,
        crate::support::audio_norm::mono_compat::MonoVerdict::Unaffected
    );
    assert_eq!(ctx.launch_count(), 1);
}

#[test]
fn time_break_and_zero_sample_witnesses_are_built_by_the_tests() {
    let dir = scratch("created-witnesses");
    assert!(time_break_witness(&dir).exists());
    assert!(zero_sample_wav(&dir).exists());
}
