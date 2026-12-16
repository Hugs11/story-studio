//! Constats sans correction : ce que montrent aujourd'hui le vérificateur après
//! plusieurs passes de « tout corriger », et deux équivalences de
//! commandes ffmpeg qu'un lanceur commun pourrait fusionner.

use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

use serde_json::{json, Value};

use super::inputs::{Input, Kind};
use super::record::audio_members_of_zip;
use super::routes::checker::{build_pack, clean_report};
use super::routes::Session;
use crate::services::community_pack_checker::{analyze_pack, create_fixed_pack_with_log};
use crate::support::audio_norm::{
    edge_envelope_args, DEVICE_DOWNMIX_FILTER, DEVICE_DOWNMIX_S16_FILTER,
};
use crate::support::ffmpeg::apply_no_window;

/// Les entrées des constats : les sons, sans les très longs ni les paires.
fn eligible(inputs: &[Input]) -> Vec<&Input> {
    inputs
        .iter()
        .filter(|input| {
            input.kind == Kind::Sound
                && input.second.is_none()
                && !input.id.contains("long-")
                && !input.id.contains("pair-")
        })
        .collect()
}

fn safe_name(id: &str) -> String {
    id.chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' {
                c
            } else {
                '_'
            }
        })
        .collect()
}

struct Run {
    code: i32,
    stdout_bytes: u64,
    stderr: String,
}

fn run_ffmpeg(ffmpeg: &Path, args: &[String]) -> Result<Run, String> {
    let mut command = Command::new(ffmpeg);
    apply_no_window(&mut command);
    let mut child = command
        .args(args)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| e.to_string())?;
    let mut stdout = child.stdout.take().expect("stdout");
    let mut stderr = child.stderr.take().expect("stderr");
    let errors = std::thread::spawn(move || {
        let mut text = Vec::new();
        let _ = std::io::copy(&mut stderr, &mut text);
        String::from_utf8_lossy(&text).to_string()
    });
    let bytes = std::io::copy(&mut stdout, &mut std::io::sink()).map_err(|e| e.to_string())?;
    let status = child.wait().map_err(|e| e.to_string())?;
    Ok(Run {
        code: status.code().unwrap_or(-1),
        stdout_bytes: bytes,
        stderr: errors.join().unwrap_or_default(),
    })
}

fn strings(args: &[&str]) -> Vec<String> {
    args.iter().map(|a| a.to_string()).collect()
}

fn envelope_values(stderr: &str) -> Vec<String> {
    stderr
        .lines()
        .filter_map(|line| line.split("lavfi.astats.Overall.RMS_level=").nth(1))
        .map(|value| value.trim().to_string())
        .collect()
}

/// `Peak level dB`, `Peak count`, `Number of samples` du résumé d'un `astats`,
/// restreint à l'instance dont les lignes passent `keep`.
fn clip_fields(stderr: &str, keep: &dyn Fn(&str) -> bool) -> Vec<String> {
    let mut out = Vec::new();
    for label in ["Peak level dB:", "Peak count:", "Number of samples:"] {
        let found = stderr
            .lines()
            .filter(|line| keep(line))
            .filter_map(|line| line.split(label).nth(1))
            .map(|value| value.trim().to_string())
            .last();
        out.push(format!("{label}{}", found.unwrap_or_default()));
    }
    out
}

/// Nom d'instance `Parsed_astats_N` de la ligne, si elle en a un.
fn instance(line: &str) -> Option<&str> {
    let start = line.find("Parsed_astats_")?;
    line[start..].split_whitespace().next()
}

