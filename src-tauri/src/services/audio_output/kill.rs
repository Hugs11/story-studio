//! Registre d'arrêt d'une prise : processus de l'atelier (écoute de fichier, rendu de
//! recette), copies de travail et sessions suivies, décodeurs à tube (entrées d'archive).
//!
//! Contrat, le même pour les deux registres : sous le verrou de contrôle du moteur, une
//! coupure ne fait que **lever l'arrêt et tuer** ; elle n'attend aucun processus et ne
//! joint aucun fil. La récolte (attente du processus, jonction de ses fils) revient à son
//! propriétaire, hors verrou : le fil producteur pour une session, le fil de la commande
//! pour une ouverture. Un lecteur d'archive bloqué dans une E/S que la mort de ffmpeg ne
//! débloque pas (partage réseau muet, disque en veille) est confié à un fil de récolte
//! détaché : il ne retient ni le producteur ni aucune autre source.
//!
//! Acquittement d'`unload` après récolte : chaque entrée signale sa récolte
//! ([`Reapable::mark_reaped`], [`Reaped::mark`]) et [`KillSwitch::wait_released`] l'attend,
//! **hors** du verrou de contrôle.
use std::io;
use std::process::{Child, ExitStatus};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, Weak};
use std::time::{Duration, Instant};

use crate::services::audio_workshop::render::Reaped;

fn lock<T>(value: &Mutex<T>) -> MutexGuard<'_, T> {
    value.lock().unwrap_or_else(|error| error.into_inner())
}

/// Portée d'une coupure.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Cut {
    /// Nouvelle génération de la même prise (pause, saut, Play, chargement) : tout meurt,
    /// sauf le décodeur préparé ([`Reapable::set_prepared`]) qui attend le premier Play.
    Generation,
    /// Prise révoquée (unload, éviction, fermeture du moteur) : tout meurt.
    Lease,
}

#[derive(Clone, Default)]
pub(crate) struct KillSwitch {
    pub(crate) files: crate::services::audio_workshop::render::KillSwitch,
    pipes: Arc<Mutex<Vec<Weak<Reapable>>>>,
    /// Sessions de la prise : leur fin (le producteur les lâche) signale leur récolte.
    sessions: Arc<Mutex<Vec<Weak<Reaped>>>>,
}

/// Une ouverture commencée sous le verrou de contrôle doit finir avant l'acquittement.
pub(crate) struct Opening(Arc<Reaped>);

impl Drop for Opening {
    fn drop(&mut self) {
        self.0.mark();
    }
}

impl KillSwitch {
    pub(crate) fn track_opening(&self) -> Opening {
        let reaped = Arc::new(Reaped::default());
        self.track_session(&reaped);
        Opening(reaped)
    }

    /// Lève l'arrêt et tue, sans attendre ni joindre. Le registre n'est tenu que le temps
    /// d'en copier la liste : un décodeur qui s'enregistre ensuite revérifie son annulation.
    pub(crate) fn cut(&self, cut: Cut) {
        if cut == Cut::Lease {
            self.files.close();
        } else {
            self.files.kill_all();
        }
        let pipes: Vec<_> = lock(&self.pipes).iter().filter_map(Weak::upgrade).collect();
        for pipe in pipes {
            if cut == Cut::Lease || !pipe.prepared() {
                pipe.kill();
            }
        }
    }

    /// Enregistre un décodeur lancé hors de ce verrou. L'appelant revérifie ensuite son
    /// annulation : une coupure qui a copié la liste avant cet ajout a levé l'annulation avant.
    pub(crate) fn register(&self, pipe: &Arc<Reapable>) {
        let mut pipes = lock(&self.pipes);
        pipes.retain(|pipe| pipe.strong_count() > 0);
        pipes.push(Arc::downgrade(pipe));
    }

    /// Suit une session de la prise (voir `session::Tracked`).
    pub(crate) fn track_session(&self, reaped: &Arc<Reaped>) {
        let mut sessions = lock(&self.sessions);
        sessions.retain(|session| session.strong_count() > 0);
        sessions.push(Arc::downgrade(reaped));
    }

