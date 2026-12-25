//! Capture micro native : le son du micro par défaut du système va dans le journal
//! d'enregistrement (`project_files::recording`), puis devient un FLAC 16 bits mono.
//!
//! Chaîne : rappel audio du pilote (copie dans un anneau borné, sans allocation ni
//! E/S) -> fil d'écriture (`RecordingJournal::append`) -> à l'arrêt, finalisation du
//! journal (FLAC vérifié, publié sans écrasement) -> la prise attend son nom.
//!
//! « Pause » garde le flux ouvert et jette ce qui arrive jusqu'à la reprise (`pause.rs`).
//!
//! Sort d'une prise (machine à états de `MicrophoneRecorder`) :
//! - pendant l'enregistrement, seul le journal existe ; « annuler » le supprime ;
//! - à l'arrêt, le FLAC est publié sous un nom provisoire dans `enregistrements/` : c'est
//!   le fichier qu'on entend en aperçu, et la prise est « en attente de nom » ;
//! - « utiliser » le renomme sans écraser ; « recommencer », « annuler » et la fermeture
//!   le suppriment ; un plantage pendant l'aperçu le laisse là, sous son nom provisoire
//!   (jamais perdu) ; un plantage pendant l'enregistrement laisse le journal, que la
//!   récupération au lancement finalise.
pub(crate) mod failure;
mod mono;
mod pause;
mod permission;
pub(crate) mod recovery;
mod ring;
pub(crate) mod source;
mod writer;

use crate::services::project_files::{
    discard_take, preview_take_name, rename_take, Denoise, ProjectMediaDestination,
    RecordingJournal,
};
use crate::support::user_message::codes;
use crate::support::user_message::UserMessage;
use failure::Failure;
use pause::PauseGate;
use serde::Serialize;
use source::{CaptureSource, OpenedCapture, RunningCapture};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::thread::JoinHandle;
use writer::{Progress, WriterConfig, WriterInput, WriterOutcome};

/// Notifications envoyées à l'interface pendant la prise.
#[derive(Clone, Debug, Serialize, PartialEq)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub(crate) enum MicrophoneEvent {
    Progress {
        samples: u64,
        sample_rate: u32,
        silent: bool,
        clipping: bool,
    },
    /// La prise s'est arrêtée d'elle-même : l'interface doit l'arrêter (finaliser).
    Interrupted { message: UserMessage },
}

#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Started {
    pub sample_rate: u32,
}

/// Prise finalisée en attente de son nom.
#[derive(Clone, Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct StoppedTake {
    /// Chemin du FLAC publié (nom provisoire), à écouter.
    pub path: String,
    /// Durée exacte : nombre d'échantillons à la fréquence du FLAC livré.
    pub samples: u64,
    pub sample_rate: u32,
    /// Cause de l'arrêt si la prise s'est interrompue d'elle-même.
    pub interruption: Option<UserMessage>,
}

pub(crate) struct StartRequest {
    pub workspace_dir: Option<String>,
    pub project_destination: Option<ProjectMediaDestination>,
}

struct Active {
    capture: RunningCapture,
    writer: JoinHandle<WriterOutcome>,
    stop: Arc<AtomicBool>,
    gate: Arc<PauseGate>,
}

struct Pending {
    path: PathBuf,
}

enum State {
    Idle,
    Recording(Active),
    Pending(Pending),
}

pub(crate) struct MicrophoneRecorder {
    source: Arc<dyn CaptureSource>,
    state: Mutex<State>,
    config: WriterConfig,
}

fn failure_message(failure: Failure) -> String {
    failure.into_transport()
}

fn not_recording() -> String {
    UserMessage::new(codes::AUDIO_MICROPHONE_NOT_RECORDING)
        .with_detail("Aucun enregistrement en cours.")
        .into_transport()
}

impl MicrophoneRecorder {
    pub(crate) fn new(source: Arc<dyn CaptureSource>) -> Self {
        Self::with_config(source, WriterConfig::default())
    }

    pub(crate) fn with_config(source: Arc<dyn CaptureSource>, config: WriterConfig) -> Self {
        Self {
            source,
            state: Mutex::new(State::Idle),
            config,
        }
    }

