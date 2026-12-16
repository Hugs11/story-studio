//! Lanceur de processus externe, borné et annulable.
//!
//! Un exécutable et un tableau d'arguments (jamais une chaîne shell), `stdin`
//! nul, les deux flux drainés par des fils dédiés. L'issue est décidée **par
//! nous** : `Cancelled` (drapeau d'annulation) et `Interrupted` (délai) ne se
//! lisent jamais dans le statut du processus, car sous Unix un enfant que nous
//! tuons sort par signal et sous Windows `TerminateProcess` rend un code
//! ordinaire.
//!
//! Convient aux outils **sans descendants** (ffmpeg, ffprobe) : l'annulation et
//! le délai tuent l'enfant direct seulement (ni groupe de processus sous Unix, ni
//! Job sous Windows). Un outil dont les descendants gardent les tubes ouverts
//! bloquerait la fin des lecteurs : il faudrait alors tuer tout le groupe.

use std::io::{ErrorKind, Read};
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::path::PathBuf;
use std::process::{Command, ExitStatus, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use crate::support::ffmpeg::apply_no_window;

/// Borne de la collecte complète de `stderr` (≈ 10 h d'enveloppe de silences).
pub(crate) const MEASUREMENT_STDERR_LIMIT: usize = 256 * 1024 * 1024;

/// Pas d'attente entre deux constats : le délai **et** le drapeau d'annulation
/// sont lus à chaque tour.
const POLL_INTERVAL: Duration = Duration::from_millis(5);

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct ToolInvocation {
    pub(crate) program: PathBuf,
    pub(crate) args: Vec<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum StderrPolicy {
    /// Garde les `max_bytes` premiers octets, jette la suite : diagnostic.
    // Consommé par les outils de diagnostic à venir (vérificateur).
    #[allow(dead_code)]
    Truncate { max_bytes: usize },
    /// Collecte complète ; au-delà de `max_bytes`, l'issue est `OutputLimit`.
    Bounded { max_bytes: usize },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum StdoutPolicy {
    /// Jetée (`Stdio::null`).
    Discard,
    /// Drainée et comptée.
    // Consommé par les outils qui comptent leur sortie (vérificateur).
    #[allow(dead_code)]
    Count,
    /// Lue par blocs par `run_with_stdout` ; sans consommateur, lancement refusé.
    Stream,
}

/// Rappel appelé une fois, à la première sortie de l'outil.
pub(crate) type FirstOutput = Arc<dyn Fn() + Send + Sync>;

#[derive(Clone)]
pub(crate) struct ToolLimits {
    pub(crate) deadline: Duration,
    pub(crate) stderr: StderrPolicy,
    pub(crate) stdout: StdoutPolicy,
    pub(crate) on_first_output: Option<FirstOutput>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum ToolOutcome {
    /// Processus jamais lancé : absent, non exécutable, ou annulé avant départ.
    NotLaunched,
    /// Délai dépassé, ou tué par un signal que nous n'avons pas envoyé.
    Interrupted,
    /// Annulation demandée : processus tué et récupéré, rien de partiel rendu.
    Cancelled,
    /// `stderr` plus long que la borne d'une collecte complète.
    OutputLimit,
    /// Exécuté jusqu'au bout, statut d'échec.
    Failed,
    Succeeded,
    /// Panne interne : un fil lecteur (ou le rappel de première sortie) a paniqué.
    /// Jamais un fait sur le processus : l'appelant ne le lit ni comme un succès ni
    /// comme un échec du média.
    Internal,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct ToolReport {
    pub(crate) outcome: ToolOutcome,
    /// Vide pour `Cancelled` et `OutputLimit`.
    pub(crate) stderr: String,
    pub(crate) stdout_bytes: u64,
}

impl ToolReport {
    fn without_output(outcome: ToolOutcome) -> Self {
        Self {
            outcome,
            stderr: String::new(),
            stdout_bytes: 0,
        }
    }
}

/// Compteur de lancements porté par l'objet qui lance, jamais global : les
/// tests parallèles ne se polluent pas. Un clone partage le même compteur.
#[derive(Debug, Clone, Default)]
pub(crate) struct LaunchCounter(Arc<AtomicU64>);

impl LaunchCounter {
    pub(crate) fn new() -> Self {
        Self::default()
    }

    /// Nombre de processus effectivement lancés.
    #[cfg(test)]
    pub(crate) fn count(&self) -> u64 {
        self.0.load(Ordering::SeqCst)
    }

    fn record(&self) {
        self.0.fetch_add(1, Ordering::SeqCst);
    }
}

/// Ce qui a mis fin à l'attente.
enum Ending {
    Exited(ExitStatus),
    Cancelled,
    Deadline,
    OutputLimit,
    /// `try_wait` en erreur : tenu pour une interruption.
    WaitFailed,
    /// Un fil lecteur ou le rappel de première sortie a paniqué.
    ReaderFailed,
}

/// Lance l'outil, draine ses deux flux et attend sa fin, son délai ou
/// l'annulation. Une annulation avant le lancement ne lance aucun processus.
pub(crate) fn run(
    inv: &ToolInvocation,
    limits: &ToolLimits,
    should_cancel: &(dyn Fn() -> bool + Sync),
    launches: &LaunchCounter,
) -> ToolReport {
    run_inner(inv, limits, should_cancel, launches, None)
}

type StdoutConsumer<'a> = dyn FnMut(&[u8]) + Send + 'a;

/// Même lanceur, avec un consommateur de stdout par blocs sur le fil lecteur.
pub(crate) fn run_with_stdout(
    inv: &ToolInvocation,
    limits: &ToolLimits,
    should_cancel: &(dyn Fn() -> bool + Sync),
    launches: &LaunchCounter,
    consumer: &mut StdoutConsumer<'_>,
) -> ToolReport {
    run_inner(inv, limits, should_cancel, launches, Some(consumer))
}

fn run_inner(
    inv: &ToolInvocation,
    limits: &ToolLimits,
    should_cancel: &(dyn Fn() -> bool + Sync),
    launches: &LaunchCounter,
    consumer: Option<&mut StdoutConsumer<'_>>,
) -> ToolReport {
    if limits.stdout == StdoutPolicy::Stream && consumer.is_none() {
        return ToolReport {
            outcome: ToolOutcome::NotLaunched,
            stderr: "stdout streaming is not available".to_string(),
            stdout_bytes: 0,
        };
    }
    if should_cancel() {
        return ToolReport::without_output(ToolOutcome::Cancelled);
    }
    let mut command = Command::new(&inv.program);
    command
        .args(&inv.args)
        .stdin(Stdio::null())
        .stderr(Stdio::piped())
        .stdout(match limits.stdout {
            StdoutPolicy::Count | StdoutPolicy::Stream => Stdio::piped(),
            StdoutPolicy::Discard => Stdio::null(),
        });
    apply_no_window(&mut command);
    let mut child = match command.spawn() {
        Ok(child) => child,
        Err(error) => {
            return ToolReport {
                outcome: ToolOutcome::NotLaunched,
                stderr: format!("{} : {error}", inv.program.display()),
                stdout_bytes: 0,
            }
        }
    };
    launches.record();

    let stdout = child.stdout.take();
    let stderr = child.stderr.take();
    let overflow = AtomicBool::new(false);
    // Posé par un lecteur qui panique : jamais lu comme un succès (voir `Ending`).
    let reader_failed = AtomicBool::new(false);
    std::thread::scope(|scope| {
        let failed = &reader_failed;
        let counter = scope.spawn(move || {
            catch_unwind(AssertUnwindSafe(|| match stdout {
                Some(mut stream) => drain_stream(&mut stream, consumer),
                None => 0,
            }))
            .unwrap_or_else(|_| {
                failed.store(true, Ordering::SeqCst);
                0
            })
        });
        let collector = scope.spawn(|| {
            catch_unwind(AssertUnwindSafe(|| match stderr {
                Some(mut stream) => collect_stderr(
                    &mut stream,
                    limits.stderr,
                    &overflow,
                    limits.on_first_output.as_ref(),
                ),
                None => Vec::new(),
            }))
            .unwrap_or_else(|_| {
                failed.store(true, Ordering::SeqCst);
                Vec::new()
            })
        });

        let started = Instant::now();
        let ending = loop {
            match child.try_wait() {
                Ok(Some(status)) => break Ending::Exited(status),
                Ok(None) => {}
                Err(_) => {
                    stop(&mut child);
                    break Ending::WaitFailed;
                }
            }
            // Un lecteur mort ne vide plus son tube : l'enfant se bloquerait.
            if reader_failed.load(Ordering::SeqCst) {
                stop(&mut child);
                break Ending::ReaderFailed;
            }
            if overflow.load(Ordering::SeqCst) {
                stop(&mut child);
                break Ending::OutputLimit;
            }
            if should_cancel() {
                stop(&mut child);
                break Ending::Cancelled;
            }
            if started.elapsed() >= limits.deadline {
                stop(&mut child);
                break Ending::Deadline;
            }
            std::thread::sleep(POLL_INTERVAL);
        };

        let counted = counter.join();
        let collected = collector.join();
        // Un fil perdu (panique) n'est jamais un succès ni un échec du média.
        if reader_failed.load(Ordering::SeqCst) || counted.is_err() || collected.is_err() {
            return ToolReport::without_output(ToolOutcome::Internal);
        }
        let stdout_bytes = counted.unwrap_or(0);
        let stderr_bytes = collected.unwrap_or_default();

        // L'issue se décide ici, par nous, jamais d'après le statut d'un
        // processus que nous avons tué. Une collecte qui a débordé reste un
        // débordement même si l'enfant s'est terminé entre-temps.
        if overflow.load(Ordering::SeqCst) {
            return ToolReport::without_output(ToolOutcome::OutputLimit);
        }
        let outcome = match ending {
            Ending::Cancelled => return ToolReport::without_output(ToolOutcome::Cancelled),
            Ending::OutputLimit => return ToolReport::without_output(ToolOutcome::OutputLimit),
            Ending::ReaderFailed => return ToolReport::without_output(ToolOutcome::Internal),
            Ending::Deadline | Ending::WaitFailed => ToolOutcome::Interrupted,
            Ending::Exited(status) if terminated_by_foreign_signal(&status) => {
                ToolOutcome::Interrupted
            }
            Ending::Exited(status) if status.success() => ToolOutcome::Succeeded,
            Ending::Exited(_) => ToolOutcome::Failed,
        };
        ToolReport {
            outcome,
            stderr: String::from_utf8_lossy(&stderr_bytes).into_owned(),
            stdout_bytes,
        }
    })
}

/// Tue l'enfant direct et le récupère : plus de processus, les tubes se ferment et les
/// deux lecteurs se terminent.
fn stop(child: &mut std::process::Child) {
    let _ = child.kill();
    let _ = child.wait();
}

#[cfg(test)]
fn drain_counting(stream: &mut impl Read) -> u64 {
    drain_stream(stream, None)
}

fn drain_stream(stream: &mut impl Read, mut consumer: Option<&mut StdoutConsumer<'_>>) -> u64 {
    let mut scratch = [0_u8; 64 * 1024];
    let mut total = 0_u64;
    loop {
        match stream.read(&mut scratch) {
            Ok(0) => break,
            Ok(read) => {
                total += read as u64;
                if let Some(consume) = consumer.as_mut() {
                    consume(&scratch[..read]);
                }
            }
            Err(error) if error.kind() == ErrorKind::Interrupted => {}
            Err(_) => break,
        }
    }
    total
}

fn collect_stderr(
    stream: &mut impl Read,
    policy: StderrPolicy,
    overflow: &AtomicBool,
    on_first_output: Option<&FirstOutput>,
) -> Vec<u8> {
    let mut kept = Vec::new();
    let mut scratch = [0_u8; 16 * 1024];
    let mut announced = false;
    loop {
        let read = match stream.read(&mut scratch) {
            Ok(0) => break,
            Ok(read) => read,
            // Un signal reçu pendant la lecture n'est pas la fin du tube.
            Err(error) if error.kind() == ErrorKind::Interrupted => continue,
            Err(_) => break,
        };
        if !announced {
            announced = true;
            if let Some(event) = on_first_output {
                event();
            }
        }
        match policy {
            StderrPolicy::Truncate { max_bytes } => {
                let room = max_bytes.saturating_sub(kept.len());
                kept.extend_from_slice(&scratch[..read.min(room)]);
            }
            StderrPolicy::Bounded { max_bytes } => {
                if overflow.load(Ordering::SeqCst) || kept.len() + read > max_bytes {
                    // On continue de vider le tube (l'enfant n'est pas bloqué le
                    // temps d'être tué) mais plus rien n'est gardé.
                    overflow.store(true, Ordering::SeqCst);
                } else {
                    kept.extend_from_slice(&scratch[..read]);
                }
            }
        }
    }
    kept.shrink_to_fit();
    kept
}

/// Adaptateur de frontière : seul Unix expose le signal qui a tué un processus.
///
/// `ExitStatusExt::signal` n'existe pas sous Windows, dont l'API ne distingue
/// pas une terminaison forcée d'un code de sortie ordinaire. Les enfants que
/// nous tuons ne passent jamais par ici (leur issue est décidée par le drapeau
/// et l'horloge) ; ne reste que le signal venu d'ailleurs.
#[cfg(unix)]
fn terminated_by_foreign_signal(status: &ExitStatus) -> bool {
    use std::os::unix::process::ExitStatusExt;
    status.signal().is_some()
}

#[cfg(not(unix))]
fn terminated_by_foreign_signal(_status: &ExitStatus) -> bool {
    false
}

#[cfg(test)]
mod tests;
