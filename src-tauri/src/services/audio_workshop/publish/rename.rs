//! Adaptateur système : renommage qui refuse d'écraser et synchronisation d'un
//! dossier. Branches `cfg` justifiées par des contraintes natives réelles :
//! `std::fs::rename` remplace une cible existante sur les trois systèmes, et
//! seule l'API propre à chaque système donne un renommage atomique sans
//! écrasement (nécessaire sur les volumes sans liens durs, FAT/exFAT).

use std::io;
use std::path::Path;

/// Renomme `from` en `to` ; `ErrorKind::AlreadyExists` si `to` existe, sans
/// jamais le remplacer. `Unsupported` si le volume ne sait pas le garantir.
pub(super) fn rename_no_replace(from: &Path, to: &Path) -> io::Result<()> {
    imp::rename_no_replace(from, to)
}

/// Synchronise l'entrée de dossier créée (lien ou renommage) sur Unix.
/// Windows synchronise les fichiers et s'appuie sur le système de fichiers
/// pour les métadonnées de répertoire.
pub(super) fn sync_dir(dir: &Path) -> io::Result<()> {
    #[cfg(test)]
    if FAIL_SYNC_DIR.with(|path| path.borrow().as_deref() == Some(dir)) {
        return Err(io::Error::other("injected directory sync failure"));
    }
    #[cfg(unix)]
    {
        std::fs::File::open(dir)?.sync_all()
    }
    #[cfg(not(unix))]
    {
        // Sous Windows, aucun appel système ne synchronise ici l'entrée du dossier.
        let _ = dir;
        Ok(())
    }
}

#[cfg(test)]
thread_local! {
    pub(super) static FAIL_SYNC_DIR: std::cell::RefCell<Option<std::path::PathBuf>> =
        const { std::cell::RefCell::new(None) };
}

#[cfg(windows)]
mod imp {
    use std::io;
    use std::os::windows::ffi::OsStrExt;
    use std::path::Path;

    use windows_sys::Win32::Storage::FileSystem::MoveFileExW;

    fn wide(path: &Path) -> Vec<u16> {
        path.as_os_str().encode_wide().chain(Some(0)).collect()
    }

    pub(super) fn rename_no_replace(from: &Path, to: &Path) -> io::Result<()> {
        let (from, to) = (wide(from), wide(to));
        // Sans MOVEFILE_REPLACE_EXISTING : échec si la cible existe.
        // SAFETY : deux chaînes UTF-16 terminées par zéro, vivantes pendant l'appel.
        let moved = unsafe { MoveFileExW(from.as_ptr(), to.as_ptr(), 0) };
        if moved == 0 {
            Err(io::Error::last_os_error())
        } else {
            Ok(())
        }
    }
}

#[cfg(target_os = "linux")]
mod imp {
    use std::ffi::CString;
    use std::io;
    use std::os::unix::ffi::OsStrExt;
    use std::path::Path;

    pub(super) fn rename_no_replace(from: &Path, to: &Path) -> io::Result<()> {
        let c = |path: &Path| {
            CString::new(path.as_os_str().as_bytes())
                .map_err(|_| io::Error::from(io::ErrorKind::InvalidInput))
        };
        let (from, to) = (c(from)?, c(to)?);
        // SAFETY : deux chaînes C terminées par zéro, vivantes pendant l'appel.
        let result = unsafe {
            libc::renameat2(
                libc::AT_FDCWD,
                from.as_ptr(),
                libc::AT_FDCWD,
                to.as_ptr(),
                libc::RENAME_NOREPLACE,
            )
        };
        if result == 0 {
            return Ok(());
        }
        let error = io::Error::last_os_error();
        // Noyau ou système de fichiers sans RENAME_NOREPLACE.
        match error.raw_os_error() {
            Some(libc::EINVAL | libc::ENOSYS | libc::EOPNOTSUPP) => {
                Err(io::Error::from(io::ErrorKind::Unsupported))
            }
            _ => Err(error),
        }
    }
}

#[cfg(target_os = "macos")]
mod imp {
    use std::ffi::CString;
    use std::io;
    use std::os::unix::ffi::OsStrExt;
    use std::path::Path;

    pub(super) fn rename_no_replace(from: &Path, to: &Path) -> io::Result<()> {
        let c = |path: &Path| {
            CString::new(path.as_os_str().as_bytes())
                .map_err(|_| io::Error::from(io::ErrorKind::InvalidInput))
        };
        let (from, to) = (c(from)?, c(to)?);
        // SAFETY : deux chaînes C terminées par zéro, vivantes pendant l'appel.
        let result = unsafe { libc::renamex_np(from.as_ptr(), to.as_ptr(), libc::RENAME_EXCL) };
        if result == 0 {
            return Ok(());
        }
        let error = io::Error::last_os_error();
        match error.raw_os_error() {
            Some(libc::ENOTSUP | libc::EINVAL) => Err(io::Error::from(io::ErrorKind::Unsupported)),
            _ => Err(error),
        }
    }
}

#[cfg(not(any(windows, target_os = "linux", target_os = "macos")))]
mod imp {
    use std::io;
    use std::path::Path;

    pub(super) fn rename_no_replace(_from: &Path, _to: &Path) -> io::Result<()> {
        Err(io::Error::from(io::ErrorKind::Unsupported))
    }
}
