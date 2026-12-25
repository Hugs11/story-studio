//! Cache de travail unique des copies PCM de l'atelier.
//!
//! - clé = empreinte forte de la source + empreinte du binaire ffmpeg + profil ;
//! - un fichier n'est publié (renommage atomique) qu'une fois complet et vérifié ;
//!   un `.partial` n'est jamais relu comme complet et les orphelins sont
//!   supprimés à l'ouverture ;
//! - budget total (partiels compris : une production en cours compte pour sa
//!   taille finale), borné aussi par l'espace libre moins une marge ; éviction
//!   LRU des copies complètes non protégées (sources du montage actif) ;
//! - au plus `max_producers` productions simultanées ; sans place, budget
//!   insuffisant, disque trop juste ou échec de production : la source est
//!   notée « refusée » pour `retry_after` et le décodage direct sert, sans
//!   reconstruction en boucle ;
//! - rien n'est écrit hors de `dir`.
//!
//! Le cache des pics de forme d'onde (`support::audio_peaks`) garde son budget
//! propre (64 Mio) : il ne partage ni dossier ni quota avec ce cache.

use std::collections::{HashMap, HashSet};
use std::fs;
use std::io;
use std::path::{Path, PathBuf};
#[cfg(test)]
use std::sync::atomic::AtomicU64;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex, MutexGuard};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use sha2::{Digest, Sha256};

use super::super::profile::{v1_channels, RENDER_PROFILE_V1};
use super::super::recipe::Source;
use super::super::render::{KillSwitch, Reaped};
use super::super::source::FfmpegIdentity;
use super::copy::{self, CopyReader, Production};
use super::{ProviderError, PCM_BYTES};

const GIB: u64 = 1024 * 1024 * 1024;
const ENTRY_EXTENSION: &str = "wav";
/// Attente maximale de la sortie d'une production annulée avant de relancer la copie (l'annulation
/// mesurée prend quelques dizaines de ms : ffmpeg tué puis attendu).
const CANCEL_EXIT_WAIT: Duration = Duration::from_secs(1);
const PARTIAL_SUFFIX: &str = ".partial";

/// Mesure de l'espace libre du volume du dossier (injectable pour les tests).
pub(crate) type FreeSpace = Arc<dyn Fn(&Path) -> io::Result<u64> + Send + Sync>;

pub(crate) fn system_free_space() -> FreeSpace {
    Arc::new(crate::support::disk_space::available_bytes)
}

#[derive(Debug, Clone)]
pub(crate) struct CacheConfig {
    /// Octets maximum du dossier, partiels compris.
    pub budget: u64,
    /// Espace libre à laisser sur le volume après toute production.
    pub free_margin: u64,
    pub max_producers: usize,
    /// Durée pendant laquelle une source refusée ou en échec reste en direct.
    pub retry_after: Duration,
}

