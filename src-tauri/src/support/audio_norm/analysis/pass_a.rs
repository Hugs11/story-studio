//! Passe A : une commande ffmpeg, sorties de mesure null et PCM natif en flux.
//!
//! Le son est décodé une fois. Une branche native sert au verdict mono ;
//! l’autre est rabattue par la loi de l’appareil, puis
//! lu par une ou deux branches `astats` : l'enveloppe RMS des bords (à la
//! demande) et l'écrêtage décodé en 16 bits. La commande est d'abord **stricte**
//! (`-xerror`) : réussie avec des échantillons, le son est propre, c'est-à-dire
//! décodable et copiable. Échouée, ses résultats sont jetés et la **même
//! commande sans `-xerror`** rend les faits bruts de la passe permissive.

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use crate::support::ffmpeg::audio_stream_specifier;
use crate::support::tool_run::{
    run, run_with_stdout, FirstOutput, LaunchCounter, StderrPolicy, StdoutPolicy, ToolInvocation,
    ToolLimits, ToolOutcome, ToolReport, MEASUREMENT_STDERR_LIMIT,
};

use super::envelope::CompactEnvelope;
use super::stream_info::read_stream_info;
use super::types::{
    AnalysisError, ClipStats, Decodability, DownmixLaw, MeasureSet, RawIssue, SoundAnalysis,
};

/// Nom d'instance du filtre `astats` de la branche écrêtage : le résumé qu'il
/// imprime se lit par ce nom, jamais « le premier venu » (avec l'enveloppe,
/// `stderr` porte deux résumés `astats`).
const CLIP_INSTANCE: &str = "astats@clip";

const CLIP_FILTER: &str = "astats@clip=length=0:metadata=0:measure_perchannel=none:measure_overall=Peak_level+Peak_count+Number_of_samples";

/// Queue de `stderr` gardée comme détail d'un refus.
const DETAIL_TAIL_BYTES: usize = 2048;

pub(super) struct Job {
    pub(super) ffmpeg: PathBuf,
    pub(super) source: PathBuf,
    pub(super) stream_rank: Option<u32>,
    pub(super) downmix: DownmixLaw,
    pub(super) launches: LaunchCounter,
    pub(super) decode_started: Option<FirstOutput>,
    /// Options d'entrée ajoutées avant `-i` (tests : `-re` pour un son lent).
    #[cfg(test)]
    pub(super) input_options: Vec<String>,
}

