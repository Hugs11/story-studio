//! Tâches partagées et cache mémoire.
//!
//! Une analyse en cours est une tâche partagée par tous ses demandeurs, calculée
//! par un fil propre. Un demandeur qui annule s'en détache ; la tâche n'est
//! annulée (enfant tué, rien gardé) que si plus personne ne l'attend, et un
//! demandeur arrivé après l'annulation la relance. Rien de partiel n'est jamais
//! visible : seules les valeurs complètes entrent dans le cache, évincé au-delà
//! de sa borne par ancienneté d'usage (la lecture d'une entrée la rafraîchit).
//!
//! Les échéances sont celles des demandeurs, jamais celles de la tâche : chacun
//! s'en détache en atteignant la sienne (`TimedOut`), comme pour une annulation,
//! et le dernier à partir tue l'enfant. La tâche elle-même n'a pas d'échéance :
//! tant qu'elle vit, au moins un demandeur en tient une.

use std::collections::HashMap;
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Condvar, Mutex, MutexGuard, PoisonError};
use std::time::{Duration, Instant};

use super::context::AnalysisKey;
use super::loudness_pass::LoudnessKey;
use super::types::{AnalysisError, LoudnessOutcome, MeasureSet, Sharing, SoundAnalysis};

/// Pas de lecture du drapeau d'annulation d'un demandeur qui attend.
const WAIT_STEP: Duration = Duration::from_millis(5);

/// Un fil de travail tué rend la main en quelques millisecondes ; cette borne
/// n'existe que pour qu'un fil perdu ne bloque jamais un demandeur.
const REAP_BOUND: Duration = Duration::from_secs(10);

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub(super) enum TaskKey {
    Analysis(AnalysisKey),
    Loudness(LoudnessKey),
}

#[derive(Debug, Clone)]
pub(super) enum TaskValue {
    Analysis(Arc<SoundAnalysis>),
    Loudness(LoudnessOutcome),
}

impl TaskValue {
    /// Les mesures que cette valeur couvre.
    pub(super) fn provides(&self) -> MeasureSet {
        match self {
            Self::Analysis(analysis) => analysis.measures,
            Self::Loudness(_) => MeasureSet::BASE,
        }
    }

    fn weight(&self) -> usize {
        match self {
            Self::Analysis(analysis) => analysis.weight(),
            Self::Loudness(outcome) => {
                std::mem::size_of::<LoudnessOutcome>()
                    + match outcome {
                        LoudnessOutcome::ToolFailed { tail } => tail.len(),
                        _ => 0,
                    }
            }
        }
    }
}

pub(super) struct WorkOutput {
    pub(super) value: TaskValue,
    /// Seuls les résultats complets s'écrivent : échec, délai et annulation
    /// n'écrivent aucune entrée.
    pub(super) cacheable: bool,
}

pub(super) type WorkResult = Result<WorkOutput, AnalysisError>;

type TaskResult = Result<TaskValue, AnalysisError>;

struct Task {
    /// Les mesures que cette tâche calcule.
    provides: MeasureSet,
    cancel: AtomicBool,
    /// Fixé à la naissance par son créateur : seule une tâche née `Shared` entre
    /// au cache. Un demandeur qui la rejoint ne change jamais ce choix.
    shared: bool,
    /// Modifié sous le verrou du moteur seulement.
    waiters: AtomicUsize,
    slot: Mutex<Option<TaskResult>>,
    done: Condvar,
}

impl Task {
    fn new(provides: MeasureSet, shared: bool) -> Self {
        Self {
            provides,
            cancel: AtomicBool::new(false),
            shared,
            waiters: AtomicUsize::new(1),
            slot: Mutex::new(None),
            done: Condvar::new(),
        }
    }
}

struct Entry {
    value: TaskValue,
    bytes: usize,
    sequence: u64,
}

#[derive(Default)]
struct State {
    cache: HashMap<TaskKey, Entry>,
    inflight: HashMap<TaskKey, Arc<Task>>,
    bytes: usize,
    next_sequence: u64,
}

impl State {
    /// Écrit (ou remplace) une entrée, en évinçant les moins récemment utilisées
    /// au-delà de la borne. Une valeur plus grosse que la borne n'est pas gardée.
    fn store(&mut self, key: TaskKey, value: TaskValue, limit: usize) {
        if let Some(old) = self.cache.remove(&key) {
            self.bytes -= old.bytes;
        }
        let bytes = value.weight();
        if bytes > limit {
            return;
        }
        while self.bytes + bytes > limit {
            let oldest = self
                .cache
                .iter()
                .min_by_key(|(_, entry)| entry.sequence)
                .map(|(key, _)| key.clone());
            let Some(oldest) = oldest else { break };
            if let Some(evicted) = self.cache.remove(&oldest) {
                self.bytes -= evicted.bytes;
            }
        }
        self.next_sequence += 1;
        self.bytes += bytes;
        self.cache.insert(
            key,
            Entry {
                value,
                bytes,
                sequence: self.next_sequence,
            },
        );
    }

