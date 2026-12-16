//! Récupération des enregistrements interrompus, et compte rendu à l'utilisateur.
//!
//! Deux temps, parce que l'application ne connaît pas l'emplacement de travail au
//! lancement (réglage de l'interface) :
//! 1. au lancement, avant la purge des sessions de cache, les journaux des sessions
//!    sont finalisés. Une prise récupérée n'a jamais été validée par « Utiliser » : aucun
//!    projet ne la référence. Son FLAC passe donc toujours dans un dossier durable de
//!    l'application (« jamais perdu » : une session peut être purgée ou refusée) ;
//! 2. quand l'interface connaît son emplacement de travail, elle demande le compte
//!    rendu : les journaux de l'emplacement sont finalisés (chacun dans son dossier,
//!    donc chez son projet), les FLAC du dossier durable y sont rangés, et le tout est
//!    rendu **une seule fois** (le compte rendu est consommé).
//!
//! Un journal illisible (en-tête inconnu) est signalé une fois puis renommé pour ne plus
//! être retraité ; il reste sur le disque. Un journal qui échoue pour une raison passagère
//! (disque plein) reste en place et sera signalé au lancement suivant.
use crate::services::project_files::{
    is_preview_take_name, move_take, recording_dirs_under, recover_orphan_recordings, rename_take,
    Denoise, RecoveryReport,
};
use crate::support::user_message::{codes, UserMessage};
use serde::Serialize;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Condvar, Mutex};
use std::time::Duration;

/// Dossier durable (sous les données de l'application) des FLAC récupérés dans une
/// session vouée à la purge, en attendant d'être rangés dans l'emplacement de travail.
pub(crate) const RECOVERED_DIR: &str = "recordings-recovered";
const UNREADABLE_SUFFIX: &str = "illisible";
/// Sous-dossier du dossier durable où vont les prises déjà signalées sans emplacement de travail.
const REPORTED_DIR: &str = "signalees";

#[derive(Default)]
struct Pending {
    files: Vec<PathBuf>,
    unreadable: Vec<String>,
    failed: Vec<Failed>,
    /// Journaux en échec déjà signalés par ce processus (pas de répétition).
    reported: std::collections::HashSet<PathBuf>,
}

#[derive(Clone, Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Failed {
    pub name: String,
    pub message: UserMessage,
}

/// État partagé entre le lancement (fil de purge) et la commande de compte rendu.
#[derive(Clone, Default)]
pub(crate) struct RecoveryState {
    pending: Arc<Mutex<Pending>>,
    /// Une seule passe à la fois (deux demandes simultanées ne finalisent rien deux fois).
    gate: Arc<Mutex<()>>,
    /// Vrai tant que la récupération des sessions du lancement n'est pas terminée : le
    /// compte rendu l'attend, sans quoi il pourrait être consommé avant elle.
    sessions_running: Arc<(Mutex<bool>, Condvar)>,
}

impl RecoveryState {
    /// À appeler avant de lancer le fil de récupération des sessions.
    pub(crate) fn expect_sessions(&self) {
        *self
            .sessions_running
            .0
            .lock()
            .unwrap_or_else(|p| p.into_inner()) = true;
    }

    pub(crate) fn finish_sessions(&self) {
        *self
            .sessions_running
            .0
            .lock()
            .unwrap_or_else(|p| p.into_inner()) = false;
        self.sessions_running.1.notify_all();
    }

    /// Exécute `work` une fois la récupération des sessions du lancement terminée : une
    /// session ne disparaît jamais pendant qu'on en sort une prise.
    pub(crate) fn after_sessions<T>(&self, work: impl FnOnce() -> T) -> T {
        self.wait_sessions();
        work()
    }

    fn wait_sessions(&self) {
        let (running, signal) = &*self.sessions_running;
        let mut running = running.lock().unwrap_or_else(|p| p.into_inner());
        let deadline = std::time::Instant::now() + Duration::from_secs(300);
        while *running {
            let left = deadline.saturating_duration_since(std::time::Instant::now());
            if left.is_zero() {
                return;
            }
            running = signal
                .wait_timeout(running, left)
                .unwrap_or_else(|p| p.into_inner())
                .0;
        }
    }
}

