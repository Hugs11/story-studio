//! Le lanceur sur un vrai ffmpeg : annulation, délai, lancement impossible,
//! échec, succès, bornes de `stderr`, compteur. Aucun fichier d'entrée : les
//! sons sont synthétisés par `lavfi`.

use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use super::*;
use crate::support::ffmpeg::{get_ffmpeg_path, now_millis};

/// Borne large : la CI sous charge ne doit pas rendre ces tests instables.
const LARGE_BOUND: Duration = Duration::from_secs(2);

fn ffmpeg() -> PathBuf {
    get_ffmpeg_path().expect("FFmpeg requis pour les tests du lanceur")
}

fn strings(args: &[&str]) -> Vec<String> {
    args.iter().map(|arg| arg.to_string()).collect()
}

fn limits(deadline: Duration) -> ToolLimits {
    ToolLimits {
        deadline,
        stderr: StderrPolicy::Bounded {
            max_bytes: MEASUREMENT_STDERR_LIMIT,
        },
        stdout: StdoutPolicy::Discard,
        on_first_output: None,
    }
}

fn never() -> bool {
    false
}

/// Un décodage qui dure ~25 min en temps réel (`-re`) : il ne se termine pas
/// seul pendant un test.
fn long_decode(output: &str) -> ToolInvocation {
    ToolInvocation {
        program: ffmpeg(),
        args: strings(&[
            "-hide_banner",
            "-nostats",
            "-y",
            "-re",
            "-f",
            "lavfi",
            "-i",
            "sine=d=1500",
            "-f",
            "wav",
            output,
        ]),
    }
}

fn short_decode() -> ToolInvocation {
    ToolInvocation {
        program: ffmpeg(),
        args: strings(&[
            "-hide_banner",
            "-nostats",
            "-f",
            "lavfi",
            "-i",
            "sine=d=0.2",
            "-f",
            "null",
            "-",
        ]),
    }
}

fn scratch_file(name: &str) -> PathBuf {
    std::env::temp_dir().join(format!(
        "story_studio_tool_run_{}_{}_{}",
        std::process::id(),
        now_millis(),
        name
    ))
}

#[test]
fn cancel_during_a_long_decode_kills_and_reaps_the_child() {
    let output = scratch_file("cancel.wav");
    let invocation = long_decode(&output.to_string_lossy());
    let cancel = Arc::new(AtomicBool::new(false));
    let started = Arc::new(AtomicBool::new(false));
    let counter = LaunchCounter::new();
    let mut tool_limits = limits(Duration::from_secs(600));
    let flag = started.clone();
    tool_limits.on_first_output = Some(Arc::new(move || flag.store(true, Ordering::SeqCst)));
    let canceller = {
        let cancel = cancel.clone();
        let started = started.clone();
        std::thread::spawn(move || {
            while !started.load(Ordering::SeqCst) {
                std::thread::sleep(Duration::from_millis(2));
            }
            std::thread::sleep(Duration::from_millis(100));
            cancel.store(true, Ordering::SeqCst);
            Instant::now()
        })
    };
    let report = run(
        &invocation,
        &tool_limits,
        &|| cancel.load(Ordering::SeqCst),
        &counter,
    );
    let returned = Instant::now();
    let requested = canceller.join().unwrap();
    assert_eq!(report.outcome, ToolOutcome::Cancelled);
    assert!(
        returned.saturating_duration_since(requested) < LARGE_BOUND,
        "retour trop lent après l'annulation"
    );
    assert!(report.stderr.is_empty(), "rien de partiel rendu");
    assert_eq!(counter.count(), 1);
    // Enfant récupéré : sous Windows un fichier encore ouvert par un processus
    // vivant ne se supprime pas.
    std::fs::remove_file(&output).expect("l'enfant doit être récupéré, sa sortie libérée");
}

#[test]
fn deadline_is_interrupted_not_cancelled() {
    let output = scratch_file("deadline.wav");
    let started = Instant::now();
    let report = run(
        &long_decode(&output.to_string_lossy()),
        &limits(Duration::from_millis(400)),
        &never,
        &LaunchCounter::new(),
    );
    assert_eq!(report.outcome, ToolOutcome::Interrupted);
    assert!(started.elapsed() < LARGE_BOUND + Duration::from_millis(400));
    let _ = std::fs::remove_file(&output);
}

#[test]
fn missing_binary_is_not_launched_and_not_counted() {
    let counter = LaunchCounter::new();
    let report = run(
        &ToolInvocation {
            program: scratch_file("absent-tool.exe"),
            args: Vec::new(),
        },
        &limits(Duration::from_secs(5)),
        &never,
        &counter,
    );
    assert_eq!(report.outcome, ToolOutcome::NotLaunched);
    assert!(!report.stderr.is_empty(), "la raison du refus est rendue");
    assert_eq!(counter.count(), 0);
}

