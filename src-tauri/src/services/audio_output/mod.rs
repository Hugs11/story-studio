//! Sortie audio native : le moteur joue lui-même le son (`cpal`), la WebView ne fait
//! plus que l'interface.
//!
//! Architecture (un seul propriétaire de la sortie) :
//! - `producer` : fil dédié qui lit la session (`PcmSession`, en pratique
//!   `Mixer::window` sur les fournisseurs de l'atelier) et remplit la file ;
//! - `ring` : file bornée préallouée, chaque échantillon étiqueté de sa génération ;
//! - `callback` : rappel audio sans E/S, sans allocation, sans verrou ; silence compté ;
//!   extinction de 4 ms à chaque invalidation, fondu d'entrée de 2 ms d'un Play ou d'un saut
//!   au milieu du son ; ancre de position publiée ;
//! - `resample` : convertisseur continu si le périphérique n'accepte pas 44,1 kHz ;
//! - `backend` : frontière avec le pilote (`cpal_backend`, ou `witness` pour les tests) ;
//! - `suspend` : surveillance de la route, notifications Windows ; `sleep_clock` : détecteur de
//!   veille commun aux trois systèmes (deux horloges, dont une s'arrête pendant la veille).
//!
//! Génération : tout geste qui coupe le son (arrêt, pause, déplacement, perte de la
//! route, veille) l'incrémente ; aucune trame d'une génération périmée n'atteint le
//! pilote, même si le producteur n'a pas encore réagi.
//!
//! Veille et reprise : invalider, relâcher le flux et rester en pause (`Interrupted`)
//! jusqu'au premier Play explicite. Le moteur surveille la route par défaut et
//! les pertes de flux. Windows invalide aussi le flux à la notification de veille,
//! avant le réveil du pilote ; sur les trois systèmes, le fil de garde conclut à une veille quand
//! l'écart entre une horloge arrêtée par la veille et une horloge continue grandit.
//!
//! La sortie par défaut est résolue à chaque Play ; si elle a changé depuis
//! l'ouverture, le flux est rouvert.
//!
//! Ouverture du périphérique : jamais sous le verrou de contrôle (elle peut durer des centaines
//! de millisecondes). Un Play qui doit ouvrir pose une attente (`PendingPlay`, jeton unique,
//! statut `Loading`), relâche le verrou, ouvre sous `open_gate` (une seule ouverture à la fois),
//! puis reprend le verrou et ne démarre que si son attente est encore la sienne : tout geste qui
//! coupe le son (`cut`) l'annule. `warm` ouvre de même sans jouer ; un flux resté sans lecture
//! `IDLE_RELEASE` est relâché par le fil de garde.
//!
//! Sens et vitesse : une génération porte un sens (avant, arrière) et une vitesse (×1, ×2, ×4, ×8)
//! décidés au producteur (`producer`), jamais au rappel. L'ancre et la position s'en déduisent :
//! `départ ± vitesse × trames livrées`. Une plage (`play_range`) s'arrête au producteur et le moteur
//! passe en pause au constat de sa fin. Une mise à jour de la recette prépare la nouvelle session
//! hors verrou pendant que l'ancienne continue, puis la substitue sous le verrou (nouvelle
//! génération au point courant si le son joue).

mod backend;
mod callback;
mod cpal_backend;
pub(crate) mod entry_session;
mod journal;
pub(crate) mod kill;
pub(crate) mod listen_session;
#[cfg(any(test, feature = "audio-probe"))]
pub(crate) mod probe_clock;
mod producer;
pub(crate) mod recipe_session;
mod resample;
mod ring;
mod session;
pub(crate) mod signal;
mod sleep_clock;
mod suspend;
pub(crate) mod transport;
pub(crate) mod witness;

#[cfg(any(test, feature = "audio-probe"))]
pub(crate) mod acoustic_probe;
#[cfg(test)]
pub(crate) mod ara_bench;
#[cfg(test)]
pub(crate) mod bench;
#[cfg(test)]
mod native_capture;
#[cfg(test)]
mod shuttle_tests;
#[cfg(test)]
mod signal_tests;
#[cfg(test)]
mod tests;
#[cfg(test)]
mod transport_tests;

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, Weak};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};

use kill::{Cut, KillSwitch};

pub(crate) use backend::{OutputBackend, OutputFailure, StreamEvent};
pub(crate) use cpal_backend::CpalBackend;
pub(crate) use journal::AudioOutputEvent;
pub(crate) use recipe_session::RecipeSession;
use session::Tracked;
pub(crate) use session::{OutputError, PcmSession, SessionHandle};

use backend::{CallbackFactory, EventSink, StreamFormat};
use callback::{CallbackCore, Shared};
use producer::{Motion, Producer, RenderJob, SessionInfo, SOURCE_RATE};
use ring::FrameRing;

/// Avance de la file : quatre secondes de son (le fournisseur direct a besoin de
/// quelques centaines de millisecondes pour démarrer après un saut).
const RING_SECONDS: usize = 4;
/// Attente maximale de l'accusé du rappel quand on lit la position d'arrêt.
const CLOSE_WAIT: Duration = Duration::from_millis(40);
/// Nombre de jetons remplacés gardés pour refuser leur réutilisation.
const RETIRED_TOKENS: usize = 64;
/// `unload` n'acquitte qu'après la récolte des décodeurs de la prise (le fichier est alors
/// libéré), au plus après ce délai : un décodeur qui ne meurt pas ne gèle pas le geste.
const UNLOAD_REAP_TIMEOUT: Duration = Duration::from_secs(2);
/// Un flux ouvert sans lecture ni Play depuis ce délai est relâché (sous Linux, un flux ouvert
/// garde un nœud PipeWire actif) ; le Play suivant rouvre.
const IDLE_RELEASE: Duration = Duration::from_secs(30);
/// Ouvertures successives qu'un seul Play tente si le flux est perdu entre l'ouverture et le
/// démarrage (route changée, veille) avant de rendre l'erreur.
const OPEN_ATTEMPTS: usize = 3;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum Status {
    /// Rien ne joue ; position en tête.
    Stopped,
    Loading,
    Playing,
    Paused,
    /// Arrêté par la perte de la route, la veille ou une panne de décodage (alors avec une
    /// erreur) : en pause, position gardée, jusqu'au Play suivant.
    Interrupted,
    /// Fin du son atteinte.
    Ended,
}

/// Sens de lecture d'une navette.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum Direction {
    Forward,
    Reverse,
}

/// Où revient la position quand une plage est jouée : son début ou sa fin.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum ReturnTo {
    Start,
    End,
}

/// Navette en cours : sens et vitesse (1, 2, 4 ou 8).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub(crate) struct Shuttle {
    pub direction: Direction,
    pub rate: u32,
}

impl Shuttle {
    fn motion(self) -> Motion {
        Motion {
            reverse: self.direction == Direction::Reverse,
            rate: self.rate,
        }
    }
}

/// Vitesses de navette acceptées.
fn valid_rate(rate: u32) -> bool {
    matches!(rate, 1 | 2 | 4 | 8)
}

/// Plage jouée en avant ×1 : `[from, to)`, puis pause à `from` ou à `to`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct RangeRun {
    from: u64,
    to: u64,
    return_to: ReturnTo,
}

/// Ce que joue une génération : lecture ordinaire (`Run::default()`), navette ou plage.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
struct Run {
    shuttle: Option<Shuttle>,
    range: Option<RangeRun>,
}

impl Run {
    fn is_plain(&self) -> bool {
        self.shuttle.is_none() && self.range.is_none()
    }

    fn motion(&self) -> Motion {
        self.shuttle.map_or(Motion::NORMAL, Shuttle::motion)
    }

