//! Sort d'une prise déjà publiée en FLAC : nom définitif choisi par l'utilisateur,
//! ou abandon. Aucun des deux ne remplace jamais un fichier existant.
use crate::services::catalogue::files::publish::no_replace;
use crate::services::project_files::audio::unique_audio_assembly_path;
use crate::support::user_message;
use crate::support::user_message::codes;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::thread;
use std::time::Duration;

use super::finalize::copy_exclusive;
use super::journal::failure;
use super::validate_take_filename;

const RENAME_ATTEMPTS: usize = 8;

/// Renomme la prise `path` en `file_name` (même dossier, même volume) sans écraser :
/// si le nom est pris, un nom libre dérivé est choisi par la même réservation que la
/// publication. Renvoie le chemin final.
pub(crate) fn rename_take(path: &Path, file_name: &str) -> Result<PathBuf, String> {
    rename_take_with(path, file_name, &no_replace)
}

pub(crate) fn rename_take_with(
    path: &Path,
    file_name: &str,
    publisher: &Publisher,
) -> Result<PathBuf, String> {
    let file_name = validate_take_filename(file_name)?;
    let dir = path
        .parent()
        .ok_or_else(|| failure(codes::AUDIO_RECORDING_SAVE_FAILED, "no folder"))?;
    if path.file_name().and_then(|name| name.to_str()) == Some(file_name) {
        return Ok(path.to_path_buf());
    }
    publish_exclusive(path, dir, file_name, publisher, false)
}

/// Déplace un FLAC de prise vers `dest_dir` (autre volume possible : copie exclusive
/// puis retrait de l'original) sous le même nom, ou un nom libre dérivé. Jamais d'écrasement.
pub(crate) fn move_take(path: &Path, dest_dir: &Path) -> Result<PathBuf, String> {
    let file_name = path
        .file_name()
        .and_then(|name| name.to_str())
        .ok_or_else(|| failure(codes::AUDIO_RECORDING_SAVE_FAILED, "invalid name"))?;
    fs::create_dir_all(dest_dir)
        .map_err(|error| failure(codes::AUDIO_RECORDING_FOLDER_CREATE_FAILED, error))?;
    publish_exclusive(path, dest_dir, file_name, &no_replace, true)
}

type Publisher<'a> = dyn Fn(&Path, &Path) -> Result<(), user_message::UserMessage> + 'a;

/// Publie `from` dans `dir` sous `file_name` sans jamais remplacer un fichier. Avec
/// `copy_on_any_error`, toute erreur autre qu'un nom pris (volume différent) se replie
/// sur la copie exclusive ; sinon seul « publication indisponible » le fait.
fn publish_exclusive(
    from: &Path,
    dir: &Path,
    file_name: &str,
    publisher: &Publisher,
    copy_on_any_error: bool,
) -> Result<PathBuf, String> {
    let mut last_error = String::new();
    for _ in 0..RENAME_ATTEMPTS {
        let target = unique_audio_assembly_path(dir, file_name)?;
        let attempt = match publisher(from, &target) {
            Ok(()) => Ok(()),
            Err(error) if error.code == codes::CATALOG_FILE_NAME_CONFLICT => {
                Err(io::Error::from(io::ErrorKind::AlreadyExists))
            }
            Err(error)
                if copy_on_any_error
                    || error.code == codes::CATALOG_FILE_PUBLICATION_UNAVAILABLE =>
            {
                copy_exclusive(from, &target)
            }
            Err(error) => Err(io::Error::other(error.detail.unwrap_or(error.code))),
        };
        match attempt {
            Ok(()) => return Ok(target),
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {
                last_error = error.to_string();
            }
            Err(error) => return Err(failure(codes::AUDIO_RECORDING_SAVE_FAILED, error)),
        }
    }
    Err(failure(codes::AUDIO_RECORDING_NAME_EXHAUSTED, last_error))
}

/// Rythme de suppression d'une prise abandonnée : essais synchrones (500 ms au plus, sous le
/// verrou de l'enregistreur, qui garde l'ordre « abandon puis nouvelle prise »), puis essais en
/// arrière-plan (~10 s, hors de tout verrou) avant d'abandonner.
#[derive(Clone, Copy)]
struct DiscardPace {
    attempts: usize,
    delay: Duration,
    late_attempts: usize,
    late_delay: Duration,
}

const DISCARD_PACE: DiscardPace = DiscardPace {
    attempts: 10,
    delay: Duration::from_millis(50),
    late_attempts: 20,
    late_delay: Duration::from_millis(500),
};

/// Abandonne une prise publiée : le FLAC disparaît.
pub(crate) fn discard_take(path: &Path) {
    // Fil détaché : personne ne l'attend.
    let _ = discard_with(path, |path| fs::remove_file(path), DISCARD_PACE);
}

/// Le moteur de sortie n'acquitte l'`unload` de l'aperçu qu'après la récolte de son décodeur
/// (au plus après son délai borné). Restent l'antivirus et l'aperçu de l'Explorateur, qui lisent
/// un FLAC qu'on vient d'écrire. Sous Windows, le fichier tenu ouvert refuse la suppression :
/// tout refus (sauf « absent ») est réessayé, en nombre borné (ailleurs, le premier essai réussit).
/// Si les essais synchrones échouent tous, un fil détaché continue, sinon la prise jetée
/// réapparaîtrait comme enregistrement récupéré au lancement suivant. Rend ce fil, s'il part.
fn discard_with<R>(path: &Path, mut remove: R, pace: DiscardPace) -> Option<thread::JoinHandle<()>>
where
    R: FnMut(&Path) -> io::Result<()> + Send + 'static,
{
    if try_discard(path, &mut remove, pace.attempts, pace.delay).is_ok() {
        return None;
    }
    let path = path.to_path_buf();
    let late = thread::Builder::new()
        .name("recording-discard".into())
        .spawn(move || {
            if let Err(error) = try_discard(&path, &mut remove, pace.late_attempts, pace.late_delay)
            {
                log::warn!(target: "recording", "Discarded recording could not be removed: {error}");
            }
        });
    match late {
        Ok(handle) => Some(handle),
        Err(error) => {
            log::warn!(target: "recording", "Discarded recording could not be removed: {error}");
            None
        }
    }
}

