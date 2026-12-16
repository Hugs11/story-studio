//! Routes de banc de l'analyse d'un son. Elles ne font pas partie de la capture
//! (`ROUTES`) : elles servent la paire de routes du pilote, qui compare deux
//! chemins d'un **même binaire**.
//!
//! - `analyse` : la passe A avec enveloppe (un décodage), puis la passe B sur le
//!   rabattement seul ;
//! - `analyse-avant` : la même information par les commandes d'aujourd'hui, en
//!   séquence — validation du graphe (mêmes arguments que `decode_probe`),
//!   `measure_edge_envelope`, commande d'écrêtage du vérificateur, `ffmpeg -i`,
//!   puis `measure_loudness_for_generation` ;
//! - `analyse-a` et `enveloppe` : la passe A seule contre l'enveloppe seule
//!   d'aujourd'hui (le surcoût que paieront les menus, qui ne valident pas).
//!
//! Chaque appel part d'un contexte neuf : aucun cache ne sert la seconde passe
//! d'un banc « à chaud ».

use std::path::Path;
use std::process::{Command, Stdio};
use std::sync::Arc;
use std::time::{Duration, Instant};

use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use super::{record_for, Session};
use crate::sound_oracle::config::Setting;
use crate::sound_oracle::inputs::Input;
use crate::sound_oracle::record::{num, opt_num, Record};
use crate::support::audio_norm::analysis::{
    analyze, loudness, parse_audio_stream, parse_duration, AnalysisContext, AnalysisError,
    AnalysisRequest, Decodability, DownmixLaw, LoudnessMode, LoudnessOutcome, MeasureSet, Sharing,
};
use crate::support::audio_norm::{
    edges_from_envelope, measure_edge_envelope, measure_loudness_for_generation, EdgeMeasure,
    DEVICE_DOWNMIX_FILTER, DEVICE_DOWNMIX_S16_FILTER,
};
use crate::support::ffmpeg::apply_no_window;

/// Les routes de banc de cette famille.
pub(crate) const BENCH_ROUTES: [&str; 7] = [
    "analyse",
    "analyse-avant",
    "analyse-a",
    "enveloppe",
    "analyse-a-sans-mono",
    "diagnostic-sans-clip",
    "diagnostic-clip",
];

/// Un son d'une heure d'enveloppe se décode bien avant : l'échéance n'existe
/// que pour qu'un blocage ne fige pas le banc.
const DEADLINE: Duration = Duration::from_secs(900);

fn content_sha256(path: &Path) -> Option<[u8; 32]> {
    let mut file = std::fs::File::open(path).ok()?;
    let mut hasher = Sha256::new();
    std::io::copy(&mut file, &mut hasher).ok()?;
    Some(hasher.finalize().into())
}

fn edges_json(edges: EdgeMeasure) -> Value {
    match edges {
        EdgeMeasure::Measured { leading, trailing } => {
            json!({"leading": num(leading), "trailing": num(trailing)})
        }
        EdgeMeasure::AllSilence => json!("all-silence"),
        EdgeMeasure::Unreadable => json!("unreadable"),
    }
}

fn loudness_json(outcome: &LoudnessOutcome) -> Value {
    match outcome {
        LoudnessOutcome::Measured(m) | LoudnessOutcome::Silent(m) => json!({
            "integratedLufs": num(m.integrated_lufs),
            "truePeakDb": num(m.true_peak_db),
            "loudnessRangeLu": num(m.loudness_range_lu),
        }),
        LoudnessOutcome::ToolFailed { .. } | LoudnessOutcome::SummaryMissing => {
            json!({"unmeasured": "failed"})
        }
        other => json!({"unmeasured": format!("{other:?}")}),
    }
}