    /// Lit une entrée qui couvre `required` et la marque comme utilisée.
    fn read(&mut self, key: &TaskKey, required: MeasureSet) -> Option<TaskValue> {
        self.next_sequence += 1;
        let sequence = self.next_sequence;
        let entry = self.cache.get_mut(key)?;
        if !entry.value.provides().covers(required) {
            return None;
        }
        entry.sequence = sequence;
        Some(entry.value.clone())
    }
}

enum Waited {
    Result(TaskResult),
    /// Le demandeur s'est détaché (annulation).
    Detached,
    /// Le demandeur s'est détaché en atteignant sa propre échéance.
    TimedOut,
}

/// Détache un demandeur compté à la sortie de `wait`, quelle qu'elle soit.
struct Membership<'a> {
    engine: &'a Engine,
    key: &'a TaskKey,
    task: &'a Arc<Task>,
    armed: bool,
}

impl Drop for Membership<'_> {
    fn drop(&mut self) {
        if self.armed {
            self.engine.detach(self.key, self.task);
        }
    }
}

pub(crate) struct Engine {
    limit: usize,
    state: Mutex<State>,
}

fn locked<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

impl Engine {
    pub(super) fn new(limit_bytes: usize) -> Arc<Self> {
        Arc::new(Self {
            limit: limit_bytes,
            state: Mutex::new(State::default()),
        })
    }

    #[cfg(test)]
    pub(super) fn entries(&self) -> usize {
        locked(&self.state).cache.len()
    }

    #[cfg(test)]
    pub(super) fn bytes(&self) -> usize {
        locked(&self.state).bytes
    }

    /// Rend la valeur de `key` couvrant `required` : celle du cache, celle d'une
    /// tâche en cours à laquelle on se joint, ou celle d'une tâche neuve que
    /// `work` calcule (avec l'union des mesures déjà gardées et demandées).
    /// `deadline` est celle de ce demandeur seul : atteinte, il se détache
    /// (`TimedOut`) et la tâche continue pour ceux qui l'attendent encore.
    pub(super) fn acquire(
        self: &Arc<Self>,
        key: TaskKey,
        required: MeasureSet,
        sharing: Sharing,
        deadline: Instant,
        should_cancel: &(dyn Fn() -> bool + Sync),
        work: impl FnOnce(MeasureSet, &AtomicBool) -> WorkResult + Send + 'static,
    ) -> Result<TaskValue, AnalysisError> {
        let mut work = Some(work);
        let mut retried = false;
        loop {
            // Un demandeur déjà annulé ne relance rien (hors verrou : la
            // fermeture est celle de l'appelant).
            if retried && should_cancel() {
                return Err(AnalysisError::Cancelled);
            }
            retried = true;
            let (task, counted, useful, created) = {
                let mut state = locked(&self.state);
                if let Some(value) = state.read(&key, required) {
                    return Ok(value);
                }
                // Échéance déjà atteinte : ni lancement ni jonction.
                if Instant::now() >= deadline {
                    return Err(AnalysisError::TimedOut);
                }
                if let Some(task) = state.inflight.get(&key).cloned() {
                    let useful = task.provides.covers(required);
                    // Un demandeur n'est compté (et ne garde la tâche en vie)
                    // que si elle lui sert, et qu'il a le droit d'en lire le
                    // résultat : une tâche née `LocalOnly` ne sert jamais un
                    // demandeur `Shared` (elle n'écrit pas au cache partagé et
                    // a pu lire un autre état du fichier). Les autres attendent
                    // sa fin sans la retenir, puis repartent.
                    let counted = useful && (sharing == Sharing::LocalOnly || task.shared);
                    if counted {
                        task.waiters.fetch_add(1, Ordering::SeqCst);
                    }
                    (task, counted, counted, false)
                } else {
                    let known = state
                        .cache
                        .get(&key)
                        .map_or(MeasureSet::BASE, |entry| entry.value.provides());
                    let task =
                        Arc::new(Task::new(required.union(known), sharing == Sharing::Shared));
                    let work = work.take().expect("la tâche n'est créée qu'une fois");
                    state.inflight.insert(key.clone(), task.clone());
                    if self.spawn(key.clone(), task.clone(), work).is_err() {
                        state.inflight.remove(&key);
                        return Err(AnalysisError::NotLaunched);
                    }
                    (task, true, true, true)
                }
            };
            match self.wait(&key, &task, counted, deadline, should_cancel) {
                Waited::Detached => return Err(AnalysisError::Cancelled),
                Waited::TimedOut => return Err(AnalysisError::TimedOut),
                // La source du créateur a disparu : ce n'est pas un fait sur le contenu.
                // Un demandeur qui a rejoint relance avec sa propre source.
                Waited::Result(Err(AnalysisError::SourceGone)) if !created && work.is_some() => {}
                Waited::Result(result) if useful => return result,
                // Jointe à une tâche qui ne sert pas ce demandeur : on repart
                // avec ce qu'elle a laissé au cache, ou on relance.
                Waited::Result(_) => {}
            }
        }
    }