/// Les textes `astats` d'une branche d'`asplit` égalent-ils ceux des
/// commandes seules d'aujourd'hui, et `-xerror` se comporte-t-il de même sur
/// une sortie `null` à branches que sur la sortie `s16le` ?
pub(crate) fn probes(session: &Session, inputs: &[Input]) -> Result<(), String> {
    let ffmpeg = &session.ffmpeg;
    let dir = session.config.out.clone();
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let mut file = std::fs::File::create(dir.join("probes.jsonl")).map_err(|e| e.to_string())?;
    for input in eligible(inputs) {
        let path = input.path.to_string_lossy().to_string();
        // Commandes seules : exactement celles d'aujourd'hui.
        let envelope = run_ffmpeg(ffmpeg, &edge_envelope_args(&input.path))?;
        let clip_filter = format!(
            "{DEVICE_DOWNMIX_S16_FILTER},astats=metadata=0:measure_perchannel=none:measure_overall=Peak_level+Peak_count+Number_of_samples"
        );
        let clip = run_ffmpeg(
            ffmpeg,
            &strings(&[
                "-hide_banner",
                "-nostats",
                "-i",
                &path,
                "-map",
                "0:a:0",
                "-af",
                &clip_filter,
                "-f",
                "null",
                "-",
            ]),
        )?;
        // Branches d'un seul décodage (1024 : fenêtre de l'enveloppe, `EDGE_RMS_WINDOW_SAMPLES`,
        // non exportée).
        let graph = format!(
            "[0:a:0]{DEVICE_DOWNMIX_FILTER},asplit=2[e][c];\
             [e]asetnsamples=n=1024:p=0,astats=metadata=1:reset=1,ametadata=print:key=lavfi.astats.Overall.RMS_level[eo];\
             [c]aformat=sample_fmts=s16,astats=metadata=0:measure_perchannel=none:measure_overall=Peak_level+Peak_count+Number_of_samples[co]"
        );
        let branched = run_ffmpeg(
            ffmpeg,
            &strings(&[
                "-hide_banner",
                "-nostats",
                "-i",
                &path,
                "-filter_complex",
                &graph,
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
            ]),
        )?;
        let alone_rms = envelope_values(&envelope.stderr);
        let branch_rms = envelope_values(&branched.stderr);
        // Dans la sortie à branches, l'instance du résumé complet (avec le
        // niveau RMS) est l'enveloppe ; l'autre est le compteur d'écrêtage.
        let envelope_instance = branched
            .stderr
            .lines()
            .find(|line| line.contains("RMS level dB:"))
            .and_then(instance)
            .map(str::to_string);
        let clip_branch = clip_fields(&branched.stderr, &|line| {
            instance(line).is_some() && instance(line).map(str::to_string) != envelope_instance
        });
        let clip_alone = clip_fields(&clip.stderr, &|line| line.contains("Parsed_astats"));
        let astats = json!({
            "probe": "astats-asplit", "input": input.id,
            "envelopeWindows": alone_rms.len(),
            "envelopeEqual": alone_rms == branch_rms,
            "clipEqual": clip_alone == clip_branch,
            "clipAlone": clip_alone, "clipBranch": clip_branch,
            "exit": {"envelope": envelope.code, "clip": clip.code, "branched": branched.code},
        });
        writeln!(file, "{}", super::record::canonical(&astats)).map_err(|e| e.to_string())?;

        // `-xerror` : sortie `s16le` d'aujourd'hui contre sortie `null` à branches.
        let today = run_ffmpeg(
            ffmpeg,
            &strings(&[
                "-hide_banner",
                "-nostats",
                "-v",
                "error",
                "-xerror",
                "-i",
                &path,
                "-map",
                "0:a:0",
                "-f",
                "s16le",
                "-",
            ]),
        )?;
        let branches = run_ffmpeg(
            ffmpeg,
            &strings(&[
                "-hide_banner",
                "-nostats",
                "-v",
                "error",
                "-xerror",
                "-i",
                &path,
                "-filter_complex",
                "[0:a:0]asplit=2[a][b]",
                "-map",
                "[a]",
                "-f",
                "null",
                "-",
                "-map",
                "[b]",
                "-f",
                "null",
                "-",
            ]),
        )?;
        let cleanliness = |run: &Run, data: bool| run.code == 0 && (!data || run.stdout_bytes > 0);
        let xerror = json!({
            "probe": "xerror-null", "input": input.id,
            "todayExit": today.code, "todayProducedData": today.stdout_bytes > 0,
            "branchExit": branches.code,
            "equivalent": cleanliness(&today, true) == cleanliness(&branches, false),
        });
        writeln!(file, "{}", super::record::canonical(&xerror)).map_err(|e| e.to_string())?;
    }
    file.flush().map_err(|e| e.to_string())
}

