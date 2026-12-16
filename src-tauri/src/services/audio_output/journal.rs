//! Journal des événements d'état : chaque transition est capturée **sous le verrou de
//! contrôle**, au moment où elle est décidée, avec sa révision ; l'émission se fait ensuite,
//! hors verrou, dans l'ordre du journal. Une révision décrit donc toujours l'état qu'elle
//! annonce, jamais celui d'un geste suivant.

use std::collections::VecDeque;
use std::time::{Duration, Instant};

use serde::Serialize;

use super::{OutputError, OutputState, Shuttle, Status};
use crate::support::user_message::UserMessage;

/// Période de la position fraîche en lecture (~5 Hz).
const POSITION_PERIOD: Duration = Duration::from_millis(200);

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AudioOutputEvent {
    pub load_id: String,
    pub revision: u64,
    pub state: OutputState,
    /// Erreur à afficher : présente seulement à la transition vers la panne.
    pub error: Option<UserMessage>,
    /// Présent sur le seul événement qui retire la main à une prise (nouveau `claim`, ou
    /// page rechargée).
    pub evicted: Option<Evicted>,
}

/// La prise retirée et la position (trames à 44,1 kHz) où son son a été coupé.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Evicted {
    pub load_id: String,
    pub position_frames: u64,
}

/// Ce qui fait un nouvel événement. La durée n'y figure qu'une fois exacte : tant qu'elle
/// n'est qu'une annonce qui grandit, la position périodique la porte (pas de rafale).
#[derive(PartialEq)]
struct Key {
    load_id: String,
    status: Status,
    duration_frames: Option<u64>,
    stopped_at: Option<u64>,
    /// Un changement de sens ou de vitesse est un événement.
    shuttle: Option<Shuttle>,
    error: Option<String>,
}

pub(super) struct Journal {
    revision: u64,
    queue: VecDeque<AudioOutputEvent>,
    last: Option<Key>,
    last_emit: Instant,
}

impl Journal {
    pub(super) fn new() -> Self {
        Self {
            revision: 0,
            queue: VecDeque::new(),
            last: None,
            last_emit: Instant::now(),
        }
    }

    pub(super) fn revision(&self) -> u64 {
        self.revision
    }

    pub(super) fn pop(&mut self) -> Option<AudioOutputEvent> {
        self.queue.pop_front()
    }

    /// Capture `state` s'il y a lieu (`force`, changement, ou position périodique en
    /// lecture) et rend la révision courante. Rien n'est capturé tant qu'aucune prise
    /// n'a été faite (`load_id` vide) : il n'y a personne à informer.
    pub(super) fn record(
        &mut self,
        load_id: &str,
        state: &OutputState,
        force: bool,
        evicted: Option<Evicted>,
    ) -> u64 {
        if load_id.is_empty() {
            return self.revision;
        }
        let key = Key {
            load_id: load_id.to_owned(),
            status: state.status,
            duration_frames: state.duration_exact.then_some(state.duration_frames),
            stopped_at: state.stopped_at_frames,
            shuttle: state.shuttle,
            error: state.error.clone(),
        };
        let playing = state.status == Status::Playing;
        let due = force
            || self.last.as_ref() != Some(&key)
            || (playing && self.last_emit.elapsed() >= POSITION_PERIOD);
        if due {
            self.revision += 1;
            // L'erreur n'est montrée qu'à la transition vers la panne : les captures suivantes
            // (pause, saut, position) la gardent dans l'état, pour le diagnostic seulement.
            let previous_error = self
                .last
                .as_ref()
                .filter(|last| last.load_id == key.load_id)
                .and_then(|last| last.error.as_ref());
            let new_error = state.error.is_some() && previous_error != state.error.as_ref();
            self.last = Some(key);
            self.last_emit = Instant::now();
            let error = state
                .error
                .as_ref()
                .filter(|_| new_error)
                .map(|detail| UserMessage::from(OutputError::Session(detail.clone())));
            self.queue.push_back(AudioOutputEvent {
                load_id: load_id.to_owned(),
                revision: self.revision,
                state: state.clone(),
                error,
                evicted,
            });
        }
        self.revision
    }
}
