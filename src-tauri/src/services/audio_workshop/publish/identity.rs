//! Identité d'un fichier, indépendante de son chemin et de ses octets.

use std::fs::{self, File};
use std::io;
use std::path::Path;
use std::time::SystemTime;

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub(super) struct FileIdentity {
    volume: u64,
    index: u64,
    created: Option<SystemTime>,
}

impl FileIdentity {
    pub(super) fn at(path: &Path) -> io::Result<Self> {
        if !fs::symlink_metadata(path)?.is_file() {
            return Err(io::Error::other(
                "le chemin ne désigne pas un fichier ordinaire",
            ));
        }
        Self::of(&File::open(path)?)
    }

    pub(super) fn directory_at(path: &Path) -> io::Result<Self> {
        if !fs::symlink_metadata(path)?.is_dir() {
            return Err(io::Error::other(
                "le chemin ne désigne pas un dossier ordinaire",
            ));
        }
        let mut options = fs::OpenOptions::new();
        options.read(true);
        #[cfg(windows)]
        {
            use std::os::windows::fs::OpenOptionsExt;
            use windows_sys::Win32::Storage::FileSystem::FILE_FLAG_BACKUP_SEMANTICS;
            options.custom_flags(FILE_FLAG_BACKUP_SEMANTICS);
        }
        Self::of(&options.open(path)?)
    }

    #[cfg(unix)]
    pub(super) fn of(file: &File) -> io::Result<Self> {
        use std::os::unix::fs::MetadataExt;
        let metadata = file.metadata()?;
        Ok(Self {
            volume: metadata.dev(),
            index: metadata.ino(),
            created: metadata.created().ok(),
        })
    }

    #[cfg(windows)]
    pub(super) fn of(file: &File) -> io::Result<Self> {
        use std::os::windows::io::AsRawHandle;
        use windows_sys::Win32::Storage::FileSystem::{
            GetFileInformationByHandle, BY_HANDLE_FILE_INFORMATION,
        };
        let mut info = BY_HANDLE_FILE_INFORMATION::default();
        // SAFETY: le handle reste ouvert et le tampon a la taille requise.
        if unsafe { GetFileInformationByHandle(file.as_raw_handle(), &mut info) } == 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(Self {
            volume: info.dwVolumeSerialNumber.into(),
            index: (u64::from(info.nFileIndexHigh) << 32) | u64::from(info.nFileIndexLow),
            created: file.metadata()?.created().ok(),
        })
    }

    #[cfg(not(any(unix, windows)))]
    pub(super) fn of(_: &File) -> io::Result<Self> {
        Err(io::Error::from(io::ErrorKind::Unsupported))
    }

    pub(super) fn check(self, path: &Path) -> io::Result<()> {
        if Self::at(path)? == self {
            Ok(())
        } else {
            Err(io::Error::other("le fichier a été remplacé"))
        }
    }

    pub(super) fn remove(self, path: &Path) -> io::Result<()> {
        // Le fichier peut être remplacé entre le contrôle du chemin et sa suppression.
        match self.check(path) {
            Ok(()) => fs::remove_file(path),
            Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
            Err(error) => Err(error),
        }
    }
}