    fn spawn(
        self: &Arc<Self>,
        key: TaskKey,
        task: Arc<Task>,
        work: impl FnOnce(MeasureSet, &AtomicBool) -> WorkResult + Send + 'static,
    ) -> std::io::Result<()> {
        let engine = self.clone();
        std::thread::Builder::new()
            .name("sound-analysis".to_string())
            .spawn(move || {
                let done = catch_unwind(AssertUnwindSafe(|| work(task.provides, &task.cancel)));
                let (result, cacheable) = match done {
                    Ok(Ok(output)) => (Ok(output.value), output.cacheable),
                    Ok(Err(error)) => (Err(error), false),
                    Err(_) => (Err(AnalysisError::Internal), false),
                };
                engine.finish(&key, &task, result, cacheable);
            })
            .map(drop)
    }

    /// Fin d'une tâche : sort de la table, entre au cache si un demandeur
    /// partagé l'attend et si elle n'a pas été annulée, puis réveille tout le monde.
    fn finish(&self, key: &TaskKey, task: &Arc<Task>, result: TaskResult, cacheable: bool) {
        {
            let mut state = locked(&self.state);
            let current = state
                .inflight
                .get(key)
                .is_some_and(|inflight| Arc::ptr_eq(inflight, task));
            if current {
                state.inflight.remove(key);
                if cacheable && task.shared {
                    if let Ok(value) = &result {
                        state.store(key.clone(), value.clone(), self.limit);
                    }
                }
            }
        }
        *locked(&task.slot) = Some(result);
        task.done.notify_all();
    }

    /// Attend la fin de `task`. Un demandeur compté s'en détache en toute
    /// sortie sans résultat (annulation, échéance, ou panique de
    /// `should_cancel`), sinon il resterait compté pour toujours et plus rien
    /// ne tuerait la tâche. `should_cancel` s'exécute hors de tout verrou.
    fn wait(
        &self,
        key: &TaskKey,
        task: &Arc<Task>,
        counted: bool,
        deadline: Instant,
        should_cancel: &(dyn Fn() -> bool + Sync),
    ) -> Waited {
        let mut membership = Membership {
            engine: self,
            key,
            task,
            armed: counted,
        };
        loop {
            let slot = locked(&task.slot);
            if let Some(result) = slot.as_ref() {
                let result = result.clone();
                drop(slot);
                membership.armed = false;
                return Waited::Result(result);
            }
            drop(slot);
            if should_cancel() {
                return Waited::Detached;
            }
            if Instant::now() >= deadline {
                return Waited::TimedOut;
            }
            let slot = locked(&task.slot);
            if slot.is_none() {
                drop(
                    task.done
                        .wait_timeout(slot, WAIT_STEP)
                        .unwrap_or_else(PoisonError::into_inner),
                );
            }
        }
    }

    /// Le demandeur se détache. Le dernier à partir annule la tâche, la retire
    /// de la table (un arrivant la relance) et attend que son fil ait tué et
    /// récupéré l'enfant avant de rendre la main.
    fn detach(&self, key: &TaskKey, task: &Arc<Task>) {
        let last = {
            let mut state = locked(&self.state);
            let remaining = task.waiters.fetch_sub(1, Ordering::SeqCst) - 1;
            if remaining == 0 {
                task.cancel.store(true, Ordering::SeqCst);
                if state
                    .inflight
                    .get(key)
                    .is_some_and(|inflight| Arc::ptr_eq(inflight, task))
                {
                    state.inflight.remove(key);
                }
            }
            remaining == 0
        };
        if !last {
            return;
        }
        let started = Instant::now();
        let mut slot = locked(&task.slot);
        while slot.is_none() && started.elapsed() < REAP_BOUND {
            slot = task
                .done
                .wait_timeout(slot, WAIT_STEP)
                .unwrap_or_else(PoisonError::into_inner)
                .0;
        }
    }
}