#[test]
fn failed_and_succeeded_are_told_apart_and_counted() {
    let counter = LaunchCounter::new();
    let failed = run(
        &ToolInvocation {
            program: ffmpeg(),
            args: strings(&[
                "-hide_banner",
                "-i",
                &scratch_file("missing.wav").to_string_lossy(),
                "-f",
                "null",
                "-",
            ]),
        },
        &limits(Duration::from_secs(30)),
        &never,
        &counter,
    );
    assert_eq!(failed.outcome, ToolOutcome::Failed);
    assert!(!failed.stderr.is_empty());
    let succeeded = run(
        &short_decode(),
        &limits(Duration::from_secs(30)),
        &never,
        &counter,
    );
    assert_eq!(succeeded.outcome, ToolOutcome::Succeeded);
    assert!(succeeded.stderr.contains("Input #0"));
    assert_eq!(counter.count(), 2);
}

#[test]
fn stderr_over_the_bound_is_a_typed_outcome_not_a_truncation() {
    let mut tool_limits = limits(Duration::from_secs(30));
    tool_limits.stderr = StderrPolicy::Bounded { max_bytes: 64 };
    let report = run(&short_decode(), &tool_limits, &never, &LaunchCounter::new());
    assert_eq!(report.outcome, ToolOutcome::OutputLimit);
    assert!(report.stderr.is_empty());
}

#[test]
fn truncating_policy_keeps_the_head_and_lets_the_tool_finish() {
    let mut tool_limits = limits(Duration::from_secs(30));
    tool_limits.stderr = StderrPolicy::Truncate { max_bytes: 64 };
    let report = run(&short_decode(), &tool_limits, &never, &LaunchCounter::new());
    assert_eq!(report.outcome, ToolOutcome::Succeeded);
    assert_eq!(report.stderr.len(), 64);
}

#[test]
fn cancel_before_launch_starts_no_process() {
    let counter = LaunchCounter::new();
    let report = run(
        &short_decode(),
        &limits(Duration::from_secs(30)),
        &|| true,
        &counter,
    );
    assert_eq!(report.outcome, ToolOutcome::Cancelled);
    assert_eq!(counter.count(), 0);
}

#[test]
fn stdout_is_discarded_or_counted() {
    let invocation = ToolInvocation {
        program: ffmpeg(),
        args: strings(&[
            "-hide_banner",
            "-nostats",
            "-f",
            "lavfi",
            "-i",
            "sine=d=0.2",
            "-f",
            "s16le",
            "-",
        ]),
    };
    let discarded = run(
        &invocation,
        &limits(Duration::from_secs(30)),
        &never,
        &LaunchCounter::new(),
    );
    assert_eq!(discarded.outcome, ToolOutcome::Succeeded);
    assert_eq!(discarded.stdout_bytes, 0);
    let mut counting = limits(Duration::from_secs(30));
    counting.stdout = StdoutPolicy::Count;
    let counted = run(&invocation, &counting, &never, &LaunchCounter::new());
    assert_eq!(counted.outcome, ToolOutcome::Succeeded);
    // 0,2 s de mono 44,1 kHz en 16 bits.
    assert_eq!(counted.stdout_bytes, 8820 * 2);
}

#[test]
fn streamed_stdout_without_a_consumer_is_refused() {
    let counter = LaunchCounter::new();
    let mut tool_limits = limits(Duration::from_secs(30));
    tool_limits.stdout = StdoutPolicy::Stream;
    let report = run(&short_decode(), &tool_limits, &never, &counter);
    assert_eq!(report.outcome, ToolOutcome::NotLaunched);
    assert_eq!(counter.count(), 0);
}

#[test]
fn stdout_is_streamed_by_blocks_without_another_launch() {
    let counter = LaunchCounter::new();
    let mut tool_limits = limits(Duration::from_secs(30));
    tool_limits.stdout = StdoutPolicy::Stream;
    let mut bytes = 0_u64;
    let mut blocks = 0;
    let mut invocation = short_decode();
    let format = invocation.args.iter().rposition(|arg| arg == "-f").unwrap() + 1;
    invocation.args[format] = "s16le".to_string();
    let report = run_with_stdout(&invocation, &tool_limits, &never, &counter, &mut |block| {
        bytes += block.len() as u64;
        blocks += 1;
    });
    assert_eq!(report.outcome, ToolOutcome::Succeeded);
    assert_eq!(report.stdout_bytes, bytes);
    assert_eq!(bytes, 8820 * 2);
    assert!(blocks > 0);
    assert_eq!(counter.count(), 1);
}

