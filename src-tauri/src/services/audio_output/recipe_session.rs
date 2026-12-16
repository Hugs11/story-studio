//! Session adossée à une recette de l'atelier : `Mixer::window` sur les fournisseurs
//! de l'atelier (copie de travail ou décodage direct). Le PCM ne quitte pas le moteur.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Instant;

use super::session::{OutputError, PcmSession};
use crate::services::audio_workshop::provider::{
    DirectProvider, PreparedCopies, ProviderError, WorkCache, WorkProvider,
};
use crate::services::audio_workshop::recipe::{Block, Recipe, Source, Track};
use crate::services::audio_workshop::render::mix::{FrameProvider, MixWindow, Mixer};
use crate::services::audio_workshop::source::quick_key;

/// Morceau rendu à chaque appel : 50 ms (le premier son n'attend pas deux secondes
/// de mixage ; le coût par morceau reste négligeable).
const CHUNK_FRAMES: usize = 2_205;

pub(crate) type Resolver = Arc<dyn Fn(&Source) -> Option<PathBuf> + Send + Sync>;

pub(crate) struct RecipeSession {
    recipe: Recipe,
    ffmpeg: PathBuf,
    cache: Option<Arc<WorkCache>>,
    resolve: Resolver,
    paths: HashMap<String, PathBuf>,
    copies: PreparedCopies,
    channels: usize,
    chunk_frames: usize,
    source_scopes: Vec<Arc<crate::support::source_requests::SourceScope>>,
}

impl RecipeSession {
    /// `resolve` donne le chemin actuel d'une source (la recette garde le chemin
    /// enregistré, que l'appelant a pu relier ailleurs).
    pub(crate) fn new(
        recipe: Recipe,
        ffmpeg: PathBuf,
        cache: Arc<WorkCache>,
        resolve: Resolver,
    ) -> Result<Self, OutputError> {
        Self::with_cache(recipe, ffmpeg, Some(cache), resolve)
    }

    #[cfg(test)]
    pub(crate) fn direct(
        recipe: Recipe,
        ffmpeg: PathBuf,
        resolve: Resolver,
    ) -> Result<Self, OutputError> {
        Self::with_cache(recipe, ffmpeg, None, resolve)
    }

    fn with_cache(
        recipe: Recipe,
        ffmpeg: PathBuf,
        cache: Option<Arc<WorkCache>>,
        resolve: Resolver,
    ) -> Result<Self, OutputError> {
        let channels = Mixer::new(&recipe)
            .map_err(|error| OutputError::Session(format!("{error:?}")))?
            .channels();
        Ok(Self {
            recipe,
            ffmpeg,
            cache,
            resolve,
            paths: HashMap::new(),
            copies: PreparedCopies::new(),
            channels,
            chunk_frames: CHUNK_FRAMES,
            source_scopes: Vec::new(),
        })
    }

    /// Taille des morceaux rendus pour comparer les prises continues et découpées.
    #[cfg(test)]
    pub(crate) fn with_chunk_frames(mut self, frames: usize) -> Self {
        self.chunk_frames = frames;
        self
    }
}

/// Résolveur tiré du dictionnaire `{ <sourceId>: <chemin> }` des commandes de l'atelier.
pub(crate) fn resolver_for(sources: HashMap<String, String>) -> Resolver {
    Arc::new(move |source: &Source| sources.get(&source.id).map(PathBuf::from))
}

/// Toute source de la recette doit figurer dans le dictionnaire (défaut de l'appelant sinon).
pub(crate) fn check_sources(
    recipe: &Recipe,
    sources: &HashMap<String, String>,
) -> Result<(), OutputError> {
    match recipe
        .sources
        .iter()
        .find(|source| !sources.contains_key(&source.id))
    {
        Some(missing) => Err(OutputError::Refused(format!(
            "source {} is missing from the sources dictionary",
            missing.id
        ))),
        None => Ok(()),
    }
}

fn provider_error(error: ProviderError) -> OutputError {
    OutputError::Session(format!("{error:?}"))
}

impl PcmSession for RecipeSession {
    fn channels(&self) -> usize {
        self.channels
    }

    fn length(&self) -> u64 {
        self.recipe.length
    }

    /// `Mixer::window` démarre n'importe où : l'arrière est servi.
    fn random_access(&self) -> bool {
        true
    }

