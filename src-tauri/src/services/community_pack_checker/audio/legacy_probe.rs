//! Copie de `b87db144`, ne pas modifier ; sert d'attente aux tests de parité.
//!
//! Le vérificateur d'avant l'analyse unique, tel quel : `probe_audio`,
//! `probe_audio_signal`, `measure_output_preview`, `measure_clip_stats`,
//! `parse_count_field`, `edge_trim_filters`, `run_ffmpeg` et `fix_audio_file`
//! (sa mesure EBU comprise), plus une colle de test (`analyze_audio_file`). Seuls
//! les imports sont adaptés. Retirée avec le rabattement `Fold`, ou mise à jour pour `Fold`.
#![allow(dead_code)]

use std::path::Path;
use std::process::{Command, Stdio};

use super::{
    analyze_audio_probe, audio_format_invalid, classify_edge_silence, compact_ffmpeg_error,
    loudness_action_reason, needs_loudness_fix, AudioFixPlan, AudioProbe,
    EdgeSilenceClassification,
};
use crate::services::community_pack_checker::models::{AudioValidationItem, PackValidationIssue};
use crate::support::audio_norm::analysis::{parse_audio_stream, parse_duration};
use crate::support::audio_norm::{
    build_edge_silence_filters, build_loudness_filters, build_selected_edge_silence_filters,
    edges_after_gain, edges_from_envelope, measure_edge_envelope, measure_loudness_ebur128,
    plan_loudness_fix, EdgeMeasure, EdgeSilenceSelection, LoudnessAction, DEVICE_DOWNMIX_FILTER,
    DEVICE_DOWNMIX_S16_FILTER, DEVICE_ENCODE_DOWNMIX_FILTER, DEVICE_ENCODE_SWR_ARGS,
    EDGE_SILENCE_SEC, TARGET_LUFS, VALIDATION_WINDOW_LUFS,
};
use crate::support::ffmpeg::apply_no_window;
use crate::support::user_message::{self, codes};

pub(crate) fn fix_audio_file(
    ffmpeg: &Path,
    input: &Path,
    output: &Path,
    item: &AudioValidationItem,
    plan: AudioFixPlan,
) -> Result<(), String> {
    fix_audio_file_with_gain(ffmpeg, input, output, item, plan, None)
}

