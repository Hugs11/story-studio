//! Causes d'échec de la capture et leur message pour l'utilisateur.
use crate::support::user_message::codes;
use crate::support::user_message::UserMessage;

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum Failure {
    /// Aucun périphérique d'entrée.
    NotFound,
    /// Le système refuse l'accès au micro (confidentialité).
    PermissionDenied,
    /// Un autre programme garde le micro.
    Busy,
    /// Le micro a disparu pendant la prise (débranché).
    Disconnected,
    /// Le tampon entre le rappel audio et le disque a débordé.
    Overflow,
    /// Plus aucun son n'arrive (veille du système, pilote bloqué).
    SignalLost,
    /// Le pilote a signalé une erreur de flux.
    Stream(String),
    /// Ouverture impossible (format, pilote).
    Open(String),
}

impl Failure {
    pub(crate) fn message(&self) -> UserMessage {
        match self {
            Self::NotFound => UserMessage::new(codes::AUDIO_MICROPHONE_NOT_FOUND)
                .with_detail("Aucun micro détecté."),
            Self::PermissionDenied => UserMessage::new(codes::AUDIO_MICROPHONE_PERMISSION_DENIED)
                .with_detail("Accès au micro refusé par le système."),
            Self::Busy => UserMessage::new(codes::AUDIO_MICROPHONE_BUSY)
                .with_detail("Le micro est utilisé par une autre application."),
            Self::Disconnected => UserMessage::new(codes::AUDIO_MICROPHONE_DISCONNECTED)
                .with_detail("Le micro a été débranché."),
            Self::Overflow => UserMessage::new(codes::AUDIO_MICROPHONE_BUFFER_OVERFLOW)
                .with_detail("L'ordinateur n'a pas suivi l'enregistrement."),
            Self::SignalLost => UserMessage::new(codes::AUDIO_MICROPHONE_SIGNAL_LOST)
                .with_detail("Plus aucun son ne vient du micro."),
            Self::Stream(error) => UserMessage::new(codes::AUDIO_MICROPHONE_STREAM_FAILED)
                .param("error", error.clone())
                .with_detail(error.clone()),
            Self::Open(error) => UserMessage::new(codes::AUDIO_MICROPHONE_OPEN_FAILED)
                .param("error", error.clone())
                .with_detail(error.clone()),
        }
    }

    /// Message transporté sous forme de chaîne (services qui renvoient `String`).
    pub(crate) fn into_transport(self) -> String {
        self.message().into_transport()
    }
}

impl From<cpal::Error> for Failure {
    fn from(error: cpal::Error) -> Self {
        match error.kind() {
            cpal::ErrorKind::PermissionDenied => Self::PermissionDenied,
            cpal::ErrorKind::DeviceNotAvailable | cpal::ErrorKind::HostUnavailable => {
                Self::NotFound
            }
            cpal::ErrorKind::DeviceBusy => Self::Busy,
            _ => Self::Open(error.to_string()),
        }
    }
}
