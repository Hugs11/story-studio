//! Fournisseurs de trames PCM f32 44,1 kHz du profil v1, consommés par
//! `Mixer::window` (trait `FrameProvider`) : le PCM ne quitte pas le moteur.
//!
//! - `direct` : décodage ffmpeg à partir d'un instant, fenêtre bornée, processus
//!   tué à l'abandon ;
//! - `copy` : copie de travail WAV f32 produite progressivement dans le cache,
//!   lisible pendant sa production ;
//! - `cache` : dossier de cache unique (clé, budget, éviction, producteurs) ;
//! - `work` : fournisseur composé (copie si elle sert la fenêtre, sinon direct).
//!
//! Les deux fournisseurs rendent les mêmes échantillons à la même position :
//! la copie est le décodage v1 depuis l'origine, le direct un décodage démarré à
//! une phase swr alignée (voir `direct`). La longueur utile est celle de la
//! source : au-delà, rien n'est servi.

pub(crate) mod cache;
mod copy;
mod direct;
mod work;

pub(super) use copy::{Attachment, Production};

#[cfg(test)]
mod tests;

use std::io;

use super::render::RenderError;
use super::units::TIMELINE_RATE;

// Consommateur : le producteur Rust du banc natif.
#[allow(unused_imports)]
pub(crate) use cache::{CacheConfig, CacheKey, FreeSpace, WorkCache};
#[allow(unused_imports)]
pub(crate) use copy::CopyReader;
#[allow(unused_imports)]
pub(crate) use direct::{DirectProvider, ReadOutcome, StreamEnd};
#[allow(unused_imports)]
pub(crate) use work::{PreparedCopies, WorkProvider};

pub(super) const PCM_BYTES: usize = size_of::<f32>();
/// Trames par seconde du profil (alias lisible pour les calculs de fenêtre).
pub(super) const RATE: u64 = TIMELINE_RATE as u64;

#[derive(Debug)]
pub(crate) enum ProviderError {
    Cancelled,
    UnresolvedSource(String),
    /// La source ne correspond plus à l'empreinte rapide de la recette : l'appelant
    /// relance la vérification de la source.
    SourceChanged(String),
    /// Fenêtre au-delà de la longueur utile de la source.
    OutOfRange {
        first: u64,
        frames: u64,
        length: u64,
    },
    /// La copie ne sert pas (encore) cette fenêtre : le composé bascule en direct.
    NotReady,
    Io(io::Error),
    Decode(RenderError),
}

impl From<RenderError> for ProviderError {
    fn from(error: RenderError) -> Self {
        match error {
            RenderError::Cancelled => Self::Cancelled,
            other => Self::Decode(other),
        }
    }
}

impl From<io::Error> for ProviderError {
    fn from(error: io::Error) -> Self {
        Self::Io(error)
    }
}