/// La même correction, avec un gain imposé (`Some`) au lieu de celui que la copie mesure sur sa
/// propre chaîne : l'attente des tests de parité quand le gain suit la mesure du diagnostic
/// (Q2). `None` : la copie d'avant, au bit. Seul ajout à la copie.
pub(crate) fn fix_audio_file_with_gain(
    ffmpeg: &Path,
    input: &Path,
    output: &Path,
    item: &AudioValidationItem,
    plan: AudioFixPlan,
    imposed_action: Option<LoudnessAction>,
) -> Result<(), String> {
    if !plan.has_operations() {
        return Err({
            let _msg_item_file_path = (item.file_path).to_string();
            user_message::UserMessage::new(codes::CHECKER_AUDIO_CORRECTION_PLAN_EMPTY)
                .param(
                    "itemFilePath",
                    user_message::transport_param(_msg_item_file_path.clone()),
                )
                .with_detail(format!(
                    "Plan de correction audio vide : {_msg_item_file_path}",
                    _msg_item_file_path = user_message::transport_detail(&_msg_item_file_path),
                ))
                .into_transport()
        });
    }
    let rebuild_leading = plan.rebuild_leading_silence;
    let rebuild_trailing = plan.rebuild_trailing_silence;
    // A fade may cease to be silence after gain: trim only the predicted quiet
    // part, preserving the newly audible content before adding clean padding.
    let trim_start = item
        .edges_after_gain
        .map(|edges| edges.0)
        .unwrap_or_else(|| item.leading_silence_secs.unwrap_or(0.0));
    let trim_trailing = item
        .edges_after_gain
        .map(|edges| edges.1)
        .unwrap_or_else(|| item.trailing_silence_secs.unwrap_or(0.0));

    let selected_trim = if rebuild_leading { trim_start } else { 0.0 }
        + if rebuild_trailing { trim_trailing } else { 0.0 };
    if let Some(duration) = item.duration_secs {
        if selected_trim >= duration - 0.05 {
            return Err({
                let _msg_item_file_path = (item.file_path).to_string();
                user_message::UserMessage::new(codes::CHECKER_AUDIO_CORRECTED_TOO_SHORT)
                    .param(
                        "itemFilePath",
                        user_message::transport_param(_msg_item_file_path.clone()),
                    )
                    .with_detail(format!(
                        "Audio trop court après ajustement des silences : {_msg_item_file_path}",
                        _msg_item_file_path = user_message::transport_detail(&_msg_item_file_path),
                    ))
                    .into_transport()
            });
        }
    }
    let edge_filters = build_selected_edge_silence_filters(
        trim_start,
        trim_trailing,
        EDGE_SILENCE_SEC,
        EdgeSilenceSelection {
            leading: rebuild_leading,
            trailing: rebuild_trailing,
        },
    );
    let mut output_filters = edge_filters.pre_filters;

    if output_filters
        .iter()
        .any(|filter| filter.starts_with("atrim="))
    {
        if let Some(duration) = item.duration_secs {
            if duration <= 0.05 {
                return Err({
                    let _msg_item_file_path = (item.file_path).to_string();
                    user_message::UserMessage::new(
                        codes::CHECKER_AUDIO_CORRECTED_TOO_SHORT,
                    )
                        .param(
                            "itemFilePath",
                            user_message::transport_param(_msg_item_file_path.clone()),
                        )
                        .with_detail(format!(
                            "Audio trop court après ajustement des silences : {_msg_item_file_path}",
                            _msg_item_file_path = user_message::transport_detail(&_msg_item_file_path),
                        ))
                        .into_transport()
                });
            }
        }
    }

    output_filters.push(DEVICE_DOWNMIX_FILTER.to_string());

    if plan.fix_loudness {
        let action = if let Some(action) = imposed_action {
            action
        } else {
            // Measure the selected trim, mono conversion AND added silence. The
            // integrated level changes when padding moves the EBU analysis blocks.
            let mut measurement_filters = output_filters.clone();
            measurement_filters.extend(edge_filters.post_filters.iter().cloned());
            let measure =
            measure_loudness_ebur128(ffmpeg, input, &measurement_filters).map_err(|e| {
                {
                let _msg_item_file_path = (item.file_path).to_string();
                let _msg_error = (e).to_string();
                user_message::UserMessage::new(
                    codes::CHECKER_CORRECTION_LEVEL_MEASURE_FAILED,
                )
                    .param(
                        "itemFilePath",
                        user_message::transport_param(_msg_item_file_path.clone()),
                    )
                    .param("error", user_message::transport_param(_msg_error.clone()))
                    .with_detail(format!(
                        "Mesure de niveau impossible pendant la correction de {_msg_item_file_path} : {_msg_error}",
                        _msg_error = user_message::transport_detail(&_msg_error),
                        _msg_item_file_path = user_message::transport_detail(&_msg_item_file_path),
                    ))
                    .into_transport()
                }
            })?;
            plan_loudness_fix(measure.integrated_lufs, measure.true_peak_db)
        };
        if matches!(action, LoudnessAction::Uncorrectable { .. }) {
            return Err({
                let _msg_item_file_path = (item.file_path).to_string();
                let volume_adjustment_reason = (loudness_action_reason(&action)).to_string();
                user_message::UserMessage::new(
                    codes::CHECKER_AUDIO_NORMALIZATION_UNAVAILABLE,
                )
                    .param(
                        "itemFilePath",
                        user_message::transport_param(_msg_item_file_path.clone()),
                    )
                    .param(
                        "normalizationReason",
                        user_message::transport_param(volume_adjustment_reason.clone()),
                    )
                    .with_detail(format!(
                        "Normalisation audio indisponible pour {_msg_item_file_path} : {volume_adjustment_reason}",
                        _msg_item_file_path = user_message::transport_detail(&_msg_item_file_path),
                        volume_adjustment_reason = user_message::transport_detail(&volume_adjustment_reason),
                    ))
                    .into_transport()
            });
        }
        output_filters.extend(build_loudness_filters(&action));
    } else if let Some(peak) = item.true_peak_db {
        // The analysis already measures the mono downmix. Reuse its peak for
        // this re-encode and ask the shared planner for peak control at 0 dB gain.
        // This prediction relies on the measurement chain of `probe_audio_signal`
        // (edge trim, device-profile downmix, DEVICE_DOWNMIX_FILTER, ebur128): keep both in step.
        let action = plan_loudness_fix(TARGET_LUFS, peak);
        output_filters.extend(build_loudness_filters(&action));
    }

    output_filters.extend(edge_filters.post_filters);

    // Mesures sur le rabattement explicite, encodage sur la même loi exprimée par le
    // rééchantillonneur de FFmpeg : le rééchantillonnage à 44,1 kHz reste en fin de chaîne
    // (un mono sort comme avant le profil appareil). Voir `DEVICE_ENCODE_DOWNMIX_FILTER`.
    let encode_filters: Vec<String> = output_filters
        .iter()
        .map(|filter| {
            if filter == DEVICE_DOWNMIX_FILTER {
                DEVICE_ENCODE_DOWNMIX_FILTER.to_string()
            } else {
                filter.clone()
            }
        })
        .collect();

    let mut cmd = Command::new(ffmpeg);
    cmd.arg("-y")
        .arg("-i")
        .arg(input)
        .arg("-vn")
        .arg("-map")
        .arg("0:a:0")
        .arg("-af")
        .arg(encode_filters.join(","))
        .arg("-ar")
        .arg("44100")
        .arg("-ac")
        .arg("1")
        .args(DEVICE_ENCODE_SWR_ARGS)
        .arg("-c:a")
        .arg("libmp3lame")
        .arg("-q:a")
        .arg("5")
        .arg("-map_metadata")
        .arg("-1")
        .arg("-id3v2_version")
        .arg("0")
        // Le format de sortie est imposé : il ne dépend plus de l'extension du chemin.
        .arg("-f")
        .arg("mp3")
        .arg(output)
        .stdout(Stdio::null())
        .stderr(Stdio::piped());
    apply_no_window(&mut cmd);
    let out = cmd.output().map_err(|e| {
        let _msg_error = (e).to_string();
        user_message::UserMessage::new(codes::CHECKER_FFMPEG_START_FAILED)
            .param("error", user_message::transport_param(_msg_error.clone()))
            .with_detail(format!(
                "Impossible de lancer FFmpeg : {_msg_error}",
                _msg_error = user_message::transport_detail(&_msg_error)
            ))
            .into_transport()
    })?;
    if !out.status.success() {
        return Err({
            let _msg_item_file_path = (item.file_path).to_string();
            let ffmpeg_error_message = (compact_ffmpeg_error(&out.stderr)).to_string();
            user_message::UserMessage::new(codes::CHECKER_AUDIO_CORRECTION_FAILED)
                .param(
                    "itemFilePath",
                    user_message::transport_param(_msg_item_file_path.clone()),
                )
                .param(
                    "toolError",
                    user_message::transport_param(ffmpeg_error_message.clone()),
                )
                .with_detail(format!(
                    "Correction audio échouée pour {_msg_item_file_path} :\n{ffmpeg_error_message}",
                    ffmpeg_error_message = user_message::transport_detail(&ffmpeg_error_message),
                    _msg_item_file_path = user_message::transport_detail(&_msg_item_file_path),
                ))
                .into_transport()
        });
    }
    Ok(())
}