    fn reverse(&self) -> bool {
        self.motion().reverse
    }
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AnchorState {
    pub generation: u32,
    /// Position de la ligne de temps (trames à 44,1 kHz) à l'instant de présentation.
    pub position_frames: u64,
    /// Instant de présentation, en ns de l'horloge `now_ns` de l'état. Il peut être dans le
    /// futur (délai du pilote) : la position s'extrapole depuis l'ancre **dans les deux sens**
    /// (la lecture est continue, les trames sont contiguës), bornée par les deux champs ci-dessous.
    pub presentation_ns: u64,
    /// Début de la génération sur la ligne de temps : en avant la position ne descend jamais
    /// dessous, en arrière elle ne monte jamais dessus.
    pub generation_start_frames: u64,
    /// Dernière position livrée au pilote : borne haute en avant, borne basse en arrière.
    pub available_until_frames: u64,
    /// Sens de la génération (la position descend en arrière) et vitesse : une trame du pilote
    /// vaut `rate` trames de la ligne de temps.
    pub direction: Direction,
    pub rate: u32,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct OutputState {
    pub status: Status,
    pub position_frames: u64,
    pub duration_frames: u64,
    /// Faux tant que la durée n'est qu'une annonce d'en-tête (écoute) ; vrai quand le
    /// décodeur a atteint la fin, et toujours vrai pour un son de longueur connue.
    pub duration_exact: bool,
    /// Position measured at Stop. The resume target is zero.
    pub stopped_at_frames: Option<u64>,
    /// Fréquence de la ligne de temps (les positions sont à cette fréquence).
    pub timeline_rate: u32,
    pub device_rate: Option<u32>,
    pub device_channels: Option<usize>,
    pub route: Option<String>,
    pub generation: u32,
    pub underrun_frames: u64,
    pub underrun_events: u64,
    pub driver_xruns: u64,
    /// Trames de notification livrées, silences internes des motifs compris.
    pub signal_frames: u64,
    pub queued_frames: usize,
    pub anchor: Option<AnchorState>,
    /// Navette en cours (statut `playing` ou `loading` d'une navette), sinon `null`.
    pub shuttle: Option<Shuttle>,
    /// Horloge du moteur au moment de la lecture de l'état.
    pub now_ns: u64,
    pub error: Option<String>,
}

struct StreamCtx {
    ring: Arc<FrameRing>,
    format: StreamFormat,
    route: String,
    lost: Arc<AtomicBool>,
    suspend_epoch: u32,
    _guard: Box<dyn Send>,
}

struct Lease {
    id: String,
    /// Libellé de la webview qui a pris la main (vide hors interface : banc, tests).
    owner: String,
    /// Époque de page du propriétaire lue à la prise : une libération de rechargement ne
    /// vise que les prises nées avant elle (`epoch < E`).
    epoch: u64,
    cancelled: Arc<AtomicBool>,
    kill: KillSwitch,
}

impl Lease {
    fn new(id: &str, owner: &str, epoch: u64) -> Self {
        Self {
            id: id.to_owned(),
            owner: owner.to_owned(),
            epoch,
            cancelled: Arc::new(AtomicBool::new(false)),
            kill: KillSwitch::default(),
        }
    }
}

/// Résultat d'un chargement soumis à une prise.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum LoadOutcome {
    Installed {
        /// Révision de l'événement d'installation, durée lue dans le même instant.
        revision: u64,
        duration_frames: u64,
        duration_exact: bool,
    },
    /// Une prise plus récente (ou une fermeture) a annulé ce chargement : rien n'est installé.
    Superseded,
}

/// Play en attente de l'ouverture du périphérique. Le jeton est unique pour tout le moteur :
/// une attente périmée (autre prise, autre geste) ne peut jamais en reconnaître une autre.
struct PendingPlay {
    ticket: u64,
    /// Point de départ décidé au Play (la reprise ne le recalcule pas : le statut a changé).
    start: u64,
    /// Statut à rendre si l'attente est annulée ou échoue.
    resume: Status,
    /// Ce que le départ jouera (navette, plage) : le dernier geste pendant l'ouverture l'emporte.
    run: Run,
}

enum PlayStep {
    Done,
    /// Plage nulle ou hors du son : rien n'est appliqué.
    Declined,
    /// Le flux n'est pas prêt : ouvrir hors verrou, puis rappeler avec ce jeton.
    Open(u64),
}

struct Control {
    lease: Lease,
    /// Derniers jetons remplacés (file bornée) : un jeton déjà utilisé ne se reprend pas.
    /// Le registre d'arrêt suit le jeton : un `unload` après l'éviction attend aussi la récolte.
    retired: std::collections::VecDeque<(String, KillSwitch)>,
    handle: SessionHandle,
    session: Option<SessionInfo>,
    status: Status,
    /// Position de repos (trames à 44,1 kHz) quand rien ne joue.
    position: u64,
    stream: Option<StreamCtx>,
    /// Début de la génération courante sur la ligne de temps.
    generation_start: u64,
    playback_generation: u32,
    stopped_at: Option<u64>,
    cancel: Arc<AtomicBool>,
    /// Navette de la génération courante (`None` : lecture ordinaire ou plage).
    shuttle: Option<Shuttle>,
    /// Plage de la génération courante.
    range: Option<RangeRun>,
    /// Mise à jour de recette en préparation : son jeton et son annulation.
    update: Option<(u64, Arc<AtomicBool>)>,
    /// Panne du fournisseur constatée en lecture : conservée jusqu'à la reprise.
    failure: Option<String>,
    pending_play: Option<PendingPlay>,
    /// Dernière activité du flux (ouverture, Play, lecture constatée) pour la relâche d'inactivité.
    last_active: Instant,
}

pub(crate) struct AudioOutput {
    backend: Arc<dyn OutputBackend>,
    shared: Arc<Shared>,
    producer: Producer,
    control: Mutex<Control>,
    /// Une seule ouverture de périphérique à la fois ; jamais pris sous `control`.
    open_gate: Mutex<()>,
    play_tickets: std::sync::atomic::AtomicU64,
    update_tickets: std::sync::atomic::AtomicU64,
    /// Époque de page par propriétaire. Verrou court, jamais tenu pendant une attente de
    /// `control` : le crochet de rechargement l'incrémente sans jamais bloquer.
    pages: Mutex<std::collections::HashMap<String, u64>>,
    journal: Mutex<journal::Journal>,
    sleeping: AtomicBool,
    wake: std::sync::OnceLock<Arc<dyn Fn() + Send + Sync>>,
    #[cfg(windows)]
    power_ready: AtomicBool,
    #[cfg(windows)]
    last_wake_qpc: std::sync::atomic::AtomicU64,
    #[cfg(windows)]
    last_suspend_qpc: std::sync::atomic::AtomicU64,
    myself: Weak<AudioOutput>,
}

impl AudioOutput {
    #[cfg(test)]
    pub(crate) fn new(backend: Arc<dyn OutputBackend>) -> Arc<Self> {
        Self::with_guard(backend, true)
    }

    pub(crate) fn with_guard(backend: Arc<dyn OutputBackend>, guard: bool) -> Arc<Self> {
        let shared = Shared::new();
        let output = Arc::new_cyclic(|weak| Self {
            backend,
            producer: Producer::spawn(shared.clone()),
            shared,
            pages: Mutex::new(std::collections::HashMap::new()),
            control: Mutex::new(Control {
                lease: Lease::new("", "", 0),
                retired: std::collections::VecDeque::new(),
                handle: SessionHandle::default(),
                session: None,
                status: Status::Stopped,
                position: 0,
                stream: None,
                generation_start: 0,
                playback_generation: 0,
                stopped_at: None,
                cancel: Arc::new(AtomicBool::new(false)),
                shuttle: None,
                range: None,
                update: None,
                failure: None,
                pending_play: None,
                last_active: Instant::now(),
            }),
            open_gate: Mutex::new(()),
            play_tickets: std::sync::atomic::AtomicU64::new(0),
            update_tickets: std::sync::atomic::AtomicU64::new(0),
            journal: Mutex::new(journal::Journal::new()),
            sleeping: AtomicBool::new(false),
            wake: std::sync::OnceLock::new(),
            #[cfg(windows)]
            power_ready: AtomicBool::new(!guard),
            #[cfg(windows)]
            last_wake_qpc: std::sync::atomic::AtomicU64::new(0),
            #[cfg(windows)]
            last_suspend_qpc: std::sync::atomic::AtomicU64::new(0),
            myself: weak.clone(),
        });
        if guard {
            suspend::spawn_guard(output.myself.clone());
        }
        output
    }

    fn lock(&self) -> MutexGuard<'_, Control> {
        self.control
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    // -- chargement ---------------------------------------------------------

    #[cfg(test)]
    /// Charge un son et prépare ses sources (le premier accès à une source peut
    /// bloquer : il se paie ici, pas au Play). Remplace le son courant.
    pub(crate) fn load(&self, session: Box<dyn PcmSession>) -> Result<(), OutputError> {
        match self.load_inner(None, session)? {
            LoadOutcome::Installed { .. } => Ok(()),
            LoadOutcome::Superseded => Err(OutputError::Session("cancelled".into())),
        }
    }

    /// Prend la main avec le jeton `id` (identifiant opaque né côté interface) pour la webview
    /// `owner` : les `claim` s'appliquent dans l'ordre où le moteur les exécute. Le son courant
    /// est coupé, l'ouverture en cours de la prise précédente est annulée et ses décodeurs tués ;
    /// tout geste d'un autre jeton est désormais sans effet. Un jeton déjà utilisé (courant,
    /// clos ou remplacé récemment) ne se reprend pas : `applied = false`, rien n'est coupé.
    /// Rend `(applied, révision)`. L'événement de prise nomme la prise remplacée (`evicted`).
    pub(crate) fn claim(&self, id: &str, owner: &str) -> (bool, u64) {
        let mut control = self.lock();
        self.record(&mut control, false);
        if id.is_empty()
            || control.lease.id == id
            || control.retired.iter().any(|(retired, _)| retired == id)
        {
            return (false, self.revision());
        }
        let epoch = self.page_epoch(owner);
        let evicted = self.evict_locked(&mut control);
        let previous = std::mem::replace(&mut control.lease, Lease::new(id, owner, epoch));
        if !previous.id.is_empty() {
            if control.retired.len() >= RETIRED_TOKENS {
                control.retired.pop_front();
            }
            control.retired.push_back((previous.id, previous.kill));
        }
        (true, self.record_with(&mut control, true, evicted).0)
    }