impl Default for CacheConfig {
    fn default() -> Self {
        Self {
            budget: 3 * GIB,
            free_margin: GIB,
            max_producers: 2,
            retry_after: Duration::from_secs(300),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub(crate) struct CacheKey(pub(super) String);

impl CacheKey {
    pub(super) fn new(source: &Source, ffmpeg_sha256: &str) -> Self {
        let mut hash = Sha256::new();
        for part in [
            "sswc1",
            source.identity.sha256.as_str(),
            ffmpeg_sha256,
            RENDER_PROFILE_V1,
            &source.stream.to_string(),
            &v1_channels(source.channels).to_string(),
        ] {
            hash.update(part.as_bytes());
            hash.update([0]);
        }
        let digest = format!("{:x}", hash.finalize());
        Self(digest[..40].to_owned())
    }

    fn from_file_name(name: &str) -> Option<Self> {
        let stem = name.strip_suffix(&format!(".{ENTRY_EXTENSION}"))?;
        (stem.len() == 40 && stem.bytes().all(|b| b.is_ascii_hexdigit()))
            .then(|| Self(stem.to_owned()))
    }
}

struct Entry {
    size: u64,
    used: u64,
}

struct Running {
    reserved: u64,
    frame_bytes: u64,
    production: Arc<Production>,
    partial: PathBuf,
    /// Levé quand le fil de copie a fini (source refermée).
    reaped: Arc<Reaped>,
}

/// Le registre d'arrêt installé sur le fil qui lit (la prise du moteur de sortie) attend la
/// fin de la copie qu'il a lancée ou rejointe. La révocation détache les lecteurs de
/// cette prise sans attendre leur drop ; le dernier détachement annule la production.
fn watch_copy(reaped: &Arc<Reaped>, production: &Arc<Production>) {
    if let Some(switch) = KillSwitch::current() {
        switch.watch(reaped, production);
    }
}

#[derive(Default)]
struct State {
    entries: HashMap<CacheKey, Entry>,
    running: HashMap<CacheKey, Running>,
    protected: HashSet<CacheKey>,
    refused: HashMap<CacheKey, Instant>,
    tick: u64,
    threads: Vec<JoinHandle<()>>,
}

struct Inner {
    dir: PathBuf,
    config: CacheConfig,
    free_space: FreeSpace,
    ffmpeg: PathBuf,
    ffmpeg_sha256: String,
    state: Mutex<State>,
    idle: Condvar,
    shutdown: Arc<AtomicBool>,
    #[cfg(test)]
    started: AtomicU64,
    #[cfg(test)]
    acquisitions: AtomicU64,
}

/// Instantané du cache.
#[cfg(test)]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct CacheStats {
    pub entries: usize,
    pub running: usize,
    pub bytes: u64,
}

pub(crate) struct WorkCache {
    inner: Arc<Inner>,
}

impl Inner {
    fn lock(&self) -> MutexGuard<'_, State> {
        self.state.lock().expect("état du cache")
    }

    fn entry_path(&self, key: &CacheKey) -> PathBuf {
        self.dir.join(format!("{}.{ENTRY_EXTENSION}", key.0))
    }

    fn partial_path(&self, key: &CacheKey) -> PathBuf {
        self.dir
            .join(format!("{}.{ENTRY_EXTENSION}{PARTIAL_SUFFIX}", key.0))
    }
}

impl WorkCache {
    /// Ouvre (et crée) le dossier, supprime les partiels orphelins (aucune
    /// production n'existe encore dans ce processus) et indexe les copies.
    pub(crate) fn open(
        dir: PathBuf,
        ffmpeg: &Path,
        config: CacheConfig,
        free_space: FreeSpace,
    ) -> Result<Self, ProviderError> {
        fs::create_dir_all(&dir)?;
        let identity = FfmpegIdentity::read(ffmpeg, &AtomicBool::new(false))?;
        let mut found: Vec<(SystemTime, CacheKey, u64)> = Vec::new();
        for entry in fs::read_dir(&dir)?.flatten() {
            let path = entry.path();
            let name = entry.file_name().to_string_lossy().into_owned();
            let Ok(metadata) = entry.metadata() else {
                continue;
            };
            if !metadata.is_file() {
                continue;
            }
            if name.ends_with(PARTIAL_SUFFIX) {
                let _ = fs::remove_file(&path);
            } else if let Some(key) = CacheKey::from_file_name(&name) {
                let modified = metadata.modified().unwrap_or(UNIX_EPOCH);
                found.push((modified, key, metadata.len()));
            }
        }
        found.sort_by_key(|(modified, _, _)| *modified);
        let mut state = State::default();
        for (_, key, size) in found {
            state.tick += 1;
            state.entries.insert(
                key,
                Entry {
                    size,
                    used: state.tick,
                },
            );
        }
        Ok(Self {
            inner: Arc::new(Inner {
                dir,
                config,
                free_space,
                ffmpeg: ffmpeg.to_owned(),
                ffmpeg_sha256: identity.sha256,
                state: Mutex::new(state),
                idle: Condvar::new(),
                shutdown: Arc::new(AtomicBool::new(false)),
                #[cfg(test)]
                started: AtomicU64::new(0),
                #[cfg(test)]
                acquisitions: AtomicU64::new(0),
            }),
        })
    }

    pub(crate) fn retry_after(&self) -> Duration {
        self.inner.config.retry_after
    }

    pub(crate) fn key_for(&self, source: &Source) -> CacheKey {
        CacheKey::new(source, &self.inner.ffmpeg_sha256)
    }

    /// Sources du montage actif : jamais évincées. Remplace l'ensemble précédent.
    pub(crate) fn set_protected(&self, sources: &[&Source]) {
        let keys = sources.iter().map(|source| self.key_for(source)).collect();
        self.inner.lock().protected = keys;
    }

    /// Productions lancées depuis l'ouverture (tests : pas de reconstruction en boucle).
    #[cfg(test)]
    pub(crate) fn productions_started(&self) -> u64 {
        self.inner.started.load(Ordering::Relaxed)
    }

    #[cfg(test)]
    pub(crate) fn acquisitions(&self) -> u64 {
        self.inner.acquisitions.load(Ordering::Relaxed)
    }

