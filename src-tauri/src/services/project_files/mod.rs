mod audio;
mod delete;
mod media_copy;
mod paths;
mod project_storage;
pub(crate) use project_storage::atomic_write_to;
mod recording;
mod rename;
#[cfg(test)]
pub use rename::rename_media_file;
pub use rename::{rename_media_with_project, validate_media_rename_name, RenamePublication};

pub use audio::*;
pub use delete::*;
pub(crate) use paths::*;
pub use project_storage::{
    rename_project_folder, resolve_project_folder, resolve_project_media_folder,
    restore_project_folder, ProjectFolderMove,
};
pub(crate) use recording::*;

#[cfg(test)]
mod tests;

pub(crate) use project_storage::{project_media_dir, ProjectMediaDestination};

pub use media_copy::{copy_project_media, ProjectMediaCopy};