pub(crate) fn measure_output_preview(
    ffmpeg: &Path,
    input: &Path,
    filters: &[String],
) -> Option<f64> {
    // Materialize the output chain without lossy encoding so that the analysis
    // can detect its actual edges (including fades affected by the limiter).
    let preview = super::super::unique_pack_workspace("audio_preview").with_extension("wav");
    let measured = (|| {
        let mut command = Command::new(ffmpeg);
        apply_no_window(&mut command);
        let output = command
            .args(["-y", "-i"])
            .arg(input)
            .args(["-vn", "-map", "0:a:0", "-af"])
            .arg(filters.join(","))
            .args(["-c:a", "pcm_f32le"])
            .arg(&preview)
            .stdout(Stdio::null())
            .stderr(Stdio::piped())
            .output()
            .ok()?;
        if !output.status.success() {
            return None;
        }
        // Exactly the same measurement as reanalysis, without recursively
        // forecasting another correction or measuring clipping.
        probe_audio_signal(ffmpeg, &preview).ok()?.0.integrated_lufs
    })();
    let _ = std::fs::remove_file(preview);
    measured
}

pub(crate) fn probe_audio_signal(
    ffmpeg: &Path,
    input: &Path,
) -> Result<(AudioProbe, Vec<(f64, f64)>), String> {
    let mut probe = AudioProbe::default();
    let metadata = run_ffmpeg(ffmpeg, input, &["-hide_banner", "-i"])?;
    probe.duration_secs = parse_duration(&metadata);
    let (codec, sample_rate, channels) = parse_audio_stream(&metadata);
    probe.codec = codec;
    probe.sample_rate = sample_rate;
    probe.channels = channels;

    let envelope = measure_edge_envelope(ffmpeg, input).unwrap_or_default();
    match edges_from_envelope(&envelope) {
        EdgeMeasure::Measured { leading, trailing } => {
            probe.leading_silence_secs = Some(leading);
            probe.trailing_silence_secs = Some(trailing);
        }
        EdgeMeasure::AllSilence => {
            probe.audio_is_silent = true;
        }
        EdgeMeasure::Unreadable => {}
    }

    let mut loudness_filters = edge_trim_filters(
        probe.leading_silence_secs,
        probe.trailing_silence_secs,
        probe.duration_secs,
    );
    loudness_filters.push(DEVICE_DOWNMIX_FILTER.to_string());
    if let Ok(measure) = measure_loudness_ebur128(ffmpeg, input, &loudness_filters) {
        probe.integrated_lufs = Some(measure.integrated_lufs);
        probe.true_peak_db = Some(measure.true_peak_db);
    }
    Ok((probe, envelope))
}