/// Arguments de la commande de la passe A. La verbosité reste celle par
/// défaut : `ametadata=print` et les résumés `astats` s'écrivent à ce niveau.
pub(super) fn args(
    source: &Path,
    stream_rank: Option<u32>,
    downmix: DownmixLaw,
    with_envelope: bool,
    strict: bool,
) -> Vec<String> {
    let specifier = audio_stream_specifier(stream_rank);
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
            super::super::silence::EDGE_RMS_WINDOW_SAMPLES,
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

fn native_args(mut arguments: Vec<String>, rank: Option<u32>) -> Vec<String> {
    if let Some(at) = arguments.iter().position(|arg| arg == "-filter_complex") {
        let graph = arguments[at + 1].replacen(
            &format!("[{}]", audio_stream_specifier(rank)),
            "[device]",
            1,
        );
        arguments[at + 1] = format!(
            "[{}]asplit=2[device][native];{graph}",
            audio_stream_specifier(rank)
        );
    } else {
        let map = arguments.iter().position(|arg| arg == "-map").unwrap();
        arguments[map + 1] = "[co]".to_string();
        let at = arguments.iter().position(|arg| arg == "-af").unwrap();
        arguments[at] = "-filter_complex".to_string();
        arguments[at + 1] = format!(
            "[{}]asplit=2[device][native];[device]{}[co]",
            audio_stream_specifier(rank),
            arguments[at + 1]
        );
    }
    arguments.extend(
        [
            "-map",
            "[native]",
            "-c:a",
            "pcm_f32le",
            "-f",
            "wav",
            "pipe:1",
        ]
        .map(str::to_string),
    );
    arguments
}

/// Ce qu'un stderr de la passe A apprend du son.
struct Facts {
    stream: Option<super::types::StreamInfo>,
    clip: Option<ClipStats>,
    envelope: Option<CompactEnvelope>,
}

impl Facts {
    fn produced_data(&self) -> bool {
        self.clip.is_some_and(|clip| clip.samples > 0)
    }
}

fn read_facts(stderr: &str, stream_rank: Option<u32>, with_envelope: bool) -> Facts {
    Facts {
        stream: read_stream_info(stderr, stream_rank.unwrap_or(0)),
        clip: read_clip(stderr),
        envelope: with_envelope.then(|| CompactEnvelope::parse(stderr)),
    }
}

/// Le résumé de la branche écrêtage, lu par son nom d'instance.
fn read_clip(stderr: &str) -> Option<ClipStats> {
    let tag = format!("[{CLIP_INSTANCE} @");
    let text: String = stderr
        .lines()
        .filter(|line| line.contains(&tag))
        .collect::<Vec<_>>()
        .join("\n");
    let peak_db = text
        .split("Peak level dB:")
        .nth(1)?
        .split_whitespace()
        .next()?
        .parse::<f64>()
        .ok()?;
    Some(ClipStats {
        peak_db,
        peak_count: parse_count_field(&text, "Peak count:"),
        samples: parse_count_field(&text, "Number of samples:")?,
    })
}

/// `astats` imprime ses compteurs en flottant (`Peak count: 24374.000000`).
fn parse_count_field(text: &str, label: &str) -> Option<u64> {
    let position = text.find(label)? + label.len();
    let token = text[position..].split_whitespace().next()?.trim();
    let value = token.parse::<f64>().ok()?;
    (value.is_finite() && value >= 0.0).then_some(value as u64)
}

/// Détail montré à l'auteur : les lignes qui ne viennent ni des filtres de
/// mesure (`astats`, `ametadata`) ni des blocs d'information (`Input`, `Output`,
/// `Stream mapping`, lignes indentées, résumé final), puis la queue de 2 Kio. À `-v info`, la
/// queue brute ne porterait que les résumés `astats`, pas l'erreur.
pub(super) fn detail_of(stderr: &str) -> String {
    let kept: Vec<&str> = stderr
        .lines()
        .filter(|line| !is_measure_or_info_line(line))
        .collect();
    tail_of(&kept.join("\n"))
}

fn is_measure_or_info_line(line: &str) -> bool {
    line.contains("[astats@")
        || line.contains("[Parsed_astats")
        || line.contains("[Parsed_ametadata")
        || line.starts_with(char::is_whitespace)
        || line.starts_with("Input #")
        || line.starts_with("Output #")
        || line.starts_with("Stream mapping:")
        || line.starts_with("Press [q]")
        // Résumé final de ffmpeg, écrit après l'erreur même avec `-nostats`.
        || line.starts_with("[out#")
        || (line.starts_with("[aist#") && line.contains("Guessed Channel Layout"))
        || line.starts_with("size=")
}

fn tail_of(stderr: &str) -> String {
    let wanted = stderr.len().saturating_sub(DETAIL_TAIL_BYTES);
    let start = (wanted..=stderr.len())
        .find(|index| stderr.is_char_boundary(*index))
        .unwrap_or(stderr.len());
    stderr[start..].trim().to_string()
}

/// Lance une commande de la passe A. `Succeeded` et `Failed` sont des faits à
/// lire ; toute autre issue est une erreur d'analyse.
fn run_pass(
    job: &Job,
    with_envelope: bool,
    strict: bool,
    with_mono: bool,
    cancel: &AtomicBool,
) -> Result<(ToolReport, Option<super::types::MonoSums>), AnalysisError> {
    #[cfg_attr(not(test), allow(unused_mut))]
    let mut arguments = args(
        &job.source,
        job.stream_rank,
        job.downmix,
        with_envelope,
        strict,
    );
    #[cfg(test)]
    if let Some(at) = arguments.iter().position(|argument| argument == "-i") {
        arguments.splice(at..at, job.input_options.iter().cloned());
    }
    if with_mono {
        arguments = native_args(arguments, job.stream_rank);
    }
    let invocation = ToolInvocation {
        program: job.ffmpeg.clone(),
        args: arguments,
    };
    let limits = ToolLimits {
        // Pas d'échéance propre : chaque demandeur tient la sienne et le dernier
        // à partir annule la tâche (voir `tasks`).
        deadline: Duration::MAX,
        stderr: StderrPolicy::Bounded {
            max_bytes: MEASUREMENT_STDERR_LIMIT,
        },
        stdout: if with_mono {
            StdoutPolicy::Stream
        } else {
            StdoutPolicy::Discard
        },
        on_first_output: job.decode_started.clone(),
    };
    let mut pcm = super::mono_pcm::Reader::default();
    let canceled = || cancel.load(Ordering::SeqCst);
    let report = if with_mono {
        run_with_stdout(
            &invocation,
            &limits,
            &canceled,
            &job.launches,
            &mut |bytes| pcm.push(bytes),
        )
    } else {
        run(&invocation, &limits, &canceled, &job.launches)
    };
    let mono = pcm.finish();
    match tool_error(report.outcome) {
        Some(error) => Err(error),
        None => Ok((report, mono)),
    }
}

/// `Succeeded` et `Failed` sont des faits à lire ; toute autre issue du lanceur
/// est une erreur d'analyse, jamais un fait sur le média.
pub(super) fn tool_error(outcome: ToolOutcome) -> Option<AnalysisError> {
    match outcome {
        ToolOutcome::Succeeded | ToolOutcome::Failed => None,
        ToolOutcome::NotLaunched => Some(AnalysisError::NotLaunched),
        ToolOutcome::Interrupted => Some(AnalysisError::Interrupted),
        ToolOutcome::Cancelled => Some(AnalysisError::Cancelled),
        ToolOutcome::OutputLimit => Some(AnalysisError::OutputLimit),
        ToolOutcome::Internal => Some(AnalysisError::Internal),
    }
}

pub(super) fn compute_native(
    job: &Job,
    measures: MeasureSet,
    cancel: &AtomicBool,
    native: bool,
) -> Result<SoundAnalysis, AnalysisError> {
    let with_envelope = measures.envelope;
    let analysis = |decodability, facts: Facts, mono| SoundAnalysis {
        decodability,
        stream: facts.stream,
        clip: facts.clip,
        envelope: facts.envelope,
        mono,
        measures,
        downmix: job.downmix,
    };

    let with_mono = measures.mono_sums && native;
    let (strict, mono) = run_pass(job, with_envelope, true, with_mono, cancel)?;
    if strict.outcome == ToolOutcome::Succeeded {
        let facts = read_facts(&strict.stderr, job.stream_rank, with_envelope);
        if facts.produced_data() {
            return Ok(analysis(Decodability::Clean, facts, mono));
        }
    }

    // Stricte en échec (ou sans échantillon) : ses résultats sont jetés, la même
    // commande sans `-xerror` donne les faits bruts.
    let (permissive, mono) = run_pass(job, with_envelope, false, with_mono, cancel)?;
    // La clé ne porte que le contenu : un résultat lu sur un fichier qui n'existe
    // plus (instantané effacé par une autre opération qui s'est détachée) est peut-être
    // un « No such file », jamais un fait sur le média. Il n'entre pas au cache.
    if !job.source.exists() {
        return Err(AnalysisError::SourceGone);
    }
    let facts = read_facts(&permissive.stderr, job.stream_rank, with_envelope);
    let issue = RawIssue {
        outcome: permissive.outcome,
        produced_data: facts.produced_data(),
        detail: detail_of(&permissive.stderr),
    };
    let decodability = if issue.outcome == ToolOutcome::Succeeded && issue.produced_data {
        Decodability::Recovered { permissive: issue }
    } else {
        Decodability::Rejected { permissive: issue }
    };
    Ok(analysis(decodability, facts, mono))
}