/// Le garde-fou de la paire : les mêmes faits, des deux côtés, dans la même forme.
fn facts_json(
    valid: bool,
    clip: Option<(f64, Option<u64>, u64)>,
    stream: (Option<String>, Option<u32>, Option<String>, Option<f64>),
    envelope: &[(f64, f64)],
    loudness: &Value,
) -> Value {
    let (codec, rate, channels, duration) = stream;
    json!({
        "valid": valid,
        "clip": clip.map(|(peak, count, samples)| json!({
            "peakDb": num(peak), "peakCount": count, "samples": samples,
        })),
        "stream": {"codec": codec, "sampleRate": rate, "channels": channels, "durationSecs": opt_num(duration)},
        "envelopeWindows": envelope.len(),
        "edges": edges_json(edges_from_envelope(envelope)),
        "loudness": loudness,
    })
}

fn refusal(code: &str, detail: &str) -> Value {
    json!({"code": code, "params": {"kind": detail}})
}

pub(super) fn run(session: &Session, input: &Input, setting: Setting, route: &str) -> Vec<Record> {
    let mut record = record_for(input, route, setting, "analyse");
    match route {
        "analyse" => analyse(session, input, &mut record, true, true),
        "analyse-a" => analyse(session, input, &mut record, false, true),
        "analyse-a-sans-mono" => analyse(session, input, &mut record, false, false),
        "analyse-avant" => before(session, input, &mut record),
        "enveloppe" => envelope_only(session, input, &mut record),
        "diagnostic-sans-clip" | "diagnostic-clip" => {
            diagnostic_clip(session, input, &mut record, route == "diagnostic-clip")
        }
        _ => {}
    }
    vec![record]
}

/// La passe A (et la passe B si `with_loudness`).
fn analyse(session: &Session, input: &Input, record: &mut Record, with_loudness: bool, mono: bool) {
    let Some(sha) = content_sha256(&input.path) else {
        record.refusal = Some(super::precondition_refused(&record.route, "empreinte"));
        return;
    };
    let mut context = AnalysisContext::new(session.ffmpeg.clone())
        .with_decode_started(Arc::new(|| super::cancellation::emit("decode-started")));
    context.mono_enabled = mono;
    let request = AnalysisRequest {
        source: &input.path,
        content_sha256: sha,
        stream_rank: None,
        measures: MeasureSet::WITH_ENVELOPE,
        downmix: DownmixLaw::Ordinary,
        sharing: Sharing::Shared,
        deadline: Instant::now() + DEADLINE,
    };
    let cancel = || super::cancellation::requested();
    let analysis = match super::timed(|| analyze(&context, &request, &cancel)) {
        Ok(analysis) => analysis,
        Err(AnalysisError::Cancelled) => {
            record.refusal = Some(refusal("ORACLE_ANALYSIS_CANCELLED", "cancelled"));
            return;
        }
        Err(error) => {
            record.refusal = Some(refusal("ORACLE_ANALYSIS_FAILED", &format!("{error:?}")));
            return;
        }
    };
    let measured = if with_loudness {
        let filters = vec![DEVICE_DOWNMIX_FILTER.to_string()];
        let outcome = super::timed(|| {
            loudness(
                &context,
                &analysis,
                &request,
                &filters,
                LoudnessMode::Generation,
                &cancel,
            )
        });
        if outcome == LoudnessOutcome::Cancelled {
            record.refusal = Some(refusal("ORACLE_ANALYSIS_CANCELLED", "cancelled"));
            return;
        }
        loudness_json(&outcome)
    } else {
        Value::Null
    };
    let stream = analysis.stream.as_ref();
    let pairs = analysis
        .envelope
        .as_ref()
        .map(|envelope| envelope.pairs())
        .unwrap_or_default();
    record.measures = facts_json(
        !matches!(analysis.decodability, Decodability::Rejected { .. }),
        analysis
            .clip
            .map(|clip| (clip.peak_db, clip.peak_count, clip.samples)),
        (
            stream.and_then(|s| s.codec.clone()),
            stream.and_then(|s| s.sample_rate),
            stream.and_then(|s| s.channel_name.clone()),
            stream.and_then(|s| s.duration_secs),
        ),
        &pairs,
        &measured,
    );
}

