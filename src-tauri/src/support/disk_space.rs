//! Espace libre d'un volume, partagé par tous les services.
//!
//! Interrogation native (`statvfs` sous POSIX, `GetDiskFreeSpaceExW` sous
//! Windows) : aucun processus externe, donc aucune dépendance à `df` ni à la
//! langue du système. L'espace renvoyé est celui offert à un utilisateur
//! ordinaire (hors réserve du système de fichiers).
use std::io;
use std::path::Path;

/// Octets disponibles sur le volume qui contient `path` (le chemin doit exister).
pub(crate) fn available_bytes(path: &Path) -> io::Result<u64> {
    native::available_bytes(path)
}

/// Ajoute la barre inverse finale qu'exige l'API Windows.
#[cfg_attr(not(windows), allow(dead_code))]
fn with_trailing_backslash(path: &str) -> String {
    if path.ends_with('\\') {
        path.to_string()
    } else {
        format!("{path}\\")
    }
}

#[cfg(unix)]
mod native {
    use std::ffi::CString;
    use std::io;
    use std::os::unix::ffi::OsStrExt;
    use std::path::Path;

    pub(super) fn available_bytes(path: &Path) -> io::Result<u64> {
        let path = CString::new(path.as_os_str().as_bytes())
            .map_err(|_| io::Error::new(io::ErrorKind::InvalidInput, "path contains NUL"))?;
        // macOS : `statvfs` y a des compteurs de blocs 32 bits, `statfs` des
        // compteurs 64 bits (c'est ce que lisait `df`) : on prend `statfs`.
        #[cfg(target_os = "macos")]
        {
            // SAFETY: chaîne C valide ; structure POD remplie par `statfs`.
            let stat = unsafe {
                let mut stat: libc::statfs = std::mem::zeroed();
                if libc::statfs(path.as_ptr(), &mut stat) != 0 {
                    return Err(io::Error::last_os_error());
                }
                stat
            };
            Ok(stat.f_bavail.saturating_mul(u64::from(stat.f_bsize)))
        }
        #[cfg(not(target_os = "macos"))]
        {
            // SAFETY: chaîne C valide ; structure POD remplie par `statvfs`.
            let stat = unsafe {
                let mut stat: libc::statvfs = std::mem::zeroed();
                if libc::statvfs(path.as_ptr(), &mut stat) != 0 {
                    return Err(io::Error::last_os_error());
                }
                stat
            };
            // Les largeurs de `f_bavail`/`f_frsize` varient selon la plateforme.
            #[allow(clippy::unnecessary_cast)]
            Ok((stat.f_bavail as u64).saturating_mul(stat.f_frsize as u64))
        }
    }
}

#[cfg(windows)]
mod native {
    use std::io;
    use std::os::windows::ffi::OsStrExt;
    use std::path::Path;

    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn GetDiskFreeSpaceExW(
            path: *const u16,
            available: *mut u64,
            total: *mut u64,
            free: *mut u64,
        ) -> i32;
    }

    pub(super) fn available_bytes(path: &Path) -> io::Result<u64> {
        // `GetDiskFreeSpaceExW` veut un dossier terminé par `\` (obligatoire pour un
        // partage UNC) ; la forme canonique `\\?\` lève la limite des 260 caractères.
        let resolved = std::fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
        let text = super::with_trailing_backslash(&resolved.to_string_lossy());
        let path: Vec<u16> = std::ffi::OsString::from(text)
            .encode_wide()
            .chain(Some(0))
            .collect();
        let mut available = 0;
        // SAFETY: chaîne UTF-16 terminée par NUL, sortie inscriptible.
        let ok = unsafe {
            GetDiskFreeSpaceExW(
                path.as_ptr(),
                &mut available,
                std::ptr::null_mut(),
                std::ptr::null_mut(),
            )
        };
        if ok == 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(available)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn works_with_spaces_apostrophes_and_accents_in_the_path() {
        let dir = std::env::temp_dir().join(format!("Léa d'été œuvre {}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let result = available_bytes(&dir);
        std::fs::remove_dir_all(&dir).unwrap();
        assert!(result.expect("free space") > 0);
    }

    #[test]
    fn windows_probe_path_gets_exactly_one_trailing_backslash() {
        assert_eq!(
            with_trailing_backslash(r"\\?\UNC\srv\partage"),
            r"\\?\UNC\srv\partage\"
        );
        assert_eq!(with_trailing_backslash(r"C:\Voix\"), r"C:\Voix\");
    }

    #[test]
    fn reports_space_for_an_existing_directory_and_fails_for_a_missing_one() {
        let dir = std::env::temp_dir();
        assert!(available_bytes(&dir).expect("free space") > 0);
        let missing = dir.join(format!("absent-{}", std::process::id()));
        assert!(available_bytes(&missing).is_err());
    }
}