#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RecoveredTake {
    pub name: String,
    pub path: String,
    /// Dossier de projet qui garde la prise, s'il y en a un.
    pub folder: Option<String>,
    /// Gardée dans le dossier de l'application (aucun emplacement de travail connu).
    pub in_app: bool,
    /// Dossier qui contient le fichier.
    pub dir: String,
}

/// Ce qu'on montre à l'utilisateur, une seule fois.
#[derive(Clone, Debug, Default, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RecoveryNotice {
    pub recovered: Vec<RecoveredTake>,
    /// Noms des sauvegardes illisibles, conservées à côté.
    pub unreadable: Vec<String>,
    pub failed: Vec<Failed>,
}

fn file_name(path: &Path) -> String {
    path.file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_default()
}

fn recover(dirs: &[PathBuf]) -> RecoveryReport {
    recover_orphan_recordings(dirs, &mut || Box::new(Denoise::new()))
}

/// Finalise les journaux des dossiers, puis donne un nom visible aux prises qui portent
/// encore le nom provisoire caché (prise récupérée d'un journal, ou aperçu resté là après
/// un plantage). Renvoie les prises récupérées (chemins visibles). `live` : l'aperçu d'une
/// prise en cours de cette session, jamais touché.
fn recover_and_surface(
    dirs: &[PathBuf],
    live: Option<&Path>,
    pending: &mut Pending,
) -> Vec<PathBuf> {
    let report = recover(dirs);
    sort_failures(&report, pending);
    // Même forme que les chemins balayés (`recording_dirs_under`), quel que soit le chemin
    // par lequel la prise vivante a été ouverte.
    let live = live.map(|live| crate::support::paths::canonical_or_unchanged(live.to_path_buf()));
    let mut found: Vec<PathBuf> = report
        .recovered
        .into_iter()
        .filter(|path| !is_preview_take_name(&file_name(path)))
        .collect();
    for dir in dirs {
        let Ok(entries) = fs::read_dir(dir) else {
            continue;
        };
        let mut hidden: Vec<PathBuf> = entries
            .flatten()
            .map(|entry| entry.path())
            .filter(|path| path.is_file() && is_preview_take_name(&file_name(path)))
            .collect();
        hidden.sort();
        for path in hidden {
            if live.as_ref().is_some_and(|live| *live == path) {
                continue;
            }
            let visible = format!(
                "enregistrement-récupéré-{}.flac",
                &uuid::Uuid::new_v4().simple().to_string()[..6]
            );
            match rename_take(&path, &visible) {
                Ok(renamed) => found.push(renamed),
                Err(error) => {
                    log::warn!(target: "recording", "Recovered recording could not be renamed: {error}");
                    found.push(path);
                }
            }
        }
    }
    found
}

/// Range les échecs : un journal illisible est renommé (signalé une fois), les autres
/// restent en place.
fn sort_failures(report: &RecoveryReport, pending: &mut Pending) {
    for (path, message) in &report.failed {
        let message = UserMessage::from(message.clone());
        if message.code == codes::AUDIO_RECORDING_JOURNAL_UNREADABLE {
            let mut renamed = path.clone().into_os_string();
            renamed.push(format!(".{UNREADABLE_SUFFIX}"));
            if fs::rename(path, &renamed).is_ok() {
                pending.unreadable.push(file_name(path));
                continue;
            }
        }
        if pending.reported.insert(path.clone()) {
            pending.failed.push(Failed {
                name: file_name(path),
                message,
            });
        }
    }
}

