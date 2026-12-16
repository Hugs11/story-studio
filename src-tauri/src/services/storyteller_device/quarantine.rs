//! Explicit reclamation only. Identical/unhashable copies remain untouched:
//! ordinary filesystem APIs cannot unlink a nonempty FAT directory entry
//! without freeing its potentially shared clusters.
use super::*;

#[derive(Debug, Default, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Summary {
    pub count: usize,
    pub releasable: Releasable,
    /// Logical bytes, not allocated/freeable bytes (aliases can be counted twice).
    pub total_bytes: Option<u64>,
}

#[derive(Debug, Default, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Releasable {
    pub count: usize,
    pub total_bytes: Option<u64>,
}

fn entries(root: &Path) -> Result<Vec<PathBuf>> {
    let content = root.join(".content");
    if !content.try_exists()? {
        return Ok(Vec::new());
    }
    safe(&content, true)?;
    let mut paths = Vec::new();
    for entry in fs::read_dir(content)? {
        let entry = entry?;
        if replacement::quarantined(&entry.file_name().to_string_lossy()) {
            paths.push(entry.path());
        }
    }
    paths.sort();
    Ok(paths)
}

fn size(path: &Path, depth: usize) -> Result<u64> {
    if depth > 64 {
        return Err(Error::UnsafePath);
    }
    safe(path, true)?;
    let mut total = 0u64;
    for entry in fs::read_dir(path)? {
        let entry = entry?;
        let bytes = if entry.file_type()?.is_dir() {
            size(&entry.path(), depth + 1)?
        } else {
            safe(&entry.path(), false)?;
            entry.metadata()?.len()
        };
        total = total.checked_add(bytes).ok_or(Error::Verification)?;
    }
    Ok(total)
}

// The creation-time marker is mandatory. Content comparison cannot disprove a stale alias.
fn releasable(root: &Path, path: &Path, version: u16, published: &[Uuid]) -> Result<bool> {
    let id = path
        .file_name()
        .and_then(|n| n.to_str())
        .and_then(|n| n.strip_prefix(replacement::OWN_QUARANTINE))
        .and_then(|s| s.get(..36))
        .and_then(|s| Uuid::parse_str(s).ok());
    let Some(id) = id.filter(|id| published.contains(id)) else {
        return Ok(false);
    };
    let target = state::story_path(root, id);
    writes::check_tree(path)?;
    if !read::complete(&target, version) {
        return Ok(false);
    }
    writes::check_tree(&target)?;
    Ok(version::full(path)?.payload != version::full(&target)?.payload)
}
fn published(root: &Path, visible: Vec<Uuid>) -> Vec<Uuid> {
    let memory = state::normalized(root, &visible);
    visible
        .into_iter()
        .chain(
            memory
                .hidden
                .iter()
                .filter_map(|h| Uuid::parse_str(&h.uuid).ok()),
        )
        .collect()
}
pub(super) fn inspect(root: &Path, version: u16) -> Summary {
    let mut summary = Summary {
        total_bytes: Some(0),
        releasable: Releasable {
            count: 0,
            total_bytes: Some(0),
        },
        ..Summary::default()
    };
    let Ok(paths) = entries(root) else {
        summary.total_bytes = None;
        return summary;
    };
    let published = read::playlist(root).ok().map(|list| published(root, list));
    for path in paths {
        // Inventory has no mutation lock: a release or resume may have moved this entry.
        if safe(&path, true).is_err() {
            summary.total_bytes = None;
            continue;
        }
        summary.count += 1;
        let bytes = size(&path, 0).ok();
        summary.total_bytes = summary
            .total_bytes
            .and_then(|total| total.checked_add(bytes?));
        if published
            .as_ref()
            .is_some_and(|ids| releasable(root, &path, version, ids).unwrap_or(false))
        {
            summary.releasable.count += 1;
            summary.releasable.total_bytes = summary
                .releasable
                .total_bytes
                .and_then(|total| total.checked_add(bytes?));
        }
    }
    summary
}

impl Device {
    /// Called only by the explicit gesture, under the device mutation lock.
    pub(super) fn release_quarantines(
        &self,
        metadata: &Metadata,
        volumes: &impl Volumes,
    ) -> Result<Outcome> {
        let published = published(&self.root, read::playlist(&self.root)?);
        let paths = entries(&self.root)?;
        let mut deletions = Vec::new();
        let mut retained = 0;
        // Complete the read/IO preflight for ALL copies before changing any.
        for path in paths {
            safe(&path, true)?;
            let different = match releasable(&self.root, &path, metadata.version, &published) {
                Ok(value) => value,
                Err(error @ (Error::Io | Error::Disconnected)) => return Err(error),
                Err(_) => false,
            };
            if different {
                deletions.push(path);
            } else {
                retained += 1;
            }
        }
        let deleted = deletions.len();
        if deleted > 0 {
            self.replacement_barrier(volumes)
                .map_err(|error| match error {
                    Error::BarrierInterrupted => Error::QuarantineReleaseUnavailable,
                    other => other,
                })?;
        }
        for path in deletions {
            // Revoke ownership durably before freeing any clusters. Interrupted
            // deletion leaves an unmarked copy that will never be replayed.
            let retained = path.with_file_name(format!(
                "{}release-{}",
                replacement::QUARANTINE,
                Uuid::new_v4()
            ));
            self.checkpoint()?;
            platform::move_dir(&path, &retained)?;
            self.replacement_barrier(volumes)
                .map_err(|error| match error {
                    Error::BarrierInterrupted => Error::QuarantineReleaseUnavailable,
                    other => other,
                })?;
            self.checkpoint()?;
            self.delete_tree(&retained)?;
        }
        Ok(Outcome::QuarantinesReleased { deleted, retained })
    }
}
