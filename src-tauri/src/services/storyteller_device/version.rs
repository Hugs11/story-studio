//! Installed identities and read-only mirror. No sound is read by the mirror.
use super::*;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::io::Read;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct Version {
    pub format: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub input: Option<String>,
    /// SHA-256 of sorted (relative path, length, SHA-256 of bytes written).
    pub payload: String,
    /// Same tuple list, retaining hashes only for ni/li/ri/si/bt.
    pub signature: String,
}

pub(super) fn index(path: &str) -> bool {
    matches!(path, "ni" | "li" | "ri" | "si" | "bt")
}

#[derive(Default)]
pub(super) struct Written(pub Vec<(String, u64, String)>);
impl Written {
    pub fn finish(mut self, input: Option<String>) -> Version {
        self.0.sort();
        let payload = digest(&self.0);
        let signature = signature(self.0);
        Version {
            format: 1,
            input,
            payload,
            signature,
        }
    }
}
fn digest(value: &impl Serialize) -> String {
    format!(
        "{:x}",
        Sha256::digest(serde_json::to_vec(value).expect("identity tuples"))
    )
}
fn signature(mut files: Vec<(String, u64, String)>) -> String {
    files.sort();
    for (path, _, hash) in &mut files {
        if !index(path) {
            hash.clear();
        }
    }
    digest(&files)
}
fn scan(root: &Path, at: &Path, files: &mut Vec<(String, u64, String)>, full: bool) -> Result<()> {
    for entry in fs::read_dir(at)? {
        let entry = entry?;
        let path = entry.path();
        let kind = entry.file_type()?;
        if kind.is_symlink() || (!kind.is_dir() && !kind.is_file()) {
            return Err(Error::UnsafePath);
        }
        let metadata = entry.metadata()?;
        if platform::is_reparse(&metadata) {
            return Err(Error::UnsafePath);
        }
        if kind.is_dir() {
            scan(root, &path, files, full)?;
        } else {
            let relative = path
                .strip_prefix(root)
                .map_err(|_| Error::UnsafePath)?
                .to_string_lossy()
                .replace('\\', "/");
            let size = metadata.len();
            let hash = if full || index(&relative) {
                let mut file = fs::File::open(&path)?;
                let mut hash = Sha256::new();
                let mut buffer = [0; 8192];
                loop {
                    let n = file.read(&mut buffer)?;
                    if n == 0 {
                        break;
                    }
                    hash.update(&buffer[..n]);
                }
                format!("{:x}", hash.finalize())
            } else {
                String::new()
            };
            files.push((relative, size, hash));
        }
    }
    Ok(())
}
pub(super) fn full(root: &Path) -> Result<Version> {
    safe(root, true)?;
    let mut files = Vec::new();
    scan(root, root, &mut files, true)?;
    Ok(Written(files).finish(None))
}
pub(super) fn light(root: &Path) -> Result<String> {
    safe(root, true)?;
    let mut files = Vec::new();
    scan(root, root, &mut files, false)?;
    Ok(signature(files))
}

/// IPC contract for E: {stories:[{uuid,state}]}, state is exactly one of
/// absent/unknown/current/outdated. No filesystem path or device key is returned.
/// UUID-only queries lack a local input and therefore cannot yield current.
/// A damaged inventory returns the driver's existing typed error, never absent.
#[derive(Debug, Serialize)]
pub(crate) struct MirrorStory {
    pub uuid: Uuid,
    pub state: &'static str,
    #[serde(rename = "expectedPayload")]
    pub expected_payload: Option<String>,
}
impl Device {
    pub(crate) fn mirror(&self, queries: &[(Uuid, Option<String>)]) -> Result<Vec<MirrorStory>> {
        let _guard = platform::access_guard();
        let mutation = writes::mutation(&self.root);
        let _lock = mutation.lock().map_err(|_| Error::Io)?;
        let metadata = read::metadata(&self.root)?;
        if let Some(error) = metadata.read_only {
            return Err(error);
        }
        if !replacement::pending(&self.root)?.is_empty() {
            return Err(Error::ReplacementPending);
        }
        let visible = read::playlist(&self.root)?;
        if read::has_missing_folders(&self.root, &visible)? {
            return Err(Error::PlaylistDamaged);
        }
        if read::recovery(&self.root)?.is_some_and(RecoveryState::requires_restore) {
            return Err(Error::RecoveryRequired);
        }
        let state = state::normalized(&self.root, &visible);
        Ok(queries
            .iter()
            .map(|(id, input)| {
                let hidden = state.hidden.iter().find(|h| h.uuid == id.to_string());
                let path = state::path_for(&self.root, *id, hidden);
                let present =
                    visible.contains(id) || state.hidden.iter().any(|h| h.uuid == id.to_string());
                let observed = present
                    .then(|| match light(&path) {
                        Ok(value) => Some(value),
                        Err(_) => {
                            state::log_mirror_fingerprint_unavailable();
                            None
                        }
                    })
                    .flatten();
                let status = if !present && !path.exists() {
                    "absent"
                } else if let Some(record) = state
                    .versions
                    .get(&id.to_string())
                    .and_then(|v| serde_json::from_value::<Version>(v.clone()).ok())
                    .filter(|v| present && v.format == 1)
                    .filter(|v| observed.as_ref() == Some(&v.signature))
                    .filter(|_| read::complete_scanned(&path, metadata.version))
                {
                    match (record.input.as_ref(), input.as_ref()) {
                        (Some(a), Some(b)) if a == b => "current",
                        (Some(_), Some(_)) => "outdated",
                        _ => "unknown",
                    }
                } else {
                    "unknown"
                };
                MirrorStory {
                    uuid: *id,
                    state: status,
                    expected_payload: observed,
                }
            })
            .collect())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn scan_refuses_directory_links_before_reading_their_contents() {
        let root = std::env::current_dir()
            .unwrap()
            .join("target")
            .join(format!("mirror-link-{}", Uuid::new_v4()));
        let story = root.join("story");
        let outside = root.join("outside");
        fs::create_dir_all(&story).unwrap();
        fs::create_dir_all(&outside).unwrap();
        fs::write(outside.join("ni"), b"not part of story").unwrap();
        let link = story.join("escape");
        #[cfg(windows)]
        {
            let result = std::process::Command::new("cmd")
                .args(["/C", "mklink", "/J"])
                .arg(&link)
                .arg(&outside)
                .output()
                .unwrap();
            assert!(result.status.success());
        }
        #[cfg(unix)]
        std::os::unix::fs::symlink(&outside, &link).unwrap();
        assert_eq!(light(&story), Err(Error::UnsafePath));
        #[cfg(windows)]
        fs::remove_dir(&link).unwrap();
        #[cfg(unix)]
        fs::remove_file(&link).unwrap();
        assert_eq!(fs::read(outside.join("ni")).unwrap(), b"not part of story");
        fs::remove_dir_all(&root).unwrap();
    }
}