    #[cfg(test)]
    pub(crate) fn stats(&self) -> CacheStats {
        let state = self.inner.lock();
        CacheStats {
            entries: state.entries.len(),
            running: state.running.len(),
            bytes: state.entries.values().map(|entry| entry.size).sum::<u64>()
                + state.running.values().map(|run| run.reserved).sum::<u64>(),
        }
    }

    /// Attend la fin des productions en cours. Rend `false` au délai.
    #[cfg(test)]
    pub(crate) fn wait_idle(&self, timeout: Duration) -> bool {
        let deadline = Instant::now() + timeout;
        let mut state = self.inner.lock();
        while !state.running.is_empty() {
            let now = Instant::now();
            if now >= deadline {
                return false;
            }
            state = self
                .inner
                .idle
                .wait_timeout(state, deadline - now)
                .expect("état du cache")
                .0;
        }
        true
    }

    /// Lecteur de la copie de `source`, lancée si besoin ; `None` : le décodage
    /// direct sert. Ne bloque pas, sauf si la production de cette source vient d'être annulée :
    /// la sortie de ffmpeg est alors attendue (`CANCEL_EXIT_WAIT` au plus) pour relancer une
    /// production neuve, au lieu de rendre `None` (décodage direct pendant `retry_after`).
    pub(crate) fn acquire(&self, source: &Source, path: &Path) -> Option<CopyReader> {
        let inner = &self.inner;
        #[cfg(test)]
        inner.acquisitions.fetch_add(1, Ordering::Relaxed);
        let channels = v1_channels(source.channels);
        let key = self.key_for(source);
        let target = inner.entry_path(&key);
        let mut state = inner.lock();
        let deadline = Instant::now() + CANCEL_EXIT_WAIT;
        while state
            .running
            .get(&key)
            .is_some_and(|run| run.production.is_cancelled())
        {
            let now = Instant::now();
            if now >= deadline {
                return None;
            }
            state = inner
                .idle
                .wait_timeout(state, deadline - now)
                .expect("état du cache")
                .0;
        }
        if state.entries.contains_key(&key) {
            if copy::verify_complete(&target, source.length, channels) {
                state.tick += 1;
                let tick = state.tick;
                if let Some(entry) = state.entries.get_mut(&key) {
                    entry.used = tick;
                }
                if let Ok(file) = fs::OpenOptions::new().write(true).open(&target) {
                    let _ = file.set_modified(SystemTime::now());
                }
                return CopyReader::complete(&target, source.length, channels).ok();
            }
            // Copie absente ou altérée : retirée, refaite une seule fois.
            state.entries.remove(&key);
            let _ = fs::remove_file(&target);
        }
        if let Some(run) = state.running.get(&key) {
            watch_copy(&run.reaped, &run.production);
            return CopyReader::in_progress(
                &run.partial,
                source.length,
                channels,
                run.production.clone(),
            )
            .ok();
        }
        if state
            .refused
            .get(&key)
            .is_some_and(|since| since.elapsed() < inner.config.retry_after)
        {
            return None;
        }
        if state.running.len() >= inner.config.max_producers {
            return None;
        }
        let Some(reserved) = self.admit(&mut state, &key, source, channels) else {
            state.refused.insert(key, Instant::now());
            return None;
        };
        let partial = inner.partial_path(&key);
        let production = Production::new();
        let reader = CopyReader::in_progress(&partial, source.length, channels, production.clone());
        // Le fichier doit exister avant d'être ouvert par le lecteur.
        let reader = match reader {
            Ok(reader) => Ok(reader),
            Err(_) => fs::File::create(&partial).and_then(|_| {
                CopyReader::in_progress(&partial, source.length, channels, production.clone())
            }),
        };
        let Ok(reader) = reader else {
            let _ = fs::remove_file(&partial);
            state.refused.insert(key, Instant::now());
            return None;
        };
        let reaped = Arc::new(Reaped::default());
        watch_copy(&reaped, &production);
        state.running.insert(
            key.clone(),
            Running {
                reserved,
                frame_bytes: (channels * PCM_BYTES) as u64,
                production: production.clone(),
                partial: partial.clone(),
                reaped: reaped.clone(),
            },
        );
        #[cfg(test)]
        inner.started.fetch_add(1, Ordering::Relaxed);
        let worker = Worker {
            inner: inner.clone(),
            key,
            source: source.clone(),
            path: path.to_owned(),
            partial,
            target,
            production,
            reaped,
        };
        match thread::Builder::new()
            .name("audio-work-copy".into())
            .spawn(move || worker.run())
        {
            Ok(handle) => {
                state.threads.retain(|thread| !thread.is_finished());
                state.threads.push(handle);
            }
            Err(_) => {
                // Le fil n'a pas démarré : l'entrée en cours est retirée.
                let key = CacheKey::new(source, &inner.ffmpeg_sha256);
                state.running.remove(&key);
                let _ = fs::remove_file(inner.partial_path(&key));
                state.refused.insert(key, Instant::now());
                return None;
            }
        }
        Some(reader)
    }

