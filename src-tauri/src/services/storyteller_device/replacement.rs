//! Explicit, journaled replacement. Inspection only discovers these records.
//! The playlist is never published here: identity, position and visibility stay put.
use super::*;
use serde::{Deserialize, Serialize};
use std::{
    collections::BTreeSet,
    io::{Read, Write},
    sync::atomic::{AtomicBool, Ordering},
};

const JOURNAL: &str = "replacement-";
const MAX_JOURNAL: u64 = 256 * 1024;
const PENDING_JOURNAL: &str = ".replacement-pending-";
pub(super) const QUARANTINE: &str = ".story-studio-quarantine-";
pub(super) const OWN_QUARANTINE: &str = ".story-studio-quarantine-own-";
#[derive(Clone, Copy)]
enum CopyNature {
    Independent,
    PossibleAlias,
}

#[cfg(test)]
#[test]
fn replacement_ownership_first_rename_cut_retains_published_alias() {
    fn alias(source: &Path, target: &Path) {
        fs::create_dir(target).unwrap();
        for entry in fs::read_dir(source).unwrap() {
            let entry = entry.unwrap();
            let to = target.join(entry.file_name());
            if entry.file_type().unwrap().is_dir() {
                alias(&entry.path(), &to);
            } else {
                fs::hard_link(entry.path(), to).unwrap();
            }
        }
    }
    struct Cut {
        target: PathBuf,
    }
    impl Volumes for Cut {
        fn mounted_removable(&self) -> Result<Vec<PathBuf>> {
            Ok(vec![])
        }
        fn capacity(&self, _: &Path) -> Result<(u64, u64)> {
            Ok((1 << 30, 1 << 30))
        }
        fn barrier(&self, root: &Path) -> Result<platform::Barrier> {
            if self.target.exists() {
                return Ok(platform::Barrier::Done);
            }
            let moved = fs::read_dir(root.join(".content"))?
                .filter_map(|e| e.ok())
                .find(|e| quarantined(&e.file_name().to_string_lossy()))
                .unwrap()
                .path();
            assert!(!moved
                .file_name()
                .unwrap()
                .to_string_lossy()
                .starts_with(OWN_QUARANTINE));
            // FAT cut during the first move: both directory entries survive.
            alias(&moved, &self.target);
            Err(Error::Interrupted)
        }
    }
    let f = super::tests::Fixture::new();
    let id = Uuid::from_u128(0x00000000000040008000000000000002);
    let target = state::story_path(&f.root, id);
    let original = version::full(&target).unwrap();
    let previous = temporary(&f.root, id, "previous");
    alias(&target, &previous);
    fs::create_dir_all(f.root.join(cards::DIRECTORY)).unwrap();
    fs::write(
        journal_path(&f.root, id),
        serde_json::to_vec(&Journal {
            format: 1,
            uuid: id,
            version: original.clone(),
            stage: Stage::Rollback,
            parked: false,
            card: None,
        })
        .unwrap(),
    )
    .unwrap();
    let device = f.device();
    assert_eq!(
        device.quarantine_replacement(
            &target,
            id,
            CopyNature::Independent,
            &Cut {
                target: target.clone()
            }
        ),
        Err(Error::Interrupted)
    );
    fs::remove_file(previous.join("li")).unwrap();
    assert!(!read::complete(&previous, 6));
    let volumes = Cut {
        target: target.clone(),
    };
    device
        .apply_with_catalogue(
            Action::ResumeReplacement,
            &volumes,
            None::<&crate::services::catalogue::store::Store>,
        )
        .unwrap();
    device
        .apply_with_catalogue(
            Action::ReleaseQuarantines,
            &volumes,
            None::<&crate::services::catalogue::store::Store>,
        )
        .unwrap();
    assert_eq!(version::full(&target).unwrap().payload, original.payload);
    for entry in fs::read_dir(f.root.join(".content")).unwrap() {
        let entry = entry.unwrap();
        assert!(!entry
            .file_name()
            .to_string_lossy()
            .starts_with(OWN_QUARANTINE));
    }
    assert!(fs::read_dir(f.root.join(".content"))
        .unwrap()
        .filter_map(|e| e.ok())
        .any(|e| quarantined(&e.file_name().to_string_lossy())
            && version::full(&e.path()).unwrap().payload == original.payload));
}
// Outside orphan inventory and every automatic cleanup; only an explicit
// quarantine gesture may reclaim a copy after proving its content differs.
pub(super) fn quarantined(name: &str) -> bool {
    name.starts_with(QUARANTINE)
}
#[derive(Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
enum Stage {
    Prepared,
    Published,
    Rollback,
}
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Journal {
    format: u32,
    uuid: Uuid,
    version: version::Version,
    stage: Stage,
    // Recorded before moving the old copy: story_path may fall back while absent.
    parked: bool,
    // Bounded finalization data, so recovery also works on another computer.
    card: Option<cards::Card>,
}
pub(super) fn temporary(root: &Path, id: Uuid, kind: &str) -> PathBuf {
    root.join(".content")
        .join(format!(".story-studio-{kind}-{id}"))
}
fn journal_path(root: &Path, id: Uuid) -> PathBuf {
    root.join(cards::DIRECTORY)
        .join(format!("{JOURNAL}{id}.json"))
}
/// No payload reads and no changes, including malformed journals.
pub(super) fn pending(root: &Path) -> Result<BTreeSet<Uuid>> {
    let mut ids = BTreeSet::new();
    for (directory, journals) in [
        (root.join(".content"), false),
        (root.join(cards::DIRECTORY), true),
    ] {
        if !directory.try_exists()? {
            continue;
        }
        safe(&directory, true)?;
        let entries = fs::read_dir(directory)?;
        for entry in entries {
            let entry = entry?;
            let name = entry.file_name().to_string_lossy().into_owned();
            if journals && name.starts_with(PENDING_JOURNAL) {
                if let Ok(journal) = read_journal(&entry.path()) {
                    ids.insert(journal.uuid);
                }
                continue;
            }
            let id = if journals {
                name.strip_prefix(JOURNAL)
                    .and_then(|v| v.strip_suffix(".json"))
            } else {
                name.strip_prefix(".story-studio-install-")
                    .or_else(|| name.strip_prefix(".story-studio-previous-"))
            };
            if let Some(id) = id.and_then(|v| Uuid::parse_str(v).ok()) {
                // Simple install interrupted before publication has no old
                // authoritative copy. Keep its existing orphan/delete behavior.
                if !journals
                    && name.starts_with(".story-studio-install-")
                    && !root.join(".content").join(folder(id)).try_exists()?
                    && !state::parked_path(root, id).try_exists()?
                {
                    continue;
                }
                ids.insert(id);
            }
        }
    }
    Ok(ids)
}
fn read_journal(path: &Path) -> Result<Journal> {
    safe(path, false)?;
    let mut bytes = Vec::new();
    fs::File::open(path)?
        .take(MAX_JOURNAL + 1)
        .read_to_end(&mut bytes)?;
    if bytes.len() as u64 > MAX_JOURNAL {
        return Err(Error::Verification);
    }
    let journal: Journal = serde_json::from_slice(&bytes).map_err(|_| Error::Verification)?;
    if journal.format != 1 || journal.version.format != 1 {
        return Err(Error::Verification);
    }
    Ok(journal)
}
fn journal_temporaries(root: &Path, id: Uuid, strict: bool) -> Result<Vec<PathBuf>> {
    let directory = root.join(cards::DIRECTORY);
    if !directory.try_exists()? {
        return Ok(vec![]);
    }
    safe(&directory, true)?;
    let mut paths = Vec::new();
    for entry in fs::read_dir(directory)? {
        let entry = entry?;
        if entry
            .file_name()
            .to_string_lossy()
            .starts_with(PENDING_JOURNAL)
        {
            match read_journal(&entry.path()) {
                Ok(journal) if journal.uuid == id => paths.push(entry.path()),
                Err(error @ (Error::Io | Error::Disconnected)) if strict => return Err(error),
                _ => {}
            }
        }
    }
    paths.sort_by_key(|p| fs::metadata(p).and_then(|m| m.modified()).ok());
    Ok(paths)
}
fn load(root: &Path, id: Uuid) -> Result<Journal> {
    let path = journal_path(root, id);
    let primary = read_journal(&path);
    if let Ok(journal) = primary.as_ref() {
        if journal.uuid == id {
            return primary;
        }
    }
    if let Some(temp) = journal_temporaries(root, id, true)?.last() {
        return read_journal(temp);
    }
    if matches!(primary, Err(Error::Io)) && path.try_exists()? {
        return Err(Error::Io);
    }
    Err(Error::Verification)
}
// IO is retryable (unplug/locked file), not evidence of corrupt bytes.
fn verified(path: &Path, journal: &Journal, metadata: &Metadata) -> Result<bool> {
    match version::full(path) {
        Ok(version) if version.payload == journal.version.payload => {
            read::check_complete(path, metadata.version, true)
        }
        Ok(_) | Err(Error::UnsafePath | Error::IncompleteStory | Error::Verification) => Ok(false),
        Err(error) => Err(error),
    }
}
fn authority(root: &Path, id: Uuid, parked: bool) -> PathBuf {
    if parked {
        state::parked_path(root, id)
    } else {
        root.join(".content").join(folder(id))
    }
}
fn check(cancel: &AtomicBool) -> Result<()> {
    if cancel.load(Ordering::SeqCst) {
        Err(Error::Cancelled)
    } else {
        Ok(())
    }
}
impl Device {
    pub(crate) fn preflight_replace(
        &self,
        id: Option<Uuid>,
        expected: &str,
        estimated: u64,
        volumes: &impl Volumes,
    ) -> Result<()> {
        let _guard = platform::access_guard();
        let mutation = writes::mutation(&self.root);
        let _lock = mutation.lock().map_err(|_| Error::Io)?;
        safe(&self.root, true)?;
        if !volumes.writable(&self.root)? {
            return Err(Error::ReadOnly);
        }
        if let Some(error) = read::metadata(&self.root)?.read_only {
            return Err(error);
        }
        if !pending(&self.root)?.is_empty() {
            return Err(Error::ReplacementPending);
        }
        if read::recovery(&self.root)?.is_some_and(RecoveryState::requires_restore) {
            return Err(Error::RecoveryRequired);
        }
        let list = read::playlist(&self.root)?;
        self.check_replacement(id.ok_or(Error::MissingStory)?, expected, &list)?;
        if read::has_missing_folders(&self.root, &list)? {
            return Err(Error::PlaylistDamaged);
        }
        let required = estimated
            .checked_add(estimated / 4)
            .and_then(|v| v.checked_add(2 * 1024 * 1024))
            .ok_or(Error::NoSpace {
                missing_bytes: u64::MAX,
            })?;
        let free = volumes.capacity(&self.root)?.0;
        if required > free {
            return Err(Error::NoSpace {
                missing_bytes: required - free,
            });
        }
        self.replacement_start_barrier(volumes)
    }
    fn replacement_start_barrier(&self, volumes: &impl Volumes) -> Result<()> {
        self.replacement_barrier(volumes)
            .map_err(|error| match error {
                Error::BarrierInterrupted => Error::BarrierUnavailable,
                other => other,
            })
    }
    pub(super) fn replacement_barrier(&self, volumes: &impl Volumes) -> Result<()> {
        match volumes.barrier(&self.root)? {
            platform::Barrier::Done => Ok(()),
            platform::Barrier::Unavailable => Err(Error::BarrierInterrupted),
        }
    }
    fn save_replacement(&self, journal: &Journal, volumes: &impl Volumes) -> Result<()> {
        let directory = self.root.join(cards::DIRECTORY);
        if !directory.try_exists()? {
            fs::create_dir(&directory)?;
        }
        safe(&directory, true)?;
        let target = journal_path(&self.root, journal.uuid);
        if target.try_exists()? {
            safe(&target, false)?;
        }
        let bytes = serde_json::to_vec(journal).map_err(|_| Error::InvalidCard)?;
        if bytes.len() as u64 > MAX_JOURNAL {
            return Err(Error::InvalidCard);
        }
        let temp = directory.join(format!("{PENDING_JOURNAL}{}", Uuid::new_v4()));
        let mut file = fs::File::create_new(&temp)?;
        file.write_all(&bytes)?;
        file.sync_all()?;
        drop(file);
        self.checkpoint()?;
        platform::replace(&temp, &target)?;
        if fs::read(target)? != bytes {
            return Err(Error::Verification);
        }
        self.replacement_barrier(volumes)?;
        self.checkpoint()
    }
    fn clear_replacement(&self, id: Uuid, volumes: &impl Volumes) -> Result<()> {
        let temporaries = journal_temporaries(&self.root, id, false)?;
        let path = journal_path(&self.root, id);
        if path.try_exists()? {
            safe(&path, false)?;
            fs::remove_file(path)?;
        }
        for temp in temporaries {
            fs::remove_file(temp)?;
        }
        self.replacement_barrier(volumes)?;
        self.checkpoint()
    }
    fn remove_replacement_tree(&self, path: &Path, volumes: &impl Volumes) -> Result<()> {
        if path.try_exists()? {
            writes::check_tree(path)?;
            self.checkpoint()?;
            fs::remove_dir_all(path)?;
            self.replacement_barrier(volumes)?;
            self.checkpoint()?;
        }
        Ok(())
    }
    fn move_replacement(&self, from: &Path, to: &Path, volumes: &impl Volumes) -> Result<()> {
        writes::check_tree(from)?;
        safe(to.parent().ok_or(Error::UnsafePath)?, true)?;
        self.checkpoint()?;
        platform::move_dir(from, to)?;
        self.replacement_barrier(volumes)?;
        self.checkpoint()
    }
    fn quarantine_replacement(
        &self,
        path: &Path,
        id: Uuid,
        nature: CopyNature,
        volumes: &impl Volumes,
    ) -> Result<()> {
        if path.try_exists()? {
            let suffix = format!("{id}-{}", Uuid::new_v4());
            let to = self
                .root
                .join(".content")
                .join(format!("{QUARANTINE}{suffix}"));
            // Never unlink: either name may share clusters with a surviving copy.
            // Renaming the directory itself does not traverse its entries. Even
            // a permanently unhashable tree (unsafe child) can be retained safely.
            safe(path, true)?;
            safe(to.parent().ok_or(Error::UnsafePath)?, true)?;
            self.checkpoint()?;
            platform::move_dir(path, &to)?;
            self.replacement_barrier(volumes)?;
            self.checkpoint()?;
            if matches!(nature, CopyNature::Independent) {
                // Only after the source name is durably gone may this copy own
                // its clusters. A cut in this second move aliases quarantines only.
                let owned = to.with_file_name(format!("{OWN_QUARANTINE}{suffix}"));
                platform::move_dir(&to, &owned)?;
                self.replacement_barrier(volumes)?;
                self.checkpoint()?;
            }
        }
        Ok(())
    }
    /// Puts the old copy back only if it is complete. A partial `previous`
    /// (interrupted removal) never displaces an existing target: both are kept,
    /// `previous` in quarantine. Without a target it is the only copy left.
    /// A read error leaves everything in place (`Err`, retryable).
    fn restore_previous(
        &self,
        target: &Path,
        previous: &Path,
        id: Uuid,
        version: u16,
        target_nature: CopyNature,
        volumes: &impl Volumes,
    ) -> Result<()> {
        if !previous.try_exists()? {
            return Ok(());
        }
        if target.try_exists()? {
            // A read error is no evidence of an incomplete copy: keep the
            // journal and both folders for a later attempt (retryable error).
            if !read::complete_or_read_error(previous, version)? {
                return self.quarantine_replacement(
                    previous,
                    id,
                    CopyNature::PossibleAlias,
                    volumes,
                );
            }
            self.quarantine_replacement(target, id, target_nature, volumes)?;
        }
        self.move_replacement(previous, target, volumes)
    }
    fn rollback_replacement(
        &self,
        journal: &mut Journal,
        version: u16,
        nature: CopyNature,
        volumes: &impl Volumes,
    ) -> Result<()> {
        journal.stage = Stage::Rollback;
        self.save_replacement(journal, volumes)?;
        let target = authority(&self.root, journal.uuid, journal.parked);
        let previous = temporary(&self.root, journal.uuid, "previous");
        self.restore_previous(&target, &previous, journal.uuid, version, nature, volumes)?;
        self.quarantine_replacement(
            &temporary(&self.root, journal.uuid, "install"),
            journal.uuid,
            nature,
            volumes,
        )?;
        if target.try_exists()? {
            self.clear_replacement(journal.uuid, volumes)?;
        }
        Ok(())
    }
    pub(super) fn check_replacement(
        &self,
        id: Uuid,
        expected: &str,
        list: &[Uuid],
    ) -> Result<PathBuf> {
        let path = state::story_path(&self.root, id);
        // Raw state retains hidden identity even while its directory is absent.
        let hidden = read::hidden(&self.root)?;
        if (!list.contains(&id) && !hidden.contains(&id)) || !path.try_exists()? {
            return Err(Error::MissingStory);
        }
        if version::light(&path)? != expected {
            return Err(Error::Changed);
        }
        Ok(path)
    }
    #[allow(clippy::too_many_arguments)]
    pub(super) fn replace_payload(
        &self,
        story: &crate::services::storyteller::cipher::EncryptedStory,
        expected: &str,
        card: Option<cards::Card>,
        old: &[Uuid],
        volumes: &impl Volumes,
        metadata: &Metadata,
        cancel: &AtomicBool,
        progress: Option<&install::CopyProgress>,
    ) -> Result<Outcome> {
        check(cancel)?;
        if let Some(card) = &card {
            self.check_replacement_card(story.uuid, card)?;
        }
        let target = self.check_replacement(story.uuid, expected, old)?;
        if !story.matches_device(&self.root) {
            return Err(Error::Changed);
        }
        if !read::complete(&story.path, metadata.version) {
            return Err(Error::IncompleteStory);
        }
        // Both bounded journal generations can coexist during publication.
        self.check_install_space(&story.path, old.len(), 2 * MAX_JOURNAL, volumes)?;
        self.replacement_start_barrier(volumes)?; // before D15, journal or payload bytes
        let md = fs::read(self.root.join(".md"))?;
        let hidden = if self.root.join(".pi.hidden").try_exists()? {
            Some(fs::read(self.root.join(".pi.hidden"))?)
        } else {
            None
        };
        self.backup(metadata.serial().ok_or(Error::InvalidMetadata)?)
            .map_err(|_| Error::BackupFailed)?;
        self.checkpoint()?;
        let temp = temporary(&self.root, story.uuid, "install");
        let previous = temporary(&self.root, story.uuid, "previous");
        // Before the first rename this temporary cannot alias an installed story.
        let staged = (|| {
            let version = self.stage_replacement(story, &temp, cancel, progress)?;
            self.replacement_start_barrier(volumes)?;
            self.checkpoint()?;
            check(cancel)?;
            let current_hidden = if self.root.join(".pi.hidden").try_exists()? {
                Some(fs::read(self.root.join(".pi.hidden"))?)
            } else {
                None
            };
            if fs::read(self.root.join(".md"))? != md
                || read::playlist(&self.root)? != old
                || current_hidden != hidden
                || self.check_replacement(story.uuid, expected, old)? != target
            {
                return Err(Error::Changed);
            }
            Ok(version)
        })();
        let version = match staged {
            Ok(version) => version,
            Err(error) => {
                // A simulated/process cut leaves durable evidence for resume.
                if error != Error::Interrupted {
                    self.remove_replacement_tree(&temp, volumes)
                        .map_err(|cleanup| {
                            if error == Error::BarrierUnavailable
                                && cleanup == Error::BarrierInterrupted
                            {
                                Error::BarrierUnavailable
                            } else {
                                cleanup
                            }
                        })?;
                }
                return Err(error);
            }
        };
        let mut journal = Journal {
            format: 1,
            uuid: story.uuid,
            version,
            stage: Stage::Prepared,
            parked: target == state::parked_path(&self.root, story.uuid),
            card,
        };
        self.save_replacement(&journal, volumes)?;
        if check(cancel).is_err() {
            self.remove_replacement_tree(&temp, volumes)?;
            self.clear_replacement(story.uuid, volumes)?;
            return Err(Error::Cancelled);
        }
        self.move_replacement(&target, &previous, volumes)?;
        // From here cancellation is deferred until the real outcome is known.
        self.move_replacement(&temp, &target, volumes)?;
        if !verified(&target, &journal, metadata)? {
            // Both moves completed in this process: the new copy cannot alias the old one.
            self.rollback_replacement(
                &mut journal,
                metadata.version,
                CopyNature::Independent,
                volumes,
            )?;
            return Err(Error::ReplacementRestored);
        }
        journal.stage = Stage::Published;
        self.save_replacement(&journal, volumes)?;
        self.remove_replacement_tree(&previous, volumes)?;
        self.finish_replacement(&journal, volumes)
    }
    fn finish_replacement(&self, journal: &Journal, volumes: &impl Volumes) -> Result<Outcome> {
        let card_result = journal
            .card
            .as_ref()
            .map(|card| self.replace_card_locked(journal.uuid, card.clone()));
        if card_result == Some(Err(Error::Interrupted)) {
            return Err(Error::Interrupted);
        }
        self.checkpoint()?;
        // Unreadable `.pi` content must not block the exit: repair and restore
        // are refused while a replacement is pending. IO stays retryable.
        let listed = match read::playlist(&self.root) {
            Ok(_) => true,
            Err(error @ (Error::Io | Error::Disconnected)) => return Err(error),
            Err(_) => false,
        };
        if listed {
            self.mark_sent_version_locked(journal.uuid, Some(journal.version.clone()))?;
        }
        self.replacement_barrier(volumes)?;
        self.checkpoint()?;
        self.clear_replacement(journal.uuid, volumes)?;
        Ok(if !listed || card_result.is_some_and(|r| r.is_err()) {
            Outcome::StateWarning
        } else {
            Outcome::Complete
        })
    }
    /// Called only by the explicit resume gesture under mutation + backup scope.
    pub(super) fn resume_replacement(
        &self,
        volumes: &impl Volumes,
        metadata: &Metadata,
    ) -> Result<Outcome> {
        let interrupted = pending(&self.root)?;
        if interrupted.is_empty() {
            return Ok(Outcome::Complete);
        }
        self.replacement_barrier(volumes)?;
        self.backup(metadata.serial().ok_or(Error::InvalidMetadata)?)
            .map_err(|_| Error::BackupFailed)?;
        let mut outcome = Outcome::Complete;
        for id in interrupted {
            self.checkpoint()?;
            let temp = temporary(&self.root, id, "install");
            let previous = temporary(&self.root, id, "previous");
            let loaded = load(&self.root, id);
            if let Err(error @ (Error::Io | Error::Disconnected)) = loaded {
                return Err(error);
            }
            let Ok(mut journal) = loaded else {
                // Recovery precedes playlist repair; use the actual authority,
                // including a hidden story whose parking failed.
                let mut target = state::story_path(&self.root, id);
                if !target.try_exists()? {
                    let listed = read::playlist(&self.root).is_ok_and(|list| list.contains(&id));
                    let parked = !listed
                        && state::load(&self.root)
                            .hidden
                            .iter()
                            .any(|h| h.uuid == id.to_string() && !h.external && !h.hiding);
                    target = authority(&self.root, id, parked);
                }
                if previous.try_exists()? {
                    // Without intent preserve both copies, restore the old one if complete.
                    self.restore_previous(
                        &target,
                        &previous,
                        id,
                        metadata.version,
                        CopyNature::PossibleAlias,
                        volumes,
                    )?;
                    self.quarantine_replacement(&temp, id, CopyNature::PossibleAlias, volumes)?;
                    self.clear_replacement(id, volumes)?;
                } else if target.try_exists()? {
                    // An unhashable target is no exit-less state: install is then
                    // only retained (quarantine). IO stays retryable (unplug).
                    let target_payload = match version::full(&target) {
                        Ok(v) => Some(v.payload),
                        Err(Error::UnsafePath | Error::IncompleteStory | Error::Verification) => {
                            None
                        }
                        Err(error) => return Err(error),
                    };
                    // Identical content may mean FAT aliases. Never unlink it.
                    if temp.try_exists()?
                        && read::complete(&target, metadata.version)
                        && target_payload.as_ref().is_some_and(|payload| {
                            version::full(&temp).is_ok_and(|v| v.payload != *payload)
                        })
                    {
                        self.remove_replacement_tree(&temp, volumes)?;
                    } else {
                        self.quarantine_replacement(&temp, id, CopyNature::PossibleAlias, volumes)?;
                    }
                    self.clear_replacement(id, volumes)?;
                }
                continue;
            };
            let target = authority(&self.root, id, journal.parked);
            if journal.stage == Stage::Rollback {
                self.rollback_replacement(
                    &mut journal,
                    metadata.version,
                    CopyNature::PossibleAlias,
                    volumes,
                )?;
                continue;
            }
            if !target.try_exists()? && previous.try_exists()? {
                if temp.try_exists()? && verified(&temp, &journal, metadata)? {
                    self.move_replacement(&temp, &target, volumes)?;
                } else {
                    self.rollback_replacement(
                        &mut journal,
                        metadata.version,
                        CopyNature::PossibleAlias,
                        volumes,
                    )?;
                    continue;
                }
            }
            if target.try_exists()? && previous.try_exists()? {
                if !verified(&target, &journal, metadata)? {
                    self.rollback_replacement(
                        &mut journal,
                        metadata.version,
                        CopyNature::PossibleAlias,
                        volumes,
                    )?;
                    continue;
                }
                self.replacement_barrier(volumes)?;
                journal.stage = Stage::Published;
                self.save_replacement(&journal, volumes)?;
                // Either rename may have left aliases, including if an earlier
                // resume already quarantined install before being interrupted.
                self.quarantine_replacement(&temp, id, CopyNature::PossibleAlias, volumes)?;
                self.quarantine_replacement(&previous, id, CopyNature::PossibleAlias, volumes)?;
            }
            if target.try_exists()? && !previous.try_exists()? {
                if journal.stage == Stage::Prepared && temp.try_exists()? {
                    // Journal durable, first rename not started: old still authoritative.
                    self.rollback_replacement(
                        &mut journal,
                        metadata.version,
                        CopyNature::Independent,
                        volumes,
                    )?;
                } else {
                    // The story is already published; only finish sidecars and intent.
                    if verified(&target, &journal, metadata)? {
                        self.quarantine_replacement(&temp, id, CopyNature::PossibleAlias, volumes)?;
                        if self.finish_replacement(&journal, volumes)? == Outcome::StateWarning {
                            outcome = Outcome::StateWarning;
                        }
                    } else {
                        self.quarantine_replacement(&temp, id, CopyNature::PossibleAlias, volumes)?;
                        self.clear_replacement(id, volumes)?;
                    }
                    // Closed here: a Hide finished by this finalization must not
                    // trigger the parked-copy branch below a second time.
                    continue;
                }
            }
            if journal.stage == Stage::Published
                && !target.try_exists()?
                && !previous.try_exists()?
                && !temp.try_exists()?
            {
                // A pending Hide finished during finalization may have moved the
                // published copy to the other allowed location (D33). Finish
                // only if that copy carries the recorded fingerprint.
                let other = authority(&self.root, id, !journal.parked);
                if other.try_exists()?
                    && verified(&other, &journal, metadata)?
                    && self.finish_replacement(&journal, volumes)? == Outcome::StateWarning
                {
                    outcome = Outcome::StateWarning;
                }
            }
        }
        if pending(&self.root)?.is_empty() {
            Ok(outcome)
        } else {
            Err(Error::ReplacementPending)
        }
    }
}
