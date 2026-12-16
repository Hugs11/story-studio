//! Fournisseur composé : la copie de travail sert la fenêtre quand elle est
//! écrite (ou le sera dans l'attente bornée), sinon le décodage direct. Les deux
//! rendent les mêmes échantillons : le basculement ne s'entend pas.
//!
//! Avant d'utiliser une source, l'empreinte rapide (taille, bords) est comparée
//! à celle de la recette ; la vérification forte reste celle de la source
//! (`Source::check`), à la charge de l'appelant.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::AtomicBool;
use std::time::Instant;

use super::super::recipe::Source;
use super::super::render::mix::FrameProvider;
use super::super::source::quick_key;
use super::cache::WorkCache;
use super::copy::CopyReader;
use super::direct::DirectProvider;
use super::ProviderError;

pub(crate) type PreparedCopies = HashMap<String, (Option<CopyReader>, Instant)>;

pub(crate) struct WorkProvider<'a, F> {
    cache: &'a WorkCache,
    direct: DirectProvider<'a, F>,
    /// Copie éventuelle de chaque source, décidée une fois par fournisseur.
    copies: PreparedCopies,
    sources_verified: bool,
}

impl<'a, F: FnMut(&Source) -> Option<PathBuf>> WorkProvider<'a, F> {
    pub(crate) fn new(
        cache: &'a WorkCache,
        ffmpeg: &'a Path,
        resolve: F,
        cancelled: &'a AtomicBool,
    ) -> Self {
        Self {
            cache,
            direct: DirectProvider::new(ffmpeg, resolve, cancelled),
            copies: HashMap::new(),
            sources_verified: false,
        }
    }

    pub(crate) fn with_prepared_copies(mut self, copies: PreparedCopies) -> Self {
        self.copies = copies;
        self.sources_verified = true;
        self
    }

    pub(crate) fn into_copies(self) -> PreparedCopies {
        self.copies
    }

    fn open_source(&mut self, source: &Source) -> Result<Option<CopyReader>, ProviderError> {
        let path = self
            .direct
            .resolve_path(source)
            .ok_or_else(|| ProviderError::UnresolvedSource(source.id.clone()))?;
        if self.sources_verified {
            return Ok(self.cache.acquire(source, &path));
        }
        let key = quick_key(&path)?;
        if key.size != source.identity.quick_key.size
            || key.edges_sha256 != source.identity.quick_key.edges_sha256
        {
            return Err(ProviderError::SourceChanged(source.id.clone()));
        }
        Ok(self.cache.acquire(source, &path))
    }
}

impl<F: FnMut(&Source) -> Option<PathBuf>> FrameProvider for WorkProvider<'_, F> {
    type Error = ProviderError;

    fn read_frames(
        &mut self,
        block_id: &str,
        source: &Source,
        first: u64,
        samples: &mut [f32],
        last: bool,
    ) -> Result<(), Self::Error> {
        // Un refus n'est pas définitif : nouvelle tentative après le délai du cache.
        let stale = self.copies.get(&source.id).is_none_or(|(copy, since)| {
            copy.is_none() && since.elapsed() >= self.cache.retry_after()
        });
        if stale {
            let copy = self.open_source(source)?;
            self.copies
                .insert(source.id.clone(), (copy, Instant::now()));
        }
        if let Some((Some(copy), _)) = self.copies.get_mut(&source.id) {
            match copy.read(first, samples) {
                Ok(()) => {
                    // Le direct ne sert plus ce bloc : son processus est libéré.
                    if last {
                        self.direct.release(block_id);
                    }
                    return Ok(());
                }
                Err(ProviderError::NotReady) => {}
                Err(error) => return Err(error),
            }
        }
        self.direct
            .read_frames(block_id, source, first, samples, last)
    }
}