    fn page_epoch(&self, owner: &str) -> u64 {
        self.pages
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .get(owner)
            .copied()
            .unwrap_or(0)
    }

    /// La page de la webview `owner` se (re)charge : sa prise, si elle est ouverte et née
    /// avant ce rechargement, est coupée et libérée. Ne bloque jamais (le crochet de page
    /// tourne sur le fil principal) : l'époque du propriétaire est incrémentée sous un
    /// verrou court, puis la libération se fait tout de suite si le verrou de contrôle est
    /// libre, sinon sur un fil différé. Une prise de la page rechargée porte une époque
    /// `>= E` et n'est jamais libérée. Rend la révision de l'événement capturé ; `None` si
    /// rien n'a été fait ou si la libération est différée (le réveil de l'observateur
    /// publie alors l'événement).
    pub(crate) fn release_owner(&self, owner: &str) -> Option<u64> {
        if owner.is_empty() {
            return None;
        }
        let epoch = {
            let mut pages = self
                .pages
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            let slot = pages.entry(owner.to_owned()).or_insert(0);
            *slot += 1;
            *slot
        };
        match self.control.try_lock() {
            Ok(mut control) => self.release_locked(&mut control, owner, epoch),
            Err(std::sync::TryLockError::Poisoned(poisoned)) => {
                self.release_locked(&mut poisoned.into_inner(), owner, epoch)
            }
            Err(std::sync::TryLockError::WouldBlock) => {
                if let Some(output) = self.myself.upgrade() {
                    let owner = owner.to_owned();
                    let spawned = std::thread::Builder::new()
                        .name("audio-output-release".into())
                        .spawn(move || {
                            let released = {
                                let mut control = output.lock();
                                output.release_locked(&mut control, &owner, epoch)
                            };
                            if released.is_some() {
                                output.notify();
                            }
                        });
                    if let Err(error) = spawned {
                        log::warn!(
                            target: "audio_output",
                            "deferred page release not started: {error}"
                        );
                    }
                }
                None
            }
        }
    }

    fn release_locked(&self, control: &mut Control, owner: &str, epoch: u64) -> Option<u64> {
        if control.lease.owner != owner
            || control.lease.epoch >= epoch
            || control.lease.id.is_empty()
            || control.lease.cancelled.load(Ordering::Acquire)
        {
            return None;
        }
        self.record(control, false);
        let evicted = self.evict_locked(control);
        Some(self.record_with(control, true, evicted).0)
    }

    /// Révoque la prise courante (avant de tuer ses décodeurs), coupe le son, retire le son
    /// et nomme la prise retirée avec la position atteinte. `None` si elle était déjà close.
    fn evict_locked(&self, control: &mut Control) -> Option<journal::Evicted> {
        let open = !control.lease.id.is_empty() && !control.lease.cancelled.load(Ordering::Acquire);
        let was_playing = control.status == Status::Playing;
        // Révoquer avant de tuer : toute opération qui se réveille voit la prise close.
        control.lease.cancelled.store(true, Ordering::Release);
        self.cancel_update(control);
        self.cancel_pending(control);
        let position = if was_playing {
            self.cut_position(control)
        } else {
            self.cut(control);
            control.position
        };
        self.release_session(control);
        open.then(|| journal::Evicted {
            load_id: control.lease.id.clone(),
            position_frames: position,
        })
    }

    /// La prise `id` est la courante et n'est pas close.
    fn is_current(control: &Control, id: &str) -> bool {
        !id.is_empty() && control.lease.id == id && !control.lease.cancelled.load(Ordering::Acquire)
    }

    /// Le moteur appelle `f` (sans verrou propre à l'appelant, jamais depuis le rappel
    /// audio) quand son état change sans geste : veille, perte de la route.
    pub(crate) fn on_change(&self, f: Arc<dyn Fn() + Send + Sync>) {
        let _ = self.wake.set(f);
    }

    fn notify(&self) {
        if let Some(wake) = self.wake.get() {
            wake();
        }
    }

    /// Prise courante, avec de quoi annuler et tuer ce qu'elle lance hors du moteur
    /// (lecture de l'en-tête). `None` si la prise est périmée ou close.
    pub(crate) fn lease_tools(
        &self,
        id: &str,
    ) -> Option<(Arc<AtomicBool>, KillSwitch, kill::Opening)> {
        let control = self.lock();
        Self::is_current(&control, id).then(|| {
            let opening = control.lease.kill.track_opening();
            (
                control.lease.cancelled.clone(),
                control.lease.kill.clone(),
                opening,
            )
        })
    }

    /// `load` pour la prise `id` : n'installe rien si la prise a changé ou a été close avant
    /// ou pendant la préparation (le dernier geste gagne, quel que soit l'ordre de fin).
    pub(crate) fn load_for(
        &self,
        id: &str,
        session: Box<dyn PcmSession>,
    ) -> Result<LoadOutcome, OutputError> {
        self.load_inner(Some(id), session)
    }

    fn load_inner(
        &self,
        lease: Option<&str>,
        session: Box<dyn PcmSession>,
    ) -> Result<LoadOutcome, OutputError> {
        let cancel = Arc::new(AtomicBool::new(false));
        let handle = session.handle();
        let answer = {
            let mut control = self.lock();
            if lease.is_some_and(|id| !Self::is_current(&control, id)) {
                return Ok(LoadOutcome::Superseded);
            }
            self.cancel_pending(&mut control);
            self.cancel_update(&mut control);
            self.cut(&mut control);
            control.session = None;
            control.handle = handle;
            control.status = Status::Loading;
            control.position = 0;
            control.stopped_at = None;
            control.failure = None;
            control.cancel = cancel.clone();
            self.record(&mut control, true);
            self.producer
                .begin_load(Tracked::wrap(session, &control.lease.kill), cancel.clone())
        };
        let outcome = answer.and_then(|reply| reply.recv().map_err(|_| OutputError::Closed)?);
        let mut control = self.lock();
        let current = Arc::ptr_eq(&control.cancel, &cancel)
            && !cancel.load(Ordering::Acquire)
            && lease.is_none_or(|id| Self::is_current(&control, id));
        if !current {
            return if lease.is_some() {
                Ok(LoadOutcome::Superseded)
            } else {
                Err(OutputError::Session("cancelled".into()))
            };
        }
        control.status = Status::Stopped;
        match outcome {
            Ok(info) => {
                control.session = Some(info);
                let (revision, state) = self.record(&mut control, true);
                Ok(LoadOutcome::Installed {
                    revision,
                    duration_frames: state.duration_frames,
                    duration_exact: state.duration_exact,
                })
            }
            Err(error) => {
                control.handle = SessionHandle::default();
                Err(error)
            }
        }
    }

    #[cfg(test)]
    pub(crate) fn unload(&self) {
        let mut control = self.lock();
        self.unload_locked(&mut control);
    }

    /// Ferme la prise `id` : elle est révoquée sous le verrou **avant** que ses décodeurs
    /// soient tués (une ouverture qui se réveille la voit close, jamais en erreur), et plus
    /// aucun geste de ce jeton ne s'applique. `None` si la prise n'est plus la courante.
    /// Rend la main, hors verrou, une fois ses décodeurs récoltés (fichier libéré), même si
    /// elle avait déjà été close ou évincée ; au plus après `UNLOAD_REAP_TIMEOUT`.
    pub(crate) fn unload_for(&self, id: &str) -> Option<u64> {
        let (revision, kill) = {
            let mut control = self.lock();
            if Self::is_current(&control, id) {
                self.record(&mut control, false);
                control.lease.cancelled.store(true, Ordering::Release);
                self.cancel_update(&mut control);
                self.unload_locked(&mut control);
                let revision = self.record(&mut control, true).0;
                (Some(revision), Some(control.lease.kill.clone()))
            } else {
                let kill = (!id.is_empty() && control.lease.id == id)
                    .then(|| control.lease.kill.clone())
                    .or_else(|| {
                        let retired = control.retired.iter().find(|(retired, _)| retired == id);
                        retired.map(|(_, kill)| kill.clone())
                    });
                (None, kill)
            }
        };
        if let Some(kill) = kill {
            if !kill.wait_released(UNLOAD_REAP_TIMEOUT) {
                log::warn!(
                    target: "audio_output",
                    "unload {id}: decoders not reaped after {UNLOAD_REAP_TIMEOUT:?}, answering anyway"
                );
            }
        }
        revision
    }

