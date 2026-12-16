//! Journal d'une publication et reprise après interruption.

use std::fs;
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::AtomicBool;

use serde::{Deserialize, Serialize};

use crate::services::project_files::{audio_edit_dir_for, audio_edit_sidecar_path};

use super::identity::FileIdentity;

const JOURNAL_SUFFIX: &str = ".publish.json";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) enum Kind {
    Validation,
    Extract,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) enum Stage {
    Rendering,
    Published,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Journal {
    version: u32,
    output: String,
    partial: String,
    #[serde(default)]
    partial_dir_identity: Option<FileIdentity>,
    #[serde(default)]
    partial_identity: Option<FileIdentity>,
    kind: Kind,
    /// Chemin du `.mbah` du projet qui a lancé la publication : la reprise ne
    /// juge que les journaux de son projet.
    #[serde(default)]
    project: String,
    /// Propre à la tentative : deux tentatives vers la même sortie ne partagent
    /// ni journal ni provisoire.
    #[serde(default)]
    attempt: String,
    previous_field: Option<String>,
    stage: Stage,
    frames: u64,
    channels: usize,
    sha256: Option<String>,
    #[serde(default)]
    output_identity: Option<FileIdentity>,
    #[serde(default)]
    sidecar: Option<FileProof>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub(super) struct FileProof {
    pub(super) identity: FileIdentity,
    pub(super) sha256: String,
}

impl FileProof {
    fn check(&self, path: &Path) -> io::Result<()> {
        self.identity.check(path)?;
        check_digest(path, &self.sha256)
    }

    pub(super) fn remove(&self, path: &Path) -> io::Result<()> {
        match self.check(path) {
            Ok(()) => self.identity.remove(path),
            Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
            Err(error) => Err(error),
        }
    }
}

pub(super) fn sidecar_for(output: &Path) -> PathBuf {
    audio_edit_sidecar_path(output).unwrap_or_else(|_| output.with_extension("edit.json"))
}

impl Journal {
    pub(super) fn new(
        output: &Path,
        partial: &Path,
        kind: Kind,
        previous_field: Option<&Path>,
        project: &str,
        attempt: &str,
    ) -> Self {
        Self {
            version: 1,
            output: output.to_string_lossy().into_owned(),
            partial: partial.to_string_lossy().into_owned(),
            partial_dir_identity: None,
            partial_identity: None,
            kind,
            project: project.to_owned(),
            attempt: attempt.to_owned(),
            previous_field: previous_field.map(|path| path.to_string_lossy().into_owned()),
            stage: Stage::Rendering,
            frames: 0,
            channels: 0,
            sha256: None,
            output_identity: None,
            sidecar: None,
        }
    }

    pub(super) fn reserve_partial(&mut self, directory: FileIdentity, file: FileIdentity) {
        self.partial_dir_identity = Some(directory);
        self.partial_identity = Some(file);
    }

    pub(super) fn path(&self) -> io::Result<PathBuf> {
        let output = Path::new(&self.output);
        let name = output
            .file_name()
            .and_then(|name| name.to_str())
            .ok_or_else(|| io::Error::other("nom de sortie invalide"))?;
        let dir = audio_edit_dir_for(output).map_err(io::Error::other)?;
        Ok(dir.join(format!("{name}.{}{JOURNAL_SUFFIX}", self.attempt)))
    }

    pub(super) fn published(
        &mut self,
        frames: u64,
        channels: usize,
        sha256: &str,
        identity: FileIdentity,
        sidecar: Option<FileProof>,
    ) {
        self.stage = Stage::Published;
        self.frames = frames;
        self.channels = channels;
        self.sha256 = Some(sha256.to_owned());
        self.output_identity = Some(identity);
        self.sidecar = sidecar;
    }

    /// Écriture atomique : fichier voisin puis renommage.
    pub(super) fn write(&self, path: &Path) -> io::Result<FileIdentity> {
        self.write_atomic(path, None)
    }

    pub(super) fn replace(&self, path: &Path, expected: FileIdentity) -> io::Result<FileIdentity> {
        self.write_atomic(path, Some(expected))
    }

    fn write_atomic(
        &self,
        path: &Path,
        expected: Option<FileIdentity>,
    ) -> io::Result<FileIdentity> {
        if let Some(dir) = path.parent() {
            fs::create_dir_all(dir)?;
        }
        let mut temporary = path.as_os_str().to_owned();
        temporary.push(".tmp");
        let temporary = PathBuf::from(temporary);
        let bytes = serde_json::to_vec_pretty(self).map_err(io::Error::other)?;
        let mut file = fs::File::create_new(&temporary)?;
        let identity = FileIdentity::of(&file)?;
        let synced = file.write_all(&bytes).and_then(|()| file.sync_all());
        drop(file);
        let moved = synced.and_then(|()| match expected {
            Some(expected) => {
                expected.check(path)?;
                // Le journal peut être remplacé entre ce contrôle et le renommage.
                fs::rename(&temporary, path)
            }
            None => super::link_no_clobber(&temporary, path).map_err(|error| match error {
                super::PublishError::Io(error) => error,
                super::PublishError::OutputExists(_) => io::ErrorKind::AlreadyExists.into(),
                other => io::Error::other(format!("{other:?}")),
            }),
        });
        let _ = identity.remove(&temporary);
        moved?;
        identity.check(path)?;
        if let Err(error) = path.parent().map_or(Ok(()), super::rename::sync_dir) {
            let _ = identity.remove(path);
            return Err(error);
        }
        Ok(identity)
    }
}

/// Ce que le projet enregistré dit des fichiers (le champ et la recette sont
/// enregistrés ensemble : « affecté » vaut pour les deux).
pub(crate) struct ProjectState<'a> {
    /// Toute référence enregistrée du projet (champ, recette, médiathèque) à ce
    /// fichier, pas seulement le champ visé par la validation.
    pub assigned: &'a dyn Fn(&Path) -> bool,
    /// Une recette utilise ce fichier comme matière.
    pub depended_on: &'a dyn Fn(&Path) -> bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum Recovery {
    /// Rien n'avait été publié : provisoire et journal retirés.
    NothingPublished,
    /// Le champ garde l'ancien fichier ; la sortie orpheline est retirée.
    RolledBack(PathBuf),
    /// Le projet désigne la sortie : journal clos.
    Completed(PathBuf),
    /// Un extrait est resté (un fichier dès sa création).
    ExtractKept(PathBuf),
    /// Orpheline mais utilisée par une recette : conservée.
    ProtectedKept(PathBuf),
    /// Le contenu ne correspond plus à celui publié : conservé, à signaler.
    Damaged(PathBuf),
}

pub(super) fn remove_output(
    output: &Path,
    identity: FileIdentity,
    sha256: &str,
    sidecar: Option<&FileProof>,
) -> io::Result<()> {
    match identity.check(output) {
        Ok(()) => check_digest(output, sha256)?,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(error),
    }
    if let Some(proof) = sidecar {
        let path = sidecar_for(output);
        match proof.check(&path) {
            Ok(()) => {}
            Err(error) if error.kind() == io::ErrorKind::NotFound => {}
            Err(error) => return Err(error),
        }
        identity.remove(output)?;
        proof.identity.remove(&path)?;
    } else {
        identity.remove(output)?;
    }
    Ok(())
}

fn check_digest(path: &Path, expected: &str) -> io::Result<()> {
    if super::sha256_file(path, &AtomicBool::new(false)).is_ok_and(|actual| actual == expected) {
        Ok(())
    } else {
        Err(io::Error::other(
            "l'empreinte du fichier ne correspond plus",
        ))
    }
}

fn recover_one(journal: &Journal, state: &ProjectState) -> Recovery {
    let output = PathBuf::from(&journal.output);
    if let Some((directory, file)) = journal.partial_dir_identity.zip(journal.partial_identity) {
        let _ = super::remove_partial(Path::new(&journal.partial), directory, file);
    }
    match fs::symlink_metadata(&output) {
        Err(error) if error.kind() == io::ErrorKind::NotFound && !(state.assigned)(&output) => {
            return Recovery::NothingPublished;
        }
        Ok(metadata) if metadata.is_file() => {}
        _ => return Recovery::Damaged(output),
    }
    match journal.kind {
        Kind::Extract => Recovery::ExtractKept(output),
        Kind::Validation if journal.stage == Stage::Rendering => Recovery::Damaged(output),
        Kind::Validation => {
            if (state.assigned)(&output) {
                let sidecar_intact = journal.sidecar.as_ref().is_none_or(|proof| {
                    let path = sidecar_for(&output);
                    proof.check(&path).is_ok()
                });
                let identity_intact = journal
                    .output_identity
                    .is_none_or(|identity| identity.check(&output).is_ok());
                if identity_intact
                    && sidecar_intact
                    && journal
                        .sha256
                        .as_ref()
                        .is_some_and(|sha| check_digest(&output, sha).is_ok())
                {
                    Recovery::Completed(output)
                } else {
                    Recovery::Damaged(output)
                }
            } else if (state.depended_on)(&output) {
                Recovery::ProtectedKept(output)
            } else if journal
                .output_identity
                .zip(journal.sha256.as_deref())
                .is_some_and(|(identity, sha)| {
                    remove_output(&output, identity, sha, journal.sidecar.as_ref()).is_ok()
                })
            {
                Recovery::RolledBack(output)
            } else {
                Recovery::Damaged(output)
            }
        }
    }
}

/// À la réouverture d'un projet : parcourt les dossiers médias donnés, juge
/// chaque publication interrompue selon l'état enregistré du projet et clôt
/// son journal. Un journal illisible ou d'un autre projet est laissé en place.
#[cfg(test)]
pub(crate) fn recover_publications(
    project: &str,
    media_dirs: &[PathBuf],
    state: &ProjectState,
) -> Vec<Recovery> {
    recover_publications_except(project, media_dirs, state, &|_| false)
}

/// Comme `recover_publications`, en laissant intact (journal compris) toute
/// sortie que `waiting` désigne : une validation publiée qui attend encore sa
/// confirmation n'est pas une publication interrompue.
pub(crate) fn recover_publications_except(
    project: &str,
    media_dirs: &[PathBuf],
    state: &ProjectState,
    waiting: &dyn Fn(&Path) -> bool,
) -> Vec<Recovery> {
    let mut outcomes = Vec::new();
    for dir in media_dirs {
        let Ok(entries) = fs::read_dir(dir.join(crate::services::project_files::AUDIO_EDIT_DIR))
        else {
            continue;
        };
        let mut journals: Vec<PathBuf> = entries
            .flatten()
            .map(|entry| entry.path())
            .filter(|path| {
                path.file_name()
                    .and_then(|name| name.to_str())
                    .is_some_and(|name| name.ends_with(JOURNAL_SUFFIX))
            })
            .collect();
        journals.sort();
        for path in journals {
            let Ok(identity) = FileIdentity::at(&path) else {
                continue;
            };
            let Some(journal) = fs::read(&path)
                .ok()
                .and_then(|bytes| serde_json::from_slice::<Journal>(&bytes).ok())
            else {
                continue;
            };
            // Dossier médias partagé : le journal d'un autre projet n'est pas jugé
            // avec l'état de celui-ci.
            let output = Path::new(&journal.output);
            if journal.project != project
                || journal.path().as_deref().ok() != Some(path.as_path())
                || output.parent() != Some(dir.as_path())
                || (Path::new(&journal.partial) != super::partial_path(output, &journal.attempt)
                    && (journal.partial_dir_identity.is_some()
                        || Path::new(&journal.partial)
                            != super::partial_dir(output, &journal.attempt)))
            {
                continue;
            }
            if waiting(output) {
                continue;
            }
            let Some(_live) = super::LiveOutput::claim(output) else {
                continue;
            };
            if identity.check(&path).is_err() {
                continue;
            }
            outcomes.push(recover_one(&journal, state));
            let _ = identity.remove(&path);
        }
    }
    outcomes
}
