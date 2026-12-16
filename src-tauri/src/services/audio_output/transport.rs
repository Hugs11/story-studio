//! Surface de production du moteur audio : prise (`loadId`), gestes, événements.
//!
//! # Contrat (client JS)
//!
//! - **Prise.** `claim(loadId)` prend la main au geste de l'utilisateur, avec un jeton opaque
//!   propre à ce geste (un UUID généré côté interface, noté côté JS avant tout `await`).
//!   **Le moteur applique les `claim` dans l'ordre où il les exécute.** Le client n'a jamais
//!   plus d'un `claim` en vol par page : un geste pendant qu'un `claim` attend sa réponse
//!   enchaîne le sien derrière. Le son courant est coupé, l'ouverture en cours de la prise
//!   précédente est annulée (ses décodeurs sont tués). Un jeton ne sert qu'à une prise : un
//!   `claim` d'un jeton courant, clos ou récemment remplacé (64 derniers) est sans effet
//!   (`applied = false`, rien n'est coupé) ; pour rejouer, un nouveau jeton. Le moteur retient
//!   la webview qui a pris la main : quand **cette** page se recharge, il coupe et libère sa
//!   prise lui-même (crochet de chargement de page), sans `claim` ni `unload` côté client.
//! - **Éviction.** L'événement d'un `claim` qui remplace une prise ouverte, ou d'un
//!   rechargement qui la libère, porte `evicted = { loadId, positionFrames }` : le jeton retiré
//!   et la position de coupure. Un client qui voit son jeton évincé remet son champ au repos
//!   (position `positionFrames`) et n'envoie plus de geste avec ce jeton. Le champ est `null`
//!   sur tout autre événement.
//! - **Annulation ordinaire.** Toute opération (`open_file`, `play`, `pause`, `seek`, `stop`,
//!   `unload`, `state`) dont le jeton n'est pas la prise courante, ou dont la prise est
//!   close, est sans effet : `applied = false` (`superseded = true` pour `open_file`, `null`
//!   pour `state`), jamais une erreur à afficher. Un `unload` tardif d'un ancien jeton
//!   n'atteint donc pas la prise suivante ; après `unload(A)`, un `play(A)` tardif est
//!   `applied = false`.
//! - **Événements `audio-output-state`.** Chacun porte `loadId`, `revision` et l'état
//!   complet. La révision est commune et croissante, attribuée **sous le verrou du moteur au
//!   moment de la transition** : elle décrit l'état qu'elle annonce, pas celui d'un geste
//!   suivant. La réponse d'une commande porte la révision de l'événement de son geste ;
//!   `state(loadId)` rend l'état avec la révision à laquelle il est lu. Le client garde la
//!   plus grande révision vue par prise et ignore les événements de révision déjà vue ou de
//!   jeton qui n'est plus le sien. S'abonner **avant** la commande.
//! - **Émission.** Un événement est capturé : après chaque geste appliqué (pause, arrêt,
//!   saut…), à l'installation d'un son, à chaque changement de statut, d'erreur ou de durée
//!   exacte, et ~5 Hz en lecture (position fraîche). Les transitions sans geste (fin du son
//!   `ended`, interruption par veille ou perte de sortie, panne de décodage) sont capturées
//!   par le fil observateur (pas de 50 ms en lecture, réveillé par le moteur à l'interruption)
//!   **ou** par le geste suivant, qui capture d'abord toute transition en attente : aucune
//!   n'est avalée. Le journal est émis hors verrou, dans l'ordre des révisions. Rien n'est
//!   émis depuis le rappel audio.
//! - **Panne de décodage.** Transition terminale unique : statut `interrupted`, position
//!   gardée, `error` (`AUDIO_OUTPUT_STREAM_FAILED`) dans cet événement seulement (le client
//!   affiche `event.error`, jamais `state.error`, gardé pour le diagnostic) ; jamais d'état
//!   `playing` avec une erreur ; le son est coupé. La reprise est un `play` explicite, qui relance le décodage au même point.
//! - **Durée.** `durationFrames` annoncée par l'en-tête d'abord (`durationExact = false`),
//!   puis corrigée à la fin réelle du décodage (`true`). Tant qu'elle n'est pas exacte, sa
//!   croissance ne provoque pas d'événement : la position périodique la porte. Un saut
//!   au-delà de la fin réelle donne `ended`, sans erreur.
//! - **Recette de l'atelier.** `install` d'une session de recette ouvre la prise avec une durée
//!   exacte d'emblée. `update_session` la remplace sans rechargement visible (statut, position et
//!   navette gardés) : préparée hors verrou pendant que l'ancienne joue, installée seulement si
//!   elle est la plus récente (`applied = false` sinon), erreur rendue et ancienne recette gardée
//!   si la préparation échoue. `shuttle` lit en continu en avant ou en arrière à ×1, ×2, ×4 ou ×8
//!   (l'état porte `shuttle = { direction, rate }`, l'ancre le sens et la vitesse) ; arrivée à 0 en
//!   arrière : pause à 0, jamais `ended`. `play_range` joue `[from, to)` puis passe en pause à
//!   `from` ou `to` (`ended` seulement si `to` est la longueur). Ces trois gestes suivent la règle
//!   de `play` pendant l'ouverture du périphérique : le dernier geste gagne, tout geste qui coupe
//!   le son l'annule.
//! - **Rien ne tourne avant le premier `claim`** (ou `warm` / `notify`) : ni producteur, ni fil de garde,
//!   ni observateur, ni périphérique.
//! - **Ouverture du périphérique.** Un `play` qui doit ouvrir le périphérique publie `loading`
//!   tout de suite et ne tient pas le verrou du moteur pendant l'ouverture (`state` répond) ;
//!   un geste qui coupe le son pendant l'ouverture annule ce `play` (rien ne démarre). `warm`
//!   (commande de production, sans prise) préouvre ; un flux sans lecture depuis 30 s est
//!   relâché, le `play` suivant rouvre.
//! - **Notification.** `notify(done | error)` ne demande aucune prise et préouvre comme `warm`.
//!   La voix signal se mélange après les fondus, sans changer la position ni produire `ended`.
//!   Un nouveau déclenchement remplace le motif au prochain rappel ; `signalFrames` compte ses
//!   trames (y compris les silences entre notes), comme les autres compteurs de l'état.

