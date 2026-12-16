//! Récupération au lancement : finalise les journaux de prise orphelins.
//!
//! Un journal est orphelin quand aucune prise de ce processus ne l'écrit ou ne
//! le finalise : l'application s'est arrêtée en cours de prise, ou pendant la
//! finalisation. Chaque journal est finalisé dans son propre dossier, donc là
//! où la prise était destinée (espace de travail, dossier du projet ou session
//! temporaire). Un journal finalisé est supprimé : une seconde passe ne trouve
//! rien et ne republie rien.
use std::fs;
use std::path::{Path, PathBuf};

use super::finalize::{finalize_locked, is_part_name, part_journal_path, PcmProcessor};
use super::journal::{is_journal_name, open_locked, system_free_space};
use crate::services::catalogue::files::publish::no_replace;
use crate::support::paths::canonical_or_unchanged;

/// Résultat d'une passe de récupération.
#[derive(Debug, Default)]
pub(crate) struct RecoveryReport {
    /// Fichiers FLAC publiés à partir de journaux orphelins.
    pub recovered: Vec<PathBuf>,
    /// Journaux conservés faute de pouvoir les finaliser (message, journal).
    pub failed: Vec<(PathBuf, String)>,
}

/// Dossiers d'enregistrements à parcourir sous une racine d'espace de travail
/// ou de session : `enregistrements/` et ses sous-dossiers de projet directs.
pub(crate) fn recording_dirs_under(root: &Path) -> Vec<PathBuf> {
    // Forme canonique : un journal de projet est rangé sous le dossier validé (liens
    // résolus) ; balayer sous la même forme rend des chemins comparables au sien, même si
    // l'emplacement de travail est réglé sur un lien (macOS : /var → /private/var).
    let base = canonical_or_unchanged(root.join("enregistrements"));
    let mut dirs = vec![base.clone()];
    if let Ok(entries) = fs::read_dir(&base) {
        let mut children: Vec<PathBuf> = entries
            .flatten()
            .map(|entry| entry.path())
            .filter(|path| path.is_dir())
            .collect();
        children.sort();
        dirs.extend(children);
    }
    dirs
}

/// Finalise les journaux orphelins des dossiers donnés (ordre stable).
///
/// `processor` fournit un traitement neuf par enregistrement : une prise
/// récupérée reçoit le même nettoyage qu'une prise terminée normalement.
/// Un journal tenu par une prise vivante ou par une autre récupération (verrou
/// exclusif) est laissé de côté.
pub(crate) fn recover_orphan_recordings(
    dirs: &[PathBuf],
    processor: &mut dyn FnMut() -> Box<dyn PcmProcessor>,
) -> RecoveryReport {
    let mut report = RecoveryReport::default();
    let free_space = system_free_space();
    for dir in dirs {
        let Ok(entries) = fs::read_dir(dir) else {
            continue;
        };
        let mut paths: Vec<PathBuf> = entries.flatten().map(|entry| entry.path()).collect();
        paths.sort();
        for path in paths {
            let Some(name) = path.file_name().and_then(|name| name.to_str()) else {
                continue;
            };
            if is_part_name(name) {
                // Un FLAC en cours dont le journal a disparu est un reste de
                // plantage ; tant que son journal existe, la finalisation le gère.
                if part_journal_path(&path).is_none_or(|journal| !journal.exists()) {
                    let _ = fs::remove_file(&path);
                }
                continue;
            }
            if !is_journal_name(name) || !path.is_file() {
                continue;
            }
            let file = match open_locked(&path) {
                Ok(Some(file)) => file,
                Ok(None) => continue,
                Err(error) => {
                    report.failed.push((
                        path,
                        super::journal::failure(
                            crate::support::user_message::codes::AUDIO_RECORDING_JOURNAL_FAILED,
                            error,
                        ),
                    ));
                    continue;
                }
            };
            let mut processor = processor();
            match finalize_locked(file, &path, &mut *processor, &free_space, &no_replace_dyn) {
                Ok(published) => report.recovered.push(published.path),
                Err(message) => {
                    // Un journal vide a déjà été supprimé : rien à signaler.
                    if path.exists() {
                        report.failed.push((path, message));
                    }
                }
            }
        }
    }
    report
}

fn no_replace_dyn(from: &Path, to: &Path) -> Result<(), crate::support::user_message::UserMessage> {
    no_replace(from, to)
}
