//! Publication tout ou rien d'un montage (validation ou extrait) et reprise.
//!
//! Ordre d'une publication, chaque étape laissant un état relisible :
//! 1. les aperçus WAV sont supprimés (la validation ne lit jamais un aperçu) ;
//! 2. un dossier `.partial` est réservé et un journal « en rendu » est écrit ;
//! 3. rendu dans ce dossier depuis les sources d'origine (identité forte de
//!    la source), ou depuis la copie de travail si elle est fournie ;
//! 4. vérification du FLAC (STREAMINFO : trames, canaux, fréquence, 16 bits)
//!    puis synchronisation sur disque ;
//! 5. écriture et synchronisation du sidecar s'il est requis, puis publication
//!    atomique du FLAC par lien dur ou renommage exclusif ;
//! 6. journal « publié ». Un extrait n'a plus besoin de journal : il est un
//!    fichier dès sa création. Une validation garde son journal jusqu'à ce
//!    que l'appelant ait enregistré le champ et la recette (`confirm_assigned`).
//!
//! L'affectation du champ appartient à l'appelant (projet). Après une
//! interruption, `recover_publications` rend un état cohérent : le champ
//! enregistré désigne soit l'ancien fichier (la sortie orpheline est retirée
//! si aucune recette n'en dépend), soit le nouveau (journal clos).
//!
//! `publish` est bloquant ; la commande l'exécute dans `spawn_blocking`.

mod identity;
mod journal;
mod rename;
#[cfg(test)]
mod tests;

use std::collections::{HashMap, HashSet};
use std::fs::{self, File};
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::AtomicBool;
use std::sync::{Arc, Mutex};

use super::provider::WorkCache;
use super::recipe::{Recipe, Source};
use super::render::{render_recipe, render_recipe_from_work_copy, RenderError, RenderReport};
use super::source::sha256_file;
use crate::services::project_files::{
    audio_edit_dir_for, discard_audio_preview_in, read_audio_edit_sidecar, AudioEditSidecar,
    AUDIO_PREVIEW_PREFIX,
};
use crate::support::user_message::{codes, UserMessage};
use identity::FileIdentity;
use journal::{FileProof, Journal, Kind};
// Consommateur : la reprise à la réouverture du projet.
#[cfg(test)]
pub(crate) use journal::recover_publications;
pub(crate) use journal::{recover_publications_except, ProjectState, Recovery};

const PARTIAL_SUFFIX: &str = ".partial";

#[derive(Debug)]
pub(crate) enum PublishError {
    OutputExists(PathBuf),
    /// Une tentative en cours écrit vers cette sortie.
    OutputBusy(PathBuf),
    /// Une source de la recette est un aperçu WAV.
    PreviewAsSource(String),
    Preview(String),
    Render(RenderError),
    /// Le FLAC produit ne correspond pas au rendu annoncé.
    Verify(String),
    Io(io::Error),
}

impl From<io::Error> for PublishError {
    fn from(error: io::Error) -> Self {
        Self::Io(error)
    }
}

impl From<RenderError> for PublishError {
    fn from(error: RenderError) -> Self {
        Self::Render(error)
    }
}