    fn unload_locked(&self, control: &mut Control) {
        self.cancel_pending(control);
        self.cut(control);
        self.release_session(control);
    }

    /// Retire le son courant (la coupure et la mort des décodeurs ont déjà eu lieu).
    fn release_session(&self, control: &mut Control) {
        control.session = None;
        control.handle = SessionHandle::default();
        control.status = Status::Stopped;
        control.position = 0;
        control.stopped_at = None;
        control.failure = None;
        self.producer.unload();
    }

    /// Un geste de la prise `id` : les transitions en attente sont capturées d'abord, l'état
    /// résultant ensuite, sous le même verrou (l'ordre du journal est celui des gestes).
    /// `None` : prise périmée ou close, rien n'a changé.
    fn gesture(
        &self,
        id: &str,
        act: impl FnOnce(&mut Control) -> Result<(), OutputError>,
    ) -> Result<Option<u64>, OutputError> {
        let mut control = self.lock();
        if !Self::is_current(&control, id) {
            return Ok(None);
        }
        self.record(&mut control, false);
        let result = act(&mut control);
        let (revision, _) = self.record(&mut control, result.is_ok());
        result.map(|()| Some(revision))
    }

    /// Capture l'état dans le journal (voir `journal`) ; rend la révision courante et l'état.
    fn record(&self, control: &mut Control, force: bool) -> (u64, OutputState) {
        self.record_with(control, force, None)
    }

    fn record_with(
        &self,
        control: &mut Control,
        force: bool,
        evicted: Option<journal::Evicted>,
    ) -> (u64, OutputState) {
        let state = self.state_locked(control);
        let revision = self
            .journal
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .record(&control.lease.id, &state, force, evicted);
        (revision, state)
    }

    /// Pas de l'observateur : capture ce qui a changé sans geste (fin du son, interruption,
    /// panne) et la position fraîche. Rend vrai si le moteur est occupé.
    pub(crate) fn tick(&self) -> bool {
        let mut control = self.lock();
        let (_, state) = self.record(&mut control, false);
        matches!(state.status, Status::Playing | Status::Loading)
    }

    /// État de la prise `id`, avec la révision à laquelle il est lu.
    pub(crate) fn snapshot(&self, id: &str) -> Option<(u64, OutputState)> {
        let mut control = self.lock();
        Self::is_current(&control, id).then(|| self.record(&mut control, false))
    }

    /// Prochain événement à émettre, dans l'ordre du journal.
    pub(crate) fn pop_event(&self) -> Option<AudioOutputEvent> {
        self.journal
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .pop()
    }

    pub(crate) fn revision(&self) -> u64 {
        self.journal
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .revision()
    }

    /// Ouvre la sortie sans jouer (pour que le premier Play ne paie pas l'ouverture). L'ouverture
    /// se fait hors du verrou de contrôle.
    pub(crate) fn warm(&self) -> Result<(), OutputError> {
        {
            let mut control = self.lock();
            self.check_route(&mut control);
            if self.stream_ready(&control)? {
                control.last_active = Instant::now();
                return Ok(());
            }
        }
        self.open_stream()
    }

    /// Notification sans prise ni changement du transport ; même ouverture/relâche que `warm`.
    pub(crate) fn play_notification(
        &self,
        notification: signal::Notification,
    ) -> Result<(), OutputError> {
        self.warm()?;
        let mut control = self.lock();
        if !self.stream_ready(&control)? {
            return Err(OutputError::Backend(OutputFailure::Play(
                "stream interrupted before notification".into(),
            )));
        }
        control.last_active = Instant::now();
        self.shared.signal.trigger(notification);
        Ok(())
    }

    // -- mise à jour de la recette -----------------------------------------

    /// Annule la préparation d'une mise à jour en cours (prise close, recette plus récente).
    fn cancel_update(&self, control: &mut Control) {
        if let Some((_, cancel)) = control.update.take() {
            cancel.store(true, Ordering::Release);
        }
    }

    /// Remplace la session de la prise `id` par `session`, sans rechargement visible : aucun
    /// statut `Loading`, position et statut gardés (bornés à la nouvelle longueur), navette gardée.
    /// La nouvelle session est préparée **hors verrou** pendant que l'ancienne continue de jouer ;
    /// une mise à jour plus récente rend la précédente caduque (`None`), de même qu'une prise
    /// close. Un échec de préparation garde l'ancienne session et rend l'erreur. Si le son joue,
    /// une nouvelle génération repart du point courant : aucune trame de l'ancienne session ne
    /// passe après la bascule (le rappel éteint l'ancienne génération en 4 ms).
    pub(crate) fn update_for(
        &self,
        id: &str,
        mut session: Box<dyn PcmSession>,
    ) -> Result<Option<u64>, OutputError> {
        let (ticket, cancel) = {
            let mut control = self.lock();
            if !Self::is_current(&control, id) {
                return Ok(None);
            }
            control.session.ok_or(OutputError::NotLoaded)?;
            self.cancel_update(&mut control);
            let ticket = self.update_tickets.fetch_add(1, Ordering::Relaxed) + 1;
            let cancel = Arc::new(AtomicBool::new(false));
            control.update = Some((ticket, cancel.clone()));
            session = Tracked::wrap(session, &control.lease.kill);
            (ticket, cancel)
        };
        let prepared = session.prepare(&cancel);
        let mut control = self.lock();
        let ours = control
            .update
            .as_ref()
            .is_some_and(|(mine, _)| *mine == ticket)
            && Self::is_current(&control, id)
            && !cancel.load(Ordering::Acquire);
        if !ours {
            return Ok(None);
        }
        control.update = None;
        prepared?;
        self.record(&mut control, false);
        self.check_route(&mut control);
        let info = SessionInfo {
            channels: session.channels(),
            length: session.length(),
            random_access: session.random_access(),
        };
        let handle = session.handle();
        let playing = control.status == Status::Playing;
        let position = if playing {
            self.playing_position(&control)
        } else {
            control.position
        };
        self.producer.swap(session)?;
        control.session = Some(info);
        control.handle = handle;
        let length = info.length;
        if playing {
            let run = Run {
                shuttle: control.shuttle,
                range: control.range.map(|range| RangeRun {
                    to: range.to.min(length),
                    ..range
                }),
            };
            let position = position.min(length);
            let done = match (run.range, run.reverse()) {
                (Some(range), _) => position >= range.to,
                (None, false) => position >= length,
                (None, true) => false,
            };
            if done {
                // La nouvelle recette est plus courte que le point atteint : fin du son (ou de la
                // plage), sans repartir.
                self.cut(&mut control);
                control.range = run.range;
                Self::finish_run(&mut control, length);
            } else {
                self.start(&mut control, position, run)?;
            }
        } else {
            control.position = control.position.min(length);
            if control.status == Status::Ended && control.position < length {
                // Recette allongée après la fin du son : le point courant n'est plus la fin.
                control.status = Status::Paused;
            }
            if let Some(pending) = control.pending_play.as_mut() {
                pending.start = pending.start.min(length);
                if let Some(range) = pending.run.range.as_mut() {
                    range.to = range.to.min(length);
                }
            }
        }
        Ok(Some(self.record(&mut control, true).0))
    }

    // -- gestes -------------------------------------------------------------

    #[cfg(test)]
    /// Joue à partir de `from`, ou de la position courante. En lecture sans `from` :
    /// sans effet.
    pub(crate) fn play(&self, from: Option<u64>) -> Result<(), OutputError> {
        self.play_flow(None, from, Run::default()).map(|_| ())
    }

    /// `play` de la prise `id` ; `None` (sans effet) si elle est périmée ou close.
    pub(crate) fn play_for(&self, id: &str, from: Option<u64>) -> Result<Option<u64>, OutputError> {
        self.play_flow(Some(id), from, Run::default())
    }

    /// Navette de la prise `id` : lecture continue au sens et à la vitesse (1, 2, 4, 8) donnés,
    /// depuis `from` ou la position courante. Nouvelle génération à chaque appel ; un geste pendant
    /// l'ouverture du périphérique remplace les paramètres du départ en attente.
    pub(crate) fn shuttle_for(
        &self,
        id: &str,
        direction: Direction,
        rate: u32,
        from: Option<u64>,
    ) -> Result<Option<u64>, OutputError> {
        if !valid_rate(rate) {
            return Err(OutputError::Refused(format!(
                "shuttle rate {rate} is not 1, 2, 4 or 8"
            )));
        }
        let run = Run {
            shuttle: Some(Shuttle { direction, rate }),
            range: None,
        };
        self.play_flow(Some(id), from, run)
    }

