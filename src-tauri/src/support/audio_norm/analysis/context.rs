//! Contexte de l'analyse : ffmpeg (chemin et identité), cache de session,
//! compteur de lancements.

use std::path::{Path, PathBuf};
use std::sync::Arc;

use crate::support::tool_run::{FirstOutput, LaunchCounter};

use super::cache::DiskCache;
use super::tasks::Engine;
use super::types::{DownmixLaw, ANALYSIS_VERSION};

/// Borne du cache mémoire : 64 Mo, les plus anciennes entrées évincées d'abord.
pub(crate) const MEMORY_CACHE_LIMIT: usize = 64 * 1024 * 1024;

/// Identité de ffmpeg pour le cache d'une session : chemin canonique, taille et
/// date. Le SHA-256 du binaire (une lecture de ~100 Mo) ne sert qu'au cache
/// disque (`cache.rs`), lu au premier accès : ici il ruinerait chaque mesure
/// d'un processus neuf.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub(crate) struct FfmpegIdentity {
    path: PathBuf,
    size: u64,
    modified_nanos: Option<u128>,
}

impl FfmpegIdentity {
    /// Une autre identité (taille différente), pour les tests de cache.
    #[cfg(test)]
    pub(crate) fn altered(&self) -> Self {
        Self {
            size: self.size + 1,
            ..self.clone()
        }
    }

    pub(crate) fn of(path: &Path) -> Self {
        let canonical = std::fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
        let metadata = std::fs::metadata(&canonical).ok();
        Self {
            size: metadata.as_ref().map_or(0, std::fs::Metadata::len),
            modified_nanos: metadata
                .and_then(|metadata| metadata.modified().ok())
                .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
                .map(|elapsed| elapsed.as_nanos()),
            path: canonical,
        }
    }
}

/// Ce qui identifie une analyse, hors jeu de mesures (une demande plus large
/// remplace l'entrée au lieu d'en ouvrir une autre).
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub(crate) struct AnalysisKey {
    pub(super) content_sha256: [u8; 32],
    pub(super) stream_rank: u32,
    pub(super) version: u32,
    pub(super) ffmpeg: FfmpegIdentity,
    pub(super) downmix: DownmixLaw,
}

#[derive(Clone)]
pub(crate) struct AnalysisContext {
    #[cfg(test)]
    pub(super) loudness_probe: Option<(FirstOutput, FirstOutput)>,
    pub(super) ffmpeg: PathBuf,
    pub(super) identity: FfmpegIdentity,
    pub(super) version: u32,
    /// Interrupteur interne du détecteur (banc T2.4), actif par défaut.
    pub(crate) mono_enabled: bool,
    pub(super) engine: Arc<Engine>,
    /// Cache disque sous le cache mémoire : seulement celui de la session de
    /// l'application (`SoundAnalysisState`), jamais un contexte neuf.
    pub(super) disk: Option<Arc<DiskCache>>,
    pub(super) launches: LaunchCounter,
    pub(super) decode_started: Option<FirstOutput>,
    /// Options d'entrée ajoutées avant `-i` (tests : `-re` pour un son lent).
    #[cfg(test)]
    pub(super) input_options: Vec<String>,
    #[cfg(test)]
    pub(crate) reference_pass_a: bool,
}

impl AnalysisContext {
    pub(crate) fn new(ffmpeg: PathBuf) -> Self {
        Self::with_cache_limit(ffmpeg, MEMORY_CACHE_LIMIT)
    }

    /// Contexte des tests : ffmpeg comme l'application le résout (introuvable :
    /// chemin vide, que seuls les tests sans son peuvent accepter).
    #[cfg(test)]
    pub(crate) fn for_tests() -> Self {
        Self::new(crate::support::ffmpeg::get_ffmpeg_path().unwrap_or_default())
    }

