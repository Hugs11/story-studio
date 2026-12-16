//! État de session de l'analyse : le contexte (cache, compteur, ffmpeg) vit dans
//! l'état Tauri et se passe en paramètre aux consommateurs, jamais en global.
//!
//! ffmpeg se résout **au premier usage** (`TAURI_RESOURCE_DIR` n'est posé qu'au
//! démarrage de l'application) ; un échec n'est pas gardé. Le contexte construit
//! est gardé, et refait (cache neuf) si le chemin de ffmpeg change.
//!
//! Le cache disque n'est branché que sur ce contexte de session, une fois son
//! dossier connu (`use_disk_cache`, au démarrage de l'application) : un
//! contexte neuf (tests, oracle des sons) n'écrit jamais sur disque.

use std::path::PathBuf;
use std::sync::Mutex;

use super::AnalysisContext;

type Resolver = Box<dyn Fn() -> Result<PathBuf, String> + Send + Sync>;

pub(crate) struct SoundAnalysisState {
    resolve: Resolver,
    current: Mutex<Option<AnalysisContext>>,
    disk_dir: Mutex<Option<PathBuf>>,
}

impl SoundAnalysisState {
    /// Résout ffmpeg comme le reste de l'application.
    pub(crate) fn new() -> Self {
        Self::with_resolver(crate::support::ffmpeg::get_ffmpeg_path)
    }

    pub(crate) fn with_resolver(
        resolve: impl Fn() -> Result<PathBuf, String> + Send + Sync + 'static,
    ) -> Self {
        Self {
            resolve: Box::new(resolve),
            current: Mutex::new(None),
            disk_dir: Mutex::new(None),
        }
    }

    /// Branche le cache disque des analyses dans `dir` ; un contexte déjà
    /// construit sans lui est refait au prochain usage.
    pub(crate) fn use_disk_cache(&self, dir: PathBuf) {
        *self
            .disk_dir
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner) = Some(dir);
        *self
            .current
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner) = None;
    }

    /// Un clone du contexte de la session : il partage cache, tâches en cours et
    /// compteur avec tous les autres.
    pub(crate) fn context(&self) -> Result<AnalysisContext, String> {
        let ffmpeg = (self.resolve)()?;
        let mut current = self
            .current
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if let Some(context) = current.as_ref() {
            if context.ffmpeg == ffmpeg {
                return Ok(context.clone());
            }
        }
        let disk_dir = self
            .disk_dir
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .clone();
        let context = match disk_dir {
            Some(dir) => AnalysisContext::new(ffmpeg).with_disk_cache(dir),
            None => AnalysisContext::new(ffmpeg),
        };
        *current = Some(context.clone());
        Ok(context)
    }
}

impl SoundAnalysisState {
    /// Un état qui rend toujours des clones de ce contexte (tests et harnais : un
    /// contexte par processus).
    #[cfg(test)]
    pub(crate) fn with_context(context: AnalysisContext) -> Self {
        let ffmpeg = context.ffmpeg.clone();
        let state = Self::with_resolver(move || Ok(ffmpeg.clone()));
        *state
            .current
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner) = Some(context);
        state
    }

    /// Le contexte de la session, ou, ffmpeg introuvable, un contexte sans outil.
    ///
    /// Pour les appelants qui résolvent eux-mêmes ffmpeg avant de mesurer un son
    /// (export, envoi) : un projet sans son s'exporte sans ffmpeg, et c'est leur
    /// résolution qui annonce l'outil manquant. Un tel contexte ne lance jamais
    /// rien qui réussisse : toute mesure rend `NotLaunched`.
    pub(crate) fn context_or_unavailable(&self) -> AnalysisContext {
        self.context()
            .unwrap_or_else(|_| AnalysisContext::new(PathBuf::new()))
    }
}

impl Default for SoundAnalysisState {
    fn default() -> Self {
        Self::new()
    }
}