/// Temps 1 : au lancement, avant la purge des sessions.
pub(crate) fn recover_sessions(state: &RecoveryState, sessions_root: &Path, durable_dir: &Path) {
    struct Finish<'a>(&'a RecoveryState);
    impl Drop for Finish<'_> {
        fn drop(&mut self) {
            self.0.finish_sessions();
        }
    }
    let _finish = Finish(state);
    let _gate = state.gate.lock().unwrap_or_else(|p| p.into_inner());
    let mut sessions: Vec<PathBuf> = fs::read_dir(sessions_root)
        .map(|entries| {
            entries
                .flatten()
                .map(|entry| entry.path())
                .filter(|path| {
                    path.is_dir()
                        && file_name(path)
                            .starts_with(crate::support::temp::SESSION_WORKSPACE_PREFIX)
                })
                .collect()
        })
        .unwrap_or_default();
    sessions.sort();
    let dirs: Vec<PathBuf> = sessions
        .iter()
        .flat_map(|session| recording_dirs_under(session))
        .collect();

    let mut pending = state.pending.lock().unwrap_or_else(|p| p.into_inner());
    for found in recover_and_surface(&dirs, None, &mut pending) {
        // Toujours à l'abri : la session peut être purgée, ou sa reprise refusée.
        match move_take(&found, durable_dir) {
            Ok(moved) => pending.files.push(moved),
            Err(error) => {
                log::warn!(target: "recording", "Recovered recording could not leave its session: {error}");
                pending.files.push(found);
            }
        }
    }
    // Restes d'un rangement qui n'avait pas abouti au lancement précédent.
    if let Ok(entries) = fs::read_dir(durable_dir) {
        let mut left: Vec<PathBuf> = entries
            .flatten()
            .map(|entry| entry.path())
            .filter(|path| path.is_file() && path.extension().is_some_and(|ext| ext == "flac"))
            .collect();
        left.sort();
        for path in left {
            if !pending.files.contains(&path) {
                pending.files.push(path);
            }
        }
    }
}

fn describe(path: &Path, durable_dir: &Path) -> RecoveredTake {
    let parent = path.parent();
    let folder = parent
        .filter(|dir| {
            dir.parent().is_some_and(|grand| {
                grand
                    .file_name()
                    .is_some_and(|name| name == "enregistrements")
            })
        })
        .map(file_name);
    RecoveredTake {
        name: file_name(path),
        path: crate::support::paths::path_for_frontend(path),
        folder,
        in_app: path.starts_with(durable_dir),
        dir: parent
            .map(crate::support::paths::path_for_frontend)
            .unwrap_or_default(),
    }
}

/// Temps 2 : compte rendu consommé. Finalise les journaux de l'emplacement de travail,
/// y range les FLAC du dossier durable, puis vide l'état. Sans emplacement de travail, les
/// prises du dossier durable sont signalées une fois, avec leur dossier, puis mises à part
/// pour ne plus revenir à chaque lancement.
pub(crate) fn take_notice(
    state: &RecoveryState,
    workspace: Option<&Path>,
    durable_dir: &Path,
    live: Option<&Path>,
) -> RecoveryNotice {
    state.wait_sessions();
    let _gate = state.gate.lock().unwrap_or_else(|p| p.into_inner());
    let mut notice = RecoveryNotice::default();
    let mut pending = state.pending.lock().unwrap_or_else(|p| p.into_inner());

    if let Some(workspace) = workspace {
        let found = recover_and_surface(&recording_dirs_under(workspace), live, &mut pending);
        pending.files.extend(found);
    }
    let mut files = std::mem::take(&mut pending.files);
    for file in &mut files {
        if !file.starts_with(durable_dir) {
            continue;
        }
        let moved = match workspace {
            Some(workspace) => move_take(file, &workspace.join("enregistrements")),
            None => move_take(file, &durable_dir.join(REPORTED_DIR)),
        };
        match moved {
            Ok(moved) => *file = moved,
            Err(error) => log::warn!(
                target: "recording",
                "Recovered recording stays in the application folder: {error}"
            ),
        }
    }
    notice.recovered = files
        .iter()
        .map(|path| describe(path, durable_dir))
        .collect();
    notice.unreadable = std::mem::take(&mut pending.unreadable);
    notice.failed = std::mem::take(&mut pending.failed);
    notice
}