use std::path::Path;
use std::sync::atomic::Ordering;
use std::sync::{Arc, Condvar, Mutex, OnceLock, Weak};
use std::time::Duration;

use serde::Serialize;

use super::listen_session::ListenSession;
use super::witness::{WitnessBackend, WitnessSummary};
use super::{
    AudioOutput, Direction, LoadOutcome, OutputBackend, OutputError, OutputState, PcmSession,
    ReturnTo,
};

pub(crate) use super::journal::AudioOutputEvent;

/// Pas du fil observateur : en lecture ou en chargement, puis au repos.
const WATCH_BUSY: Duration = Duration::from_millis(50);
const WATCH_IDLE: Duration = Duration::from_millis(200);

/// Destination des événements (Tauri en production, un collecteur dans les tests).
pub(crate) trait StateSink: Send + Sync + 'static {
    fn emit(&self, event: AudioOutputEvent);
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Claimed {
    /// Le jeton demandé.
    pub load_id: String,
    /// Faux : jeton déjà utilisé (courant, clos ou remplacé), rien n'a été coupé ni pris.
    pub applied: bool,
    pub revision: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Reply {
    /// Faux : la prise est périmée ou close, le geste n'a eu aucun effet.
    pub applied: bool,
    pub revision: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Opened {
    /// Vrai : une prise plus récente (ou une fermeture) a annulé l'ouverture.
    pub superseded: bool,
    pub duration_frames: u64,
    pub duration_exact: bool,
    pub revision: u64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct StateReply {
    pub revision: u64,
    pub state: OutputState,
}

struct Engine {
    output: Arc<AudioOutput>,
    sink: Arc<dyn StateSink>,
    /// Un seul émetteur à la fois : l'ordre du journal est l'ordre d'émission.
    flush_gate: Mutex<()>,
    witness: Option<WitnessBackend>,
}

impl Engine {
    /// Émet, hors verrou du moteur, ce que le journal a capturé.
    fn flush(&self) {
        let _gate = self.flush_gate.lock().unwrap_or_else(|p| p.into_inner());
        while let Some(event) = self.output.pop_event() {
            self.sink.emit(event);
        }
    }
}

/// Réveil de l'observateur : le moteur le signale quand son état change sans geste.
#[derive(Default)]
struct Wake {
    pending: Mutex<bool>,
    signal: Condvar,
}

impl Wake {
    fn raise(&self) {
        *self.pending.lock().unwrap_or_else(|p| p.into_inner()) = true;
        self.signal.notify_one();
    }

    fn wait(&self, timeout: Duration) {
        let mut pending = self.pending.lock().unwrap_or_else(|p| p.into_inner());
        if !*pending {
            pending = self
                .signal
                .wait_timeout(pending, timeout)
                .unwrap_or_else(|p| p.into_inner())
                .0;
        }
        *pending = false;
    }
}

/// Fil observateur : capture les transitions sans geste (fin naturelle du son, interruption,
/// panne) et la position fraîche en lecture.
fn watch(engine: Weak<Engine>, wake: Arc<Wake>) {
    loop {
        let Some(strong) = engine.upgrade() else {
            return;
        };
        let busy = strong.output.tick();
        strong.flush();
        drop(strong);
        wake.wait(if busy { WATCH_BUSY } else { WATCH_IDLE });
    }
}

type Factory = Box<dyn FnOnce() -> (Arc<dyn OutputBackend>, Option<WitnessBackend>) + Send>;

pub(crate) struct Transport {
    factory: Mutex<Option<Factory>>,
    guard: bool,
    sink: Arc<dyn StateSink>,
    engine: OnceLock<Arc<Engine>>,
}

impl Transport {
    /// Rien n'est créé ici : le pilote, le producteur et les fils naissent au premier `claim`.
    pub(crate) fn new(identifier: &str, sink: Arc<dyn StateSink>) -> Self {
        let identifier = identifier.to_owned();
        Self::with_factory(
            Box::new(move || super::select_engine(&identifier)),
            true,
            sink,
        )
    }

    pub(crate) fn with_factory(factory: Factory, guard: bool, sink: Arc<dyn StateSink>) -> Self {
        Self {
            factory: Mutex::new(Some(factory)),
            guard,
            sink,
            engine: OnceLock::new(),
        }
    }

    #[cfg(test)]
    pub(crate) fn is_started(&self) -> bool {
        self.engine.get().is_some()
    }

    fn started(&self) -> Option<&Arc<Engine>> {
        self.engine.get()
    }

    fn start(&self) -> &Arc<Engine> {
        self.engine.get_or_init(|| {
            let factory = self
                .factory
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .take()
                .expect("fabrique du moteur");
            let (backend, witness) = factory();
            let engine = Arc::new(Engine {
                output: AudioOutput::with_guard(backend, self.guard),
                sink: self.sink.clone(),
                flush_gate: Mutex::new(()),
                witness,
            });
            let weak = Arc::downgrade(&engine);
            let wake = Arc::new(Wake::default());
            let raised = wake.clone();
            engine.output.on_change(Arc::new(move || raised.raise()));
            std::thread::Builder::new()
                .name("audio-output-events".into())
                .spawn(move || watch(weak, wake))
                .expect("audio output observer thread");
            engine
        })
    }

    /// Prend la main avec le jeton `load_id` pour la webview `owner` (voir le contrat).
    pub(crate) fn claim_for(&self, load_id: &str, owner: &str) -> Claimed {
        let engine = self.start();
        let (applied, revision) = engine.output.claim(load_id, owner);
        engine.flush();
        Claimed {
            load_id: load_id.to_owned(),
            applied,
            revision,
        }
    }

    /// `claim_for` sans propriétaire (banc, essais).
    pub(crate) fn claim(&self, load_id: &str) -> Claimed {
        self.claim_for(load_id, "")
    }

    /// La page de la webview `owner` se (re)charge : sa prise, si elle est ouverte, est coupée
    /// et libérée. Ne démarre pas le moteur. Rend vrai si une prise a été libérée.
    pub(crate) fn release_owner(&self, owner: &str) -> bool {
        let Some(engine) = self.started() else {
            return false;
        };
        let released = engine.output.release_owner(owner).is_some();
        engine.flush();
        released
    }

    /// Banc : prend la main avec un jeton neuf.
    pub(crate) fn claim_next(&self) -> Claimed {
        let load_id = uuid::Uuid::new_v4().to_string();
        self.claim(&load_id)
    }

    /// Ouvre `path` pour la prise `load_id` : lecture de l'en-tête, préparation du décodeur.
    pub(crate) fn open_file(
        &self,
        load_id: &str,
        path: &Path,
        ffmpeg: &Path,
    ) -> Result<Opened, OutputError> {
        self.open_with(load_id, |cancelled, kill| {
            ListenSession::open(path, ffmpeg, kill.files, cancelled)
                .map(|session| Box::new(session) as Box<dyn PcmSession>)
        })
    }

    /// Une entrée d'archive (lue par tube) ou un fichier de consultation (lu comme
    /// `open_file`, sur le chemin admis) : même politique d'ouverture que le fichier.
    pub(crate) fn open_entry(
        &self,
        load_id: &str,
        resolved: super::entry_session::Resolved,
        ffmpeg: &Path,
    ) -> Result<Opened, OutputError> {
        use super::entry_session::{EntrySession, Resolved};
        self.open_with(load_id, |cancelled, kill| match resolved {
            Resolved::File(path) => ListenSession::open(&path, ffmpeg, kill.files, cancelled)
                .map(|session| Box::new(session) as Box<dyn PcmSession>),
            Resolved::Entry { source, label } => {
                EntrySession::open(source, label, ffmpeg, kill, cancelled)
                    .map(|session| Box::new(session) as Box<dyn PcmSession>)
            }
        })
    }

    /// Politique d'ouverture : en-tête lu hors verrou sous l'annulation de la prise,
    /// puis installation seulement si la prise est toujours la courante.
    fn open_with(
        &self,
        load_id: &str,
        open: impl FnOnce(
            &std::sync::atomic::AtomicBool,
            super::kill::KillSwitch,
        ) -> Result<Box<dyn PcmSession>, OutputError>,
    ) -> Result<Opened, OutputError> {
        let Some(engine) = self.started() else {
            return Ok(self.superseded(None));
        };
        let Some((cancelled, kill, _opening)) = engine.output.lease_tools(load_id) else {
            return Ok(self.superseded(Some(engine)));
        };
        let session = match open(&cancelled, kill) {
            Ok(session) => session,
            Err(error) => {
                // Une fermeture ou une prise reprise pendant la lecture de l'en-tête n'est
                // pas un fichier illisible.
                return if cancelled.load(Ordering::Acquire)
                    || engine.output.lease_tools(load_id).is_none()
                {
                    Ok(self.superseded(Some(engine)))
                } else {
                    Err(error)
                };
            }
        };
        self.install(load_id, session)
    }

    /// Installe une session pour la prise `load_id` (tests : sessions factices).
    pub(crate) fn install(
        &self,
        load_id: &str,
        session: Box<dyn PcmSession>,
    ) -> Result<Opened, OutputError> {
        let Some(engine) = self.started() else {
            return Ok(self.superseded(None));
        };
        let result = engine.output.load_for(load_id, session);
        engine.flush();
        match result {
            Ok(LoadOutcome::Installed {
                revision,
                duration_frames,
                duration_exact,
            }) => Ok(Opened {
                superseded: false,
                duration_frames,
                duration_exact,
                revision,
            }),
            Ok(LoadOutcome::Superseded) => Ok(self.superseded(Some(engine))),
            Err(error) => {
                if engine.output.lease_tools(load_id).is_none() {
                    Ok(self.superseded(Some(engine)))
                } else {
                    Err(error)
                }
            }
        }
    }

    fn superseded(&self, engine: Option<&Arc<Engine>>) -> Opened {
        Opened {
            superseded: true,
            duration_frames: 0,
            duration_exact: false,
            revision: engine.map_or(0, |engine| engine.output.revision()),
        }
    }

    /// Un geste de la prise `load_id` ; le journal est émis après coup, hors verrou.
    fn gesture(
        &self,
        act: impl FnOnce(&AudioOutput) -> Result<Option<u64>, OutputError>,
    ) -> Result<Reply, OutputError> {
        let Some(engine) = self.started() else {
            return Ok(Reply {
                applied: false,
                revision: 0,
            });
        };
        let result = act(&engine.output);
        engine.flush();
        result.map(|applied| Reply {
            applied: applied.is_some(),
            revision: applied.unwrap_or_else(|| engine.output.revision()),
        })
    }

    pub(crate) fn play(&self, load_id: &str, from: Option<u64>) -> Result<Reply, OutputError> {
        self.gesture(|output| output.play_for(load_id, from))
    }

    /// Navette : voir `AudioOutput::shuttle_for`.
    pub(crate) fn shuttle(
        &self,
        load_id: &str,
        direction: Direction,
        rate: u32,
        from: Option<u64>,
    ) -> Result<Reply, OutputError> {
        self.gesture(|output| output.shuttle_for(load_id, direction, rate, from))
    }

    /// Plage `[from, to)` : voir `AudioOutput::play_range_for`.
    pub(crate) fn play_range(
        &self,
        load_id: &str,
        from: u64,
        to: u64,
        return_to: ReturnTo,
    ) -> Result<Reply, OutputError> {
        self.gesture(|output| output.play_range_for(load_id, from, to, return_to))
    }

    /// Remplace la session de la prise (voir `AudioOutput::update_for`). La préparation attend
    /// hors de tout verrou du moteur : à appeler depuis un fil de travail.
    pub(crate) fn update_session(
        &self,
        load_id: &str,
        session: Box<dyn PcmSession>,
    ) -> Result<Reply, OutputError> {
        self.gesture(|output| output.update_for(load_id, session))
    }

    /// La prise `load_id` est la courante : une commande évite alors de construire une session
    /// pour rien.
    pub(crate) fn holds(&self, load_id: &str) -> bool {
        self.started()
            .is_some_and(|engine| engine.output.lease_tools(load_id).is_some())
    }

    /// Réponse d'une ouverture dont la prise est périmée.
    pub(crate) fn lost_open(&self) -> Opened {
        self.superseded(self.started())
    }

    /// Réponse d'un geste dont la prise est périmée.
    pub(crate) fn lost_reply(&self) -> Reply {
        Reply {
            applied: false,
            revision: self.started().map_or(0, |engine| engine.output.revision()),
        }
    }

    pub(crate) fn pause(&self, load_id: &str) -> Result<Reply, OutputError> {
        self.gesture(|output| Ok(output.pause_for(load_id)))
    }

    pub(crate) fn seek(&self, load_id: &str, frame: u64) -> Result<Reply, OutputError> {
        self.gesture(|output| output.seek_for(load_id, frame))
    }

    pub(crate) fn stop(&self, load_id: &str) -> Result<Reply, OutputError> {
        self.gesture(|output| Ok(output.stop_for(load_id)))
    }

    pub(crate) fn unload(&self, load_id: &str) -> Result<Reply, OutputError> {
        self.gesture(|output| Ok(output.unload_for(load_id)))
    }

    /// État de la prise `load_id` avec sa révision ; `None` si elle est périmée, close, ou si
    /// le moteur n'a pas démarré.
    pub(crate) fn state(&self, load_id: &str) -> Option<StateReply> {
        let engine = self.started()?;
        let reply = engine
            .output
            .snapshot(load_id)
            .map(|(revision, state)| StateReply { revision, state });
        engine.flush();
        reply
    }

    /// Ouvre la sortie sans jouer (survol d'un champ, banc) ; démarre le moteur si besoin.
    pub(crate) fn warm(&self) -> Result<(), OutputError> {
        self.start().output.warm()
    }

    pub(crate) fn play_notification(
        &self,
        notification: super::signal::Notification,
    ) -> Result<(), OutputError> {
        self.start().output.play_notification(notification)
    }

    /// Essais : de quoi annuler et tuer ce que la prise lance.
    #[cfg(test)]
    pub(crate) fn lease_tools(
        &self,
        load_id: &str,
    ) -> Option<(
        Arc<std::sync::atomic::AtomicBool>,
        crate::services::audio_workshop::render::KillSwitch,
    )> {
        self.started()?
            .output
            .lease_tools(load_id)
            .map(|(cancelled, kill, _)| (cancelled, kill.files))
    }

    /// Registre complet pour vérifier la récolte des lecteurs d'archive.
    #[cfg(test)]
    pub(super) fn entry_kill(&self, load_id: &str) -> Option<super::kill::KillSwitch> {
        self.started()?
            .output
            .lease_tools(load_id)
            .map(|(_, kill, _)| kill)
    }

    /// Résumé de la sortie témoin (profil E2E seulement) ; `reset` ouvre une fenêtre fraîche.
    pub(crate) fn witness_summary(&self, reset: bool) -> Option<WitnessSummary> {
        self.started()?
            .witness
            .as_ref()
            .map(|witness| witness.summary(reset))
    }
}
