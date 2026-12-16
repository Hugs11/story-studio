//! Ce que le producteur lit : un son (ou un montage) rendu à 44,1 kHz par morceaux.

use std::fmt;
use std::sync::atomic::{AtomicBool, AtomicU64};
use std::sync::Arc;

use super::backend::OutputFailure;
use crate::services::audio_workshop::render::{KillSwitch, Reaped};
use crate::support::user_message::{codes, UserMessage};

#[derive(Debug)]
pub(crate) enum OutputError {
    /// Aucun son n'est chargé.
    NotLoaded,
    /// Position au-delà de la longueur du son.
    OutOfRange {
        frame: u64,
        length: u64,
    },
    Backend(OutputFailure),
    /// Échec du fournisseur de PCM (décodage, source changée…).
    Session(String),
    /// Fichier d'écoute absent ou indécodable.
    Source {
        path: String,
        detail: String,
    },
    /// Une source de la recette n'est plus celle de l'empreinte enregistrée (fichier modifié).
    SourceChanged {
        path: String,
    },
    /// Demande refusée par le moteur : argument hors de la liste fermée, source absente du
    /// dictionnaire, arrière sur une session qui n'a pas d'accès aléatoire. Défaut de l'appelant.
    Refused(String),
    /// Le fil producteur ne répond plus (arrêt de l'application).
    Closed,
}

impl fmt::Display for OutputError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::NotLoaded => f.write_str("no sound is loaded"),
            Self::OutOfRange { frame, length } => {
                write!(f, "frame {frame} is beyond the sound length {length}")
            }
            Self::Backend(failure) => write!(f, "{failure}"),
            Self::Session(detail) => f.write_str(detail),
            Self::Source { path, detail } => write!(f, "{path}: {detail}"),
            Self::SourceChanged { path } => write!(f, "{path}: the source file has changed"),
            Self::Refused(detail) => f.write_str(detail),
            Self::Closed => f.write_str("the audio output has shut down"),
        }
    }
}

impl std::error::Error for OutputError {}

impl From<OutputFailure> for OutputError {
    fn from(failure: OutputFailure) -> Self {
        Self::Backend(failure)
    }
}

/// Codes dédiés pour ce que l'utilisateur peut corriger ou comprendre ; le reste
/// (son non chargé, position hors du son, sortie arrêtée) est un défaut de l'appelant,
/// rendu en erreur générique avec son détail technique.
impl From<OutputError> for UserMessage {
    fn from(error: OutputError) -> Self {
        let detail = error.to_string();
        match error {
            OutputError::Backend(OutputFailure::NoDevice) => {
                UserMessage::new(codes::AUDIO_OUTPUT_NO_DEVICE)
            }
            OutputError::Backend(OutputFailure::Open(_) | OutputFailure::Play(_)) => {
                UserMessage::new(codes::AUDIO_OUTPUT_OPEN_FAILED)
            }
            OutputError::Source { path, .. } => {
                UserMessage::new(codes::AUDIO_OUTPUT_SOURCE_UNREADABLE).param("path", path)
            }
            OutputError::SourceChanged { path } => {
                UserMessage::new(codes::AUDIO_OUTPUT_SOURCE_CHANGED).param("path", path)
            }
            OutputError::Session(_) => UserMessage::new(codes::AUDIO_OUTPUT_STREAM_FAILED),
            OutputError::NotLoaded
            | OutputError::OutOfRange { .. }
            | OutputError::Refused(_)
            | OutputError::Closed => UserMessage::new(codes::UNEXPECTED_ERROR),
        }
        .with_detail(detail)
    }
}

/// Ce que la session met à la disposition du moteur hors de son fil producteur.
#[derive(Clone, Default)]
pub(crate) struct SessionHandle {
    /// Longueur courante, quand elle peut changer (écoute : durée annoncée, puis réelle).
    pub length: Option<Arc<AtomicU64>>,
    /// Vrai quand la longueur est celle de la fin du flux.
    pub exact: Option<Arc<AtomicBool>>,
}

/// Source de PCM du transport. Possédée par le fil producteur.
pub(crate) trait PcmSession: Send + 'static {
    /// Canaux du PCM rendu (1 ou 2).
    fn channels(&self) -> usize;
    /// Longueur en trames à 44,1 kHz.
    fn length(&self) -> u64;
    /// Vrai si `render` peut démarrer n'importe où à coût borné (montage mixé) : l'arrière, qui
    /// rend des blocs en avant puis les inverse, n'est servi qu'à ces sessions. Une écoute directe
    /// (décodeur séquentiel) répond faux.
    fn random_access(&self) -> bool {
        false
    }
    /// Longueur variable, le cas échéant (lue par le moteur à chaque état et geste).
    fn handle(&self) -> SessionHandle {
        SessionHandle::default()
    }
    /// Prépare les sources avant le premier Play : le premier accès à une source peut
    /// bloquer (empreintes, cache), il ne doit pas être payé par le geste.
    fn prepare(&mut self, cancelled: &AtomicBool) -> Result<(), OutputError>;
    /// Rend le son de `start` jusqu'à la fin, par morceaux de quelques dizaines de
    /// millisecondes, en les passant à `sink` (qui rend `false` pour arrêter).
    fn render(
        &mut self,
        start: u64,
        cancelled: &AtomicBool,
        sink: &mut dyn FnMut(&[f32]) -> bool,
    ) -> Result<(), OutputError>;
}

/// Session suivie par le registre d'arrêt de sa prise : ses `prepare` et `render` y
/// enregistrent les processus de l'atelier qu'ils lancent (écoute, recette, copie de travail
/// rejointe), et sa fin (le producteur la lâche, avec ce qu'elle tenait) signale sa récolte.
/// Ainsi `unload` couvre toute session, quel que soit son type.
pub(crate) struct Tracked {
    inner: Option<Box<dyn PcmSession>>,
    files: KillSwitch,
    reaped: Arc<Reaped>,
}

impl Tracked {
    pub(crate) fn wrap(
        inner: Box<dyn PcmSession>,
        lease: &super::kill::KillSwitch,
    ) -> Box<dyn PcmSession> {
        let reaped = Arc::new(Reaped::default());
        lease.track_session(&reaped);
        Box::new(Self {
            inner: Some(inner),
            files: lease.files.clone(),
            reaped,
        })
    }

    fn inner(&self) -> &dyn PcmSession {
        self.inner.as_deref().expect("session until drop")
    }

    fn inner_mut(&mut self) -> &mut dyn PcmSession {
        self.inner.as_deref_mut().expect("session until drop")
    }
}

impl Drop for Tracked {
    fn drop(&mut self) {
        drop(self.inner.take());
        self.reaped.mark();
    }
}

impl PcmSession for Tracked {
    fn channels(&self) -> usize {
        self.inner().channels()
    }

    fn length(&self) -> u64 {
        self.inner().length()
    }

    fn random_access(&self) -> bool {
        self.inner().random_access()
    }

    fn handle(&self) -> SessionHandle {
        self.inner().handle()
    }

    fn prepare(&mut self, cancelled: &AtomicBool) -> Result<(), OutputError> {
        let _guard = self.files.install();
        self.inner_mut().prepare(cancelled)
    }

    fn render(
        &mut self,
        start: u64,
        cancelled: &AtomicBool,
        sink: &mut dyn FnMut(&[f32]) -> bool,
    ) -> Result<(), OutputError> {
        let _guard = self.files.install();
        self.inner_mut().render(start, cancelled, sink)
    }
}