pub(crate) fn probe_audio(ffmpeg: &Path, input: &Path) -> Result<AudioProbe, String> {
    let (mut probe, envelope) = probe_audio_signal(ffmpeg, input)?;
    if let (Some(lufs), Some(peak)) = (probe.integrated_lufs, probe.true_peak_db) {
        let changes_signal = audio_format_invalid(
            input,
            probe.codec.as_deref(),
            probe.sample_rate,
            probe.channels.as_deref(),
        ) || [probe.leading_silence_secs, probe.trailing_silence_secs]
            .into_iter()
            .any(|edge| classify_edge_silence(edge) == EdgeSilenceClassification::TooShort);
        if needs_loudness_fix(lufs, changes_signal) {
            let action = plan_loudness_fix(lufs, peak);
            let gain_db = match action {
                LoudnessAction::Gain { gain_db } | LoudnessAction::GainLimit { gain_db, .. } => {
                    gain_db
                }
                _ => 0.0,
            };
            if gain_db > 0.0 {
                if let EdgeMeasure::Measured { leading, trailing } =
                    edges_after_gain(&envelope, gain_db)
                {
                    probe.edges_after_gain = Some((leading, trailing));
                }
            }
            if action.is_correctable() {
                // Select the same edges and measure the same padding as correction:
                // EBU block alignment can change which shared plan branch applies.
                let short =
                    |edge| classify_edge_silence(edge) == EdgeSilenceClassification::TooShort;
                let (trim_start, trim_end) = probe.edges_after_gain.unwrap_or((
                    probe.leading_silence_secs.unwrap_or(0.0),
                    probe.trailing_silence_secs.unwrap_or(0.0),
                ));
                let edge_filters = build_selected_edge_silence_filters(
                    trim_start,
                    trim_end,
                    EDGE_SILENCE_SEC,
                    EdgeSilenceSelection {
                        leading: short(probe.leading_silence_secs)
                            || short(probe.edges_after_gain.map(|edges| edges.0)),
                        trailing: short(probe.trailing_silence_secs)
                            || short(probe.edges_after_gain.map(|edges| edges.1)),
                    },
                );
                let mut output_filters = edge_filters.pre_filters;
                output_filters.push(DEVICE_DOWNMIX_FILTER.to_string());
                let mut correction_measure_filters = output_filters.clone();
                correction_measure_filters.extend(edge_filters.post_filters.iter().cloned());
                if let Ok(correction_measure) =
                    measure_loudness_ebur128(ffmpeg, input, &correction_measure_filters)
                {
                    let action = plan_loudness_fix(
                        correction_measure.integrated_lufs,
                        correction_measure.true_peak_db,
                    );
                    // Same chain as fix_audio_file: selected trim, mono, shared
                    // gain/limiter, then padding. No arithmetic fallback can
                    // predict limiting or the EBU block alignment faithfully.
                    output_filters.extend(build_loudness_filters(&action));
                    output_filters.extend(edge_filters.post_filters);
                    // fix_audio_file requests this output rate after its filters.
                    output_filters.push("aresample=44100".to_string());
                    probe.predicted_lufs = measure_output_preview(ffmpeg, input, &output_filters);
                    probe.loudness_stays_quiet = probe
                        .predicted_lufs
                        .is_some_and(|predicted| predicted < VALIDATION_WINDOW_LUFS.0);
                }
            }
        }
    }

    if let Some((clipped, total)) = measure_clip_stats(ffmpeg, input) {
        probe.clipped_samples = Some(clipped);
        probe.total_samples = Some(total);
    }

    Ok(probe)
}