fn copy_fixed(from: &Path, to: &Path) -> Result<(), String> {
    if let Some(parent) = to.parent() {
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    std::fs::copy(from, to)
        .map(|_| ())
        .map_err(|e| e.to_string())
}

/// Un passage de « tout corriger ». Le passage 0 part du pack d'origine ;
/// chaque passage suivant rouvre, **dans un processus neuf**, le ZIP que le
/// passage précédent a réellement écrit.
pub(crate) fn checker(session: &Session, inputs: &[Input], pass: usize) -> Result<(), String> {
    let state: PathBuf = std::env::var("SOUND_ORACLE_CONSTAT_STATE")
        .map(PathBuf::from)
        .map_err(|_| "SOUND_ORACLE_CONSTAT_STATE absent")?;
    let out = session.config.out.join("checker-constat");
    std::fs::create_dir_all(&out).map_err(|e| e.to_string())?;
    let mut file =
        std::fs::File::create(out.join(format!("pass-{pass}.jsonl"))).map_err(|e| e.to_string())?;
    for input in eligible(inputs) {
        let name = safe_name(&input.id);
        let scratch = session.scratch();
        let source = if pass == 0 {
            build_pack(session, &scratch, input)?
        } else {
            let previous = state
                .join(format!("pass-{}", pass - 1))
                .join(format!("{name}.zip"));
            if !previous.is_file() {
                continue;
            }
            previous
        };
        let report = analyze_pack(&source);
        let report_value = serde_json::to_value(&report).unwrap_or(Value::Null);
        // Un son « au mieux » : correction automatique qui restera faible, ou volume dont aucune
        // correction ne rapprocherait d'au moins 0,5 LU (annonce sans correction automatique).
        let report_text = report_value.to_string();
        let at_best = report_text.contains("CHECKER_VOLUME_BEST_EFFORT")
            || report_text.contains("CHECKER_VOLUME_ALREADY_AT_BEST");
        let before = audio_members_of_zip(&source).unwrap_or_default();
        let fixed_dir = scratch.dir("fixed");
        let fix = create_fixed_pack_with_log(&source, Some(&fixed_dir), None, None, &|_| {});
        let (fix_value, after) = match &fix {
            Ok(result) => {
                let target = state
                    .join(format!("pass-{pass}"))
                    .join(format!("{name}.zip"));
                copy_fixed(Path::new(&result.fixed_zip_path), &target)?;
                (
                    json!({
                        "fixedCount": result.fixed_count, "audioFixed": result.audio_fixed,
                        "automaticCorrectionsApplied": result.automatic_corrections_applied,
                    }),
                    audio_members_of_zip(&target).unwrap_or_default(),
                )
            }
            Err(error) => {
                // Rien à corriger : le fichier reste tel quel et la réouverture
                // suivante le relit.
                let target = state
                    .join(format!("pass-{pass}"))
                    .join(format!("{name}.zip"));
                copy_fixed(&source, &target)?;
                (
                    json!({"refusal": session.scrub.message(error)}),
                    audio_members_of_zip(&target).unwrap_or_default(),
                )
            }
        };
        let members = |list: &[super::record::Member]| -> Vec<Value> {
            list.iter()
                .map(|m| json!({"path": m.path, "sha256": m.sha256, "size": m.size}))
                .collect()
        };
        let line = json!({
            "pass": pass, "input": input.id, "atBest": at_best,
            "report": clean_report(session, &report_value),
            "membersBefore": members(&before), "fix": fix_value, "membersAfter": members(&after),
        });
        writeln!(file, "{}", super::record::canonical(&line)).map_err(|e| e.to_string())?;
    }
    file.flush().map_err(|e| e.to_string())
}