    pub(crate) fn with_cache_limit(ffmpeg: PathBuf, limit_bytes: usize) -> Self {
        Self {
            #[cfg(test)]
            loudness_probe: None,
            identity: FfmpegIdentity::of(&ffmpeg),
            ffmpeg,
            version: ANALYSIS_VERSION,
            mono_enabled: true,
            engine: Engine::new(limit_bytes),
            disk: None,
            launches: LaunchCounter::new(),
            decode_started: None,
            #[cfg(test)]
            input_options: Vec::new(),
            #[cfg(test)]
            reference_pass_a: false,
        }
    }

    /// Le même contexte, avec un cache disque dans `dir` (créé à la première
    /// écriture). Le SHA-256 de ffmpeg n'est lu qu'au premier accès au disque.
    pub(crate) fn with_disk_cache(mut self, dir: PathBuf) -> Self {
        self.disk = Some(Arc::new(DiskCache::new(dir, self.ffmpeg.clone())));
        self
    }

    /// Cache disque à borne de taille choisie (tests de purge).
    #[cfg(test)]
    pub(crate) fn with_disk_cache_limit(mut self, dir: PathBuf, max_total_bytes: u64) -> Self {
        self.disk = Some(Arc::new(DiskCache::with_limit(
            dir,
            self.ffmpeg.clone(),
            max_total_bytes,
        )));
        self
    }

    /// Cache disque écrit sous une autre version de l'application (tests).
    #[cfg(test)]
    pub(crate) fn with_disk_cache_app_version(
        mut self,
        dir: PathBuf,
        version: &'static str,
    ) -> Self {
        self.disk = Some(Arc::new(
            DiskCache::new(dir, self.ffmpeg.clone()).with_app_version(version),
        ));
        self
    }

    #[cfg(test)]
    pub(crate) fn disk_cache(&self) -> Option<&DiskCache> {
        self.disk.as_deref()
    }

    /// Rappel appelé à la première sortie de chaque décodage : le harnais d'une
    /// annulation date son t0 après lui.
    #[cfg(test)]
    pub(crate) fn with_decode_started(mut self, event: FirstOutput) -> Self {
        self.decode_started = Some(event);
        self
    }

    /// Ralentit seulement la passe B et observe son démarrage et sa récolte.
    #[cfg(test)]
    pub(crate) fn with_loudness_probe(mut self, started: FirstOutput, reaped: FirstOutput) -> Self {
        self.loudness_probe = Some((started, reaped));
        self
    }

    /// Nombre de processus lancés par ce contexte.
    #[cfg(test)]
    pub(crate) fn launch_count(&self) -> u64 {
        self.launches.count()
    }

    #[cfg(test)]
    pub(crate) fn cached_entries(&self) -> usize {
        self.engine.entries()
    }

    #[cfg(test)]
    pub(crate) fn cached_bytes(&self) -> usize {
        self.engine.bytes()
    }

    /// Même cache et même compteur, ffmpeg lancé avec ces options d'entrée.
    #[cfg(test)]
    pub(crate) fn with_input_options(&self, options: &[&str]) -> Self {
        Self {
            input_options: options.iter().map(|option| option.to_string()).collect(),
            ..self.clone()
        }
    }

    /// Même cache et même compteur, autre version d'analyse.
    #[cfg(test)]
    pub(crate) fn with_version(&self, version: u32) -> Self {
        Self {
            version,
            ..self.clone()
        }
    }

    /// Même cache et même compteur, autre identité de ffmpeg.
    #[cfg(test)]
    pub(crate) fn with_identity(&self, identity: FfmpegIdentity) -> Self {
        Self {
            identity,
            ..self.clone()
        }
    }

    pub(super) fn analysis_key(
        &self,
        content_sha256: [u8; 32],
        stream_rank: Option<u32>,
        downmix: DownmixLaw,
    ) -> AnalysisKey {
        AnalysisKey {
            content_sha256,
            stream_rank: stream_rank.unwrap_or(0),
            version: self.version,
            ffmpeg: self.identity.clone(),
            downmix,
        }
    }
}