impl PublishError {
    pub(crate) fn user_message(&self) -> UserMessage {
        match self {
            Self::Render(error) => error.user_message(),
            Self::Io(error) => RenderError::with_io_detail(
                UserMessage::new(codes::AUDIO_WORKSHOP_PUBLISH_FAILED),
                error,
            ),
            _ => UserMessage::new(codes::AUDIO_WORKSHOP_PUBLISH_FAILED),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum PublishKind {
    /// Remplace un champ (ou crée un son depuis la médiathèque : `None`).
    /// L'ancien fichier n'est jamais touché. `shared_field` : une autre
    /// référence du projet emploie l'ancien fichier (règle du sidecar,
    /// `write_validation_sidecar`).
    Validation {
        previous_field: Option<PathBuf>,
        shared_field: bool,
    },
    /// Un fichier dès sa création : il reste même si l'on quitte sans valider.
    Extract,
}

pub(crate) struct PublishRequest {
    pub recipe: Recipe,
    pub ffmpeg: PathBuf,
    /// Chemin résolu de chaque source de la recette (par identifiant). Ce sont
    /// les originaux : un aperçu est refusé.
    pub sources: HashMap<String, PathBuf>,
    /// Nouveau fichier, inexistant.
    pub output: PathBuf,
    pub kind: PublishKind,
    /// Chemin du `.mbah` du projet : inscrit dans le journal pour que la reprise
    /// ne juge que ses publications.
    pub project: String,
    /// Aperçus WAV à supprimer avant tout rendu.
    pub previews: Vec<PathBuf>,
    pub preview_root: PathBuf,
    /// Copie de travail : rendu depuis elle seulement si fournie, après la même
    /// vérification d'identité forte des sources.
    pub work_cache: Option<Arc<WorkCache>>,
}

#[derive(Debug)]
pub(crate) struct Published {
    pub output: PathBuf,
    pub report: RenderReport,
    pub sha256: String,
    output_identity: FileIdentity,
    sidecar: Option<FileProof>,
    journal: Option<PathBuf>,
    journal_identity: FileIdentity,
}

impl Published {
    /// À appeler quand le champ et la recette désignant `output` sont
    /// enregistrés : clôt le journal.
    pub(crate) fn confirm_assigned(self) {
        if let Some(journal) = self.journal {
            let _ = self.journal_identity.remove(&journal);
        }
    }

    /// L'affectation a échoué : retire la sortie (l'ancien champ reste valide),
    /// sauf si une recette en dépend déjà.
    pub(crate) fn roll_back(self, depended_on: impl Fn(&Path) -> bool) -> io::Result<()> {
        let _live = LiveOutput::claim(&self.output)
            .ok_or_else(|| io::Error::other("publication en cours"))?;
        if !depended_on(&self.output) {
            journal::remove_output(
                &self.output,
                self.output_identity,
                &self.sha256,
                self.sidecar.as_ref(),
            )?;
        }
        if let Some(journal) = self.journal {
            self.journal_identity.remove(&journal)?;
        }
        Ok(())
    }
}

/// Sorties réservées par une publication en cours.
static LIVE_OUTPUTS: Mutex<Option<HashSet<PathBuf>>> = Mutex::new(None);

struct LiveOutput(PathBuf);

impl LiveOutput {
    fn claim(output: &Path) -> Option<Self> {
        let mut live = LIVE_OUTPUTS.lock().unwrap_or_else(|p| p.into_inner());
        live.get_or_insert_with(HashSet::new)
            .insert(output.to_owned())
            .then(|| Self(output.to_owned()))
    }
}

impl Drop for LiveOutput {
    fn drop(&mut self) {
        let mut live = LIVE_OUTPUTS.lock().unwrap_or_else(|p| p.into_inner());
        if let Some(set) = live.as_mut() {
            set.remove(&self.0);
        }
    }
}

pub(crate) fn publish(request: PublishRequest) -> Result<Published, PublishError> {
    for (id, path) in &request.sources {
        let is_preview = path
            .file_name()
            .and_then(|name| name.to_str())
            .is_some_and(|name| name.starts_with(AUDIO_PREVIEW_PREFIX));
        if is_preview {
            return Err(PublishError::PreviewAsSource(id.clone()));
        }
    }
    if request.output.exists() {
        return Err(PublishError::OutputExists(request.output));
    }
    // Les aperçus disparaissent avant le rendu, quoi qu'il arrive ensuite.
    for preview in &request.previews {
        discard_audio_preview_in(preview, &request.preview_root).map_err(PublishError::Preview)?;
    }
    let _live = LiveOutput::claim(&request.output)
        .ok_or_else(|| PublishError::OutputBusy(request.output.clone()))?;
    publish_blocking(&request)
}

/// Provisoire propre à la tentative.
fn partial_dir(output: &Path, attempt: &str) -> PathBuf {
    let mut name = output.as_os_str().to_owned();
    name.push(format!(".{attempt}{PARTIAL_SUFFIX}"));
    PathBuf::from(name)
}

fn partial_path(output: &Path, attempt: &str) -> PathBuf {
    partial_dir(output, attempt).join("render.partial")
}

fn remove_partial(
    partial: &Path,
    directory_identity: FileIdentity,
    file_identity: FileIdentity,
) -> io::Result<()> {
    let dir = partial
        .parent()
        .expect("provisoire dans le dossier de la tentative");
    match FileIdentity::directory_at(dir) {
        Ok(identity) if identity == directory_identity => {}
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(error),
        Ok(_) => return Err(io::Error::other("le dossier de rendu a été remplacé")),
    }
    file_identity.remove(partial)?;
    fs::remove_dir(dir)
}

/// Fichiers propres à une tentative ; elle ne retire jamais que les siens.
struct Attempt {
    partial: PathBuf,
    partial_dir_identity: FileIdentity,
    partial_identity: FileIdentity,
    journal_path: PathBuf,
    journal_identity: FileIdentity,
    sidecar: Option<FileProof>,
    published_output: Option<FileProof>,
}

fn publish_blocking(request: &PublishRequest) -> Result<Published, PublishError> {
    let id = uuid::Uuid::new_v4().simple().to_string();
    let partial = partial_path(&request.output, &id);
    let (kind, previous) = match &request.kind {
        PublishKind::Validation { previous_field, .. } => {
            (Kind::Validation, previous_field.clone())
        }
        PublishKind::Extract => (Kind::Extract, None),
    };
    let mut journal = Journal::new(
        &request.output,
        &partial,
        kind,
        previous.as_deref(),
        &request.project,
        &id,
    );
    let journal_path = journal.path()?;
    fs::create_dir_all(
        journal_path
            .parent()
            .expect("journal dans un dossier média"),
    )?;
    let partial_dir = partial_dir(&request.output, &id);
    fs::create_dir(&partial_dir)?;
    let partial_dir_identity = FileIdentity::directory_at(&partial_dir)?;
    let file = File::create_new(&partial)?;
    let partial_identity = FileIdentity::of(&file)?;
    journal.reserve_partial(partial_dir_identity, partial_identity);
    let journal_identity = match journal.write(&journal_path) {
        Ok(identity) => identity,
        Err(error) => {
            drop(file);
            let _ = remove_partial(&partial, partial_dir_identity, partial_identity);
            return Err(error.into());
        }
    };
    let mut attempt = Attempt {
        journal_path,
        journal_identity,
        partial,
        partial_dir_identity,
        partial_identity,
        sidecar: None,
        published_output: None,
    };
    let result = render_and_commit(request, &mut attempt, &mut journal, file);
    if result.is_err() {
        // Rien n'est publié : le champ garde son ancien fichier. Seuls les
        // fichiers de cette tentative sont retirés.
        let _ = remove_partial(
            &attempt.partial,
            attempt.partial_dir_identity,
            attempt.partial_identity,
        );
        if let Some(proof) = attempt.published_output {
            let _ = proof.remove(&request.output);
        }
        if let Some(proof) = attempt.sidecar {
            let _ = proof.remove(&journal::sidecar_for(&request.output));
        }
        let _ = attempt.journal_identity.remove(&attempt.journal_path);
    }
    result
}

fn render_and_commit(
    request: &PublishRequest,
    attempt: &mut Attempt,
    journal: &mut Journal,
    file: File,
) -> Result<Published, PublishError> {
    let partial = attempt.partial.clone();
    let partial = partial.as_path();
    let cancelled = &AtomicBool::new(false);
    let resolve = |source: &Source| request.sources.get(&source.id).cloned();
    let report = match &request.work_cache {
        Some(cache) => render_recipe_from_work_copy(
            &request.recipe,
            &request.ffmpeg,
            resolve,
            cache,
            file,
            cancelled,
        ),
        None => render_recipe(&request.recipe, &request.ffmpeg, resolve, file, cancelled),
    }?;
    attempt.partial_identity.check(partial)?;
    verify_flac(partial, &report)?;
    sync_file(partial)?;
    let sha256 = sha256_file(partial, cancelled)?;
    let output_identity = attempt.partial_identity;
    if let PublishKind::Validation {
        previous_field: Some(previous),
        shared_field,
    } = &request.kind
    {
        attempt.sidecar = Some(write_validation_sidecar(
            &request.output,
            previous,
            *shared_field,
        )?);
    }
    // Publication atomique après vérification et synchronisation.
    link_no_clobber(partial, &request.output)?;
    attempt.published_output = Some(FileProof {
        identity: output_identity,
        sha256: sha256.clone(),
    });
    output_identity.check(&request.output)?;
    remove_partial(partial, attempt.partial_dir_identity, output_identity)?;
    rename::sync_dir(
        request
            .output
            .parent()
            .filter(|dir| !dir.as_os_str().is_empty())
            .unwrap_or_else(|| Path::new(".")),
    )?;
    journal.published(
        report.frames_written,
        report.channels,
        &sha256,
        output_identity,
        attempt.sidecar.clone(),
    );
    let keep_journal = matches!(request.kind, PublishKind::Validation { .. });
    if keep_journal {
        attempt.journal_identity =
            journal.replace(&attempt.journal_path, attempt.journal_identity)?;
    } else {
        attempt.journal_identity.remove(&attempt.journal_path)?;
    }
    Ok(Published {
        output: request.output.clone(),
        report,
        sha256,
        output_identity,
        sidecar: attempt.sidecar.clone(),
        journal: keep_journal.then(|| attempt.journal_path.clone()),
        journal_identity: attempt.journal_identity,
    })
}

/// Règle 0.9.13 de `apply_audio_edit` (contrat #44). Champ non partagé : le
/// nouveau fichier garde l'original d'origine, celui de l'ancien champ s'il en a
/// un (restauration depuis un ancien sidecar), sinon l'ancien champ lui-même.
/// Champ partagé : l'ancien champ lui-même, jamais son original ; le nouveau
/// fichier est la copie de l'un des emplois et Restaurer rend d'abord le
/// dérivé partagé, puis (par le sidecar de celui-ci) la source.
fn write_validation_sidecar(
    output: &Path,
    previous: &Path,
    shared_field: bool,
) -> Result<FileProof, PublishError> {
    use sha2::{Digest, Sha256};
    let own = || previous.to_string_lossy().into_owned();
    let original = if shared_field {
        own()
    } else {
        read_audio_edit_sidecar(previous)
            .map(|sidecar| sidecar.original_path)
            .unwrap_or_else(own)
    };
    let path = journal::sidecar_for(output);
    let dir = audio_edit_dir_for(output).map_err(io::Error::other)?;
    fs::create_dir_all(&dir)?;
    let json = serde_json::to_vec_pretty(&AudioEditSidecar {
        original_path: original,
        mode: "chain".into(),
        ..AudioEditSidecar::default()
    })
    .map_err(io::Error::other)?;
    // `create_new` : le sidecar d'un fichier étranger n'est jamais écrasé.
    match fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&path)
    {
        Ok(mut file) => {
            let identity = FileIdentity::of(&file)?;
            let synced = file.write_all(&json).and_then(|()| file.sync_all());
            drop(file);
            if let Err(error) = synced.and_then(|()| rename::sync_dir(&dir)) {
                let _ = identity.remove(&path);
                return Err(error.into());
            }
            Ok(FileProof {
                identity,
                sha256: format!("{:x}", Sha256::digest(&json)),
            })
        }
        Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {
            Err(PublishError::OutputExists(output.to_owned()))
        }
        Err(error) => Err(error.into()),
    }
}

/// `sync_all` exige un accès en écriture sous Windows.
pub(super) fn sync_file(path: &Path) -> io::Result<()> {
    fs::OpenOptions::new().write(true).open(path)?.sync_all()
}

/// Publie `partial` sous `final_path` sans jamais remplacer un fichier existant.
/// Un lien dur est atomique et refuse une cible existante ; sur un volume sans
/// liens durs, seul un renommage exclusif (adaptateur système) est permis.
fn link_no_clobber(partial: &Path, final_path: &Path) -> Result<(), PublishError> {
    let exists = || PublishError::OutputExists(final_path.to_owned());
    match fs::hard_link(partial, final_path) {
        Ok(()) => {}
        Err(error) if error.kind() == io::ErrorKind::AlreadyExists => return Err(exists()),
        Err(_) => publish_by_rename(partial, final_path)?,
    }
    Ok(())
}

/// Repli sans lien dur (clé FAT ou exFAT).
fn publish_by_rename(partial: &Path, final_path: &Path) -> Result<(), PublishError> {
    publish_by_rename_with(partial, final_path, rename::rename_no_replace)
}

fn publish_by_rename_with(
    partial: &Path,
    final_path: &Path,
    rename_exclusive: impl FnOnce(&Path, &Path) -> io::Result<()>,
) -> Result<(), PublishError> {
    match rename_exclusive(partial, final_path) {
        Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {
            Err(PublishError::OutputExists(final_path.to_owned()))
        }
        other => Ok(other?),
    }
}

pub(super) struct StreamInfo {
    pub rate: u64,
    pub channels: u64,
    pub bits: u64,
    pub frames: u64,
}

pub(super) fn read_streaminfo(path: &Path) -> io::Result<StreamInfo> {
    let mut header = [0u8; 26];
    File::open(path)?.read_exact(&mut header)?;
    if &header[..4] != b"fLaC" || header[4] & 0x7f != 0 {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "not a FLAC stream",
        ));
    }
    let value = u64::from_be_bytes(header[18..26].try_into().expect("8 octets"));
    Ok(StreamInfo {
        rate: value >> 44,
        channels: ((value >> 41) & 7) + 1,
        bits: ((value >> 36) & 31) + 1,
        frames: value & ((1 << 36) - 1),
    })
}

fn verify_flac(path: &Path, report: &RenderReport) -> Result<(), PublishError> {
    let info = read_streaminfo(path).map_err(|error| PublishError::Verify(error.to_string()))?;
    let ok = info.rate == u64::from(super::units::TIMELINE_RATE)
        && info.bits == 16
        && info.channels == report.channels as u64
        && info.frames == report.frames_written
        && info.frames > 0;
    if ok {
        Ok(())
    } else {
        Err(PublishError::Verify(format!(
            "{}: {} Hz, {} bits, {} canaux, {} trames ; attendu {} canaux, {} trames",
            path.display(),
            info.rate,
            info.bits,
            info.channels,
            info.frames,
            report.channels,
            report.frames_written
        )))
    }
}