    /// Attend, hors de tout verrou du moteur, que chaque décodeur et processus enregistré
    /// soit récolté (processus attendu, fils joints, copie finie). Faux si le délai passe.
    #[cfg(test)]
    pub(crate) fn wait_reaped(&self, timeout: Duration) -> bool {
        self.reaped_by(Instant::now() + timeout)
    }

    fn reaped_by(&self, deadline: Instant) -> bool {
        let pipes: Vec<_> = lock(&self.pipes).iter().filter_map(Weak::upgrade).collect();
        pipes.iter().all(|pipe| pipe.reaped.wait(deadline)) && self.files.wait_reaped(deadline)
    }

    /// Prise révoquée : attend que le producteur ait lâché ses sessions (ce qu'elles tenaient
    /// est alors enregistré ici), puis `wait_reaped`. Faux si le délai passe avant.
    pub(crate) fn wait_released(&self, timeout: Duration) -> bool {
        let deadline = Instant::now() + timeout;
        let sessions: Vec<_> = lock(&self.sessions)
            .iter()
            .filter_map(Weak::upgrade)
            .collect();
        sessions.iter().all(|session| session.wait(deadline)) && self.reaped_by(deadline)
    }

    #[cfg(test)]
    pub(crate) fn pipes(&self) -> Vec<Arc<Reapable>> {
        lock(&self.pipes).iter().filter_map(Weak::upgrade).collect()
    }
}

/// Ce qu'une coupure peut faire d'un décodeur sans jamais attendre : lever son arrêt, tuer
/// son processus. Le processus n'est verrouillé que pour `kill` et `try_wait`, deux appels
/// qui ne bloquent pas.
pub(crate) struct Reapable {
    stop: Arc<AtomicBool>,
    child: Mutex<Child>,
    /// Préparé et au repos jusqu'au premier Play : épargné par une coupure de génération,
    /// tué par une révocation. Exemption explicite, sans seuil de temps.
    prepared: AtomicBool,
    reaped: Reaped,
}

impl Reapable {
    pub(crate) fn new(child: Child) -> Arc<Self> {
        Arc::new(Self {
            stop: Arc::new(AtomicBool::new(false)),
            child: Mutex::new(child),
            prepared: AtomicBool::new(false),
            reaped: Reaped::default(),
        })
    }

    /// Indicateur d'arrêt partagé avec le fil lecteur.
    pub(crate) fn stop_flag(&self) -> Arc<AtomicBool> {
        self.stop.clone()
    }

    pub(crate) fn kill(&self) {
        self.stop.store(true, Ordering::Release);
        let _ = lock(&self.child).kill();
    }

    /// Vrai dès qu'une coupure ou une fermeture l'a tué : il ne sert plus au premier Play.
    pub(crate) fn killed(&self) -> bool {
        self.stop.load(Ordering::Acquire)
    }

    pub(crate) fn try_wait(&self) -> io::Result<Option<ExitStatus>> {
        lock(&self.child).try_wait()
    }

    #[cfg(test)]
    pub(crate) fn id(&self) -> u32 {
        lock(&self.child).id()
    }

    /// Propriétaire seulement : marque (ou démarque, au premier rendu) le décodeur préparé.
    pub(crate) fn set_prepared(&self, prepared: bool) {
        self.prepared.store(prepared, Ordering::Release);
    }

    pub(super) fn prepared(&self) -> bool {
        self.prepared.load(Ordering::Acquire)
    }

    /// Propriétaire seulement, hors de tout verrou du moteur : tue puis attend le processus.
    pub(crate) fn kill_and_wait(&self) -> Option<ExitStatus> {
        self.kill();
        loop {
            match self.try_wait() {
                Ok(Some(status)) => return Some(status),
                Ok(None) => std::thread::sleep(Duration::from_millis(1)),
                Err(_) => return None,
            }
        }
    }

    /// Propriétaire seulement : processus attendu et fils joints.
    pub(crate) fn mark_reaped(&self) {
        self.reaped.mark();
    }

    #[cfg(test)]
    pub(crate) fn is_reaped(&self) -> bool {
        self.reaped.is_marked()
    }
}