    /// Joue `[from, to)` en avant ×1 puis passe en pause à `from` ou `to` (`Ended` si `to` est la
    /// longueur). Une fin au-delà du son est bornée à sa longueur. `None` : prise périmée, ou plage
    /// vide ou débutant hors du son.
    pub(crate) fn play_range_for(
        &self,
        id: &str,
        from: u64,
        to: u64,
        return_to: ReturnTo,
    ) -> Result<Option<u64>, OutputError> {
        let run = Run {
            shuttle: None,
            range: Some(RangeRun {
                from,
                to,
                return_to,
            }),
        };
        self.play_flow(Some(id), Some(from), run)
    }

    /// Un Play : décision sous le verrou ; si le périphérique doit s'ouvrir, le verrou est
    /// relâché pendant l'ouverture (l'état reste lisible, `Loading`) puis repris : le son ne
    /// démarre que si l'attente posée au départ est encore la nôtre (prise toujours courante,
    /// aucun geste coupant le son entre-temps). Les gestes sont journalisés comme `gesture`.
    fn play_flow(
        &self,
        id: Option<&str>,
        from: Option<u64>,
        run: Run,
    ) -> Result<Option<u64>, OutputError> {
        let mut ticket: Option<u64> = None;
        // Une passe de plus que d'ouvertures : la dernière ouverture est suivie d'un passage sous
        // le verrou qui reprend l'attente si le flux est sain.
        for attempt in 0..=OPEN_ATTEMPTS {
            {
                let mut control = self.lock();
                if id.is_some_and(|id| !Self::is_current(&control, id)) {
                    return Ok(None);
                }
                match ticket {
                    None => {
                        self.record(&mut control, false);
                    }
                    Some(mine) => {
                        if control.pending_play.as_ref().map(|p| p.ticket) != Some(mine) {
                            // Annulée (arrêt, saut, autre prise) ou remplacée par un Play plus
                            // récent : celui-ci répond du son, pas nous.
                            return Ok(Some(self.record(&mut control, false).0));
                        }
                    }
                }
                match self.play_step(&mut control, from, run, ticket) {
                    Ok(PlayStep::Done) => return Ok(Some(self.record(&mut control, true).0)),
                    Ok(PlayStep::Declined) => {
                        self.record(&mut control, false);
                        return Ok(None);
                    }
                    Ok(PlayStep::Open(_)) if attempt == OPEN_ATTEMPTS => break,
                    Ok(PlayStep::Open(mine)) => {
                        ticket = Some(mine);
                        // `Loading` publié tout de suite ; l'observateur l'émet sans attendre la
                        // fin de l'ouverture.
                        self.record(&mut control, true);
                    }
                    Err(error) => {
                        self.record(&mut control, false);
                        return Err(error);
                    }
                }
            }
            self.notify();
            if let Err(error) = self.open_stream() {
                let mut control = self.lock();
                let ours = control.pending_play.as_ref().map(|p| p.ticket) == ticket;
                if ours {
                    self.cancel_pending(&mut control);
                    self.record(&mut control, false);
                    return Err(error);
                }
                // Prise close ou geste plus récent : l'échec d'ouverture n'est plus le sien.
                return Ok(if id.is_some_and(|id| !Self::is_current(&control, id)) {
                    None
                } else {
                    Some(self.record(&mut control, false).0)
                });
            }
        }
        let mut control = self.lock();
        if control.pending_play.as_ref().map(|p| p.ticket) == ticket {
            self.cancel_pending(&mut control);
        }
        self.record(&mut control, false);
        log::warn!(target: "audio_output", "stage=reconcile retry=false error=stream interrupted during opening");
        Err(OutputError::Backend(OutputFailure::Play(
            "stream interrupted during opening".into(),
        )))
    }

    /// Rend le statut d'avant le Play en attente et retire l'attente (annulation ou échec).
    fn cancel_pending(&self, control: &mut Control) {
        if let Some(pending) = control.pending_play.take() {
            if control.status == Status::Loading {
                control.status = pending.resume;
            }
        }
    }

    /// Décision d'un Play sous le verrou. `ticket` : jeton de notre attente (reprise après
    /// ouverture, déjà vérifiée) ou `None` (premier passage).
    fn play_step(
        &self,
        control: &mut Control,
        from: Option<u64>,
        run: Run,
        ticket: Option<u64>,
    ) -> Result<PlayStep, OutputError> {
        let resumed = match ticket {
            Some(_) => control
                .pending_play
                .as_ref()
                .map(|pending| (pending.start, pending.run)),
            None => {
                // Une ouverture déjà lancée démarrera ce son : un second Play simple n'y ajoute
                // rien (il fait seulement d'une navette ou d'une plage en attente une lecture).
                if let Some(pending) = control.pending_play.as_mut() {
                    if from.is_none() && run.is_plain() {
                        pending.run = Run::default();
                        return Ok(PlayStep::Done);
                    }
                }
                None
            }
        };
        let info = control.session.ok_or(OutputError::NotLoaded)?;
        let mut run = resumed.map_or(run, |(_, pending)| pending);
        if run.reverse() && !info.random_access {
            return Err(OutputError::Refused(
                "reverse playback needs a random access session".into(),
            ));
        }
        if resumed.is_none() {
            // Une fin au-delà du son (durée périmée côté client) est bornée à sa longueur ; seule
            // une plage vide ou débutant hors du son est refusée.
            let length = Self::length_of(control);
            if let Some(range) = run.range.as_mut() {
                range.to = range.to.min(length);
                if range.from >= range.to {
                    return Ok(PlayStep::Declined);
                }
            }
        }
        self.cancel_pending(control);
        self.check_route(control);
        let start = match resumed {
            Some((start, _)) => {
                // La durée a pu être corrigée pendant l'ouverture : borner le départ décidé avant.
                let length = Self::length_of(control);
                if let Some(range) = run.range.as_mut() {
                    // Recette raccourcie pendant l'ouverture : une plage devenue vide termine (comme
                    // `finish_run`), elle ne repart pas de 0 ni ne joue toute la recette.
                    range.to = range.to.min(length);
                    if start >= range.to {
                        control.range = Some(*range);
                        Self::finish_run(control, length);
                        return Ok(PlayStep::Done);
                    }
                }
                if start == length
                    && Self::duration_exact(control)
                    && !run.reverse()
                    && run.range.is_none()
                {
                    0
                } else {
                    start.min(length)
                }
            }
            None => {
                let length = Self::length_of(control);
                if control.status == Status::Playing
                    && from.is_none()
                    && run.is_plain()
                    && !self.ended(control)
                {
                    return Ok(PlayStep::Done);
                }
                let mut start = match (from, control.status) {
                    (Some(frame), _) => frame,
                    // Navette ou plage sans départ : de là où l'on est.
                    (None, Status::Playing) if !run.is_plain() => self.playing_position(control),
                    (None, Status::Ended) if run.reverse() => length,
                    (None, Status::Playing | Status::Ended) => 0,
                    (None, _) => control.position,
                };
                if start > length {
                    return Err(OutputError::OutOfRange {
                        frame: start,
                        length,
                    });
                }
                // Une durée provisoire n'est qu'une annonce : démarrer à la borne laisse le
                // producteur lire la fin réelle (`Ended`, ou la suite si l'en-tête sous-estimait).
                if start == length && Self::duration_exact(control) && !run.reverse() {
                    start = 0;
                }
                start
            }
        };
        if !self.stream_ready(control)? {
            let mine =
                ticket.unwrap_or_else(|| self.play_tickets.fetch_add(1, Ordering::Relaxed) + 1);
            control.pending_play = Some(PendingPlay {
                ticket: mine,
                start,
                resume: control.status,
                run,
            });
            control.status = Status::Loading;
            return Ok(PlayStep::Open(mine));
        }
        // Si la page de cette prise s'est rechargée pendant l'ouverture, sa libération attend ce
        // verrou : ne pas démarrer le son d'une prise déjà périmée (le premier tampon sortirait
        // avant la libération).
        if self.page_epoch(&control.lease.owner) > control.lease.epoch {
            return Ok(PlayStep::Done);
        }
        self.start(control, start, run)?;
        Ok(PlayStep::Done)
    }

    /// Longueur courante du son : variable pour une écoute (annonce, puis fin réelle).
    fn length_of(control: &Control) -> u64 {
        match (&control.handle.length, control.session) {
            (Some(live), Some(_)) => live.load(Ordering::Acquire),
            (_, Some(info)) => info.length,
            _ => 0,
        }
    }

    fn duration_exact(control: &Control) -> bool {
        control
            .handle
            .exact
            .as_ref()
            .is_none_or(|exact| exact.load(Ordering::Acquire))
    }