#[test]
fn first_output_event_fires_once() {
    let fired = Arc::new(AtomicUsize::new(0));
    let mut tool_limits = limits(Duration::from_secs(30));
    let seen = fired.clone();
    tool_limits.on_first_output = Some(Arc::new(move || {
        seen.fetch_add(1, Ordering::SeqCst);
    }));
    let report = run(&short_decode(), &tool_limits, &never, &LaunchCounter::new());
    assert_eq!(report.outcome, ToolOutcome::Succeeded);
    assert_eq!(fired.load(Ordering::SeqCst), 1);
}

#[test]
fn counters_are_per_object() {
    let first = LaunchCounter::new();
    let second = LaunchCounter::new();
    run(
        &short_decode(),
        &limits(Duration::from_secs(30)),
        &never,
        &first,
    );
    assert_eq!(first.count(), 1);
    assert_eq!(second.count(), 0);
    let shared = first.clone();
    assert_eq!(shared.count(), 1, "un clone partage le même compteur");
}

/// Un lecteur qui rend d'abord `Interrupted` (EINTR), puis des données.
struct InterruptedFirst {
    pending: Vec<std::io::Result<Vec<u8>>>,
}

impl Read for InterruptedFirst {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        if self.pending.is_empty() {
            return Ok(0);
        }
        match self.pending.remove(0) {
            Ok(bytes) => {
                buf[..bytes.len()].copy_from_slice(&bytes);
                Ok(bytes.len())
            }
            Err(error) => Err(error),
        }
    }
}

fn interrupted_then(bytes: &[u8]) -> InterruptedFirst {
    InterruptedFirst {
        pending: vec![
            Err(std::io::Error::from(ErrorKind::Interrupted)),
            Ok(bytes.to_vec()),
            Err(std::io::Error::from(ErrorKind::Interrupted)),
            Ok(bytes.to_vec()),
        ],
    }
}

#[test]
fn an_interrupted_read_does_not_end_the_stderr_collection() {
    let overflow = AtomicBool::new(false);
    let kept = collect_stderr(
        &mut interrupted_then(b"abc"),
        StderrPolicy::Bounded { max_bytes: 1024 },
        &overflow,
        None,
    );
    assert_eq!(kept, b"abcabc");
}

#[test]
fn an_interrupted_read_does_not_end_the_stdout_count() {
    assert_eq!(drain_counting(&mut interrupted_then(b"abcd")), 8);
}

/// Un signal venu d'ailleurs (ici le processus se tue lui-même) est une
/// interruption, jamais un échec ni une annulation. Un exécutable et un tableau
/// d'arguments : la règle de lancement reste tenue.
#[cfg(unix)]
#[test]
fn a_foreign_signal_is_interrupted() {
    let report = run(
        &ToolInvocation {
            program: PathBuf::from("sh"),
            args: strings(&["-c", "kill -9 $$"]),
        },
        &limits(Duration::from_secs(30)),
        &never,
        &LaunchCounter::new(),
    );
    assert_eq!(report.outcome, ToolOutcome::Interrupted);
}

/// Un rappel de première sortie qui panique ne doit jamais se lire comme un
/// succès : le fil lecteur meurt, l'issue est `Internal`, l'enfant est tué et
/// récupéré tout de suite (sans quoi, tube non vidé, il resterait là jusqu'au délai).
#[test]
fn a_panicking_first_output_callback_is_internal_and_the_child_is_reaped() {
    let output = scratch_file("panic-callback.wav");
    let mut tool_limits = limits(Duration::from_secs(600));
    tool_limits.on_first_output = Some(Arc::new(|| panic!("rappel en panne (test)")));
    let started = Instant::now();
    let report = run(
        &long_decode(&output.to_string_lossy()),
        &tool_limits,
        &never,
        &LaunchCounter::new(),
    );
    assert_eq!(report.outcome, ToolOutcome::Internal);
    assert!(
        started.elapsed() < LARGE_BOUND,
        "l'enfant doit être tué dès la panique du lecteur"
    );
    assert!(report.stderr.is_empty(), "rien de partiel rendu");
    // Tué avant d'avoir ouvert sa sortie : le fichier peut ne pas exister. La preuve
    // que l'enfant est récupéré est la durée ci-dessus.
    match std::fs::remove_file(&output) {
        Ok(()) => {}
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => panic!("sortie non libérée : {error}"),
    }
}

/// Même règle sur un outil court : jamais `Succeeded` quand un lecteur est mort.
#[test]
fn a_reader_that_died_is_never_read_as_a_success() {
    let report = run(
        &short_decode(),
        &ToolLimits {
            on_first_output: Some(Arc::new(|| panic!("rappel en panne (test)"))),
            ..limits(Duration::from_secs(60))
        },
        &never,
        &LaunchCounter::new(),
    );
    assert_ne!(report.outcome, ToolOutcome::Succeeded);
    assert_eq!(report.outcome, ToolOutcome::Internal);
}