/// Exécute une commande comme les chemins d'aujourd'hui : `stdout` compté ou
/// jeté, `stderr` rendu.
fn today_run(ffmpeg: &Path, args: &[String], count_stdout: bool) -> (bool, u64, String) {
    let mut command = Command::new(ffmpeg);
    apply_no_window(&mut command);
    let spawned = command
        .args(args)
        .stdin(Stdio::null())
        .stdout(if count_stdout {
            Stdio::piped()
        } else {
            Stdio::null()
        })
        .stderr(Stdio::piped())
        .spawn();
    let Ok(mut child) = spawned else {
        return (false, 0, String::new());
    };
    let mut stderr = child.stderr.take();
    let errors = std::thread::spawn(move || {
        let mut text = Vec::new();
        if let Some(stream) = stderr.as_mut() {
            let _ = std::io::copy(stream, &mut text);
        }
        String::from_utf8_lossy(&text).into_owned()
    });
    let bytes = child.stdout.take().map_or(0, |mut stream| {
        std::io::copy(&mut stream, &mut std::io::sink()).unwrap_or(0)
    });
    let status = child.wait();
    (
        status.is_ok_and(|status| status.success()),
        bytes,
        errors.join().unwrap_or_default(),
    )
}

fn strings(args: &[&str]) -> Vec<String> {
    args.iter().map(|arg| arg.to_string()).collect()
}

/// Les arguments de `decode_probe` (graphe) : décodage `s16le` compté.
fn decode_probe_args(path: &Path) -> Vec<String> {
    strings(&[
        "-hide_banner",
        "-nostats",
        "-v",
        "error",
        "-i",
        &path.to_string_lossy(),
        "-map",
        "0:a:0",
        "-f",
        "s16le",
        "-",
    ])
}

/// Les arguments de `measure_clip_stats` (vérificateur).
fn clip_args(path: &Path) -> Vec<String> {
    let filter = format!(
        "{DEVICE_DOWNMIX_S16_FILTER},astats=metadata=0:measure_perchannel=none:measure_overall=Peak_level+Peak_count+Number_of_samples"
    );
    strings(&[
        "-hide_banner",
        "-nostats",
        "-i",
        &path.to_string_lossy(),
        "-map",
        "0:a:0",
        "-af",
        &filter,
        "-f",
        "null",
        "-",
    ])
}

fn count_field(stderr: &str, label: &str) -> Option<u64> {
    let position = stderr.find(label)? + label.len();
    let value = stderr[position..]
        .split_whitespace()
        .next()?
        .parse::<f64>()
        .ok()?;
    (value.is_finite() && value >= 0.0).then_some(value as u64)
}

fn clip_of(stderr: &str) -> Option<(f64, Option<u64>, u64)> {
    let peak = stderr
        .split("Peak level dB:")
        .nth(1)?
        .split_whitespace()
        .next()?
        .parse::<f64>()
        .ok()?;
    Some((
        peak,
        count_field(stderr, "Peak count:"),
        count_field(stderr, "Number of samples:")?,
    ))
}

/// Les commandes d'aujourd'hui, en séquence.
fn before(session: &Session, input: &Input, record: &mut Record) {
    let ffmpeg = &session.ffmpeg;
    let path = &input.path;
    let measured = super::timed(|| {
        let (probe_ok, probe_bytes, _) = today_run(ffmpeg, &decode_probe_args(path), true);
        let envelope = measure_edge_envelope(ffmpeg, path).unwrap_or_default();
        let (_, _, clip_text) = today_run(ffmpeg, &clip_args(path), false);
        let (_, _, info_text) = today_run(
            ffmpeg,
            &strings(&["-hide_banner", "-i", &path.to_string_lossy()]),
            false,
        );
        let filters = vec![DEVICE_DOWNMIX_FILTER.to_string()];
        let loudness = measure_loudness_for_generation(ffmpeg, path, &filters);
        (
            probe_ok && probe_bytes > 0,
            envelope,
            clip_text,
            info_text,
            loudness,
        )
    });
    let (valid, envelope, clip_text, info_text, loudness) = measured;
    let (codec, rate, channels) = parse_audio_stream(&info_text);
    let loudness = match loudness {
        Ok(measure) => json!({
            "integratedLufs": num(measure.integrated_lufs),
            "truePeakDb": num(measure.true_peak_db),
            "loudnessRangeLu": num(measure.loudness_range_lu),
        }),
        Err(_) => json!({"unmeasured": "failed"}),
    };
    record.measures = facts_json(
        valid,
        clip_of(&clip_text),
        (codec, rate, channels, parse_duration(&info_text)),
        &envelope,
        &loudness,
    );
}