    fn start(&self, control: &mut Control, start: u64, run: Run) -> Result<(), OutputError> {
        // Au milieu d'un son (écoute seulement), l'entrée est adoucie ; au début du son,
        // il démarre tel que le rendu le donne.
        self.cut_with_fade_in(control, start > 0);
        let generation = self.shared.generation.load(Ordering::Acquire);
        let cancel = Arc::new(AtomicBool::new(false));
        control.cancel = cancel.clone();
        control.generation_start = start;
        control.shuttle = run.shuttle;
        control.range = run.range;
        control.playback_generation = generation;
        control.stopped_at = None;
        control.failure = None;
        control.position = start;
        control.status = Status::Playing;
        control.last_active = Instant::now();
        let stream = control.stream.as_ref().expect("flux ouvert");
        self.producer.render(RenderJob {
            generation,
            start,
            cancel,
            ring: stream.ring.clone(),
            format: stream.format,
            motion: run.motion(),
            stop_at: run.range.map(|range| range.to),
        })
    }

    #[cfg(test)]
    pub(crate) fn pause(&self) {
        let mut control = self.lock();
        self.pause_locked(&mut control);
    }

    pub(crate) fn pause_for(&self, id: &str) -> Option<u64> {
        self.gesture(id, |control| {
            self.pause_locked(control);
            Ok(())
        })
        .unwrap_or(None)
    }

    fn pause_locked(&self, control: &mut Control) {
        self.cancel_pending(control);
        self.reconcile(control);
        if control.status == Status::Playing {
            control.position = self.cut_position(control);
            control.status = Status::Paused;
        }
    }

    #[cfg(test)]
    pub(crate) fn seek(&self, frame: u64) -> Result<(), OutputError> {
        let mut control = self.lock();
        self.seek_locked(&mut control, frame)
    }

    pub(crate) fn seek_for(&self, id: &str, frame: u64) -> Result<Option<u64>, OutputError> {
        self.gesture(id, |control| self.seek_locked(control, frame))
    }

    fn seek_locked(&self, control: &mut Control, frame: u64) -> Result<(), OutputError> {
        control.session.ok_or(OutputError::NotLoaded)?;
        let length = Self::length_of(control);
        if control.pending_play.is_some() {
            // Saut pendant l'ouverture du périphérique : le Play en attente démarrera au point
            // demandé (le saut ne l'annule pas), même règle de borne qu'un saut en lecture.
            if frame > length && control.handle.length.is_none() {
                return Err(OutputError::OutOfRange { frame, length });
            }
            let reverse = control
                .pending_play
                .as_ref()
                .is_some_and(|pending| pending.run.reverse());
            let start = if frame == length && Self::duration_exact(control) && !reverse {
                0
            } else {
                frame.min(length)
            };

            if let Some(pending) = control.pending_play.as_mut() {
                pending.start = start;
                // Un saut annule la plage en attente (la navette, elle, continue).
                pending.run.range = None;
            }
            control.position = start;
            return Ok(());
        }
        if frame > length {
            // Durée variable (écoute) : la durée a pu être corrigée à la baisse sous le
            // curseur du client ; un saut au-delà de la fin réelle est la fin du son,
            // geste appliqué, sans erreur. Une durée fixe garde son refus.
            if control.handle.length.is_none() {
                return Err(OutputError::OutOfRange { frame, length });
            }
            self.check_route(control);
            if control.status == Status::Playing {
                let run = self.kept_run(control);
                return self.start(control, length, run);
            }
            self.cut(control);
            control.position = length;
            control.status = Status::Ended;
            return Ok(());
        }
        self.check_route(control);
        if control.status == Status::Playing {
            let exact = Self::duration_exact(control);
            let run = self.kept_run(control);
            let restart = frame == length && exact && !run.reverse();
            return self.start(control, if restart { 0 } else { frame }, run);
        }
        self.cut(control);
        control.position = frame;
        if control.status == Status::Ended {
            control.status = Status::Paused;
        }
        Ok(())
    }

    #[cfg(test)]
    pub(crate) fn stop(&self) {
        let mut control = self.lock();
        self.stop_locked(&mut control);
    }

    pub(crate) fn stop_for(&self, id: &str) -> Option<u64> {
        self.gesture(id, |control| {
            self.stop_locked(control);
            Ok(())
        })
        .unwrap_or(None)
    }

    fn stop_locked(&self, control: &mut Control) {
        self.cancel_pending(control);
        self.reconcile(control);
        control.stopped_at = Some(if control.status == Status::Playing {
            self.cut_position(control)
        } else {
            self.cut(control);
            control.stopped_at.unwrap_or(control.position)
        });
        control.status = Status::Stopped;
        control.position = 0;
        control.failure = None;
    }

    // -- état ---------------------------------------------------------------

    #[cfg(test)]
    pub(crate) fn state(&self) -> OutputState {
        let mut control = self.lock();
        self.state_locked(&mut control)
    }

    fn state_locked(&self, control: &mut Control) -> OutputState {
        self.reconcile(control);
        // La fin est lue avant la panne (la panne pose son message avant la fin) et la panne
        // une seule fois : détection, garde de fin et champ `error` voient la même valeur.
        let read_generation = self.shared.generation.load(Ordering::Acquire);
        let finished = self.ended(control);
        let failure = self.shared.failure(read_generation);
        // Une panne du fournisseur en lecture est une transition terminale, constatée une
        // fois : le son est coupé, la position gardée, la reprise est un Play explicite.
        if control.status == Status::Playing && control.failure.is_none() {
            if let Some(error) = failure.clone() {
                control.position = self.cut_position(control);
                control.status = Status::Interrupted;
                control.failure = Some(error);
            }
        }
        let generation = self.shared.generation.load(Ordering::Acquire);
        let now_ns = self.shared.now_ns();
        let duration = control.session.map_or(0, |_| Self::length_of(control));
        let duration_exact = Self::duration_exact(control);
        let device_rate = control.stream.as_ref().map(|s| s.format.sample_rate);
        let anchor = self.anchor_state(control, generation);
        // La panne pose son message avant la fin : une fin vue avec un message n'est pas une
        // fin naturelle (la panne est traitée au passage suivant).
        if control.status == Status::Playing && finished && failure.is_none() {
            Self::finish_run(control, duration);
        }
        let position = match (control.status, &anchor) {
            (Status::Playing, Some(anchor)) => {
                let rate = device_rate.unwrap_or(SOURCE_RATE);
                interpolate(anchor, now_ns, rate).min(duration)
            }
            (Status::Playing, None) => control.generation_start,
            _ => control.position,
        };
        let shuttle = match control.status {
            Status::Playing => control.shuttle,
            Status::Loading => control
                .pending_play
                .as_ref()
                .and_then(|pending| pending.run.shuttle),
            _ => None,
        };
        OutputState {
            status: control.status,
            position_frames: position,
            duration_frames: duration,
            duration_exact,
            stopped_at_frames: control.stopped_at,
            timeline_rate: SOURCE_RATE,
            device_rate,
            device_channels: control.stream.as_ref().map(|s| s.format.channels),
            route: control.stream.as_ref().map(|s| s.route.clone()),
            generation,
            underrun_frames: self.shared.underrun_frames.load(Ordering::Relaxed),
            underrun_events: self.shared.underrun_events.load(Ordering::Relaxed),
            driver_xruns: self.shared.driver_xruns.load(Ordering::Relaxed),
            signal_frames: self.shared.signal.frames.load(Ordering::Relaxed),
            queued_frames: control
                .stream
                .as_ref()
                .map_or(0, |s| s.ring.queued_frames()),
            anchor,
            shuttle,
            now_ns,
            error: if control.status == Status::Playing {
                None
            } else {
                control.failure.clone().or(failure)
            },
        }
    }

    // -- internes -----------------------------------------------------------

    fn anchor_state(&self, control: &Control, generation: u32) -> Option<AnchorState> {
        let stream = control.stream.as_ref()?;
        let anchor = self.shared.anchor();
        let motion = control.shuttle.map_or(Motion::NORMAL, Shuttle::motion);
        (control.status == Status::Playing && anchor.generation == generation).then(|| {
            let start = control.generation_start;
            let travelled =
                |frames: u64| scale(frames, SOURCE_RATE * motion.rate, stream.format.sample_rate);
            let (position, available) = if motion.reverse {
                (
                    start.saturating_sub(travelled(anchor.frames)),
                    start.saturating_sub(travelled(anchor.delivered)),
                )
            } else {
                (
                    start + travelled(anchor.frames),
                    start + travelled(anchor.delivered),
                )
            };
            AnchorState {
                generation,
                position_frames: position,
                presentation_ns: anchor.presentation_ns,
                generation_start_frames: start,
                available_until_frames: available,
                direction: if motion.reverse {
                    Direction::Reverse
                } else {
                    Direction::Forward
                },
                rate: motion.rate,
            }
        })
    }

