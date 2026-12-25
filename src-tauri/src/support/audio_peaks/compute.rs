use std::io::Read;
use std::path::Path;
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU8, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use super::{PeakAccumulator, Peaks, PEAK_SAMPLE_RATE, WINDOW_SAMPLES};
use crate::support::ffmpeg::{apply_no_window, audio_stream_specifier};
use crate::support::user_message::{codes, UserMessage};

/// Un décodage plus long que cela est abandonné (processus tué).
const DECODE_DEADLINE: Duration = Duration::from_secs(10 * 60);
/// Au-delà, la sortie d'erreur de ffmpeg n'est plus conservée.
const STDERR_LIMIT: usize = 64 * 1024;

#[cfg(test)]
thread_local! {
    pub(crate) static BEFORE_READ: std::cell::RefCell<Option<Box<dyn FnOnce()>>> = const { std::cell::RefCell::new(None) };
}

fn failure(error: impl std::fmt::Display) -> String {
    UserMessage::new(codes::AUDIO_PEAKS_FAILED)
        .param("error", error.to_string())
        .into_transport()
}

/// Arguments ffmpeg : PCM s16le stéréo à `PEAK_SAMPLE_RATE` sur la sortie standard.
fn ffmpeg_args(input: &Path) -> Vec<String> {
    vec![
        "-v".into(),
        "error".into(),
        "-nostdin".into(),
        "-i".into(),
        input.to_string_lossy().into_owned(),
        "-vn".into(),
        // La même piste que l'écoute et la génération : sans choix, ffmpeg prend celle
        // qui a le plus de canaux (le son spatial d'un iPhone, qu'il ne sait pas décoder).
        // « ? » : sans piste son, l'erreur reste « does not contain any stream ».
        "-map".into(),
        format!("{}?", audio_stream_specifier(None)),
        "-ac".into(),
        "2".into(),
        "-ar".into(),
        PEAK_SAMPLE_RATE.to_string(),
        "-f".into(),
        "s16le".into(),
        "-".into(),
    ]
}

/// Calcule les pics d'un fichier audio. Bloquant : à appeler dans un fil de
/// travail. Le flux est consommé au fil de l'eau, sans copie PCM en mémoire.
/// `should_stop` est interrogé régulièrement : s'il répond vrai (plus personne
/// n'attend le résultat), ffmpeg est tué et l'appel échoue.
pub(crate) fn compute_peaks(
    ffmpeg: &Path,
    input: &Path,
    should_stop: &(dyn Fn() -> bool + Sync),
) -> Result<Peaks, String> {
    let mut command = Command::new(ffmpeg);
    command
        .args(ffmpeg_args(input))
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    apply_no_window(&mut command);
    let mut child = command.spawn().map_err(|error| {
        UserMessage::new(codes::AUDIO_ASSEMBLY_FFMPEG_START_FAILED)
            .param("error", error.to_string())
            .into_transport()
    })?;
    let mut stdout = child.stdout.take().ok_or_else(|| failure("stdout"))?;
    let mut stderr = child.stderr.take().ok_or_else(|| failure("stderr"))?;
    let child = Mutex::new(child);
    let finished = AtomicBool::new(false);
    // 0 : rien, 1 : échéance dépassée, 2 : plus personne n'attend.
    let killed = AtomicU8::new(0);

    let (status, read_error, accumulator, stderr_text) = std::thread::scope(|scope| {
        scope.spawn(|| {
            let started = Instant::now();
            while !finished.load(Ordering::Relaxed) {
                let reason = if started.elapsed() >= DECODE_DEADLINE {
                    1
                } else if should_stop() {
                    2
                } else {
                    0
                };
                if reason != 0 {
                    killed.store(reason, Ordering::Relaxed);
                    if let Ok(mut child) = child.lock() {
                        let _ = child.kill();
                    }
                    return;
                }
                std::thread::sleep(Duration::from_millis(50));
            }
        });
        let stderr_reader = scope.spawn(move || {
            let mut text = Vec::new();
            let mut buffer = [0u8; 4096];
            while let Ok(count) = stderr.read(&mut buffer) {
                if count == 0 {
                    break;
                }
                if text.len() < STDERR_LIMIT {
                    text.extend_from_slice(&buffer[..count]);
                }
            }
            text
        });

        let mut accumulator = PeakAccumulator::new(WINDOW_SAMPLES);
        let mut buffer = vec![0u8; 256 * 1024];
        #[cfg(test)]
        BEFORE_READ.with_borrow_mut(|hook| {
            if let Some(hook) = hook.take() {
                hook();
            }
        });
        let read_error = loop {
            match stdout.read(&mut buffer) {
                Ok(0) => break None,
                Ok(count) => accumulator.push(&buffer[..count]),
                Err(error) => break Some(error),
            }
        };
        drop(stdout);
        if read_error.is_some() {
            if let Ok(mut child) = child.lock() {
                let _ = child.kill();
            }
        }
        // Attente sans garder le verrou : le chien de garde peut tuer ffmpeg
        // même s'il ferme sa sortie sans se terminer.
        let status = loop {
            let polled = match child.lock() {
                Ok(mut child) => child.try_wait(),
                Err(_) => break Err(std::io::Error::other("lock")),
            };
            match polled {
                Ok(Some(status)) => break Ok(status),
                Ok(None) => std::thread::sleep(Duration::from_millis(10)),
                Err(error) => break Err(error),
            }
        };
        finished.store(true, Ordering::Relaxed);
        (
            status,
            read_error,
            accumulator,
            stderr_reader.join().unwrap_or_default(),
        )
    });

    match killed.load(Ordering::Relaxed) {
        1 => return Err(failure("deadline exceeded")),
        2 => return Err(failure("cancelled")),
        _ => {}
    }
    if let Some(error) = read_error {
        return Err(failure(error));
    }
    let status = status.map_err(failure)?;
    let peaks = accumulator.finish(PEAK_SAMPLE_RATE);
    if !status.success() || peaks.total_samples == 0 {
        return Err(failure(compact_error(&stderr_text)));
    }
    Ok(peaks)
}

fn compact_error(stderr: &[u8]) -> String {
    let text = String::from_utf8_lossy(stderr);
    let lines: Vec<&str> = text
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .collect();
    let start = lines.len().saturating_sub(3);
    let joined = lines[start..].join("\n");
    if joined.is_empty() {
        "no audio decoded".into()
    } else {
        joined
    }
}