/// L'enveloppe d'aujourd'hui, seule.
fn envelope_only(session: &Session, input: &Input, record: &mut Record) {
    let envelope = super::timed(|| measure_edge_envelope(&session.ffmpeg, &input.path));
    match envelope {
        Ok(pairs) => {
            record.measures = json!({
                "envelopeWindows": pairs.len(),
                "edges": edges_json(edges_from_envelope(&pairs)),
            });
        }
        Err(_) => record.refusal = Some(refusal("ORACLE_ANALYSIS_FAILED", "envelope")),
    }
}

const CLIP_FILTER: &str = "astats@clip=length=0:metadata=0:measure_perchannel=none:measure_overall=Peak_level+Peak_count+Number_of_samples";
fn diagnostic_args(
    source: &Path,
    stream_rank: Option<u32>,
    downmix: DownmixLaw,
    with_envelope: bool,
    strict: bool,
) -> Vec<String> {
    let specifier = crate::support::ffmpeg::audio_stream_specifier(stream_rank);
    let mut args = vec!["-hide_banner".to_string(), "-nostats".to_string()];
    if strict {
        args.push("-xerror".to_string());
    }
    args.extend(["-i".to_string(), source.to_string_lossy().to_string()]);
    if with_envelope {
        // Un rabattement commun, puis deux branches : l'enveloppe (format
        // négocié comme la mesure des bords d'aujourd'hui) et l'écrêtage
        // (16 bits comme la conteuse décode).
        let graph = format!(
            "[{specifier}]{},asplit=2[e][c];\
             [e]asetnsamples=n={}:p=0,astats=metadata=1:reset=1:measure_perchannel=none:measure_overall=RMS_level,ametadata=print:key=lavfi.astats.Overall.RMS_level[eo];\
             [c]aformat=sample_fmts=s16,{CLIP_FILTER}[co]",
            downmix.filter(),
            1024,
        );
        args.extend(
            [
                "-filter_complex",
                graph.as_str(),
                "-map",
                "[eo]",
                "-f",
                "null",
                "-",
                "-map",
                "[co]",
                "-f",
                "null",
                "-",
            ]
            .map(str::to_string),
        );
    } else {
        args.extend(
            [
                "-map",
                specifier.as_str(),
                "-af",
                format!("{},aformat=sample_fmts=s16,{CLIP_FILTER}", downmix.filter()).as_str(),
                "-f",
                "null",
                "-",
            ]
            .map(str::to_string),
        );
    }
    args
}