    /// Position audible de la génération qui joue (ancre interpolée), ou son début sans ancre.
    fn playing_position(&self, control: &Control) -> u64 {
        let duration = control.session.map_or(0, |_| Self::length_of(control));
        let generation = self.shared.generation.load(Ordering::Acquire);
        match (
            self.anchor_state(control, generation),
            control.stream.as_ref(),
        ) {
            (Some(anchor), Some(stream)) => {
                interpolate(&anchor, self.shared.now_ns(), stream.format.sample_rate).min(duration)
            }
            _ => control.generation_start.min(duration),
        }
    }

    /// Navette et plage de la génération qui joue, pour un saut qui la relance.
    fn kept_run(&self, control: &Control) -> Run {
        Run {
            shuttle: control.shuttle,
            range: None,
        }
    }

    /// La génération a tout produit et la file est vide : fin du son, fin de plage (pause à son
    /// point de retour) ou arrivée à 0 d'une navette arrière (pause à 0, jamais une fin).
    fn finish_run(control: &mut Control, duration: u64) {
        let range = control.range.take();
        let reverse = control
            .shuttle
            .is_some_and(|shuttle| shuttle.direction == Direction::Reverse);
        match range {
            // Une pré-écoute qui revient au départ ne finit jamais en `Ended`, même si elle touche
            // la fin du son (parité 0.9.13) ; seule une plage « jusqu'à la fin » la rend.
            Some(range) if matches!(range.return_to, ReturnTo::Start) || range.to < duration => {
                control.status = Status::Paused;
                control.position = match range.return_to {
                    ReturnTo::Start => range.from.min(duration),
                    ReturnTo::End => range.to,
                };
            }
            _ if reverse => {
                control.status = Status::Paused;
                control.position = 0;
            }
            _ => {
                control.status = Status::Ended;
                control.position = duration;
            }
        }
    }

    fn ended(&self, control: &Control) -> bool {
        let generation = self.shared.generation.load(Ordering::Acquire);
        self.shared.finished.load(Ordering::Acquire) == u64::from(generation) + 1
            && control
                .stream
                .as_ref()
                .is_some_and(|s| s.ring.queued_frames() == 0)
    }

    /// Coupe le son en cours (génération suivante, rendu annulé). Sans effet sur la
    /// position : voir `cut_position`.
    fn cut(&self, control: &mut Control) -> u32 {
        self.cut_with_fade_in(control, false)
    }

    /// `cut`, la génération suivante démarrant ou non par un fondu d'entrée de 2 ms.
    fn cut_with_fade_in(&self, control: &mut Control, fade_in: bool) -> u32 {
        // L'attente d'un Play n'est pas annulée ici : une coupure interne (perte du flux, veille)
        // n'est pas un geste ; seuls les gestes qui en ont le droit appellent `cancel_pending`.
        control.cancel.store(true, Ordering::Release);
        // Un décodeur figé dans une lecture bloquée ne voit pas l'annulation : sa mort
        // la débloque (le fournisseur suivant en lance un autre).
        // Sous ce verrou, on tue sans attendre : la récolte revient au propriétaire
        // (`kill.rs`). Une prise révoquée perd tout ; une coupure ordinaire n'épargne que
        // le décodeur préparé, qui sert le premier Play.
        let scope = if control.lease.cancelled.load(Ordering::Acquire) {
            Cut::Lease
        } else {
            Cut::Generation
        };
        control.lease.kill.cut(scope);
        let previous = self.shared.invalidate_with_fade_in(fade_in);
        if let Some(stream) = control.stream.as_ref() {
            stream.ring.discard_written();
        }
        previous
    }

    /// Coupe le son et rend la position atteinte : trames réellement livrées à la
    /// carte pendant la génération qui se termine, relevées par le rappel.
    fn cut_position(&self, control: &mut Control) -> u64 {
        let old = self.cut(control);
        if self.shared.callback_active.load(Ordering::SeqCst) {
            self.wait_for_callback(old.wrapping_add(1), false);
        }
        self.delivered_position(control)
    }

    fn wait_for_callback(&self, generation: u32, settled: bool) {
        let progress = if settled {
            &self.shared.settled_generation
        } else {
            &self.shared.observed_generation
        };
        let deadline = std::time::Instant::now() + CLOSE_WAIT;
        while progress.load(Ordering::Acquire).wrapping_sub(generation) >= (1 << 31)
            && std::time::Instant::now() < deadline
        {
            std::thread::sleep(Duration::from_millis(1));
        }
    }

    fn delivered_position(&self, control: &Control) -> u64 {
        let rate = control
            .stream
            .as_ref()
            .map_or(SOURCE_RATE, |s| s.format.sample_rate);
        let anchor = self.shared.anchor();
        let frames = if anchor.generation == control.playback_generation {
            anchor.delivered
        } else {
            0
        };
        let length = control.session.map_or(0, |_| Self::length_of(control));
        let speed = control.shuttle.map_or(1, |shuttle| shuttle.rate);
        let travelled = scale(frames, SOURCE_RATE * speed, rate);
        let reverse = control
            .shuttle
            .is_some_and(|shuttle| shuttle.direction == Direction::Reverse);
        let position = if reverse {
            control.generation_start.saturating_sub(travelled)
        } else {
            control.generation_start + travelled
        };
        position.min(length)
    }

    /// Le flux ouvert est celui de la sortie par défaut du moment. Erreur si la sortie ne peut
    /// pas s'ouvrir (veille, notifications d'alimentation Windows absentes, aucune route).
    fn stream_ready(&self, control: &Control) -> Result<bool, OutputError> {
        #[cfg(windows)]
        if !self.power_ready.load(Ordering::Acquire) {
            return Err(OutputError::Backend(OutputFailure::Open(
                "power notifications unavailable".into(),
            )));
        }
        if self.sleeping.load(Ordering::Acquire) {
            return Err(OutputError::Backend(OutputFailure::Play(
                "system suspended".into(),
            )));
        }
        let route = self.backend.default_route()?;
        Ok(control
            .stream
            .as_ref()
            .is_some_and(|stream| stream.route == route))
    }

    /// Ouvre le périphérique **sans tenir le verrou de contrôle** (appelant : aucun verrou).
    /// `open_gate` sérialise les ouvertures : un second appelant attend la première, trouve le
    /// flux prêt et n'en ouvre pas un deuxième. Le flux est installé sous le verrou de contrôle,
    /// avec l'époque de veille lue avant l'ouverture (une veille pendant l'ouverture le fait
    /// relâcher aussitôt par `reconcile`, comme avant).
    fn open_stream(&self) -> Result<(), OutputError> {
        let _gate = self
            .open_gate
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let (suspend_epoch, stale) = {
            let mut control = self.lock();
            let suspend_epoch = self.shared.suspend_epoch.load(Ordering::Acquire);
            if self.stream_ready(&control)? {
                return Ok(());
            }
            // Route différente (ou premier Play) : relâcher puis rouvrir. L'ancien flux se ferme
            // après le déverrouillage (la fermeture d'un périphérique peut être lente).
            (suspend_epoch, control.stream.take())
        };
        drop(stale);
        let lost = Arc::new(AtomicBool::new(false));
        let callback_lost = lost.clone();
        let shared = self.shared.clone();
        let slot: Arc<Mutex<Option<Arc<FrameRing>>>> = Arc::new(Mutex::new(None));
        let ring_slot = slot.clone();
        let factory: CallbackFactory = Box::new(move |format: StreamFormat| {
            let ring = Arc::new(FrameRing::new(
                format.sample_rate as usize * RING_SECONDS,
                format.channels,
            ));
            *ring_slot.lock().unwrap() = Some(ring.clone());
            let mut core = CallbackCore::new(
                shared.clone(),
                ring,
                callback_lost.clone(),
                suspend_epoch,
                format.channels,
                format.sample_rate,
            );
            Box::new(move |out, latency| core.fill(out, latency))
        });
        let weak = self.myself.clone();
        let event_lost = lost.clone();
        let event_shared = self.shared.clone();
        let events: EventSink = Arc::new(move |event| match event {
            StreamEvent::Xrun => {
                event_shared.driver_xruns.fetch_add(1, Ordering::Relaxed);
            }
            StreamEvent::Lost(detail) => {
                if !event_lost.swap(true, Ordering::AcqRel) {
                    log::warn!(target: "audio_output", "stream lost: {detail}");
                    let weak = weak.clone();
                    std::thread::spawn(move || {
                        if let Some(output) = weak.upgrade() {
                            output.reconcile(&mut output.lock());
                        }
                    });
                }
            }
        });
        let opened = self.backend.open(SOURCE_RATE, factory, events)?;
        let ring =
            slot.lock().unwrap().take().ok_or_else(|| {
                OutputError::Backend(OutputFailure::Open("no callback built".into()))
            })?;
        let mut control = self.lock();
        control.last_active = Instant::now();
        control.stream = Some(StreamCtx {
            ring,
            format: opened.format,
            route: opened.route,
            lost,
            suspend_epoch,
            _guard: opened.guard,
        });
        self.reconcile(&mut control);
        if control.stream.is_none() {
            log::warn!(target: "audio_output", "stage=reconcile retry=false error=stream interrupted during opening");
            return Err(OutputError::Backend(OutputFailure::Play(
                "stream interrupted during opening".into(),
            )));
        }
        Ok(())
    }

