pub(crate) mod edit;
pub(crate) mod embed;
pub(crate) mod pipeline;

pub use edit::*;
pub use embed::*;
pub(crate) use pipeline::*;

/// Format de travail sans perte de l'espace de travail. On n'encode en MP3
/// qu'à la génération du pack ; tout l'audio manipulé par l'app (assemblage,
/// éditions) reste en FLAC pour ne plus empiler d'encodages lossy.
pub(crate) const WORKING_AUDIO_EXTENSION: &str = "flac";
