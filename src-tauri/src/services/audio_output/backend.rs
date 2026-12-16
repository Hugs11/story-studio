//! Frontière avec le pilote audio. Le transport ne connaît que ce trait : le vrai
//! pilote (`cpal`) et la sortie témoin des tests le remplissent.

use std::fmt;
use std::sync::Arc;
use std::time::Duration;

/// Rappel de sortie : remplit des trames `f32` entrelacées. Le second argument est
/// le délai annoncé entre le rappel et le passage à la sortie, quand le pilote le donne.
pub(crate) type AudioCallback = Box<dyn FnMut(&mut [f32], Option<Duration>) + Send>;

/// Fabrique un rappel par tentative, avec le format de cette tentative.
pub(crate) type CallbackFactory = Box<dyn Fn(StreamFormat) -> AudioCallback + Send>;

/// Incident signalé par le pilote hors du rappel de données.
pub(crate) type EventSink = Arc<dyn Fn(StreamEvent) + Send + Sync>;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct StreamFormat {
    pub sample_rate: u32,
    pub channels: usize,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum StreamEvent {
    /// Le périphérique a disparu, a changé ou le flux est invalidé (veille, casque
    /// débranché, changement de sortie par défaut) : invalider et relâcher.
    Lost(String),
    /// Sous-alimentation signalée par le pilote (information, déjà comptée par le rappel).
    Xrun,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum OutputFailure {
    NoDevice,
    Open(String),
    Play(String),
}

impl fmt::Display for OutputFailure {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::NoDevice => f.write_str("no audio output device"),
            Self::Open(detail) => write!(f, "audio output could not be opened: {detail}"),
            Self::Play(detail) => write!(f, "audio output could not start: {detail}"),
        }
    }
}

impl std::error::Error for OutputFailure {}

/// Flux ouvert : l'abandon de la valeur arrête le flux et libère le périphérique.
pub(crate) struct OpenedStream {
    pub format: StreamFormat,
    /// Identifiant de la route ouverte (périphérique par défaut au moment de l'ouverture).
    pub route: String,
    pub guard: Box<dyn Send>,
}

pub(crate) trait OutputBackend: Send + Sync {
    /// Identifiant de la sortie par défaut du système maintenant (résolue à chaque Play).
    fn default_route(&self) -> Result<String, OutputFailure>;

    /// Ouvre la sortie par défaut. La fréquence demandée est `preferred_rate` si le
    /// périphérique l'accepte en partagé ; sinon la sienne (jamais imposée).
    fn open(
        &self,
        preferred_rate: u32,
        callback: CallbackFactory,
        events: EventSink,
    ) -> Result<OpenedStream, OutputFailure>;
}