    fn lock(&self) -> MutexGuard<'_, State> {
        self.state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// Démarre une prise. Une prise précédente (en cours ou en attente de nom) est
    /// abandonnée : c'est le geste « recommencer ».
    pub(crate) fn start(
        &self,
        request: StartRequest,
        mut on_event: impl FnMut(MicrophoneEvent) + Send + 'static,
    ) -> Result<Started, String> {
        let mut state = self.lock();
        Self::abandon(std::mem::replace(&mut *state, State::Idle));

        let OpenedCapture {
            sample_rate,
            sink,
            start,
        } = self.source.open().map_err(failure_message)?;
        let journal = RecordingJournal::open_in_destination(
            request.workspace_dir.as_deref(),
            request.project_destination.as_ref(),
            &preview_take_name(),
            sample_rate,
        )?;
        let capture = match start() {
            Ok(capture) => capture,
            Err(failure) => {
                // Rien n'a été enregistré : pas de journal à garder.
                journal.cancel();
                return Err(failure_message(failure));
            }
        };

        let stop = Arc::new(AtomicBool::new(false));
        let gate = PauseGate::new(sink.ring);
        let input = WriterInput {
            journal,
            gate: gate.clone(),
            stream: sink.state,
            stop: stop.clone(),
            sample_rate,
            config: self.config,
        };
        let writer = std::thread::Builder::new()
            .name("microphone-writer".into())
            .spawn(move || {
                let outcome = writer::run(input, &mut |progress: Progress| {
                    on_event(MicrophoneEvent::Progress {
                        samples: progress.samples,
                        sample_rate,
                        silent: progress.silent,
                        clipping: progress.clipping,
                    });
                });
                if let Some(message) = &outcome.interruption {
                    on_event(MicrophoneEvent::Interrupted {
                        message: message.clone(),
                    });
                }
                outcome
            });
        let writer = match writer {
            Ok(writer) => writer,
            Err(error) => {
                // Le journal est parti avec la fermeture du fil : il n'a rien reçu.
                capture.stop();
                return Err(Failure::Open(error.to_string()).into_transport());
            }
        };
        *state = State::Recording(Active {
            capture,
            writer,
            stop,
            gate,
        });
        Ok(Started { sample_rate })
    }

    /// Arrête la capture, vide le tampon, finalise le journal en FLAC et publie la prise
    /// sous son nom provisoire. Sur erreur de finalisation, le journal reste là : la
    /// récupération au lancement le terminera.
    pub(crate) fn stop(&self) -> Result<StoppedTake, String> {
        let mut state = self.lock();
        let State::Recording(active) = std::mem::replace(&mut *state, State::Idle) else {
            return Err(not_recording());
        };
        let Active {
            capture,
            writer,
            stop,
            ..
        } = active;
        // D'abord le flux (plus aucun son ne sera ajouté), puis le fil d'écriture.
        capture.stop();
        stop.store(true, Ordering::Release);
        let outcome = writer.join().map_err(|_| {
            Failure::Stream("the writer thread stopped unexpectedly".into()).into_transport()
        })?;
        let take = outcome.journal.finish(&mut Denoise::new())?;
        let path = take.path;
        *state = State::Pending(Pending { path: path.clone() });
        Ok(StoppedTake {
            path: crate::support::paths::path_for_frontend(&path),
            samples: take.samples,
            sample_rate: take.sample_rate,
            interruption: outcome.interruption,
        })
    }

    /// Met la prise en pause ou la reprend. Refusé sans rien changer si aucune prise n'est
    /// en cours (déjà arrêtée, abandonnée).
    pub(crate) fn set_paused(&self, paused: bool) -> Result<(), String> {
        let State::Recording(active) = &*self.lock() else {
            return Err(not_recording());
        };
        active.gate.set_paused(paused);
        Ok(())
    }

    /// Annule : une prise en cours perd son journal, une prise en attente son FLAC.
    pub(crate) fn cancel(&self) {
        Self::abandon(std::mem::replace(&mut *self.lock(), State::Idle));
    }

    fn abandon(state: State) {
        match state {
            State::Idle => {}
            State::Recording(active) => {
                active.capture.stop();
                active.stop.store(true, Ordering::Release);
                if let Ok(outcome) = active.writer.join() {
                    outcome.journal.cancel();
                }
            }
            State::Pending(pending) => discard_take(&pending.path),
        }
    }

    /// Donne son nom définitif à la prise en attente (sans écraser) et la libère.
    pub(crate) fn commit(&self, file_name: &str) -> Result<String, String> {
        let mut state = self.lock();
        let State::Pending(pending) = &*state else {
            return Err(UserMessage::new(codes::AUDIO_RECORDING_TAKE_MISSING)
                .with_detail("Aucune prise à enregistrer.")
                .into_transport());
        };
        if !pending.path.is_file() {
            *state = State::Idle;
            return Err(UserMessage::new(codes::AUDIO_RECORDING_TAKE_MISSING)
                .with_detail("La prise n'existe plus.")
                .into_transport());
        }
        let renamed = rename_take(&pending.path, file_name)?;
        *state = State::Idle;
        Ok(crate::support::paths::path_for_frontend(&renamed))
    }

    /// Vérifie l'accès au micro (invite du système à la première utilisation sous macOS)
    /// sans rien démarrer : la modale le demande avant son décompte.
    pub(crate) fn prepare(&self) -> Result<(), String> {
        self.source
            .sample_rate()
            .map(|_| ())
            .map_err(failure_message)
    }

    /// Prise publiée en attente de nom, si elle existe : la récupération n'y touche pas.
    pub(crate) fn pending_path(&self) -> Option<PathBuf> {
        match &*self.lock() {
            State::Pending(pending) => Some(pending.path.clone()),
            _ => None,
        }
    }
}

#[cfg(test)]
mod tests;