    /// Décide si une production de `source` tient dans le budget et le disque,
    /// en évinçant au besoin les copies les moins récentes non protégées.
    /// Rend la taille réservée.
    fn admit(
        &self,
        state: &mut State,
        key: &CacheKey,
        source: &Source,
        channels: usize,
    ) -> Option<u64> {
        let inner = &self.inner;
        if !copy::fits_wav(source.length, channels) {
            return None;
        }
        let estimate = copy::file_size(source.length, channels);
        if estimate > inner.config.budget {
            return None;
        }
        // Octets que les productions en cours doivent encore écrire, lus AVANT
        // la mesure du volume : un écart d'instant ne peut que sous-estimer l'espace.
        let outstanding: u64 = state
            .running
            .values()
            .map(|run| {
                let written = run.production_bytes();
                run.reserved.saturating_sub(written)
            })
            .sum();
        let free = (inner.free_space)(&inner.dir).ok()?;
        let mut free = free.saturating_sub(outstanding);
        let mut used: u64 = state.entries.values().map(|entry| entry.size).sum::<u64>()
            + state.running.values().map(|run| run.reserved).sum::<u64>();
        let mut victims: Vec<(u64, CacheKey)> = state
            .entries
            .iter()
            .filter(|(candidate, _)| !state.protected.contains(candidate) && *candidate != key)
            .map(|(candidate, entry)| (entry.used, candidate.clone()))
            .collect();
        victims.sort_by_key(|(used, _)| *used);
        let mut victims = victims.into_iter();
        let fits = |used: u64, free: u64| {
            used + estimate <= inner.config.budget
                && free >= estimate.saturating_add(inner.config.free_margin)
        };
        // Les victimes sont choisies d'abord : rien n'est supprimé si la production
        // ne tient pas même après tout évincer.
        let mut chosen = Vec::new();
        while !fits(used, free) {
            let (_, victim) = victims.next()?;
            let size = state.entries[&victim].size;
            used = used.saturating_sub(size);
            free += size;
            chosen.push(victim);
        }
        for victim in chosen {
            state.entries.remove(&victim);
            let _ = fs::remove_file(inner.entry_path(&victim));
        }
        Some(estimate)
    }
}

impl Running {
    /// Octets déjà écrits sur disque par la production.
    fn production_bytes(&self) -> u64 {
        self.production.frames_done() * self.frame_bytes
    }
}

impl Drop for WorkCache {
    fn drop(&mut self) {
        self.inner.shutdown.store(true, Ordering::Relaxed);
        let threads = std::mem::take(&mut self.inner.lock().threads);
        for thread in threads {
            let _ = thread.join();
        }
    }
}

struct Worker {
    inner: Arc<Inner>,
    key: CacheKey,
    source: Source,
    path: PathBuf,
    partial: PathBuf,
    target: PathBuf,
    production: Arc<Production>,
    reaped: Arc<Reaped>,
}

impl Worker {
    fn run(self) {
        let result = copy::produce(
            &self.inner.ffmpeg,
            &self.path,
            &self.source,
            &self.partial,
            &self.target,
            &self.production,
            &self.inner.shutdown,
        );
        let mut state = self.inner.lock();
        state.running.remove(&self.key);
        let published = match result {
            Ok(()) => fs::metadata(&self.target)
                .map(|metadata| metadata.len())
                .ok(),
            Err(error) => {
                let _ = fs::remove_file(&self.partial);
                if !matches!(error, ProviderError::Cancelled) {
                    state.refused.insert(self.key.clone(), Instant::now());
                }
                None
            }
        };
        if let Some(size) = published {
            state.tick += 1;
            let used = state.tick;
            state.entries.insert(self.key.clone(), Entry { size, used });
        } else {
            let _ = fs::remove_file(&self.partial);
        }
        self.production.finish(published.is_some());
        drop(state);
        self.reaped.mark();
        self.inner.idle.notify_all();
    }
}
