//! Session d'écoute : un fichier lu en décodage direct, sans empreinte, sans copie de
//! travail et sans cache (modèle d'écoute simple : le PCM naît du décodeur et ne va
//! que vers la sortie). L'en-tête donne une durée indicative ; la longueur réelle est
//! celle où le décodeur s'arrête, corrigée dès qu'elle est connue.
//!
//! Ni le rendu atelier (fondus de bord, gains) ni la copie ne sont impliqués : les
//! échantillons sont ceux de `DirectProvider`, donc ceux du décodage v1.

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;

use super::session::{OutputError, PcmSession, SessionHandle};
use crate::services::audio_workshop::listen::ListenSource;
use crate::services::audio_workshop::provider::{
    DirectProvider, ProviderError, ReadOutcome, StreamEnd,
};
use crate::services::audio_workshop::render::KillSwitch;

/// Morceau rendu à chaque appel : 50 ms.
const CHUNK_FRAMES: usize = 2_205;
/// Durée décodée à la préparation (le fichier est lisible, le disque est chaud).
const PREPARE_FRAMES: usize = 22_050;

pub(crate) struct ListenSession {
    ffmpeg: PathBuf,
    path: PathBuf,
    listen: ListenSource,
    channels: usize,
    length: Arc<AtomicU64>,
    exact: Arc<AtomicBool>,
    kill: KillSwitch,
    _source_scope: Arc<crate::support::source_requests::SourceScope>,
}

fn unreadable(path: &Path, detail: impl std::fmt::Debug) -> OutputError {
    OutputError::Source {
        path: path.to_string_lossy().into_owned(),
        detail: format!("{detail:?}"),
    }
}

impl ListenSession {
    /// Lit l'en-tête. `kill` reçoit les processus lancés (le moteur les tue quand
    /// la prise est reprise) ; `cancelled` interrompt l'attente.
    pub(crate) fn open(
        path: &Path,
        ffmpeg: &Path,
        kill: KillSwitch,
        cancelled: &AtomicBool,
    ) -> Result<Self, OutputError> {
        if !path.is_file() {
            return Err(unreadable(path, "not a file"));
        }
        let source_scope = crate::support::source_requests::SourceScope::bind(path, kill.clone());
        let listen = {
            let _guard = kill.install();
            ListenSource::probe(path, ffmpeg, cancelled)
        }
        .map_err(|error| {
            if cancelled.load(Ordering::Acquire) {
                OutputError::Session("cancelled".into())
            } else {
                unreadable(path, error)
            }
        })?;
        let channels = if listen.source.channels == 1 { 1 } else { 2 };
        let length = Arc::new(AtomicU64::new(listen.header_frames.unwrap_or(0)));
        Ok(Self {
            ffmpeg: ffmpeg.to_owned(),
            path: path.to_owned(),
            listen,
            channels,
            length,
            exact: Arc::new(AtomicBool::new(false)),
            kill,
            _source_scope: source_scope,
        })
    }

    /// Essais : durée annoncée imposée (un en-tête qui ment).
    #[cfg(test)]
    pub(crate) fn announced(self, frames: u64) -> Self {
        self.length.store(frames, Ordering::Release);
        self.exact.store(false, Ordering::Release);
        self
    }

    /// Essais : décodeur de remplacement (faux exécutable figé).
    #[cfg(test)]
    pub(crate) fn with_decoder(mut self, decoder: PathBuf) -> Self {
        self.ffmpeg = decoder;
        self
    }

    /// Essais : l'identité de la source d'écoute (un repère vide, jamais une empreinte).
    #[cfg(test)]
    pub(crate) fn listen_identity(&self) -> String {
        self.listen.source.identity.sha256.clone()
    }

    /// Le flux s'est arrêté : longueur exacte si le son a été décodé de bout en bout ;
    /// après une recherche qui n'a rien produit, la fin réelle est au plus à cette position
    /// (la durée est ramenée à elle, sans la déclarer exacte).
    fn observe_end(&self, end: StreamEnd) {
        if end.exact {
            self.length.store(end.position, Ordering::Release);
            self.exact.store(true, Ordering::Release);
        } else {
            self.length.fetch_min(end.position, Ordering::AcqRel);
        }
    }

    /// Lit `frames` trames depuis `first` ; les échantillons obtenus restent dans `buffer`.
    fn read(
        &self,
        provider: &mut DirectProvider<
            '_,
            impl FnMut(&crate::services::audio_workshop::recipe::Source) -> Option<PathBuf>,
        >,
        first: u64,
        buffer: &mut Vec<f32>,
        frames: usize,
    ) -> Result<ReadOutcome, ProviderError> {
        buffer.resize(frames * self.channels, 0.0);
        let outcome = provider.read_available("listen", &self.listen.source, first, buffer)?;
        buffer.truncate(outcome.frames as usize * self.channels);
        if let Some(end) = outcome.end {
            self.observe_end(end);
        } else {
            // En-tête sous-estimé : la longueur ne fait que grandir.
            self.length
                .fetch_max(first + outcome.frames, Ordering::AcqRel);
        }
        Ok(outcome)
    }
}

impl PcmSession for ListenSession {
    fn channels(&self) -> usize {
        self.channels
    }

    fn length(&self) -> u64 {
        self.length.load(Ordering::Acquire)
    }

    fn handle(&self) -> SessionHandle {
        SessionHandle {
            length: Some(self.length.clone()),
            exact: Some(self.exact.clone()),
        }
    }

    fn prepare(&mut self, cancelled: &AtomicBool) -> Result<(), OutputError> {
        let _guard = self.kill.install();
        let path = self.path.clone();
        let mut provider = DirectProvider::new(&self.ffmpeg, |_| Some(path.clone()), cancelled);
        let mut buffer = Vec::new();
        match self.read(&mut provider, 0, &mut buffer, PREPARE_FRAMES) {
            Ok(_) => Ok(()),
            Err(ProviderError::Cancelled) => Err(OutputError::Session("cancelled".into())),
            Err(error) => Err(unreadable(&self.path, error)),
        }
    }

    fn render(
        &mut self,
        start: u64,
        cancelled: &AtomicBool,
        sink: &mut dyn FnMut(&[f32]) -> bool,
    ) -> Result<(), OutputError> {
        let _guard = self.kill.install();
        let path = self.path.clone();
        let mut provider = DirectProvider::new(&self.ffmpeg, |_| Some(path.clone()), cancelled);
        let mut buffer = Vec::new();
        let mut at = start;
        loop {
            if cancelled.load(Ordering::Acquire) {
                return Ok(());
            }
            let outcome = match self.read(&mut provider, at, &mut buffer, CHUNK_FRAMES) {
                Ok(outcome) => outcome,
                Err(ProviderError::Cancelled) => return Ok(()),
                Err(error) => return Err(OutputError::Session(format!("{error:?}"))),
            };
            at += outcome.frames;
            if outcome.frames > 0 && !sink(&buffer) {
                return Ok(());
            }
            if outcome.end.is_some() {
                return Ok(());
            }
        }
    }
}