/// `attempts` essais espacés de `delay` ; rend la dernière erreur si aucun n'a réussi.
fn try_discard(
    path: &Path,
    remove: &mut impl FnMut(&Path) -> io::Result<()>,
    attempts: usize,
    delay: Duration,
) -> io::Result<()> {
    let mut last = Ok(());
    for attempt in 1..=attempts {
        match remove(path) {
            Ok(()) => return Ok(()),
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(()),
            Err(error) => {
                last = Err(error);
                if attempt < attempts {
                    thread::sleep(delay);
                }
            }
        }
    }
    last
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Arc;

    /// Même nombre d'essais que la production, sans attente.
    const FAST: DiscardPace = DiscardPace {
        delay: Duration::ZERO,
        late_delay: Duration::ZERO,
        ..DISCARD_PACE
    };

    /// Suppresseur qui refuse les `refusals` premiers essais (puis réussit) et les compte.
    fn refusing(
        refusals: usize,
        kind: io::ErrorKind,
    ) -> (
        Arc<AtomicUsize>,
        impl FnMut(&Path) -> io::Result<()> + Send + 'static,
    ) {
        let calls = Arc::new(AtomicUsize::new(0));
        let counter = Arc::clone(&calls);
        let remove = move |_: &Path| {
            if counter.fetch_add(1, Ordering::SeqCst) < refusals {
                Err(io::Error::from(kind))
            } else {
                Ok(())
            }
        };
        (calls, remove)
    }

    #[test]
    fn the_synchronous_budget_is_ten_tries_over_half_a_second() {
        assert_eq!(DISCARD_PACE.attempts, 10);
        assert_eq!(
            DISCARD_PACE.delay * DISCARD_PACE.attempts as u32,
            Duration::from_millis(500)
        );
        assert!(
            DISCARD_PACE.late_delay * DISCARD_PACE.late_attempts as u32 >= Duration::from_secs(10)
        );
    }

    #[test]
    fn a_discard_briefly_refused_is_retried_until_the_file_is_gone() {
        let (calls, remove) = refusing(2, io::ErrorKind::PermissionDenied);
        let late = discard_with(Path::new("prise.flac"), remove, FAST);
        assert!(late.is_none(), "aucun fil quand l'essai synchrone réussit");
        assert_eq!(calls.load(Ordering::SeqCst), 3);
    }

    #[test]
    fn a_missing_take_is_not_retried() {
        let (calls, remove) = refusing(usize::MAX, io::ErrorKind::NotFound);
        let late = discard_with(Path::new("prise.flac"), remove, FAST);
        assert!(late.is_none());
        assert_eq!(calls.load(Ordering::SeqCst), 1);
    }

    #[test]
    fn a_refusal_outlasting_the_synchronous_budget_is_finished_in_the_background() {
        let (calls, remove) = refusing(FAST.attempts + 2, io::ErrorKind::PermissionDenied);
        let late = discard_with(Path::new("prise.flac"), remove, FAST)
            .expect("un fil détaché reprend la suppression");
        late.join().expect("le fil détaché ne panique pas");
        assert_eq!(calls.load(Ordering::SeqCst), FAST.attempts + 3);
    }

    #[test]
    fn a_lasting_refusal_gives_up_after_the_background_budget() {
        let (calls, remove) = refusing(usize::MAX, io::ErrorKind::PermissionDenied);
        let late = discard_with(Path::new("prise.flac"), remove, FAST)
            .expect("un fil détaché reprend la suppression");
        late.join().expect("le fil détaché abandonne sans paniquer");
        assert_eq!(
            calls.load(Ordering::SeqCst),
            FAST.attempts + FAST.late_attempts
        );
    }

    /// Contrainte native : sous Windows, un fichier ouvert sans partage de suppression (comme par
    /// le décodeur de l'aperçu) refuse `remove_file` tant qu'il n'est pas fermé.
    #[cfg(windows)]
    #[test]
    fn a_take_held_open_for_a_moment_is_still_discarded() {
        use std::os::windows::fs::OpenOptionsExt;
        let dir = std::env::temp_dir().join(format!("ss-discard-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let take = dir.join(".prise-x.apercu.flac");
        fs::write(&take, b"fLaC").unwrap();
        let held = fs::OpenOptions::new()
            .read(true)
            .share_mode(0)
            .open(&take)
            .unwrap();
        assert!(
            fs::remove_file(&take).is_err(),
            "le fichier tenu refuse la suppression"
        );
        let holder = thread::spawn(move || {
            thread::sleep(Duration::from_millis(60));
            drop(held);
        });
        // Le porteur lâche en 60 ms, bien dans le budget synchrone de 500 ms.
        let late = discard_with(&take, |path| fs::remove_file(path), DISCARD_PACE);
        holder.join().unwrap();
        assert!(late.is_none(), "rattrapé par les essais synchrones");
        assert!(!take.exists(), "la prise abandonnée a disparu");
        let _ = fs::remove_dir_all(&dir);
    }
}