/// Compte les échantillons écrêtés **en décodant comme la boîte** : `aformat=s16`
/// sature les dépassements de plein-échelle (que le décodage flottant laisserait
/// passer en sur-1.0), puis `astats` reporte le nombre d'échantillons au pic et le
/// total. Peak count counts the FILE maximum, so Peak level must also be
/// at full scale. Renvoie `(écrêtés, total)`.
pub(crate) fn measure_clip_stats(ffmpeg: &Path, input: &Path) -> Option<(u64, u64)> {
    let filter = format!(
        "{DEVICE_DOWNMIX_S16_FILTER},astats=metadata=0:measure_perchannel=none:measure_overall=Peak_level+Peak_count+Number_of_samples"
    );
    let stderr = run_ffmpeg(
        ffmpeg,
        input,
        &[
            "-hide_banner",
            "-nostats",
            "-i",
            "__INPUT__",
            "-map",
            "0:a:0",
            "-af",
            &filter,
            "-f",
            "null",
            "-",
        ],
    )
    .ok()?;
    let peak = stderr
        .split("Peak level dB:")
        .nth(1)?
        .split_whitespace()
        .next()?
        .parse::<f64>()
        .ok()?;
    // s16 full scale is within 0.001 dB of zero. Lower file maxima (notably
    // quantized near-mute audio) are not samples clipped at full scale.
    let clipped = if peak >= -0.01 {
        parse_count_field(&stderr, "Peak count:")?
    } else {
        0
    };
    let total = parse_count_field(&stderr, "Number of samples:")?;
    Some((clipped, total))
}

/// `astats` imprime ses compteurs en flottant (`Peak count: 24374.000000`) ;
/// on lit donc un `f64` avant de convertir.
pub(crate) fn parse_count_field(stderr: &str, label: &str) -> Option<u64> {
    let pos = stderr.find(label)? + label.len();
    let token = stderr[pos..].split_whitespace().next()?.trim();
    let value = token.parse::<f64>().ok()?;
    (value.is_finite() && value >= 0.0).then_some(value as u64)
}

fn edge_trim_filters(
    leading_silence_secs: Option<f64>,
    trailing_silence_secs: Option<f64>,
    duration_secs: Option<f64>,
) -> Vec<String> {
    let trim_start = leading_silence_secs
        .map(|value| value.max(0.0))
        .unwrap_or(0.0);
    let trim_trailing = trailing_silence_secs
        .map(|value| value.max(0.0))
        .unwrap_or(0.0);
    if duration_secs
        .map(|duration| trim_start + trim_trailing >= duration - 0.05)
        .unwrap_or(false)
    {
        return Vec::new();
    }

    build_edge_silence_filters(trim_start, trim_trailing, EDGE_SILENCE_SEC).pre_filters
}

pub(crate) fn run_ffmpeg(ffmpeg: &Path, input: &Path, args: &[&str]) -> Result<String, String> {
    let mut cmd = Command::new(ffmpeg);
    for arg in args {
        if *arg == "__INPUT__" {
            cmd.arg(input);
        } else {
            cmd.arg(arg);
        }
    }
    if !args.contains(&"__INPUT__") {
        cmd.arg(input);
    }
    cmd.stdout(Stdio::null()).stderr(Stdio::piped());
    apply_no_window(&mut cmd);
    let out = cmd.output().map_err(|e| {
        let _msg_error = (e).to_string();
        user_message::UserMessage::new(codes::CHECKER_FFMPEG_START_FAILED)
            .param("error", user_message::transport_param(_msg_error.clone()))
            .with_detail(format!(
                "Impossible de lancer FFmpeg : {_msg_error}",
                _msg_error = user_message::transport_detail(&_msg_error)
            ))
            .into_transport()
    })?;
    Ok(String::from_utf8_lossy(&out.stderr).to_string())
}

/// Colle de test : l'analyse d'un fichier comme l'ancien code la menait (sonde puis
/// décision, partagée avec le code actuel).
pub(crate) fn analyze_audio_file(
    ffmpeg: &Path,
    input: &Path,
    asset_name: &str,
    label: &str,
    item_type: &str,
) -> (AudioValidationItem, Vec<PackValidationIssue>) {
    let probe = probe_audio(ffmpeg, input).unwrap_or_default();
    analyze_audio_probe(probe, asset_name, label, item_type)
}