fn diagnostic_clip(session: &Session, input: &Input, record: &mut Record, with_clip: bool) {
    let mut args = diagnostic_args(&input.path, None, DownmixLaw::Ordinary, true, true);
    if !with_clip {
        let at = args.iter().position(|a| a == "-filter_complex").unwrap();
        let graph = args[at + 1]
            .split(";[c]")
            .next()
            .unwrap()
            .replace(",asplit=2[e][c];[e]", ",");
        args[at + 1] = graph;
        let map = args.iter().position(|a| a == "[co]").unwrap();
        args.drain(map - 1..map + 4);
    }
    let (ok, pairs) = super::timed(|| {
        let (ok, _, text) = today_run(&session.ffmpeg, &args, false);
        (ok, crate::support::audio_norm::parse_rms_envelope(&text))
    });
    if !ok || pairs.is_empty() {
        record.refusal = Some(refusal("ORACLE_ANALYSIS_FAILED", "diagnostic-clip"));
    }
    let mut hash = Sha256::new();
    for (time, rms) in &pairs {
        hash.update(time.to_bits().to_le_bytes());
        hash.update(rms.to_bits().to_le_bytes());
    }
    record.measures =
        json!({"envelopeSha256": format!("{:x}", hash.finalize()), "windows": pairs.len()});
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::sound_oracle::config::Config;
    use crate::sound_oracle::inputs::Kind;
    use crate::sound_oracle::witnesses::shared_set;
    use crate::support::ffmpeg::get_ffmpeg_path;

    fn input_of(id: &str) -> Input {
        let item = shared_set().iter().find(|item| item.id == id).unwrap();
        Input {
            id: format!("t:{id}"),
            family: "temoin".into(),
            kind: Kind::Sound,
            path: item.path.clone(),
            second: None,
            wide: false,
        }
    }

    /// La route d'avant (commandes d'aujourd'hui) et la route d'après (analyse)
    /// rendent les mêmes faits : la paire du banc compare bien deux chemins qui
    /// mesurent la même chose.
    #[test]
    fn the_two_routes_of_the_pair_report_the_same_facts() {
        let ffmpeg = get_ffmpeg_path().expect("FFmpeg requis");
        let dir = std::env::temp_dir().join(format!(
            "ss_oracle_pair_{}_{}",
            std::process::id(),
            crate::support::ffmpeg::now_millis()
        ));
        let session = Session::new(Config::for_test(&dir), ffmpeg).unwrap();
        for id in [
            "wav-stereo-44k",
            "short-350ms-bare",
            "silence-total",
            "mp3-damaged-middle",
            "random-bytes",
        ] {
            let input = input_of(id);
            let after = run(&session, &input, Setting::DEFAULT, "analyse");
            let before = run(&session, &input, Setting::DEFAULT, "analyse-avant");
            assert_eq!(after.len(), 1);
            assert!(after[0].refusal.is_none(), "{id} : {:?}", after[0].refusal);
            assert!(before[0].refusal.is_none(), "{id}");
            assert_eq!(after[0].measures, before[0].measures, "{id}");
        }
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn diagnostic_clip_preserves_every_time_rms_pair() {
        let ffmpeg = get_ffmpeg_path().expect("FFmpeg requis");
        let dir = std::env::temp_dir().join(format!("ss_clip_{}", uuid::Uuid::new_v4()));
        let session = Session::new(Config::for_test(&dir), ffmpeg).unwrap();
        for id in ["wav-stereo-48k", "wav-mono-44k", "silence-total"] {
            let input = input_of(id);
            let a = run(&session, &input, Setting::DEFAULT, "diagnostic-sans-clip");
            let b = run(&session, &input, Setting::DEFAULT, "diagnostic-clip");
            assert!(a[0].refusal.is_none() && b[0].refusal.is_none());
            assert_eq!(a[0].measures, b[0].measures, "{id}");
        }
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn the_informative_pair_runs_and_reports_the_same_envelope() {
        let ffmpeg = get_ffmpeg_path().expect("FFmpeg requis");
        let dir = std::env::temp_dir().join(format!(
            "ss_oracle_pair_info_{}_{}",
            std::process::id(),
            crate::support::ffmpeg::now_millis()
        ));
        let session = Session::new(Config::for_test(&dir), ffmpeg).unwrap();
        let input = input_of("wav-stereo-48k");
        let full = run(&session, &input, Setting::DEFAULT, "analyse-a");
        let without_mono = run(&session, &input, Setting::DEFAULT, "analyse-a-sans-mono");
        assert!(without_mono[0].refusal.is_none());
        assert_eq!(full[0].measures, without_mono[0].measures);
        let only = run(&session, &input, Setting::DEFAULT, "enveloppe");
        assert!(full[0].refusal.is_none() && only[0].refusal.is_none());
        assert_eq!(
            full[0].measures["envelopeWindows"],
            only[0].measures["envelopeWindows"]
        );
        assert_eq!(full[0].measures["edges"], only[0].measures["edges"]);
        let _ = std::fs::remove_dir_all(dir);
    }
}