    fn check_route(&self, control: &mut Control) {
        if let Some(stream) = control.stream.as_ref() {
            if self.backend.default_route().as_ref() != Ok(&stream.route) {
                stream.lost.store(true, Ordering::Release);
            }
        }
        self.reconcile(control);
    }

    fn poll_route(&self) {
        self.check_route(&mut self.lock());
    }

    /// Relâche le flux resté sans lecture depuis `IDLE_RELEASE` (appelé par le fil de garde avec
    /// `Instant::now()`, par les tests avec un instant choisi). Ne bloque jamais : un moteur
    /// occupé n'est pas inactif. Rend vrai si le flux a été relâché.
    pub(crate) fn release_idle(&self, now: Instant) -> bool {
        let mut control = match self.control.try_lock() {
            Ok(control) => control,
            Err(std::sync::TryLockError::Poisoned(poisoned)) => poisoned.into_inner(),
            Err(std::sync::TryLockError::WouldBlock) => return false,
        };
        if control.stream.is_none() {
            return false;
        }
        if matches!(control.status, Status::Playing | Status::Loading)
            || control.pending_play.is_some()
        {
            control.last_active = now;
            return false;
        }
        if now.saturating_duration_since(control.last_active) < IDLE_RELEASE {
            return false;
        }
        let released = control.stream.take();
        drop(control);
        // Fermeture hors du verrou : `state()` ne l'attend pas.
        drop(released);
        true
    }

    #[cfg(windows)]
    fn native_suspend(&self, qpc: u64) {
        self.last_suspend_qpc.store(qpc, Ordering::Release);
        self.sleeping.store(true, Ordering::Release);
        self.shared.suspend_epoch.fetch_add(1, Ordering::AcqRel);
        // Ferme le flux avant la veille lorsque le contrôle est disponible.
        // Le rappel voit l'époque invalidée dès maintenant, même si le contrôle
        // est occupé par une ouverture de périphérique.
        if let Ok(mut control) = self.control.try_lock() {
            self.reconcile(&mut control);
        }
    }

    #[cfg(windows)]
    fn native_resume(&self, qpc: u64) {
        self.last_wake_qpc.store(qpc, Ordering::Release);
        self.sleeping.store(false, Ordering::Release);
    }

    #[cfg(test)]
    fn interrupt_stream(&self) {
        let mut control = self.lock();
        if let Some(stream) = control.stream.as_ref() {
            stream.lost.store(true, Ordering::Release);
        }
        self.reconcile(&mut control);
    }

    fn suspend_epoch(&self) -> u32 {
        self.shared.suspend_epoch.load(Ordering::Acquire)
    }

    fn on_detected_suspend(&self, epoch: u32) {
        // Une notification arrivée pendant la lecture des horloges prime.
        if self
            .shared
            .suspend_epoch
            .compare_exchange(
                epoch,
                epoch.wrapping_add(1),
                Ordering::AcqRel,
                Ordering::Acquire,
            )
            .is_ok()
        {
            log::info!(target: "audio_output", "system sleep detected");
            self.reconcile(&mut self.lock());
        }
    }

    /// Invalide la lecture comme une veille dans les tests et le banc.
    #[cfg(test)]
    pub(super) fn on_suspend(&self) {
        self.shared.suspend_epoch.fetch_add(1, Ordering::AcqRel);
        self.reconcile(&mut self.lock());
    }

    /// Applique une perte de route : flux relâché, lecture en pause (`Interrupted`)
    /// à la dernière position connue, jusqu'au prochain Play explicite.
    fn reconcile(&self, control: &mut Control) {
        let Some(stream) = control.stream.as_ref() else {
            return;
        };
        let suspended = self.shared.suspend_epoch.load(Ordering::Acquire) != stream.suspend_epoch;
        if !suspended && !stream.lost.load(Ordering::Acquire) {
            return;
        }
        let old = self.cut(control);
        if !suspended {
            self.wait_for_callback(old.wrapping_add(1), true);
        }
        if control.status == Status::Playing {
            control.position = self.delivered_position(control);
            control.status = Status::Interrupted;
            self.notify();
        }
        control.stream = None;
    }
}

impl Drop for AudioOutput {
    /// Coupe la lecture avant de joindre le producteur : sans cela, un rendu bloqué
    /// sur une file pleine ne verrait jamais l'ordre d'arrêt.
    fn drop(&mut self) {
        let mut control = self.lock();
        // Arrêt du moteur : tous les décodeurs de la prise meurent, préparés compris.
        control.lease.kill.cut(Cut::Lease);
        let old = self.cut(&mut control);
        if control.stream.is_some()
            && self.shared.anchor().generation == control.playback_generation
        {
            self.wait_for_callback(old.wrapping_add(1), true);
        }
        control.stream = None;
        let kill = control.lease.kill.clone();
        drop(control);
        // Le producteur lâche la session (et ce qu'elle tenait) en s'arrêtant ; la fermeture
        // ne rend la main qu'une fois ses décodeurs récoltés, au plus après le délai d'unload.
        self.producer.stop();
        if !kill.wait_released(UNLOAD_REAP_TIMEOUT) {
            log::warn!(
                target: "audio_output",
                "close: decoders not reaped after {UNLOAD_REAP_TIMEOUT:?}, closing anyway"
            );
        }
    }
}

/// `frames * to / from` sans débordement.
fn scale(frames: u64, to: u32, from: u32) -> u64 {
    (u128::from(frames) * u128::from(to) / u128::from(from.max(1))) as u64
}

/// Position à l'instant `now_ns`, extrapolée de l'ancre dans les deux sens (trames du flux →
/// ligne de temps) : après l'instant de présentation la position avance dans le sens de la lecture
/// (monte en avant, descend en arrière), avant lui elle revient d'autant. Une trame du flux vaut
/// `rate` trames de la ligne de temps (navette). Avec un délai de pilote supérieur à la période de
/// tampon, l'ancre la plus récente décrit un tampon pas encore audible ; la position audible en est
/// plus tôt d'autant. En avant, bornée par le début de la génération et les trames disponibles ; en
/// arrière, par les trames disponibles (en bas) et le début de la génération (en haut).
pub(crate) fn interpolate(anchor: &AnchorState, now_ns: u64, device_rate: u32) -> u64 {
    let device_frames = |ns: u64| (u128::from(ns) * u128::from(device_rate) / 1_000_000_000) as u64;
    let moved = |ns: u64| {
        scale(
            device_frames(ns),
            SOURCE_RATE * anchor.rate.max(1),
            device_rate,
        )
    };
    let reverse = anchor.direction == Direction::Reverse;
    let after = now_ns >= anchor.presentation_ns;
    let delta = if after {
        moved(now_ns - anchor.presentation_ns)
    } else {
        moved(anchor.presentation_ns - now_ns)
    };
    let position = if reverse == after {
        anchor.position_frames.saturating_sub(delta)
    } else {
        anchor.position_frames + delta
    };
    if reverse {
        position.clamp(
            anchor
                .available_until_frames
                .min(anchor.generation_start_frames),
            anchor.generation_start_frames,
        )
    } else {
        position.clamp(
            anchor.generation_start_frames,
            anchor
                .available_until_frames
                .max(anchor.generation_start_frames),
        )
    }
}

/// Pilote d'une application : `cpal`, sauf dans le binaire E2E (identifiant `….e2e`,
/// absent de tout paquet livré), où la sortie témoin cadencée le remplace.
pub(crate) fn is_bench_profile(identifier: &str) -> bool {
    identifier.ends_with(".e2e")
}

/// Le pilote et, dans le binaire E2E, un accès à la sortie témoin pour la lire.
pub(crate) fn select_engine(
    identifier: &str,
) -> (Arc<dyn OutputBackend>, Option<witness::WitnessBackend>) {
    if is_bench_profile(identifier) {
        let witness = witness::WitnessBackend::new(48_000, 2).paced(480, Duration::from_millis(10));
        // Dix secondes de son gardées par fenêtre d'enregistrement (voir `summary`).
        witness.record_at_most(48_000 * 2 * 10);
        return (Arc::new(witness.clone()), Some(witness));
    }
    (Arc::new(CpalBackend::system_default()), None)
}