    fn prepare(&mut self, cancelled: &AtomicBool) -> Result<(), OutputError> {
        let mut paths = HashMap::new();
        let mut copies = PreparedCopies::new();
        for source in &self.recipe.sources {
            if cancelled.load(Ordering::Acquire) {
                return Err(OutputError::Session("cancelled".into()));
            }
            let path = (self.resolve)(source)
                .ok_or_else(|| OutputError::Session(format!("unresolved source {}", source.id)))?;
            let shown = path.to_string_lossy().into_owned();
            if let Some(switch) = crate::services::audio_workshop::render::KillSwitch::current() {
                self.source_scopes
                    .push(crate::support::source_requests::SourceScope::bind(
                        &path, switch,
                    ));
            }
            let key = quick_key(&path).map_err(|error| OutputError::Source {
                path: shown.clone(),
                detail: error.to_string(),
            })?;
            if key.size != source.identity.quick_key.size
                || key.edges_sha256 != source.identity.quick_key.edges_sha256
            {
                return Err(OutputError::SourceChanged { path: shown });
            }
            paths.insert(source.id.clone(), path);
        }
        if let Some(cache) = &self.cache {
            let sources: Vec<_> = self.recipe.sources.iter().collect();
            cache.set_protected(&sources);
            for source in sources {
                if cancelled.load(Ordering::Acquire) {
                    return Err(OutputError::Session("cancelled".into()));
                }
                let reader = cache.acquire(source, &paths[&source.id]);
                copies.insert(source.id.clone(), (reader, Instant::now()));
            }
        }
        self.paths = paths;
        self.copies = copies;
        Ok(())
    }

    fn render(
        &mut self,
        start: u64,
        cancelled: &AtomicBool,
        sink: &mut dyn FnMut(&[f32]) -> bool,
    ) -> Result<(), OutputError> {
        let mixer =
            Mixer::new(&self.recipe).map_err(|error| OutputError::Session(format!("{error:?}")))?;
        let length = self.recipe.length;
        let mut window = mixer
            .window(start..length)
            .ok_or(OutputError::OutOfRange {
                frame: start,
                length,
            })?
            .with_chunk_frames(self.chunk_frames);
        let resolve = |source: &Source| self.paths.get(&source.id).cloned();
        if let Some(cache) = &self.cache {
            let mut provider = WorkProvider::new(cache, &self.ffmpeg, resolve, cancelled)
                .with_prepared_copies(std::mem::take(&mut self.copies));
            let result = render_window(&mut window, &mut provider, cancelled, sink);
            self.copies = provider.into_copies();
            result
        } else {
            let mut provider = DirectProvider::new(&self.ffmpeg, resolve, cancelled);
            render_window(&mut window, &mut provider, cancelled, sink)
        }
    }
}

fn render_window(
    window: &mut MixWindow<'_, '_>,
    provider: &mut impl FrameProvider<Error = ProviderError>,
    cancelled: &AtomicBool,
    sink: &mut dyn FnMut(&[f32]) -> bool,
) -> Result<(), OutputError> {
    let mut samples = Vec::new();
    loop {
        if cancelled.load(Ordering::Acquire) {
            return Ok(());
        }
        match window.next_chunk(provider, &mut samples) {
            Ok(Some(_)) => {
                if !sink(&samples) {
                    return Ok(());
                }
            }
            Ok(None) => return Ok(()),
            Err(ProviderError::Cancelled) => return Ok(()),
            Err(error) => return Err(provider_error(error)),
        }
    }
}

/// Recette d'essai pour le banc : un son par fichier. `layers` les superpose tous au
/// début (4 pistes = 4 sources lues ensemble) ; sinon ils se suivent sur une piste.
/// `inspect` fournit la source (empreintes, mesure du décodage).
pub(crate) fn recipe_from_files(
    paths: &[PathBuf],
    layers: bool,
    ffmpeg: &Path,
    cancelled: &AtomicBool,
) -> Result<Recipe, OutputError> {
    let mut recipe = Recipe::empty();
    let mut cursor = 0;
    let mut sequence = Track {
        id: "t0".into(),
        gain_db: 0.0,
        follow_time: true,
        blocks: Vec::new(),
    };
    for (index, path) in paths.iter().enumerate() {
        let source = Source::inspect(format!("s{index}"), path, 0, ffmpeg, cancelled)
            .map_err(|error| OutputError::Session(format!("{path:?}: {error:?}")))?;
        let at = if layers { 0 } else { cursor };
        let block = Block {
            id: format!("b{index}"),
            source_id: source.id.clone(),
            source_in: 0,
            source_out: source.length,
            at,
            gain_db: 0.0,
            fade_in: 0,
            fade_out: 0,
            fade_in_skip: None,
            fade_out_skip: None,
            crossfade_in: 0,
        };
        cursor = at + source.length;
        recipe.length = recipe.length.max(cursor);
        if layers {
            recipe.tracks.push(Track {
                id: format!("t{index}"),
                gain_db: 0.0,
                follow_time: true,
                blocks: vec![block],
            });
        } else {
            sequence.blocks.push(block);
        }
        recipe.sources.push(source);
    }
    if !layers {
        recipe.tracks.push(sequence);
    }
    recipe
        .validate()
        .map_err(|error| OutputError::Session(format!("{error:?}")))?;
    Ok(recipe)
}
