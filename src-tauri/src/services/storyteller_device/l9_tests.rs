use super::*;
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc,
};
struct Room {
    free: u64,
    unit: u64,
    writable: bool,
    barrier: platform::Barrier,
}
impl Volumes for Room {
    fn barrier(&self, _: &Path) -> Result<platform::Barrier> {
        Ok(self.barrier)
    }
    fn mounted_removable(&self) -> Result<Vec<PathBuf>> {
        Ok(vec![])
    }
    fn capacity(&self, _: &Path) -> Result<(u64, u64)> {
        Ok((self.free, self.free))
    }
    fn allocation_unit(&self, _: &Path) -> Result<u64> {
        Ok(self.unit)
    }
    fn writable(&self, _: &Path) -> Result<bool> {
        Ok(self.writable)
    }
}
fn room() -> Room {
    Room {
        free: 64 * 1024 * 1024,
        unit: 32768,
        writable: true,
        barrier: platform::Barrier::Done,
    }
}
fn staged(f: &Fixture, id: Uuid) -> crate::services::storyteller::cipher::EncryptedStory {
    if !f.root.join(".content").join(folder(id)).exists() {
        f.story(id);
    }
    let source = f.base.join(format!("staged-{}", folder(id)));
    fs::rename(f.root.join(".content").join(folder(id)), &source).unwrap();
    encrypt(f, id, source)
}
fn encrypt(
    f: &Fixture,
    id: Uuid,
    source: PathBuf,
) -> crate::services::storyteller::cipher::EncryptedStory {
    let output = f.base.join(format!("encrypted-{}", Uuid::new_v4()));
    fs::create_dir(&output).unwrap();
    crate::services::storyteller::cipher::V6Cipher::from_metadata(&f.root)
        .unwrap()
        .encrypt_story(
            &crate::services::storyteller::PlainStory {
                input: None,
                notices: Vec::new(),
                path: source,
                total_bytes: 0,
                uuid: id,
            },
            &output,
            &AtomicBool::new(false),
        )
        .unwrap()
}
fn action(
    story: crate::services::storyteller::cipher::EncryptedStory,
    position: Option<usize>,
) -> Action {
    Action::Install {
        story,
        position,
        cancel: Arc::new(AtomicBool::new(false)),
        progress: None,
    }
}

fn replacement_story(f: &Fixture) -> crate::services::storyteller::cipher::EncryptedStory {
    f.story(C);
    let source = f.base.join("new-story");
    fs::rename(f.root.join(".content").join(folder(C)), &source).unwrap();
    fs::write(source.join("sf/000/00000000"), b"new media for replacement").unwrap();
    let output = f
        .base
        .join(format!("replacement-encrypted-{}", Uuid::new_v4()));
    fs::create_dir(&output).unwrap();
    let mut story = crate::services::storyteller::cipher::DeviceCipher::for_writing(&f.root)
        .unwrap()
        .encrypt_story(
            &crate::services::storyteller::PlainStory {
                input: None,
                notices: vec![],
                path: source,
                total_bytes: 0,
                uuid: B,
            },
            &output,
            &AtomicBool::new(false),
        )
        .unwrap();
    story.input = Some("new-input".into());
    story
}
fn replacement_action(
    story: crate::services::storyteller::cipher::EncryptedStory,
    expected: String,
) -> Action {
    Action::Replace {
        story,
        expected_payload: expected,
        card: Some(crate::services::storyteller_device::cards::Card {
            title: "New title".into(),
            description: "New description".into(),
            age_min: Some(4),
            age_max: Some(8),
            cover_png: None,
        }),
        cancel: Arc::new(AtomicBool::new(false)),
        progress: None,
    }
}
fn resume(f: &Fixture) -> Result<Outcome> {
    f.device()
        .apply_with_catalogue(Action::ResumeReplacement, &room(), Some(&Catalogue))
}
fn payload(path: &Path) -> String {
    version::full(path).unwrap().payload
}
fn quarantines(f: &Fixture) -> Vec<PathBuf> {
    fs::read_dir(f.root.join(".content"))
        .unwrap()
        .map(|e| e.unwrap().path())
        .filter(|p| replacement::quarantined(&p.file_name().unwrap().to_string_lossy()))
        .collect()
}
fn alias_tree(source: &Path, target: &Path) {
    fs::create_dir(target).unwrap();
    for entry in fs::read_dir(source).unwrap() {
        let entry = entry.unwrap();
        let to = target.join(entry.file_name());
        if entry.file_type().unwrap().is_dir() {
            alias_tree(&entry.path(), &to);
        } else {
            // Same physical file under two names, not an independent copy.
            fs::hard_link(entry.path(), to).unwrap();
        }
    }
}
#[test]
fn quarantine_stale_alias_to_another_story_root_or_rf_is_never_released() {
    for subfolder in ["", "rf"] {
        let f = Fixture::new();
        let other = state::story_path(&f.root, A);
        fs::write(other.join("sf/000/00000000"), b"another story").unwrap();
        let q = f
            .root
            .join(".content")
            .join(format!(".story-studio-quarantine-{B}-stale"));
        alias_tree(&other.join(subfolder), &q);
        assert_ne!(payload(&q), payload(&state::story_path(&f.root, B)));
        let before = device_snapshot(&f.root);
        assert_eq!(f.inventory().quarantines.releasable.count, 0);
        assert_eq!(
            f.device()
                .apply_with_catalogue(Action::ReleaseQuarantines, &room(), Some(&Catalogue)),
            Ok(Outcome::QuarantinesReleased {
                deleted: 0,
                retained: 1
            })
        );
        assert_eq!(device_snapshot(&f.root), before);
        assert!(read::complete(&other, 6));
    }
}
#[test]
fn quarantine_inspection_releasable_requires_creation_marker_and_valid_published_story() {
    let f = Fixture::new();
    for prefix in [".story-studio-quarantine-", replacement::OWN_QUARANTINE] {
        let q = f
            .root
            .join(".content")
            .join(format!("{prefix}{B}-different"));
        fs::create_dir(&q).unwrap();
        fs::write(q.join("ni"), b"different").unwrap();
    }
    let summary = f.inventory().quarantines;
    assert_eq!(summary.count, 2);
    assert_eq!(summary.releasable.count, 1);
    assert_eq!(summary.releasable.total_bytes, Some(9));
    assert_eq!(
        f.device()
            .apply_with_catalogue(Action::ReleaseQuarantines, &room(), Some(&Catalogue)),
        Ok(Outcome::QuarantinesReleased {
            deleted: 1,
            retained: 1
        })
    );
}
#[test]
fn quarantine_missing_published_file_is_retained_without_io_error() {
    let f = Fixture::new();
    let q = f
        .root
        .join(".content")
        .join(format!("{}{}-copy", replacement::OWN_QUARANTINE, B));
    fs::create_dir(&q).unwrap();
    fs::write(q.join("ni"), b"different").unwrap();
    fs::remove_file(state::story_path(&f.root, B).join("li")).unwrap();
    assert_eq!(f.inventory().quarantines.releasable.count, 0);
    assert_eq!(
        f.device()
            .apply_with_catalogue(Action::ReleaseQuarantines, &room(), Some(&Catalogue)),
        Ok(Outcome::QuarantinesReleased {
            deleted: 0,
            retained: 1
        })
    );
    assert!(q.exists());
}
#[test]
fn quarantine_inspection_ignores_file_entries_and_reports_unknown_size() {
    let f = Fixture::new();
    fs::write(
        f.root
            .join(".content")
            .join(format!("{}{}-file", replacement::OWN_QUARANTINE, B)),
        b"file",
    )
    .unwrap();
    let summary = f.inventory().quarantines;
    assert_eq!(summary.count, 0);
    assert_eq!(summary.total_bytes, None);
    assert_eq!(summary.releasable.count, 0);
}
#[test]
fn replacement_quarantine_creation_nature_before_first_rename_and_after_publish() {
    for before_first_move in [true, false] {
        let (f, _, _) = replacement_snapshot(
            false,
            if before_first_move {
                "prepared"
            } else {
                "published"
            },
        );
        if before_first_move {
            fs::rename(
                replacement::temporary(&f.root, B, "previous"),
                f.root.join(".content").join(folder(B)),
            )
            .unwrap();
        }
        resume(&f).unwrap();
        let paths = quarantines(&f);
        assert_eq!(paths.len(), 1);
        assert_eq!(
            paths[0]
                .file_name()
                .unwrap()
                .to_string_lossy()
                .starts_with(replacement::OWN_QUARANTINE),
            before_first_move
        );
        assert!(replacement::pending(&f.root).unwrap().is_empty());
        assert!(!f
            .inventory()
            .stories
            .iter()
            .any(|story| replacement::quarantined(&story.folder)));
        assert_eq!(
            f.device().apply(Action::DeleteOrphan(
                paths[0].file_name().unwrap().to_str().unwrap().into()
            )),
            Err(Error::UnsafePath)
        );
    }
}
#[test]
fn replacement_recovery_quarantine_sites_default_to_possible_alias() {
    for case in [
        "bad-install",
        "corrupt-target",
        "partial-previous",
        "finished",
        "unverified",
        "no-journal",
    ] {
        let (f, _, _) = replacement_snapshot(
            false,
            if case == "bad-install" {
                "bad-install"
            } else {
                "published"
            },
        );
        let target = f.root.join(".content").join(folder(B));
        let previous = replacement::temporary(&f.root, B, "previous");
        if matches!(case, "corrupt-target" | "partial-previous" | "unverified") {
            corrupt_sound_preserving_length(&target);
        }
        if case == "partial-previous" {
            fs::remove_file(previous.join("ni")).unwrap();
        }
        if matches!(case, "finished" | "unverified" | "no-journal") {
            alias_tree(&target, &replacement::temporary(&f.root, B, "install"));
        }
        if matches!(case, "finished" | "unverified") {
            fs::remove_dir_all(&previous).unwrap();
        }
        if case == "no-journal" {
            fs::remove_file(
                f.root
                    .join(".storystudio")
                    .join(format!("replacement-{B}.json")),
            )
            .unwrap();
        }
        resume(&f).unwrap();
        let paths = quarantines(&f);
        assert!(!paths.is_empty(), "{case}");
        assert!(
            paths.iter().all(|p| !p
                .file_name()
                .unwrap()
                .to_string_lossy()
                .starts_with(replacement::OWN_QUARANTINE)),
            "{case}"
        );
    }
}
#[cfg(windows)]
#[test]
fn replacement_clear_ignores_unreadable_temporary_of_any_uuid() {
    use std::os::windows::fs::OpenOptionsExt;
    for id in [B, C] {
        let (f, _, _) = replacement_snapshot(false, "published");
        let dir = f.root.join(".storystudio");
        let mut bytes: serde_json::Value =
            serde_json::from_slice(&fs::read(dir.join(format!("replacement-{B}.json"))).unwrap())
                .unwrap();
        bytes["uuid"] = serde_json::json!(id);
        let temp = dir.join(".replacement-pending-locked");
        fs::write(&temp, serde_json::to_vec(&bytes).unwrap()).unwrap();
        let locked = fs::OpenOptions::new()
            .read(true)
            .share_mode(0)
            .open(&temp)
            .unwrap();
        assert_eq!(resume(&f), Ok(Outcome::Complete));
        assert!(replacement::pending(&f.root).unwrap().is_empty());
        drop(locked);
        assert!(temp.exists());
    }
}
#[test]
fn quarantine_release_retains_fat_alias_and_deletes_different_contents() {
    for hidden in [false, true] {
        let f = Fixture::new();
        if hidden {
            f.device().apply(Action::Hide(B)).unwrap();
        }
        let target = state::story_path(&f.root, B);
        let original = payload(&target);
        let alias = f
            .root
            .join(".content")
            .join(format!(".story-studio-quarantine-{B}-alias"));
        alias_tree(&target, &alias);
        let different = f
            .root
            .join(".content")
            .join(format!(".story-studio-quarantine-own-{B}-different"));
        fs::create_dir(&different).unwrap();
        fs::write(different.join("ni"), b"interrupted copy").unwrap();
        assert_eq!(
            f.device()
                .apply_with_catalogue(Action::ReleaseQuarantines, &room(), Some(&Catalogue)),
            Ok(Outcome::QuarantinesReleased {
                deleted: 1,
                retained: 1
            })
        );
        assert!(!different.exists());
        assert!(alias.exists());
        assert_eq!(payload(&target), original);
        assert!(read::complete(&target, 6));
        assert_eq!(payload(&alias), original);
    }
}

#[test]
fn quarantine_release_retains_owned_fat_alias_and_deletes_different_contents() {
    for hidden in [false, true] {
        let f = Fixture::new();
        if hidden {
            f.device().apply(Action::Hide(B)).unwrap();
        }
        let target = state::story_path(&f.root, B);
        let original = payload(&target);
        let alias = f
            .root
            .join(".content")
            .join(format!(".story-studio-quarantine-own-{B}-alias"));
        alias_tree(&target, &alias);
        assert_eq!(f.inventory().quarantines.releasable.count, 0);
        let different = f
            .root
            .join(".content")
            .join(format!(".story-studio-quarantine-own-{B}-different"));
        fs::create_dir(&different).unwrap();
        fs::write(different.join("ni"), b"interrupted copy").unwrap();
        assert_eq!(
            f.device()
                .apply_with_catalogue(Action::ReleaseQuarantines, &room(), Some(&Catalogue)),
            Ok(Outcome::QuarantinesReleased {
                deleted: 1,
                retained: 1
            })
        );
        assert!(!different.exists());
        assert!(alias.exists());
        assert_eq!(payload(&target), original);
        assert!(read::complete(&target, 6));
        assert_eq!(payload(&alias), original);
    }
}

#[test]
fn quarantine_release_without_published_uuid_keeps_copy_and_other_story() {
    let f = Fixture::new();
    let target = state::story_path(&f.root, A);
    let alias = f
        .root
        .join(".content")
        .join(format!(".story-studio-quarantine-{C}-alias"));
    alias_tree(&target, &alias);
    let before = device_snapshot(&f.root);
    assert_eq!(
        f.device()
            .apply_with_catalogue(Action::ReleaseQuarantines, &room(), Some(&Catalogue)),
        Ok(Outcome::QuarantinesReleased {
            deleted: 0,
            retained: 1
        })
    );
    assert_eq!(device_snapshot(&f.root), before);
}

#[test]
fn quarantine_release_unavailable_barrier_preserves_ownership_and_device() {
    let f = Fixture::new();
    let owned =
        f.root
            .join(".content")
            .join(format!("{}{}-different", replacement::OWN_QUARANTINE, B));
    fs::create_dir(&owned).unwrap();
    fs::write(owned.join("ni"), b"different").unwrap();
    assert_eq!(f.inventory().quarantines.releasable.count, 1);
    let before = device_snapshot(&f.root);
    let mut volume = room();
    volume.barrier = platform::Barrier::Unavailable;
    let error = f
        .device()
        .apply_with_catalogue(Action::ReleaseQuarantines, &volume, Some(&Catalogue))
        .unwrap_err();
    assert_eq!(error, Error::QuarantineReleaseUnavailable);
    assert_eq!(
        crate::support::user_message::UserMessage::from(error).code,
        crate::support::user_message::codes::STORYTELLER_RELEASE_UNAVAILABLE
    );
    assert_eq!(device_snapshot(&f.root), before);
    assert!(owned.is_dir());
    assert_eq!(f.inventory().quarantines.releasable.count, 1);
}

#[test]
fn quarantine_release_cut_is_retained_and_never_replayed() {
    let mut interruptions = 0;
    for cut in 0..15 {
        let f = Fixture::new();
        let target = state::story_path(&f.root, B);
        let original = payload(&target);
        let different = f
            .root
            .join(".content")
            .join(format!(".story-studio-quarantine-own-{B}-different"));
        fs::create_dir_all(different.join("sf/000")).unwrap();
        fs::write(different.join("ni"), b"different").unwrap();
        fs::write(different.join("sf/000/00000000"), b"different sound").unwrap();
        let mut d = f.device();
        d.fail_at = Some(cut);
        let first = d.apply_with_catalogue(Action::ReleaseQuarantines, &room(), Some(&Catalogue));
        if first.is_err() {
            interruptions += 1;
        }
        let retained = quarantines(&f)
            .into_iter()
            .filter(|p| {
                !p.file_name()
                    .unwrap()
                    .to_string_lossy()
                    .starts_with(replacement::OWN_QUARANTINE)
            })
            .collect::<Vec<_>>();
        let before = retained
            .iter()
            .map(|p| (p.clone(), payload(p)))
            .collect::<Vec<_>>();
        let inventory = f.inventory();
        if !retained.is_empty() {
            assert_eq!(inventory.quarantines.releasable.count, 0);
        }
        f.device()
            .apply_with_catalogue(Action::ReleaseQuarantines, &room(), Some(&Catalogue))
            .unwrap();
        for (path, fingerprint) in before {
            assert_eq!(payload(&path), fingerprint);
        }
        assert!(!different.exists());
        assert_eq!(payload(&target), original);
        assert!(read::complete(&target, 6));
        if first.is_ok() {
            break;
        }
    }
    assert!(interruptions >= 4);
}

#[test]
fn quarantine_release_refuses_pending_replacement_and_mutation_lock() {
    let (f, _, _) = replacement_snapshot(false, "published");
    let before = device_snapshot(&f.root);
    assert_eq!(
        f.device()
            .apply_with_catalogue(Action::ReleaseQuarantines, &room(), Some(&Catalogue)),
        Err(Error::ReplacementPending)
    );
    assert_eq!(device_snapshot(&f.root), before);
    let mutation = writes::mutation(&f.root);
    let _lock = mutation.lock().unwrap();
    assert_eq!(
        f.device()
            .apply_with_catalogue(Action::ReleaseQuarantines, &room(), Some(&Catalogue)),
        Err(Error::Busy)
    );
}

#[cfg(windows)]
#[test]
fn quarantine_release_read_io_refuses_every_deletion() {
    use std::os::windows::fs::OpenOptionsExt;
    let f = Fixture::new();
    for suffix in ["a", "z"] {
        let copy = f
            .root
            .join(".content")
            .join(format!(".story-studio-quarantine-own-{B}-{suffix}"));
        fs::create_dir(&copy).unwrap();
        fs::write(copy.join("ni"), b"different").unwrap();
    }
    let before = device_snapshot(&f.root);
    let locked_path = f
        .root
        .join(".content")
        .join(format!(".story-studio-quarantine-own-{B}-z/ni"));
    let locked = fs::OpenOptions::new()
        .read(true)
        .share_mode(0)
        .open(locked_path)
        .unwrap();
    assert_eq!(
        f.device()
            .apply_with_catalogue(Action::ReleaseQuarantines, &room(), Some(&Catalogue)),
        Err(Error::Io)
    );
    drop(locked);
    assert_eq!(device_snapshot(&f.root), before);
}

#[test]
fn quarantine_release_keeps_copy_when_published_story_is_incomplete() {
    let f = Fixture::new();
    let copy = f
        .root
        .join(".content")
        .join(format!(".story-studio-quarantine-own-{B}-copy"));
    fs::create_dir(&copy).unwrap();
    fs::write(copy.join("ni"), b"different").unwrap();
    fs::write(state::story_path(&f.root, B).join("ni"), b"damaged index").unwrap();
    let before = device_snapshot(&f.root);
    assert_eq!(
        f.device()
            .apply_with_catalogue(Action::ReleaseQuarantines, &room(), Some(&Catalogue)),
        Ok(Outcome::QuarantinesReleased {
            deleted: 0,
            retained: 1
        })
    );
    assert_eq!(device_snapshot(&f.root), before);
}

#[test]
fn quarantine_release_keeps_unhashable_copy_without_following_links() {
    let f = Fixture::new();
    let target = state::story_path(&f.root, B);
    let original = payload(&target);
    let copy = f
        .root
        .join(".content")
        .join(format!(".story-studio-quarantine-own-{B}-unsafe"));
    fs::create_dir(&copy).unwrap();
    let outside = f.base.join("outside");
    fs::create_dir(&outside).unwrap();
    fs::write(outside.join("keep"), b"untouched").unwrap();
    let link = copy.join("unsafe-child");
    #[cfg(windows)]
    {
        let output = std::process::Command::new("cmd")
            .args(["/C", "mklink", "/J"])
            .arg(&link)
            .arg(&outside)
            .output()
            .unwrap();
        assert!(output.status.success());
    }
    #[cfg(unix)]
    std::os::unix::fs::symlink(&outside, &link).unwrap();
    let summary = f.inventory().quarantines;
    assert_eq!(summary.count, 1);
    assert_eq!(summary.total_bytes, None);
    assert_eq!(
        f.device()
            .apply_with_catalogue(Action::ReleaseQuarantines, &room(), Some(&Catalogue)),
        Ok(Outcome::QuarantinesReleased {
            deleted: 0,
            retained: 1
        })
    );
    assert_eq!(payload(&target), original);
    assert_eq!(fs::read(outside.join("keep")).unwrap(), b"untouched");
    #[cfg(windows)]
    fs::remove_dir(&link).unwrap();
    #[cfg(unix)]
    fs::remove_file(&link).unwrap();
}

#[test]
fn quarantine_inspection_counts_copies_without_changing_device() {
    let f = Fixture::new();
    let empty = f.inventory();
    assert_eq!(empty.quarantines.count, 0);
    assert_eq!(empty.quarantines.total_bytes, Some(0));
    let target = state::story_path(&f.root, B);
    let copy = f
        .root
        .join(".content")
        .join(format!(".story-studio-quarantine-{B}-test"));
    alias_tree(&target, &copy);
    let before = device_snapshot(&f.root);
    let inventory = f.inventory();
    assert_eq!(inventory.quarantines.count, 1);
    assert!(inventory.quarantines.total_bytes.unwrap() > 0);
    assert!(!inventory
        .stories
        .iter()
        .any(|story| replacement::quarantined(&story.folder)));
    assert_eq!(device_snapshot(&f.root), before);
    assert!(read::complete(&target, 6));
}

#[test]
fn replacement_fat_alias_survives_two_resumes_and_interrupted_quarantine() {
    for phase in ["prepared", "published", "no-journal"] {
        for cut in 0..55 {
            let (f, _, new) = replacement_snapshot(false, "published");
            let target = state::story_path(&f.root, B);
            alias_tree(&target, &replacement::temporary(&f.root, B, "install"));
            let path = f
                .root
                .join(".storystudio")
                .join(format!("replacement-{B}.json"));
            if phase == "no-journal" {
                fs::remove_file(&path).unwrap();
                fs::remove_dir_all(replacement::temporary(&f.root, B, "previous")).unwrap();
            } else if phase == "prepared" {
                let mut value: serde_json::Value =
                    serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
                value["stage"] = "prepared".into();
                fs::write(&path, serde_json::to_vec(&value).unwrap()).unwrap();
            }
            let mut device = f.device();
            device.fail_at = Some(cut);
            let first =
                device.apply_with_catalogue(Action::ResumeReplacement, &room(), Some(&Catalogue));
            resume(&f).unwrap();
            resume(&f).unwrap();
            assert_eq!(payload(&target), new, "{phase}/{cut}");
            assert!(read::complete(&target, 6));
            assert!(replacement::pending(&f.root).unwrap().is_empty());
            let retained = quarantines(&f);
            assert!(retained.iter().any(|p| payload(p) == new));
            assert!(retained.iter().all(|p| !p
                .file_name()
                .unwrap()
                .to_string_lossy()
                .starts_with(replacement::OWN_QUARANTINE)));
            let inv = inspect(&f.root, &room(), Some(&Catalogue)).unwrap();
            assert!(!inv
                .stories
                .iter()
                .any(|s| replacement::quarantined(&s.folder)));
            for path in retained {
                assert_eq!(
                    f.device().apply(Action::DeleteOrphan(
                        path.file_name().unwrap().to_string_lossy().into()
                    )),
                    Err(Error::UnsafePath)
                );
            }
            if first.is_ok() {
                break;
            }
        }
    }
}
#[test]
fn replacement_invalid_card_is_refused_before_backup_or_payload_bytes() {
    for invalid in ["description", "ages", "future"] {
        let f = Fixture::new();
        let target = state::story_path(&f.root, B);
        let old = payload(&target);
        let mut action =
            replacement_action(replacement_story(&f), version::light(&target).unwrap());
        if let Action::Replace {
            card: Some(ref mut card),
            ..
        } = action
        {
            match invalid {
                "description" => card.description = "a".repeat(20_001),
                "ages" => card.age_min = Some(9),
                _ => {
                    fs::create_dir_all(f.root.join(".storystudio")).unwrap();
                    fs::write(
                        f.root.join(".storystudio").join(format!("{B}.json")),
                        b"{\"version\":2}",
                    )
                    .unwrap();
                }
            }
        }
        assert_eq!(
            f.device()
                .apply_with_catalogue(action, &room(), Some(&Catalogue)),
            Err(if invalid == "future" {
                Error::FutureCard
            } else {
                Error::InvalidCard
            })
        );
        assert!(f.backups().is_empty());
        assert!(!replacement::temporary(&f.root, B, "install").exists());
        assert!(replacement::pending(&f.root).unwrap().is_empty());
        assert_eq!(payload(&target), old);
    }
}
#[test]
fn replacement_card_write_failure_after_publication_is_warning_without_pending() {
    let f = Fixture::new();
    let target = state::story_path(&f.root, B);
    let story = replacement_story(&f);
    let new = payload(&story.path);
    let mut action = replacement_action(story, version::light(&target).unwrap());
    let root = f.root.clone();
    if let Action::Replace {
        ref mut progress, ..
    } = action
    {
        *progress = Some(Box::new(move |event| {
            if matches!(event, CopyEvent::Finalizing) {
                fs::create_dir_all(root.join(".storystudio").join(format!("{B}.json"))).unwrap();
            }
        }));
    }
    assert_eq!(
        f.device()
            .apply_with_catalogue(action, &room(), Some(&Catalogue)),
        Ok(Outcome::StateWarning)
    );
    assert_eq!(payload(&target), new);
    assert!(replacement::pending(&f.root).unwrap().is_empty());
    assert_eq!(
        state::load(&f.root).versions[&B.to_string()]["payload"],
        new
    );
}
struct OnReplacementBarrier(Box<dyn Fn(&Path)>);
#[test]
fn replacement_resume_legacy_invalid_or_future_card_finishes_with_warning() {
    for kind in ["invalid", "future"] {
        let (f, _, new) = replacement_snapshot(false, "published");
        let directory = f.root.join(".storystudio");
        if kind == "invalid" {
            let path = directory.join(format!("replacement-{B}.json"));
            let mut value: serde_json::Value =
                serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
            value["card"]["description"] = "a".repeat(20_001).into();
            fs::write(path, serde_json::to_vec(&value).unwrap()).unwrap();
        } else {
            fs::write(directory.join(format!("{B}.json")), b"{\"version\":2}").unwrap();
        }
        assert_eq!(resume(&f), Ok(Outcome::StateWarning));
        assert_eq!(payload(&state::story_path(&f.root, B)), new);
        assert!(replacement::pending(&f.root).unwrap().is_empty());
        resume(&f).unwrap();
    }
}
#[test]
fn replacement_non_atomic_journal_uses_latest_valid_temporary_and_cleans_them() {
    for primary in ["missing", "unreadable"] {
        let (f, _, new) = replacement_snapshot(false, "published");
        let directory = f.root.join(".storystudio");
        let path = directory.join(format!("replacement-{B}.json"));
        let mut value: serde_json::Value =
            serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
        let latest = directory.join(".replacement-pending-latest");
        fs::write(&latest, serde_json::to_vec(&value).unwrap()).unwrap();
        value["card"]["description"] = "Obsolete generation".into();
        let earlier = directory.join(".replacement-pending-earlier");
        fs::write(&earlier, serde_json::to_vec(&value).unwrap()).unwrap();
        for (path, seconds) in [(&earlier, 100), (&latest, 200)] {
            fs::File::options()
                .write(true)
                .open(path)
                .unwrap()
                .set_times(fs::FileTimes::new().set_modified(
                    std::time::SystemTime::UNIX_EPOCH + std::time::Duration::from_secs(seconds),
                ))
                .unwrap();
        }
        if primary == "missing" {
            fs::remove_file(&path).unwrap();
        } else {
            fs::write(&path, b"broken").unwrap();
        }
        resume(&f).unwrap();
        assert_eq!(payload(&state::story_path(&f.root, B)), new);
        assert_eq!(
            f.device().repatriation_card(B).unwrap().description,
            "New description"
        );
        assert!(!latest.exists() && !earlier.exists() && !path.exists());
        assert!(replacement::pending(&f.root).unwrap().is_empty());
    }
}
#[test]
fn replacement_without_journal_uses_unparked_hidden_folder_with_unreadable_playlist() {
    let f = Fixture::new();
    f.device().apply(Action::Hide(B)).unwrap();
    let target = f.root.join(".content").join(folder(B));
    fs::rename(state::parked_path(&f.root, B), &target).unwrap();
    let old = payload(&target);
    let temp = replacement::temporary(&f.root, B, "install");
    fs::create_dir(&temp).unwrap();
    fs::write(temp.join("partial"), b"interrupted copy").unwrap();
    fs::write(f.root.join(".pi"), b"unreadable").unwrap();
    resume(&f).unwrap();
    assert_eq!(payload(&target), old);
    assert!(!temp.exists());
    assert!(replacement::pending(&f.root).unwrap().is_empty());
    assert_eq!(fs::read(f.root.join(".pi")).unwrap(), b"unreadable");
}
#[test]
fn replacement_prepared_with_target_alone_verifies_before_recording_sidecars() {
    for matching in [false, true] {
        let (f, _, new) = replacement_snapshot(false, "deleted");
        let path = f
            .root
            .join(".storystudio")
            .join(format!("replacement-{B}.json"));
        let mut value: serde_json::Value =
            serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
        value["stage"] = "prepared".into();
        fs::write(&path, serde_json::to_vec(&value).unwrap()).unwrap();
        if !matching {
            corrupt_sound_preserving_length(&state::story_path(&f.root, B));
        }
        let before = state::load(&f.root).versions;
        resume(&f).unwrap();
        if matching {
            assert_eq!(
                state::load(&f.root).versions[&B.to_string()]["payload"],
                new
            );
            assert_eq!(
                f.device().repatriation_card(B).unwrap().description,
                "New description"
            );
        } else {
            assert_eq!(state::load(&f.root).versions, before);
            assert_ne!(
                f.device().repatriation_card(B).unwrap().description,
                "New description"
            );
        }
        assert!(replacement::pending(&f.root).unwrap().is_empty());
    }
}
#[cfg(windows)]
#[test]
fn replacement_transient_temporary_read_error_does_not_trigger_rollback() {
    use std::os::windows::fs::OpenOptionsExt;
    let (f, _, new) = replacement_snapshot(false, "published");
    let journal = f
        .root
        .join(".storystudio")
        .join(format!("replacement-{B}.json"));
    let temporary = f.root.join(".storystudio/.replacement-pending-test");
    fs::rename(&journal, &temporary).unwrap();
    let before = device_snapshot(&f.root);
    let locked = fs::OpenOptions::new()
        .read(true)
        .share_mode(0)
        .open(&temporary)
        .unwrap();
    assert_eq!(resume(&f), Err(Error::Io));
    assert_eq!(payload(&state::story_path(&f.root, B)), new);
    drop(locked);
    assert_eq!(device_snapshot(&f.root), before);
    resume(&f).unwrap();
}

#[cfg(windows)]
#[test]
fn replacement_transient_journal_read_error_does_not_trigger_rollback() {
    use std::os::windows::fs::OpenOptionsExt;
    let (f, _, new) = replacement_snapshot(false, "published");
    let path = f
        .root
        .join(".storystudio")
        .join(format!("replacement-{B}.json"));
    let locked = fs::OpenOptions::new()
        .read(true)
        .share_mode(0)
        .open(&path)
        .unwrap();
    assert_eq!(resume(&f), Err(Error::Io));
    assert!(replacement::temporary(&f.root, B, "previous").exists());
    assert!(quarantines(&f).is_empty());
    assert_eq!(payload(&state::story_path(&f.root, B)), new);
    drop(locked);
    resume(&f).unwrap();
}
#[cfg(windows)]
#[test]
fn replacement_transient_hash_read_failure_leaves_both_copies_for_later_resume() {
    use std::os::windows::fs::OpenOptionsExt;
    for published in [false, true] {
        let (f, _, new) =
            replacement_snapshot(false, if published { "published" } else { "prepared" });
        let at = if published {
            state::story_path(&f.root, B)
        } else {
            replacement::temporary(&f.root, B, "install")
        };
        let locked = fs::OpenOptions::new()
            .read(true)
            .share_mode(0)
            .open(at.join("sf/000/00000000"))
            .unwrap();
        assert_eq!(resume(&f), Err(Error::Io));
        assert!(replacement::temporary(&f.root, B, "previous").exists());
        assert!(quarantines(&f).is_empty());
        assert!(at.exists());
        drop(locked);
        resume(&f).unwrap();
        assert_eq!(payload(&state::story_path(&f.root, B)), new);
    }
}
#[test]
fn replacement_unhashable_tree_is_quarantined_and_previous_restored() {
    for published in [false, true] {
        let (f, old, _) =
            replacement_snapshot(false, if published { "published" } else { "prepared" });
        let at = if published {
            state::story_path(&f.root, B)
        } else {
            replacement::temporary(&f.root, B, "install")
        };
        let outside = f.base.join("outside");
        fs::create_dir(&outside).unwrap();
        fs::write(outside.join("keep"), b"untouched").unwrap();
        let link = at.join("unsafe-child");
        #[cfg(windows)]
        {
            let output = std::process::Command::new("cmd")
                .args(["/C", "mklink", "/J"])
                .arg(&link)
                .arg(&outside)
                .output()
                .unwrap();
            assert!(output.status.success());
        }
        #[cfg(unix)]
        std::os::unix::fs::symlink(&outside, &link).unwrap();
        resume(&f).unwrap();
        assert_eq!(payload(&state::story_path(&f.root, B)), old);
        assert!(replacement::pending(&f.root).unwrap().is_empty());
        assert_eq!(fs::read(outside.join("keep")).unwrap(), b"untouched");
        let retained = quarantines(&f);
        assert_eq!(retained.len(), 1);
        #[cfg(windows)]
        fs::remove_dir(retained[0].join("unsafe-child")).unwrap();
        #[cfg(unix)]
        fs::remove_file(retained[0].join("unsafe-child")).unwrap();
    }
}
#[test]
fn replacement_without_journal_and_unhashable_target_retains_install_and_exits() {
    let (f, _, new) = replacement_snapshot(false, "published");
    let target = state::story_path(&f.root, B);
    let temp = replacement::temporary(&f.root, B, "install");
    alias_tree(&target, &temp);
    fs::remove_file(
        f.root
            .join(".storystudio")
            .join(format!("replacement-{B}.json")),
    )
    .unwrap();
    fs::remove_dir_all(replacement::temporary(&f.root, B, "previous")).unwrap();
    let outside = f.base.join("outside");
    fs::create_dir(&outside).unwrap();
    fs::write(outside.join("keep"), b"untouched").unwrap();
    let link = target.join("unsafe-child");
    #[cfg(windows)]
    {
        let output = std::process::Command::new("cmd")
            .args(["/C", "mklink", "/J"])
            .arg(&link)
            .arg(&outside)
            .output()
            .unwrap();
        assert!(output.status.success());
    }
    #[cfg(unix)]
    std::os::unix::fs::symlink(&outside, &link).unwrap();
    // Before: version::full(target) failed on every resume, pending forever.
    resume(&f).unwrap();
    assert!(replacement::pending(&f.root).unwrap().is_empty());
    assert!(!temp.exists());
    let retained = quarantines(&f);
    assert_eq!(retained.len(), 1);
    assert_eq!(payload(&retained[0]), new);
    assert_eq!(fs::read(outside.join("keep")).unwrap(), b"untouched");
    #[cfg(windows)]
    fs::remove_dir(&link).unwrap();
    #[cfg(unix)]
    fs::remove_file(&link).unwrap();
}
#[test]
fn replacement_pending_catalogue_cover_keeps_device_cover() {
    let f = Fixture::new();
    seed_custom_name(&f);
    let path = f.root.join(".storystudio").join(format!("{B}.json"));
    let mut value: serde_json::Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
    let mut bytes = std::io::Cursor::new(Vec::new());
    image::DynamicImage::new_rgb8(2, 2)
        .write_to(&mut bytes, image::ImageFormat::Png)
        .unwrap();
    let cover = bytes.into_inner();
    use base64::Engine;
    value["card"]["cover_png"] = base64::engine::general_purpose::STANDARD
        .encode(&cover)
        .into();
    fs::write(path, serde_json::to_vec(&value).unwrap()).unwrap();
    for pending in [false, true] {
        let card = f.device().replacement_catalogue_card(
            B,
            crate::services::storyteller_device::cards::CatalogueCard {
                card: crate::services::storyteller_device::cards::Card {
                    title: "Catalogue".into(),
                    description: "Updated".into(),
                    age_min: None,
                    age_max: None,
                    cover_png: None,
                },
                cover_pending: pending,
            },
        );
        assert_eq!(card.cover_png, pending.then(|| cover.clone()));
    }
}
impl Volumes for OnReplacementBarrier {
    fn mounted_removable(&self) -> Result<Vec<PathBuf>> {
        Ok(vec![])
    }
    fn capacity(&self, root: &Path) -> Result<(u64, u64)> {
        room().capacity(root)
    }
    fn allocation_unit(&self, root: &Path) -> Result<u64> {
        room().allocation_unit(root)
    }
    fn writable(&self, _: &Path) -> Result<bool> {
        Ok(true)
    }
    fn barrier(&self, root: &Path) -> Result<platform::Barrier> {
        (self.0)(root);
        Ok(platform::Barrier::Done)
    }
}
#[test]
fn replacement_cancellation_between_renames_finishes_and_returns_real_outcome() {
    let f = Fixture::new();
    let target = state::story_path(&f.root, B);
    let story = replacement_story(&f);
    let new = payload(&story.path);
    let action = replacement_action(story, version::light(&target).unwrap());
    let Action::Replace { ref cancel, .. } = action else {
        unreachable!()
    };
    let cancel = Arc::clone(cancel);
    let volume = OnReplacementBarrier(Box::new(move |root| {
        if replacement::temporary(root, B, "previous").exists()
            && !root.join(".content").join(folder(B)).exists()
        {
            cancel.store(true, Ordering::SeqCst);
        }
    }));
    assert_eq!(
        f.device()
            .apply_with_catalogue(action, &volume, Some(&Catalogue)),
        Ok(Outcome::Complete)
    );
    assert_eq!(payload(&target), new);
    assert!(replacement::pending(&f.root).unwrap().is_empty());
}
#[test]
fn replacement_corrupt_after_publish_rolls_back_even_when_cancelled() {
    let f = Fixture::new();
    let target = state::story_path(&f.root, B);
    let old = payload(&target);
    let action = replacement_action(replacement_story(&f), version::light(&target).unwrap());
    let Action::Replace { ref cancel, .. } = action else {
        unreachable!()
    };
    let cancel = Arc::clone(cancel);
    let once = AtomicBool::new(false);
    let volume = OnReplacementBarrier(Box::new(move |root| {
        let target = root.join(".content").join(folder(B));
        if replacement::temporary(root, B, "previous").exists()
            && target.exists()
            && !replacement::temporary(root, B, "install").exists()
            && !once.swap(true, Ordering::SeqCst)
        {
            corrupt_sound_preserving_length(&target);
            cancel.store(true, Ordering::SeqCst);
        }
    }));
    assert_eq!(
        f.device()
            .apply_with_catalogue(action, &volume, Some(&Catalogue)),
        Err(Error::ReplacementRestored)
    );
    assert_eq!(payload(&target), old);
    assert!(replacement::pending(&f.root).unwrap().is_empty());
    let paths = quarantines(&f);
    assert_eq!(paths.len(), 1);
    assert!(paths[0]
        .file_name()
        .unwrap()
        .to_string_lossy()
        .starts_with(replacement::OWN_QUARANTINE));
}
fn seed_custom_name(f: &Fixture) {
    let directory = f
        .root
        .join(crate::services::storyteller_device::cards::DIRECTORY);
    fs::create_dir_all(&directory).unwrap();
    fs::write(directory.join(format!("{B}.json")), serde_json::to_vec(&serde_json::json!({
        "version":1,"uuid":B,"pending_name":true,
        "card":{"title":"My own name","description":"Old description","age_min":null,"age_max":null,"cover_png":null}
    })).unwrap()).unwrap();
}
#[test]
fn replacement_every_checkpoint_then_new_session_recovery_preserves_a_complete_copy() {
    let mut interruptions = 0;
    for hidden in [false, true] {
        for cut in 0..100 {
            let f = Fixture::new();
            if hidden {
                f.device().apply(Action::Hide(B)).unwrap();
            }
            seed_custom_name(&f);
            let list = fs::read(f.root.join(".pi")).unwrap();
            let initial_state = state::load(&f.root).hidden;
            let old = payload(&state::story_path(&f.root, B));
            let expected = version::light(&state::story_path(&f.root, B)).unwrap();
            let story = replacement_story(&f);
            let new = payload(&story.path);
            let mut device = f.device();
            device.fail_at = Some(cut);
            let result = device.apply_with_catalogue(
                replacement_action(story, expected),
                &room(),
                Some(&Catalogue),
            );
            if result.is_err() {
                assert!(
                    matches!(result, Err(Error::Interrupted | Error::BackupFailed)),
                    "hidden={hidden}, cut={cut}: {result:?}"
                );
                interruptions += 1;
            }
            if !replacement::pending(&f.root).unwrap().is_empty() {
                let inv = inspect(&f.root, &room(), Some(&Catalogue)).unwrap();
                assert_eq!(inv.playlist_state, PlaylistState::ReplacementPending);
                assert!(!inv.stories.iter().any(|s| install_temporary(&s.folder)));
                assert_eq!(
                    f.device().apply(Action::RepairPlaylist),
                    Err(Error::ReplacementPending)
                );
                assert_eq!(f.device().repair_preview(), Err(Error::ReplacementPending));
                assert_eq!(
                    f.device()
                        .apply(Action::DeleteOrphan(format!(".story-studio-previous-{B}"))),
                    Err(Error::ReplacementPending)
                );
            }
            resume(&f).unwrap();
            resume(&f).unwrap(); // replay after success
            assert!(
                replacement::pending(&f.root).unwrap().is_empty(),
                "hidden={hidden}, cut={cut}"
            );
            let target = state::story_path(&f.root, B);
            assert!(read::complete(&target, 6), "hidden={hidden}, cut={cut}");
            let actual = payload(&target);
            assert!(actual == old || actual == new, "hidden={hidden}, cut={cut}");
            assert_eq!(fs::read(f.root.join(".pi")).unwrap(), list);
            assert!(state::load(&f.root).hidden == initial_state);
            let card = f.device().repatriation_card(B).unwrap();
            assert_eq!(card.title, "My own name");
            if actual == new {
                assert_eq!(card.description, "New description");
                let state = state::load(&f.root);
                let v: version::Version =
                    serde_json::from_value(state.versions[&B.to_string()].clone()).unwrap();
                assert_eq!(v.payload, new);
                assert_eq!(v.input.as_deref(), Some("new-input"));
                assert!(state.sent.contains_key(&B.to_string()));
            }
            if result.is_ok() {
                break;
            }
        }
    }
    assert!(interruptions > 30);
}

#[test]
fn replacement_refusals_do_not_write_payload_or_backup() {
    for refusal in ["space", "barrier", "changed", "missing", "official"] {
        let f = Fixture::new();
        let story = replacement_story(&f);
        let mut expected = version::light(&state::story_path(&f.root, B)).unwrap();
        let mut volume = room();
        let mut story = story;
        let error = match refusal {
            "space" => {
                volume.free = 0;
                Error::NoSpace { missing_bytes: 0 }
            }
            "barrier" => {
                volume.barrier = platform::Barrier::Unavailable;
                Error::BarrierUnavailable
            }
            "changed" => {
                expected = "stale".into();
                Error::Changed
            }
            "missing" => {
                fs::remove_dir_all(state::story_path(&f.root, B)).unwrap();
                Error::MissingStory
            }
            _ => {
                story.uuid = A;
                Error::OfficialStory
            }
        };
        let result = f.device().apply_with_catalogue(
            replacement_action(story, expected),
            &volume,
            Some(&Catalogue),
        );
        if refusal == "space" {
            assert!(matches!(result, Err(Error::NoSpace { missing_bytes }) if missing_bytes > 0));
        } else {
            assert_eq!(result, Err(error), "{refusal}");
        }
        assert!(f.backups().is_empty(), "{refusal}");
        assert!(replacement::pending(&f.root).unwrap().is_empty());
    }
    let f = Fixture::new();
    let mut volume = room();
    volume.barrier = platform::Barrier::Unavailable;
    let story = staged(&f, C);
    f.device()
        .apply_with_catalogue(action(story, None), &volume, Some(&Catalogue))
        .unwrap();
}

/// A durable on-device snapshot at a protocol boundary. No process memory or
/// local catalogue is available to recovery (as on a different computer).
fn replacement_snapshot(hidden: bool, phase: &str) -> (Fixture, String, String) {
    let f = Fixture::new();
    if hidden {
        f.device().apply(Action::Hide(B)).unwrap();
    }
    seed_custom_name(&f);
    let target = state::story_path(&f.root, B);
    let old = payload(&target);
    let story = replacement_story(&f);
    let mut version = version::full(&story.path).unwrap();
    version.input = story.input;
    let new = version.payload.clone();
    let temp = replacement::temporary(&f.root, B, "install");
    let previous = replacement::temporary(&f.root, B, "previous");
    fs::rename(story.path, &temp).unwrap();
    fs::rename(&target, &previous).unwrap();
    if matches!(phase, "published" | "deleted") {
        fs::rename(&temp, &target).unwrap();
    }
    if phase == "deleted" {
        fs::remove_dir_all(&previous).unwrap();
    }
    if phase == "bad-install" {
        corrupt_sound_preserving_length(&temp);
    }
    if phase == "incomplete-install" {
        fs::remove_file(temp.join("ni")).unwrap();
    }
    let journal = f
        .root
        .join(crate::services::storyteller_device::cards::DIRECTORY)
        .join(format!("replacement-{B}.json"));
    fs::write(journal, serde_json::to_vec(&serde_json::json!({
        "format":1, "uuid":B, "version":version, "stage":if matches!(phase,"published"|"deleted") {"published"} else {"prepared"},
        "parked":hidden, "card":{"title":"New title","description":"New description","age_min":4,"age_max":8,"cover_png":null}
    })).unwrap()).unwrap();
    (f, old, new)
}
#[test]
fn replacement_resume_every_checkpoint_can_itself_be_interrupted_and_replayed() {
    let mut interruptions = 0;
    for hidden in [false, true] {
        for phase in [
            "prepared",
            "published",
            "deleted",
            "bad-install",
            "incomplete-install",
        ] {
            for cut in 0..60 {
                let (f, old, new) = replacement_snapshot(hidden, phase);
                let mut device = f.device();
                device.fail_at = Some(cut);
                let result = device.apply_with_catalogue(
                    Action::ResumeReplacement,
                    &room(),
                    Some(&Catalogue),
                );
                if result.is_err() {
                    assert!(
                        matches!(result, Err(Error::Interrupted | Error::BackupFailed)),
                        "{hidden}/{phase}/{cut}: {result:?}"
                    );
                    interruptions += 1;
                }
                resume(&f).unwrap();
                let target = state::story_path(&f.root, B);
                assert!(read::complete(&target, 6), "{hidden}/{phase}/{cut}");
                assert_eq!(
                    payload(&target),
                    if phase.ends_with("install") {
                        old
                    } else {
                        new.clone()
                    },
                    "{hidden}/{phase}/{cut}"
                );
                assert_eq!(
                    read::playlist(&f.root).unwrap(),
                    if hidden { vec![A] } else { vec![A, B] }
                );
                assert_eq!(
                    read::hidden(&f.root).unwrap(),
                    if hidden { vec![B] } else { vec![] }
                );
                assert!(replacement::pending(&f.root).unwrap().is_empty());
                if !phase.ends_with("install") {
                    let state = state::load(&f.root);
                    assert_eq!(state.versions[&B.to_string()]["payload"], new);
                    assert_eq!(
                        f.device().repatriation_card(B).unwrap().description,
                        "New description"
                    );
                }
                if result.is_ok() {
                    break;
                }
            }
        }
    }
    assert!(interruptions > 50);
}
#[test]
fn replacement_untrusted_journal_restores_old_and_quarantines_unverified_copies() {
    for invalid in [false, true] {
        for published in [false, true] {
            let (f, old, _) =
                replacement_snapshot(false, if published { "published" } else { "prepared" });
            let journal = f
                .root
                .join(crate::services::storyteller_device::cards::DIRECTORY)
                .join(format!("replacement-{B}.json"));
            if invalid {
                fs::write(&journal, b"broken").unwrap();
            } else {
                fs::remove_file(&journal).unwrap();
            }
            let previous = replacement::temporary(&f.root, B, "previous");
            let temp = replacement::temporary(&f.root, B, "install");
            resume(&f).unwrap();
            let target = state::story_path(&f.root, B);
            assert_eq!(payload(&target), old);
            assert!(!previous.exists());
            assert!(!temp.exists());
            assert!(!journal.exists());
            assert!(replacement::pending(&f.root).unwrap().is_empty());
            assert!(!quarantines(&f).is_empty());
        }
    }
}
#[test]
fn replacement_published_but_corrupt_restores_previous_and_quarantines_new() {
    let (f, old, _) = replacement_snapshot(false, "published");
    corrupt_sound_preserving_length(&state::story_path(&f.root, B));
    resume(&f).unwrap();
    assert_eq!(payload(&state::story_path(&f.root, B)), old);
    assert!(replacement::pending(&f.root).unwrap().is_empty());
    assert_eq!(quarantines(&f).len(), 1);
}
fn corrupt_sound_preserving_length(story: &Path) {
    let before = version::light(story).unwrap();
    let sound = story.join("sf/000/00000000");
    let mut bytes = fs::read(&sound).unwrap();
    bytes[0] ^= 1;
    fs::write(sound, bytes).unwrap();
    assert_eq!(
        version::light(story).unwrap(),
        before,
        "only a full payload read can detect this corruption"
    );
}
#[test]
fn replacement_recovery_handles_partially_deleted_previous_and_rollback_install() {
    let (f, _, new) = replacement_snapshot(false, "published");
    // Unplug during recursive previous cleanup, after an individual unlink.
    fs::remove_file(replacement::temporary(&f.root, B, "previous").join("ni")).unwrap();
    resume(&f).unwrap();
    assert_eq!(payload(&state::story_path(&f.root, B)), new);
    assert!(replacement::pending(&f.root).unwrap().is_empty());

    let (f, old, _) = replacement_snapshot(true, "bad-install");
    let journal_path = f
        .root
        .join(".storystudio")
        .join(format!("replacement-{B}.json"));
    let mut journal: serde_json::Value =
        serde_json::from_slice(&fs::read(&journal_path).unwrap()).unwrap();
    journal["stage"] = serde_json::json!("rollback");
    fs::write(journal_path, serde_json::to_vec(&journal).unwrap()).unwrap();
    fs::rename(
        replacement::temporary(&f.root, B, "previous"),
        state::parked_path(&f.root, B),
    )
    .unwrap();
    fs::remove_file(replacement::temporary(&f.root, B, "install").join("ni")).unwrap();
    resume(&f).unwrap();
    assert_eq!(payload(&state::story_path(&f.root, B)), old);
    assert_eq!(read::hidden(&f.root).unwrap(), vec![B]);
    assert!(replacement::pending(&f.root).unwrap().is_empty());
}

struct BarrierFailure {
    at: usize,
    calls: std::cell::Cell<usize>,
}
impl Volumes for BarrierFailure {
    fn mounted_removable(&self) -> Result<Vec<PathBuf>> {
        Ok(vec![])
    }
    fn capacity(&self, root: &Path) -> Result<(u64, u64)> {
        room().capacity(root)
    }
    fn allocation_unit(&self, root: &Path) -> Result<u64> {
        room().allocation_unit(root)
    }
    fn writable(&self, _: &Path) -> Result<bool> {
        Ok(true)
    }
    fn barrier(&self, _: &Path) -> Result<platform::Barrier> {
        let call = self.calls.get();
        self.calls.set(call + 1);
        if call == self.at {
            Err(Error::Io)
        } else {
            Ok(platform::Barrier::Done)
        }
    }
}
#[test]
fn replacement_barrier_failures_after_rename_and_during_resume_keep_a_complete_copy() {
    for recovering in [false, true] {
        for at in 0..15 {
            let (f, old, new, action) = if recovering {
                let (f, old, new) = replacement_snapshot(false, "prepared");
                (f, old, new, Action::ResumeReplacement)
            } else {
                let f = Fixture::new();
                let expected = version::light(&state::story_path(&f.root, B)).unwrap();
                let old = payload(&state::story_path(&f.root, B));
                let story = replacement_story(&f);
                let new = payload(&story.path);
                (f, old, new, replacement_action(story, expected))
            };
            let result = f.device().apply_with_catalogue(
                action,
                &BarrierFailure {
                    at,
                    calls: std::cell::Cell::new(0),
                },
                Some(&Catalogue),
            );
            if result.is_err() {
                assert_eq!(result, Err(Error::Io), "{recovering}/{at}");
            }
            resume(&f).unwrap();
            let target = state::story_path(&f.root, B);
            assert!(read::complete(&target, 6));
            let actual = payload(&target);
            assert!(actual == old || actual == new, "{recovering}/{at}");
        }
    }
}
#[test]
fn replacement_cancelled_during_copy_keeps_old_and_cleans_install_immediately() {
    let f = Fixture::new();
    let expected = version::light(&state::story_path(&f.root, B)).unwrap();
    let old = payload(&state::story_path(&f.root, B));
    let story = replacement_story(&f);
    let mut device = f.device();
    device.after_install_chunk = Some(|cancel| cancel.store(true, Ordering::SeqCst));
    assert_eq!(
        device.apply_with_catalogue(
            replacement_action(story, expected),
            &room(),
            Some(&Catalogue)
        ),
        Err(Error::Cancelled)
    );
    assert_eq!(payload(&state::story_path(&f.root, B)), old);
    assert!(!replacement::temporary(&f.root, B, "install").exists());
    resume(&f).unwrap();
    assert!(replacement::pending(&f.root).unwrap().is_empty());
    assert_eq!(payload(&state::story_path(&f.root, B)), old);
}
#[test]
fn replacement_rechecks_confirmation_and_playlist_after_the_copy_before_any_rename() {
    for changed in ["payload", "playlist", "metadata"] {
        let f = Fixture::new();
        let expected = version::light(&state::story_path(&f.root, B)).unwrap();
        let mirror = f.device().mirror(&[(B, None)]).unwrap();
        assert_eq!(
            mirror[0].expected_payload.as_deref(),
            Some(expected.as_str())
        );
        f.device()
            .preflight_replace(Some(B), &expected, 0, &room())
            .unwrap();
        assert_eq!(
            f.device().preflight_replace(Some(B), "stale", 0, &room()),
            Err(Error::Changed)
        );
        assert_eq!(
            f.device().preflight_replace(Some(C), &expected, 0, &room()),
            Err(Error::MissingStory)
        );
        let story = replacement_story(&f);
        let root = f.root.clone();
        let mut action = replacement_action(story, expected);
        if let Action::Replace {
            ref mut progress, ..
        } = action
        {
            let once = AtomicBool::new(false);
            *progress = Some(Box::new(move |event| {
                if matches!(event, CopyEvent::Copied { .. }) && !once.swap(true, Ordering::SeqCst) {
                    match changed {
                        "payload" => {
                            fs::write(root.join(".content").join(folder(B)).join("li"), [1; 16])
                                .unwrap()
                        }
                        "playlist" => fs::write(
                            root.join(".pi"),
                            [B.as_bytes().as_slice(), A.as_bytes().as_slice()].concat(),
                        )
                        .unwrap(),
                        _ => {
                            let mut bytes = fs::read(root.join(".md")).unwrap();
                            bytes[26..40].copy_from_slice(b"00000000000043");
                            fs::write(root.join(".md"), bytes).unwrap();
                        }
                    }
                }
            }));
        }
        assert_eq!(
            f.device()
                .apply_with_catalogue(action, &room(), Some(&Catalogue)),
            Err(Error::Changed),
            "{changed}"
        );
        assert!(f.root.join(".content").join(folder(B)).exists());
        assert!(!replacement::temporary(&f.root, B, "previous").exists());
        assert!(!f
            .root
            .join(".storystudio")
            .join(format!("replacement-{B}.json"))
            .exists());
        resume(&f).unwrap();
    }
}
#[test]
fn simple_install_residue_without_an_old_copy_keeps_its_orphan_delete_route() {
    let f = Fixture::new();
    let temp = replacement::temporary(&f.root, C, "install");
    fs::create_dir(&temp).unwrap();
    fs::write(temp.join("partial"), b"incomplete simple send").unwrap();
    assert!(replacement::pending(&f.root).unwrap().is_empty());
    let inventory = inspect(&f.root, &room(), Some(&Catalogue)).unwrap();
    assert!(!inventory.replacement_pending);
    assert!(inventory
        .stories
        .iter()
        .any(|s| s.folder == format!(".story-studio-install-{C}")));
    f.device()
        .apply(Action::DeleteOrphan(format!(".story-studio-install-{C}")))
        .unwrap();
    assert!(!temp.exists());
}
#[test]
fn replacement_preserves_hidden_and_visible_stories_on_v1_v2_and_both_v3_formats() {
    for metadata_version in 1u16..=7 {
        for hidden in [false, true] {
            let f = Fixture::new();
            if metadata_version <= 5 {
                let (mut md, _) = super::v2_md_with_key();
                md[..2].copy_from_slice(&metadata_version.to_le_bytes());
                fs::write(f.root.join(".md"), md).unwrap();
                for id in [A, B] {
                    fs::write(f.root.join(".content").join(folder(id)).join("bt"), [0; 16])
                        .unwrap();
                }
            } else if metadata_version == 7 {
                let mut md = fs::read(f.root.join(".md")).unwrap();
                md[..2].copy_from_slice(&7u16.to_le_bytes());
                md.resize(128, 0);
                fs::write(f.root.join(".md"), md).unwrap();
            }
            if hidden {
                f.device().apply(Action::Hide(B)).unwrap();
            }
            let expected = version::light(&state::story_path(&f.root, B)).unwrap();
            let story = replacement_story(&f);
            let new = payload(&story.path);
            f.device()
                .apply_with_catalogue(
                    replacement_action(story, expected),
                    &room(),
                    Some(&Catalogue),
                )
                .unwrap();
            let target = state::story_path(&f.root, B);
            assert!(
                read::complete(&target, metadata_version),
                "{metadata_version}/{hidden}"
            );
            assert_eq!(payload(&target), new);
            assert_eq!(
                read::hidden(&f.root).unwrap(),
                if hidden { vec![B] } else { vec![] }
            );
            assert_eq!(
                read::playlist(&f.root).unwrap(),
                if hidden { vec![A] } else { vec![A, B] }
            );
            assert_eq!(
                state::load(&f.root).versions[&B.to_string()]["payload"],
                new
            );
        }
    }
}
#[test]
fn replacement_preserves_a_custom_name_after_pending_name_was_acknowledged() {
    let f = Fixture::new();
    f.device()
        .name_card(B, &EmptyCards, "My synchronized name".into())
        .unwrap();
    let record: serde_json::Value = serde_json::from_slice(
        &fs::read(f.root.join(".storystudio").join(format!("{B}.json"))).unwrap(),
    )
    .unwrap();
    assert_eq!(record["pending_name"], false);
    let expected = version::light(&state::story_path(&f.root, B)).unwrap();
    let story = replacement_story(&f);
    f.device()
        .apply_with_catalogue(
            replacement_action(story, expected),
            &room(),
            Some(&Catalogue),
        )
        .unwrap();
    let card = f.device().repatriation_card(B).unwrap();
    assert_eq!(card.title, "My synchronized name");
    assert_eq!(card.description, "New description");
    assert_eq!(
        state::load(&f.root).custom_names[&B.to_string()],
        "My synchronized name"
    );
}
#[test]
fn install_in_middle_and_duplicate_is_a_prewrite_refusal() {
    let f = Fixture::new();
    let story = staged(&f, C);
    let source = story.path.clone();
    f.device()
        .apply_with_catalogue(action(story, Some(1)), &room(), Some(&Catalogue))
        .unwrap();
    assert_eq!(read::playlist(&f.root).unwrap(), vec![A, C, B]);
    f.coherent();
    let count = f.backups().len();
    let duplicate = encrypt(&f, C, source);
    assert_eq!(
        f.device()
            .apply_with_catalogue(action(duplicate, None), &room(), Some(&Catalogue)),
        Err(Error::Duplicate { position: Some(1) })
    );
    assert_eq!(f.backups().len(), count);
}
#[test]
fn install_reports_bytes_copied_then_finalizing_once_after_the_last_byte() {
    let f = Fixture::new();
    let story = staged(&f, C);
    let events = Arc::new(std::sync::Mutex::new(Vec::new()));
    let seen = Arc::clone(&events);
    f.device()
        .apply_with_catalogue(
            Action::Install {
                story,
                position: None,
                cancel: Arc::new(AtomicBool::new(false)),
                progress: Some(Box::new(move |event| seen.lock().unwrap().push(event))),
            },
            &room(),
            Some(&Catalogue),
        )
        .unwrap();
    let events = events.lock().unwrap();
    assert_eq!(events.last(), Some(&CopyEvent::Finalizing));
    assert_eq!(
        events
            .iter()
            .filter(|e| **e == CopyEvent::Finalizing)
            .count(),
        1
    );
    assert!(events.len() > 1);
    assert!(events[..events.len() - 1]
        .iter()
        .all(|e| matches!(e, CopyEvent::Copied { .. })));
}
#[test]
fn exact_e0_size_includes_empty_directories_and_zero_length_files() {
    let f = Fixture::new();
    let path = f.base.join("allocation");
    fs::create_dir(&path).unwrap();
    fs::create_dir(path.join("empty")).unwrap();
    for (name, size) in [("a", 0), ("b", 1), ("c", 32768), ("d", 32769)] {
        fs::write(path.join(name), vec![0; size]).unwrap();
    }
    assert_eq!(install::allocated_size(&path, 32768).unwrap(), 6 * 32768);
    assert_eq!(
        install::allocated_size(&path, 0),
        Err(Error::NoSpace {
            missing_bytes: u64::MAX
        })
    );
}
#[test]
fn insufficient_capacity_and_read_only_do_not_write() {
    for writable in [true, false] {
        let f = Fixture::new();
        let story = staged(&f, C);
        let mut v = room();
        v.free = 1;
        v.writable = writable;
        assert_eq!(
            f.device()
                .apply_with_catalogue(action(story, None), &v, Some(&Catalogue)),
            Err(if writable {
                Error::NoSpace {
                    missing_bytes: 60 * 32768 - 1,
                }
            } else {
                Error::ReadOnly
            })
        );
        assert!(f.backups().is_empty());
        assert_eq!(read::playlist(&f.root).unwrap(), vec![A, B]);
    }
}
#[test]
fn damaged_list_and_official_story_refuse_before_copy() {
    let f = Fixture::new();
    let story = staged(&f, A); // listed, but the source is official first
    assert_eq!(
        f.device()
            .apply_with_catalogue(action(story, None), &room(), Some(&Catalogue)),
        Err(Error::PlaylistDamaged)
    );
    let f = Fixture::new();
    f.list(&[B]);
    let story = staged(&f, A);
    assert_eq!(
        f.device()
            .apply_with_catalogue(action(story, None), &room(), Some(&Catalogue)),
        Err(Error::OfficialStory)
    );
    assert!(f.backups().is_empty());
}
#[test]
fn cancellation_before_copy_never_enters_playlist() {
    let f = Fixture::new();
    let story = staged(&f, C);
    assert_eq!(
        f.device().apply_with_catalogue(
            Action::Install {
                story,
                position: None,
                cancel: Arc::new(AtomicBool::new(true)),
                progress: None,
            },
            &room(),
            Some(&Catalogue)
        ),
        Err(Error::Cancelled)
    );
    f.coherent();
    assert_eq!(read::playlist(&f.root).unwrap(), vec![A, B]);
}
#[test]
fn every_copy_and_playlist_cut_preserves_existing_entries_and_no_dangling_uuid() {
    for step in 0..70 {
        let f = Fixture::new();
        let story = staged(&f, C);
        let mut device = f.device();
        device.fail_at = Some(step);
        let result = device.apply_with_catalogue(action(story, Some(1)), &room(), Some(&Catalogue));
        f.coherent();
        let ids = read::playlist(&f.root).unwrap();
        assert!(ids.contains(&A) && ids.contains(&B));
        if result == Err(Error::Interrupted) && !ids.contains(&C) {
            assert!(!f
                .root
                .join(".content")
                .join(format!(".story-studio-install-{C}"))
                .exists());
        }
    }
}
#[test]
fn hidden_order_survives_reorder_and_show() {
    let f = Fixture::new();
    f.story(C);
    f.list(&[A, B, C]);
    f.device().apply(Action::Hide(B)).unwrap();
    assert_eq!(read::playlist(&f.root).unwrap(), vec![A, C]);
    let inventory = f.inventory();
    assert_eq!(
        inventory
            .stories
            .iter()
            .map(|s| s.uuid.unwrap())
            .collect::<Vec<_>>(),
        vec![A, B, C]
    );
    assert!(inventory.stories[1].probable_hidden);
    assert_eq!(
        f.device().apply(Action::DeleteOrphan(folder(B))),
        Err(Error::HiddenStory)
    );
    f.device().apply(Action::Reorder(vec![C, B, A])).unwrap();
    f.device().apply(Action::Show(B)).unwrap();
    assert_eq!(read::playlist(&f.root).unwrap(), vec![C, B, A]);
    assert!(state::load(&f.root).hidden.is_empty());
}
#[test]
fn hide_show_same_position_and_hidden_removal() {
    let f = Fixture::new();
    f.device().apply(Action::Hide(A)).unwrap();
    f.device().apply(Action::Show(A)).unwrap();
    assert_eq!(read::playlist(&f.root).unwrap(), vec![A, B]);
    f.device().apply(Action::Hide(B)).unwrap();
    f.device().apply(Action::Remove(B)).unwrap();
    assert_eq!(read::playlist(&f.root).unwrap(), vec![A]);
    assert!(!f.root.join(".content").join(folder(B)).exists());
}
#[test]
fn device_name_default_persistence_and_tolerant_state() {
    let f = Fixture::new();
    assert_eq!(f.device().name().unwrap(), "Lunii 00000000000042");
    f.device().rename("Salon".into()).unwrap();
    assert_eq!(f.device().name().unwrap(), "Salon");
    assert_eq!(f.device().rename("\n".into()), Err(Error::InvalidName));
    fs::write(f.root.join(".storystudio/device.json"), b"broken").unwrap();
    assert_eq!(f.device().name().unwrap(), "Lunii 00000000000042");
}
#[test]
fn eject_refuses_during_driver_mutation_without_calling_any_native_api() {
    let mutation = writes::mutation(Path::new("/fake"));
    let _lock = mutation.lock().unwrap();
    assert_eq!(
        platform::eject(&platform::Volume {
            native_id: "/fake".into(),
            root: None
        }),
        Err(Error::Busy)
    );
}
#[test]
fn cancelled_flag_can_be_shared_with_catalogue_operation() {
    let cancel = Arc::new(AtomicBool::new(false));
    let other = Arc::clone(&cancel);
    other.store(true, Ordering::SeqCst);
    let f = Fixture::new();
    let story = staged(&f, C);
    assert_eq!(
        f.device().apply_with_catalogue(
            Action::Install {
                story,
                position: None,
                cancel,
                progress: None,
            },
            &room(),
            Some(&Catalogue)
        ),
        Err(Error::Cancelled)
    );
    f.coherent();
}

#[test]
fn two_devices_installation_is_bound_to_the_target_metadata() {
    let first = Fixture::new();
    let second = Fixture::new();
    let mut md = fs::read(second.root.join(".md")).unwrap();
    md[26..40].copy_from_slice(b"00000000000043");
    md[64..96].fill(33);
    fs::write(second.root.join(".md"), md).unwrap();
    let encrypted = staged(&first, C);
    assert!(encrypted.matches_device(&first.root));
    assert!(!encrypted.matches_device(&second.root));
    assert_eq!(
        second
            .device()
            .apply_with_catalogue(action(encrypted, None), &room(), Some(&Catalogue)),
        Err(Error::Changed)
    );
    assert!(second.backups().is_empty());
    second.coherent();
}

#[test]
fn hidden_positions_follow_insertions_and_removals() {
    let f = Fixture::new();
    f.device().apply(Action::Hide(B)).unwrap();
    let story = staged(&f, C);
    f.device()
        .apply_with_catalogue(action(story, Some(1)), &room(), Some(&Catalogue))
        .unwrap();
    let full: Vec<_> = f
        .inventory()
        .stories
        .iter()
        .map(|s| s.uuid.unwrap())
        .collect();
    assert_eq!(full, vec![A, C, B]);
    f.device().apply(Action::Remove(A)).unwrap();
    f.device().apply(Action::Show(B)).unwrap();
    assert_eq!(read::playlist(&f.root).unwrap(), vec![C, B]);
}

#[test]
fn cancellation_during_copy_removes_our_temporary() {
    let f = Fixture::new();
    let story = staged(&f, C);
    let mut d = f.device();
    d.after_install_chunk = Some(|cancel| cancel.store(true, Ordering::SeqCst));
    assert_eq!(
        d.apply_with_catalogue(action(story, None), &room(), Some(&Catalogue)),
        Err(Error::Cancelled)
    );
    assert_eq!(read::playlist(&f.root).unwrap(), vec![A, B]);
    f.coherent();
    let inventory = f.inventory();
    assert!(inventory.stories.iter().all(|s| s.listed));
    assert!(!f
        .root
        .join(".content")
        .join(format!(".story-studio-install-{C}"))
        .exists());
}

#[test]
fn installation_reports_non_durable_publication_but_keeps_the_complete_story() {
    let f = Fixture::new();
    let story = staged(&f, C);
    let mut d = f.device();
    d.fail_publish_sync = true;
    assert_eq!(
        d.apply_with_catalogue(action(story, None), &room(), Some(&Catalogue)),
        Ok(Outcome::InstalledNotDurable)
    );
    f.coherent();
    assert_eq!(read::playlist(&f.root).unwrap(), vec![A, B, C]);
}

#[test]
fn unknown_creation_uses_its_first_screen_but_official_preview_is_never_decrypted() {
    let f = Fixture::new();
    f.story(C);
    let path = f.root.join(".content").join(folder(C));
    let mut bmp = std::io::Cursor::new(Vec::new());
    image::RgbImage::from_pixel(320, 240, image::Rgb([20, 30, 40]))
        .write_to(&mut bmp, image::ImageFormat::Bmp)
        .unwrap();
    fs::write(path.join("rf/000/00000000"), bmp.into_inner()).unwrap();
    let mut ri = b"000\\00000000".to_vec();
    ri.resize(16, 0);
    fs::write(path.join("ri"), ri).unwrap();
    let encrypted = staged(&f, C);
    f.device()
        .apply_with_catalogue(action(encrypted, None), &room(), Some(&Catalogue))
        .unwrap();
    let cover = f.device().first_screen(C, &Catalogue).unwrap();
    assert_eq!(
        image::guess_format(&cover).unwrap(),
        image::ImageFormat::Png
    );
    assert!(f.device().first_screen(A, &Catalogue).is_none());

    // A name-only sidecar changes Unknown into Known without adding an image.
    // Its preview must stay identical, including after reopening the device.
    use crate::services::storyteller_device::cards as device_cards;
    struct Names;
    impl OfficialCatalogue for Names {
        type Error = ();
        fn contains_official(&self, id: &str) -> std::result::Result<bool, ()> {
            Catalogue.contains_official(id)
        }
    }
    impl device_cards::CardCatalogue for Names {
        fn official_title(&self, _: Uuid) -> Result<Option<String>> {
            Ok(None)
        }
        fn card(&self, _: Uuid) -> Result<Option<device_cards::CatalogueCard>> {
            Ok(None)
        }
        fn save_name(&self, _: Uuid, _: &str) -> Result<()> {
            Ok(())
        }
    }
    assert_eq!(
        f.device().resolve_card(C, Some(&Names)).unwrap(),
        device_cards::Resolution::Unknown
    );
    f.device()
        .name_card(C, &Names, "Mon histoire".into())
        .unwrap();
    let device_cards::Resolution::Known(mut card) =
        f.device().resolve_card(C, Some(&Names)).unwrap()
    else {
        panic!("name-only sidecar missing")
    };
    assert_eq!(card.title, "Mon histoire");
    assert!(card.cover_png.is_none());
    assert_eq!(f.device().check_creation_cover(C, &card, &Names), Ok(()));
    assert_eq!(
        f.device().check_creation_cover(A, &card, &Names),
        Err(Error::OfficialStory)
    );
    let sidecar = fs::read(f.root.join(".storystudio").join(format!("{C}.json"))).unwrap();
    assert_eq!(
        f.device().read_creation_cover(C, &card, &Names).unwrap(),
        cover
    );
    assert_eq!(
        fs::read(f.root.join(".storystudio").join(format!("{C}.json"))).unwrap(),
        sidecar,
        "preview remains read-only"
    );
    assert_eq!(
        f.device().read_creation_cover(A, &card, &Names),
        Err(Error::OfficialStory)
    );
    fs::remove_file(path.join("rf/000/00000000")).unwrap();
    assert!(f.device().check_creation_cover(C, &card, &Names).is_err());
    assert!(
        f.device().read_creation_cover(C, &card, &Names).is_err(),
        "missing first screen remains an unavailable cover"
    );
    card.cover_png = Some(cover.clone());
    assert_eq!(f.device().check_creation_cover(C, &card, &Names), Ok(()));
    assert_eq!(
        f.device().read_creation_cover(C, &card, &Names).unwrap(),
        cover,
        "sidecar image takes priority even without a first screen"
    );
}

#[test]
fn allocation_preflight_accepts_the_exact_e0_boundary_and_refuses_one_byte_less() {
    // Fixture: 7 short files, 5 directories. Reserve: 1 .pi unit,
    // 8 directory-entry units, 39 units for the card + device-state temporary.
    let required = 60 * 32768;
    for (free, expected) in [
        (required - 1, Err(Error::NoSpace { missing_bytes: 1 })),
        (required, Ok(Outcome::Complete)),
    ] {
        let f = Fixture::new();
        let story = staged(&f, C);
        let mut volumes = room();
        volumes.free = free;
        assert_eq!(
            f.device()
                .apply_with_catalogue(action(story, None), &volumes, Some(&Catalogue)),
            expected
        );
        f.coherent();
    }
}

#[test]
fn playlist_from_another_tool_overrides_hidden_memory_on_read_and_write() {
    let f = Fixture::new();
    f.device().apply(Action::Hide(B)).unwrap();
    fs::rename(
        state::story_path(&f.root, B),
        f.root.join(".content").join(folder(B)),
    )
    .unwrap();
    f.list(&[B, A]);
    assert!(read::hidden(&f.root).unwrap().is_empty());
    assert!(f.inventory().stories.iter().all(|s| !s.probable_hidden));
    let encrypted = staged(&f, C);
    f.device()
        .apply_with_catalogue(action(encrypted, None), &room(), Some(&Catalogue))
        .unwrap();
    assert_eq!(read::playlist(&f.root).unwrap(), vec![B, A, C]);
    f.device().apply(Action::Reorder(vec![C, B, A])).unwrap();
    assert_eq!(read::playlist(&f.root).unwrap(), vec![C, B, A]);
    assert!(state::load(&f.root).hidden.is_empty());
}
#[test]
fn deleted_hidden_folder_can_be_sent_again_and_actually_enters_playlist() {
    let f = Fixture::new();
    f.device().apply(Action::Hide(B)).unwrap();
    fs::remove_dir_all(state::story_path(&f.root, B)).unwrap();
    assert!(read::hidden(&f.root).unwrap().is_empty());
    assert_eq!(f.inventory().stories.len(), 1);
    let encrypted = staged(&f, B);
    f.device()
        .apply_with_catalogue(action(encrypted, None), &room(), Some(&Catalogue))
        .unwrap();
    assert_eq!(read::playlist(&f.root).unwrap(), vec![A, B]);
    assert!(state::load(&f.root).hidden.is_empty());
    f.device().mark_sent(B).unwrap();
    assert!(f.device().sent_at(B).is_some());
    f.device().apply(Action::Remove(B)).unwrap();
    assert!(f.device().sent_at(B).is_none());
}
#[test]
fn hidden_payload_survives_replacement_of_content_and_playlist_by_lunii() {
    let f = Fixture::new();
    f.device().apply(Action::Hide(B)).unwrap();
    let parked = f.root.join(".storystudio/masquees").join(folder(B));
    assert!(parked.is_dir());
    assert!(!f.root.join(".content").join(folder(B)).exists());
    fs::remove_dir_all(f.root.join(".content")).unwrap();
    fs::create_dir(f.root.join(".content")).unwrap();
    f.list(&[]);
    let inventory = f.inventory();
    assert_eq!(inventory.stories.len(), 1);
    assert_eq!(inventory.stories[0].uuid, Some(B));
    assert!(inventory.stories[0].complete && inventory.stories[0].probable_hidden);
    f.device().apply(Action::Show(B)).unwrap();
    assert_eq!(read::playlist(&f.root).unwrap(), vec![B]);
    f.coherent();
}
#[test]
fn hide_cut_after_playlist_before_move_remains_actionable() {
    let f = Fixture::new();
    let device = f.device();
    let md = read::metadata(&f.root).unwrap();
    let state = state::normalized(&f.root, &[A, B]);
    let (next, _) = device
        .transition(
            vec![A, B],
            state,
            state::Phase::Prepare(Some((B, true))),
            &md,
        )
        .unwrap();
    // Simulated cut immediately after durable .pi publication.
    f.list(&next);
    assert!(f.root.join(".content").join(folder(B)).is_dir());
    let story = f
        .inventory()
        .stories
        .into_iter()
        .find(|s| s.uuid == Some(B))
        .unwrap();
    assert!(story.probable_hidden && !story.listed);
    f.device().apply(Action::Hide(B)).unwrap();
    assert!(f
        .root
        .join(".storystudio/masquees")
        .join(folder(B))
        .is_dir());
    assert!(!f.root.join(".content").join(folder(B)).exists());
    f.coherent();
}
#[test]
fn show_cut_after_move_before_playlist_is_still_hidden_and_retryable() {
    let f = Fixture::new();
    f.device().apply(Action::Hide(B)).unwrap();
    let device = f.device();
    let md = read::metadata(&f.root).unwrap();
    let state = state::normalized(&f.root, &[A]);
    device
        .transition(
            vec![A, B],
            state,
            state::Phase::Prepare(Some((B, false))),
            &md,
        )
        .unwrap();
    assert_eq!(read::playlist(&f.root).unwrap(), vec![A]);
    assert_eq!(read::hidden(&f.root).unwrap(), vec![B]);
    assert!(f.root.join(".content").join(folder(B)).is_dir());
    f.device().apply(Action::Show(B)).unwrap();
    assert_eq!(read::playlist(&f.root).unwrap(), vec![A, B]);
    f.coherent();
}
#[test]
fn legacy_hidden_memory_is_migrated_at_next_write() {
    let f = Fixture::new();
    fs::create_dir(f.root.join(".storystudio")).unwrap();
    fs::write(
        f.root.join(".storystudio/device.json"),
        serde_json::to_vec(
            &serde_json::json!({"version":1,"state":{"hidden":[{"uuid":B,"position":1}]}}),
        )
        .unwrap(),
    )
    .unwrap();
    f.list(&[A]);
    assert_eq!(read::hidden(&f.root).unwrap(), vec![B]);
    f.device().apply(Action::Reorder(vec![B, A])).unwrap();
    assert!(f
        .root
        .join(".storystudio/masquees")
        .join(folder(B))
        .is_dir());
    f.device().apply(Action::Show(B)).unwrap();
    assert_eq!(read::playlist(&f.root).unwrap(), vec![B, A]);
}
#[test]
fn third_party_hidden_list_uses_same_order_show_and_remove_as_inventory() {
    for show in [false, true] {
        let f = Fixture::new();
        f.list(&[A]);
        fs::write(f.root.join(".pi.hidden"), B.as_bytes()).unwrap();
        assert!(f
            .inventory()
            .stories
            .iter()
            .any(|s| s.uuid == Some(B) && s.probable_hidden));
        f.device().apply(Action::Reorder(vec![B, A])).unwrap();
        f.device()
            .apply(if show {
                Action::Show(B)
            } else {
                Action::Remove(B)
            })
            .unwrap();
        assert!(read::playlist_file(&f.root.join(".pi.hidden"))
            .unwrap()
            .is_empty());
        assert!(read::hidden(&f.root).unwrap().is_empty());
        assert_eq!(
            read::playlist(&f.root).unwrap(),
            if show { vec![B, A] } else { vec![A] }
        );
    }
}
#[test]
fn corrupt_device_state_is_set_aside_and_removal_completes() {
    let f = Fixture::new();
    f.device().rename("test".into()).unwrap();
    let state_path = f.root.join(".storystudio/device.json");
    let unreadable = f.root.join(".storystudio/device.json.unreadable");
    fs::write(&state_path, b"broken").unwrap();
    assert_eq!(f.device().rename("new".into()), Ok(()));
    assert_eq!(fs::read(&unreadable).unwrap(), b"broken");
    fs::write(&state_path, b"broken again").unwrap();
    assert_eq!(f.device().apply(Action::Remove(B)), Ok(Outcome::Complete));
    assert_eq!(read::playlist(&f.root).unwrap(), vec![A]);
    assert!(!f.root.join(".content").join(folder(B)).exists());
    assert_eq!(fs::read(unreadable).unwrap(), b"broken again");
    let record: serde_json::Value = serde_json::from_slice(&fs::read(state_path).unwrap()).unwrap();
    assert_eq!(record["version"], 1);
}
#[test]
fn residual_install_temporary_is_removed_before_retry() {
    let f = Fixture::new();
    let encrypted = staged(&f, C);
    let temp = f
        .root
        .join(".content")
        .join(format!(".story-studio-install-{C}"));
    fs::create_dir(&temp).unwrap();
    fs::write(temp.join("partial"), b"cut").unwrap();
    f.device()
        .apply_with_catalogue(action(encrypted, None), &room(), Some(&Catalogue))
        .unwrap();
    assert!(!temp.exists());
    assert_eq!(read::playlist(&f.root).unwrap(), vec![A, B, C]);
    f.coherent();
}
#[test]
fn backup_operation_scope_preserves_previous_sessions_during_many_installs() {
    let f = Fixture::new();
    f.device().apply(Action::Reorder(vec![B, A])).unwrap();
    f.device().apply(Action::Reorder(vec![A, B])).unwrap();
    let previous = f.backups();
    let device = f.device();
    let _operation = device.backup_scope();
    for n in 3..16 {
        let id = Uuid::from_u128(0x00000000000040008000000000000000 + n);
        let encrypted = staged(&f, id);
        device
            .apply_with_catalogue(action(encrypted, None), &room(), Some(&Catalogue))
            .unwrap();
        device.mark_sent(id).unwrap();
    }
    let after = f.backups();
    assert_eq!(after.len(), previous.len() + 1);
    assert!(previous.iter().all(|p| after.contains(p)));
}
#[test]
fn identical_backup_is_not_duplicated_across_operations() {
    let f = Fixture::new();
    for n in 0..14 {
        f.device().rename(format!("name {n}")).unwrap();
    }
    assert_eq!(f.backups().len(), 1);
}
#[test]
fn preflight_checks_estimate_and_reports_missing_bytes_before_generation() {
    let f = Fixture::new();
    let mut volumes = room();
    volumes.free = 2 * 1024 * 1024 + 1280 - 37;
    assert_eq!(
        f.device().preflight(Some(C), 1024, &volumes),
        Err(Error::NoSpace { missing_bytes: 37 })
    );
    assert!(f.backups().is_empty());
    volumes.free += 37;
    f.device().preflight(Some(C), 1024, &volumes).unwrap();
}
#[test]
fn device_locks_are_shared_per_root_and_independent_between_devices() {
    let f = Fixture::new();
    let second = Fixture::new();
    let first = writes::mutation(&f.root);
    let _held = first.lock().unwrap();
    assert!(writes::mutation(&f.root).try_lock().is_err());
    assert!(writes::mutation(&second.root).try_lock().is_ok());
}

#[test]
fn typed_ipc_contract_keeps_duplicate_position_and_missing_bytes() {
    use crate::support::user_message::{codes, UserMessage};
    let duplicate = UserMessage::from(Error::Duplicate { position: Some(2) });
    assert_eq!(duplicate.code, codes::STORYTELLER_STORY_DUPLICATE);
    assert_eq!(duplicate.params["position"], 3);
    let space = UserMessage::from(Error::NoSpace { missing_bytes: 123 });
    assert_eq!(space.params["missingBytes"], 123);
    for (error, code) in [
        (Error::HiddenStory, codes::STORYTELLER_STORY_HIDDEN),
        (Error::MissingStory, codes::STORYTELLER_STORY_MISSING),
        (Error::IncompleteStory, codes::STORYTELLER_STORY_INCOMPLETE),
        (Error::Changed, codes::STORYTELLER_DEVICE_CHANGED),
        (Error::InvalidOrder, codes::STORYTELLER_INVALID_ORDER),
        (Error::Disconnected, codes::STORYTELLER_SEND_DISCONNECTED),
    ] {
        assert_eq!(UserMessage::from(error).code, code);
    }
}
#[test]
fn hide_with_non_durable_playlist_keeps_payload_in_content_and_intent_retryable() {
    let f = Fixture::new();
    let mut d = f.device();
    d.fail_publish_sync = true;
    assert_eq!(d.apply(Action::Hide(B)), Ok(Outcome::StateWarning));
    assert!(f.root.join(".content").join(folder(B)).is_dir());
    assert_eq!(read::hidden(&f.root).unwrap(), vec![B]);
    f.device().apply(Action::Hide(B)).unwrap();
    assert!(f
        .root
        .join(".storystudio/masquees")
        .join(folder(B))
        .is_dir());
    f.coherent();
}

#[test]
fn cancellation_after_payload_rename_removes_unlisted_final_folder() {
    let f = Fixture::new();
    let encrypted = staged(&f, C);
    let mut d = f.device();
    d.after_install_rename = Some(|_, cancel| cancel.store(true, Ordering::SeqCst));
    assert_eq!(
        d.apply_with_catalogue(action(encrypted, None), &room(), Some(&Catalogue)),
        Err(Error::Cancelled)
    );
    assert!(!f.root.join(".content").join(folder(C)).exists());
    assert_eq!(read::playlist(&f.root).unwrap(), vec![A, B]);
    f.coherent();
}
#[test]
fn payload_completeness_is_rechecked_after_rename_before_playlist_publication() {
    let f = Fixture::new();
    let encrypted = staged(&f, C);
    let mut d = f.device();
    d.after_install_rename = Some(|path, _| fs::remove_file(path.join("ni")).unwrap());
    assert_eq!(
        d.apply_with_catalogue(action(encrypted, None), &room(), Some(&Catalogue)),
        Err(Error::IncompleteStory)
    );
    assert!(!f.root.join(".content").join(folder(C)).exists());
    assert_eq!(read::playlist(&f.root).unwrap(), vec![A, B]);
    f.coherent();
}

#[test]
fn repair_preserves_hidden_and_discards_stale_hidden_memory_against_repaired_list() {
    for stale in [false, true] {
        let f = Fixture::new();
        f.device().apply(Action::Hide(B)).unwrap();
        if stale {
            fs::rename(
                f.root.join(".storystudio/masquees").join(folder(B)),
                f.root.join(".content").join(folder(B)),
            )
            .unwrap();
            f.list(&[A, B]);
        }
        use std::io::Write;
        fs::OpenOptions::new()
            .append(true)
            .open(f.root.join(".pi"))
            .unwrap()
            .write_all(&[7])
            .unwrap();
        f.device().apply(Action::RepairPlaylist).unwrap();
        assert_eq!(
            read::playlist(&f.root).unwrap(),
            if stale { vec![A, B] } else { vec![A] }
        );
        assert_eq!(
            read::hidden(&f.root).unwrap(),
            if stale { vec![] } else { vec![B] }
        );
        f.coherent();
    }
}

fn parked_orphan(f: &Fixture) -> PathBuf {
    f.device().apply(Action::Hide(B)).unwrap();
    f.story(B); // Lunii sync replaces .content and .pi, leaving the parked copy.
    f.list(&[A, B]);
    f.root.join(".storystudio/masquees").join(folder(B))
}
#[test]
fn unremembered_parked_copy_is_counted_deletable_and_does_not_block_writes() {
    let f = Fixture::new();
    let parked = parked_orphan(&f);
    fs::write(parked.join("old-copy"), [1, 2, 3]).unwrap();
    let inventory = f.inventory();
    assert!(inventory
        .stories
        .iter()
        .any(|s| s.folder == format!("parked:{}", folder(B))
            && !s.probable_hidden
            && s.uuid.is_none()));
    let d = f.device();
    d.rename("Test".into()).unwrap();
    d.apply(Action::Reorder(vec![B, A])).unwrap();
    d.mark_sent(B).unwrap();
    d.apply(Action::Hide(B)).unwrap();
    assert!(!parked.join("old-copy").exists());
    assert_eq!(read::playlist(&f.root).unwrap(), vec![A]);
    d.apply(Action::Show(B)).unwrap();
    // Another external sync leaves a second unremembered copy to delete.
    d.apply(Action::Hide(B)).unwrap();
    f.story(B);
    f.list(&[A, B]);
    d.apply(Action::DeleteOrphan(format!("parked:{}", folder(B))))
        .unwrap();
    assert!(!parked.exists());
    f.coherent();
}
#[test]
fn parked_copy_of_a_listed_story_is_marked_duplicate_and_a_lone_one_is_not() {
    use crate::commands::lunii_device::is_duplicate_of_listed;
    let f = Fixture::new();
    parked_orphan(&f);
    let parked = format!("parked:{}", folder(B));
    let marks = |f: &Fixture| {
        let inventory = f.inventory();
        let in_list: std::collections::HashSet<_> = inventory
            .stories
            .iter()
            .filter(|s| s.listed || s.probable_hidden)
            .filter_map(|s| s.uuid)
            .collect();
        let d = f.device();
        let orphan = inventory
            .stories
            .iter()
            .find(|s| s.folder == parked)
            .expect("parked orphan");
        let known = match d.orphan_identity(&d.backup_lists(), &orphan.folder) {
            Identity::Known(id) => Some(id),
            _ => None,
        };
        (known, is_duplicate_of_listed(known, &in_list))
    };
    assert_eq!(marks(&f), (Some(B), true));
    // The Lunii copy leaves the list: the parked copy is no longer a duplicate.
    f.device().rename("Test".into()).unwrap();
    f.list(&[A]);
    fs::remove_dir_all(f.root.join(".content").join(folder(B))).unwrap();
    assert_eq!(marks(&f), (Some(B), false));
}
#[test]
fn parked_orphan_does_not_prevent_preflight_or_install_of_same_uuid() {
    let f = Fixture::new();
    let parked = parked_orphan(&f);
    // Persist normalization while the externally restored entry is still listed.
    f.device().rename("Test".into()).unwrap();
    let encrypted = staged(&f, B);
    f.list(&[A]);
    f.device().preflight(Some(B), 0, &room()).unwrap();
    f.device()
        .apply_with_catalogue(action(encrypted, None), &room(), Some(&Catalogue))
        .unwrap();
    assert!(parked.is_dir());
    assert_eq!(read::playlist(&f.root).unwrap(), vec![A, B]);
    f.coherent();
}
#[test]
fn third_party_hidden_folder_stays_in_content_on_unrelated_writes() {
    let f = Fixture::new();
    f.story(C);
    fs::write(f.root.join(".pi.hidden"), C.as_bytes()).unwrap();
    f.device().rename("Test".into()).unwrap();
    f.device().apply(Action::Reorder(vec![B, A, C])).unwrap();
    assert!(f.root.join(".content").join(folder(C)).is_dir());
    assert!(!f
        .root
        .join(".storystudio/masquees")
        .join(folder(C))
        .exists());
    f.device().apply(Action::Hide(C)).unwrap();
    assert!(!f.root.join(".content").join(folder(C)).exists());
}
#[test]
fn show_failures_restore_parked_payload_before_returning_error() {
    for step in 0..22 {
        let f = Fixture::new();
        f.device().apply(Action::Hide(B)).unwrap();
        let mut d = f.device();
        d.fail_at = Some(step);
        let result = d.apply(Action::Show(B));
        if result.is_err() && !read::playlist(&f.root).unwrap().contains(&B) {
            assert!(
                f.root
                    .join(".storystudio/masquees")
                    .join(folder(B))
                    .is_dir(),
                "step {step}"
            );
            assert!(
                !f.root.join(".content").join(folder(B)).exists(),
                "step {step}"
            );
        }
        f.coherent();
    }
}
#[test]
fn actual_install_cut_residue_is_visible_and_deletable() {
    let f = Fixture::new();
    let name = format!(".story-studio-install-{C}");
    let residue = f.root.join(".content").join(&name);
    fs::create_dir(&residue).unwrap();
    fs::write(residue.join("ni"), [1, 2, 3]).unwrap();
    assert!(f
        .inventory()
        .stories
        .iter()
        .any(|s| s.folder == name && !s.complete && !s.listed));
    f.device().apply(Action::DeleteOrphan(name)).unwrap();
    assert!(!residue.exists());
    f.coherent();
}
#[test]
fn impossible_space_estimates_have_no_public_number() {
    use crate::support::user_message::{codes, UserMessage};
    assert_eq!(
        UserMessage::from(Error::NoSpace {
            missing_bytes: u64::MAX
        })
        .code,
        codes::STORYTELLER_NO_SPACE_UNKNOWN
    );
    let f = Fixture::new();
    assert_eq!(
        f.device().preflight(None, u64::MAX, &room()),
        Err(Error::NoSpace {
            missing_bytes: u64::MAX
        })
    );
}

struct EmptyCards;
impl OfficialCatalogue for EmptyCards {
    type Error = ();
    fn contains_official(&self, _: &str) -> std::result::Result<bool, ()> {
        Ok(false)
    }
}
impl super::super::cards::CardCatalogue for EmptyCards {
    fn official_title(&self, _: Uuid) -> Result<Option<String>> {
        Ok(None)
    }
    fn card(&self, _: Uuid) -> Result<Option<super::super::cards::CatalogueCard>> {
        Ok(None)
    }
    fn save_name(&self, _: Uuid, _: &str) -> Result<()> {
        Ok(())
    }
}
#[test]
fn parked_orphan_does_not_block_card_publication() {
    let f = Fixture::new();
    parked_orphan(&f);
    f.device().name_card(B, &EmptyCards, "Nom".into()).unwrap();
    let result = f.device().sync_cards(&[A, B], &EmptyCards).unwrap();
    assert!(result.failures.is_empty());
    f.coherent();
}

#[test]
fn non_durable_hide_resumes_on_rename_only_if_playlist_still_excludes_story() {
    for restored_by_other_tool in [false, true] {
        let f = Fixture::new();
        let mut d = f.device();
        d.fail_publish_sync = true;
        assert_eq!(d.apply(Action::Hide(B)), Ok(Outcome::StateWarning));
        if restored_by_other_tool {
            f.list(&[A, B]);
        }
        f.device().rename("Test".into()).unwrap();
        assert_eq!(
            f.root.join(".content").join(folder(B)).exists(),
            restored_by_other_tool
        );
        assert_eq!(
            f.root
                .join(".storystudio/masquees")
                .join(folder(B))
                .exists(),
            !restored_by_other_tool
        );
        f.coherent();
    }
}
#[cfg(unix)]
#[test]
fn hide_refuses_unsafe_parked_destination_before_publishing_playlist() {
    let f = Fixture::new();
    let dir = f.root.join(".storystudio/masquees");
    fs::create_dir_all(&dir).unwrap();
    std::os::unix::fs::symlink(&f.data, dir.join(folder(B))).unwrap();
    assert_eq!(f.device().apply(Action::Hide(B)), Err(Error::UnsafePath));
    assert_eq!(read::playlist(&f.root).unwrap(), vec![A, B]);
    f.coherent();
}

#[test]
fn explicit_hide_intent_overrides_saved_third_party_origin_after_cut() {
    let f = Fixture::new();
    f.story(C);
    fs::write(f.root.join(".pi.hidden"), C.as_bytes()).unwrap();
    f.device().rename("Test".into()).unwrap();
    let d = f.device();
    let state = state::normalized(&f.root, &[A, B]);
    let (next, _) = d
        .transition(
            vec![A, B, C],
            state,
            state::Phase::Prepare(Some((C, true))),
            &read::metadata(&f.root).unwrap(),
        )
        .unwrap();
    f.list(&next); // cut after publishing the explicit Hide
    f.device().rename("Après coupure".into()).unwrap();
    assert!(!f.root.join(".content").join(folder(C)).exists());
    assert!(f
        .root
        .join(".storystudio/masquees")
        .join(folder(C))
        .is_dir());
    f.coherent();
}

#[test]
fn non_durable_show_retains_recovery_memory_until_playlist_is_durable() {
    let f = Fixture::new();
    f.device().apply(Action::Hide(B)).unwrap();
    let mut d = f.device();
    d.fail_publish_sync = true;
    assert_eq!(d.apply(Action::Show(B)), Ok(Outcome::StateWarning));
    assert!(state::load(&f.root)
        .hidden
        .iter()
        .any(|h| h.uuid == B.to_string()));
    f.list(&[A]); // power cut loses the non-durable publication
    assert_eq!(read::hidden(&f.root).unwrap(), vec![B]);
    f.device().rename("Reprise".into()).unwrap();
    assert!(f
        .root
        .join(".storystudio/masquees")
        .join(folder(B))
        .is_dir());
    f.coherent();
}

// L9a4: a parked copy is replaced only by an explicit Hide with a complete payload.
fn hidden_with_partial_content_copy(f: &Fixture) -> PathBuf {
    f.device().apply(Action::Hide(B)).unwrap();
    let partial = f.root.join(".content").join(folder(B));
    fs::create_dir(&partial).unwrap();
    fs::write(partial.join("ni"), [1, 2]).unwrap();
    state::parked_path(&f.root, B)
}
fn parked_is_complete(f: &Fixture) -> bool {
    read::complete(
        &state::parked_path(&f.root, B),
        read::metadata(&f.root).unwrap().version,
    )
}
#[test]
fn partial_content_copy_never_replaces_parked_copy_on_unrelated_gestures() {
    let f = Fixture::new();
    hidden_with_partial_content_copy(&f);
    let d = f.device();
    d.rename("Test".into()).unwrap();
    d.mark_sent(A).unwrap();
    d.apply(Action::Reorder(vec![B, A])).unwrap();
    assert!(parked_is_complete(&f));
    let inventory = f.inventory();
    assert!(inventory
        .stories
        .iter()
        .any(|s| s.uuid == Some(B) && s.probable_hidden && s.complete));
    assert!(inventory
        .stories
        .iter()
        .any(|s| s.folder == folder(B) && s.uuid.is_none() && !s.probable_hidden));
    // Show refuses while the orphan occupies the name; deleting it unblocks Show.
    assert_eq!(
        d.apply(Action::Show(B)),
        Err(Error::Duplicate { position: None })
    );
    assert!(parked_is_complete(&f));
    d.apply(Action::DeleteOrphan(folder(B))).unwrap();
    assert!(parked_is_complete(&f));
    d.apply(Action::Show(B)).unwrap();
    assert_eq!(read::playlist(&f.root).unwrap(), vec![B, A]);
    f.coherent();
}
#[test]
fn deleting_parked_copy_of_hidden_story_is_refused_before_any_change() {
    let f = Fixture::new();
    let parked = hidden_with_partial_content_copy(&f);
    assert_eq!(
        f.device()
            .apply(Action::DeleteOrphan(format!("parked:{}", folder(B)))),
        Err(Error::HiddenStory)
    );
    assert!(parked.is_dir() && parked_is_complete(&f));
    assert_eq!(read::playlist(&f.root).unwrap(), vec![A]);
}
fn copy_tree(from: &Path, to: &Path) {
    fs::create_dir(to).unwrap();
    for entry in fs::read_dir(from).unwrap() {
        let entry = entry.unwrap();
        if entry.file_type().unwrap().is_dir() {
            copy_tree(&entry.path(), &to.join(entry.file_name()));
        } else {
            fs::copy(entry.path(), to.join(entry.file_name())).unwrap();
        }
    }
}
#[test]
fn restoring_content_folder_of_hidden_story_is_refused_and_keeps_parked_copy() {
    let f = Fixture::new();
    f.device().apply(Action::Hide(B)).unwrap();
    let parked = state::parked_path(&f.root, B);
    // A complete foreign copy in .content, and a marker in the parked copy.
    let content = f.root.join(".content").join(folder(B));
    copy_tree(&parked, &content);
    fs::write(parked.join("marker"), b"parked").unwrap();
    assert_eq!(
        f.device().apply(Action::Restore {
            folder: folder(B),
            known_uuid: Some(B),
        }),
        Err(Error::HiddenStory)
    );
    assert_eq!(fs::read(parked.join("marker")).unwrap(), b"parked");
    assert_eq!(read::playlist(&f.root).unwrap(), vec![A]);
    assert_eq!(read::hidden(&f.root).unwrap(), vec![B]);
}
#[test]
fn inspection_with_card_sync_keeps_parked_copy() {
    let f = Fixture::new();
    hidden_with_partial_content_copy(&f);
    let inventory = f.inventory();
    let ids: Vec<_> = inventory.stories.iter().filter_map(|s| s.uuid).collect();
    let result = f.device().sync_cards(&ids, &EmptyCards).unwrap();
    assert!(result.failures.is_empty());
    f.device().name_card(B, &EmptyCards, "Nom".into()).unwrap();
    assert!(parked_is_complete(&f));
    assert!(f.root.join(".content").join(folder(B)).join("ni").is_file());
}
#[test]
fn hide_resumed_with_partial_content_keeps_parked_copy() {
    // Re-hide over an unremembered parked copy, cut after .pi, then the
    // .content payload becomes partial: the parked copy must survive.
    let f = Fixture::new();
    let parked = parked_orphan(&f);
    fs::write(parked.join("old-copy"), [1]).unwrap();
    let d = f.device();
    let state = state::normalized(&f.root, &[A, B]);
    let (next, _) = d
        .transition(
            vec![A, B],
            state,
            state::Phase::Prepare(Some((B, true))),
            &read::metadata(&f.root).unwrap(),
        )
        .unwrap();
    f.list(&next);
    let content = f.root.join(".content").join(folder(B));
    fs::remove_dir_all(&content).unwrap();
    fs::create_dir(&content).unwrap();
    fs::write(content.join("ni"), [1, 2]).unwrap();
    f.device().rename("Reprise".into()).unwrap();
    assert!(parked.join("old-copy").is_file());
    assert!(content.join("ni").is_file());
    assert_eq!(state::story_path(&f.root, B), parked);
}
// Only the parking scenarios below use it: they rely on POSIX permission bits.
#[cfg(unix)]
fn residue(f: &Fixture) -> Vec<String> {
    fs::read_dir(f.root.join(".content"))
        .unwrap()
        .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
        .filter(|n| n.starts_with(".story-studio-install-"))
        .collect()
}
#[cfg(unix)]
fn deny_parking(f: &Fixture, deny: bool) -> bool {
    use std::os::unix::fs::PermissionsExt;
    // Permission bits do not restrict root: the scenario cannot be produced.
    if unsafe { libc::geteuid() } == 0 {
        return false;
    }
    let parked = f.root.join(".storystudio/masquees");
    fs::create_dir_all(&parked).unwrap();
    fs::set_permissions(
        &parked,
        fs::Permissions::from_mode(if deny { 0o555 } else { 0o755 }),
    )
    .unwrap();
    true
}
#[cfg(unix)]
#[test]
fn impossible_parking_probe_is_typed_and_leaves_no_residue() {
    use crate::support::user_message::{codes, UserMessage};
    let f = Fixture::new();
    if !deny_parking(&f, true) {
        return;
    }
    let result = f.device().apply(Action::Hide(B));
    deny_parking(&f, false);
    assert_eq!(result, Err(Error::ParkingFailed));
    assert_eq!(
        UserMessage::from(Error::ParkingFailed).code,
        codes::STORYTELLER_STORY_PARKING_FAILED
    );
    assert!(residue(&f).is_empty());
    assert_eq!(read::playlist(&f.root).unwrap(), vec![A, B]);
    f.coherent();
}
#[cfg(unix)]
#[test]
fn impossible_parking_after_non_durable_hide_blocks_only_that_story() {
    let f = Fixture::new();
    let mut d = f.device();
    d.fail_publish_sync = true;
    assert_eq!(d.apply(Action::Hide(B)), Ok(Outcome::StateWarning));
    if !deny_parking(&f, true) {
        return;
    }
    let outcome = (|| -> Result<()> {
        let d = f.device();
        d.rename("Test".into())?;
        d.mark_sent(A)?;
        d.apply(Action::Reorder(vec![B, A]))?;
        assert!(f
            .inventory()
            .stories
            .iter()
            .any(|s| s.uuid == Some(B) && s.probable_hidden && s.complete));
        assert_eq!(d.apply(Action::Hide(B)), Err(Error::ParkingFailed));
        assert!(residue(&f).is_empty());
        assert!(f.root.join(".content").join(folder(B)).is_dir());
        d.apply(Action::Show(B))?;
        Ok(())
    })();
    deny_parking(&f, false);
    outcome.unwrap();
    assert_eq!(read::playlist(&f.root).unwrap(), vec![B, A]);
    assert!(state::load(&f.root).hidden.is_empty());
    f.coherent();
}
#[test]
fn commit_tolerates_unsupported_directory_sync_like_publication() {
    let f = Fixture::new();
    let mut d = f.device();
    d.fail_publish_sync = true;
    assert_eq!(d.apply(Action::Hide(B)), Ok(Outcome::StateWarning));
    d.rename("Test".into()).unwrap();
    assert!(state::parked_path(&f.root, B).is_dir());
    assert!(!f.root.join(".content").join(folder(B)).exists());
    f.coherent();
}
#[test]
fn file_named_as_parked_folder_is_a_deletable_orphan() {
    let f = Fixture::new();
    let parked = state::parked_path(&f.root, B);
    fs::create_dir_all(parked.parent().unwrap()).unwrap();
    fs::write(&parked, b"stray").unwrap();
    assert!(f
        .inventory()
        .stories
        .iter()
        .any(|s| s.folder == format!("parked:{}", folder(B)) && !s.complete && s.uuid.is_none()));
    assert_eq!(f.device().apply(Action::Hide(B)), Err(Error::UnsafePath));
    f.device()
        .apply(Action::DeleteOrphan(format!("parked:{}", folder(B))))
        .unwrap();
    assert!(parked.symlink_metadata().is_err());
    f.device().apply(Action::Hide(B)).unwrap();
    assert!(parked.is_dir());
    f.coherent();
}

fn upgrade_v7(f: &Fixture) {
    let mut md = fs::read(f.root.join(".md")).unwrap();
    md.resize(128, 0);
    md[..2].copy_from_slice(&7u16.to_le_bytes());
    for (i, b) in md[64..96].iter_mut().enumerate() {
        *b = i as u8;
    }
    fs::write(f.root.join(".md"), md).unwrap();
}
#[test]
fn v7_installation_and_version_change_refusal() {
    let f = Fixture::new();
    let encrypted = staged(&f, C);
    upgrade_v7(&f);
    assert!(!encrypted.matches_device(&f.root));
    assert_eq!(
        f.device()
            .apply_with_catalogue(action(encrypted, None), &room(), Some(&Catalogue)),
        Err(Error::Changed)
    );
    assert!(f.backups().is_empty());
    let f = Fixture::new();
    upgrade_v7(&f);
    f.story(C);
    let encrypted = staged(&f, C);
    assert!(encrypted.matches_device(&f.root));
    let other = Fixture::new();
    upgrade_v7(&other);
    let mut md = fs::read(other.root.join(".md")).unwrap();
    md[26..40].copy_from_slice(b"00000000000043");
    fs::write(other.root.join(".md"), md).unwrap();
    assert!(!encrypted.matches_device(&other.root));
    f.device()
        .apply_with_catalogue(action(encrypted, None), &room(), Some(&Catalogue))
        .unwrap();
    assert_eq!(read::playlist(&f.root).unwrap(), vec![A, B, C]);
    f.coherent();
}
#[test]
fn v7_wrong_size_and_unknown_version_stay_read_only() {
    let f = Fixture::new();
    upgrade_v7(&f);
    assert_eq!(f.inventory().metadata.version, 7);
    assert_eq!(f.inventory().metadata.read_only, None);
    let original = fs::read(f.root.join(".md")).unwrap();
    for size in [2, 40, 112, 127, 129] {
        let mut bytes = original.clone();
        bytes.resize(size, 0);
        fs::write(f.root.join(".md"), bytes).unwrap();
        assert_eq!(f.inventory().metadata.read_only, Some(Error::MetadataSize));
        assert_eq!(f.device().apply(Action::Hide(B)), Err(Error::MetadataSize));
    }
    let mut bytes = original;
    bytes[0] = 8;
    fs::write(f.root.join(".md"), bytes).unwrap();
    assert_eq!(f.inventory().metadata.read_only, Some(Error::UnknownFormat));
    assert_eq!(f.device().apply(Action::Hide(B)), Err(Error::UnknownFormat));
}
#[test]
fn pending_hide_of_b_does_not_fail_successful_hide_of_a() {
    let f = Fixture::new();
    let mut d = f.device();
    d.fail_publish_sync = true;
    assert_eq!(d.apply(Action::Hide(B)), Ok(Outcome::StateWarning));
    let assert_pending = || {
        assert!(f
            .inventory()
            .stories
            .iter()
            .any(|s| s.uuid == Some(B) && s.parking_pending && s.probable_hidden));
    };
    assert_pending(); // Durable visibility intent survives a new device instance.
    let parked = state::parked_path(&f.root, B);
    fs::create_dir_all(parked.parent().unwrap()).unwrap();
    fs::write(&parked, b"blocks B only").unwrap();
    // A is official in the fixture; hide is explicitly allowed for every story.
    assert_eq!(f.device().apply(Action::Hide(A)), Ok(Outcome::Complete));
    assert_pending();
    assert_eq!(f.device().apply(Action::Hide(A)), Ok(Outcome::Complete));
    assert_pending();
    assert!(f
        .inventory()
        .stories
        .iter()
        .any(|s| s.uuid == Some(A) && s.probable_hidden && !s.parking_pending));
    assert_eq!(f.device().apply(Action::Hide(B)), Err(Error::UnsafePath));
    fs::remove_file(parked).unwrap();
    f.device().rename("Reprise".into()).unwrap();
    assert!(f.inventory().stories.iter().all(|s| !s.parking_pending));
    f.coherent();
}
#[test]
fn v6_and_v7_preview_after_update_validate_bitmap_and_never_show_garbage() {
    for old_story in [true, false] {
        let f = Fixture::new();
        if !old_story {
            upgrade_v7(&f);
        }
        f.story(C);
        let path = f.root.join(".content").join(folder(C));
        let mut bmp = std::io::Cursor::new(Vec::new());
        image::RgbImage::from_pixel(320, 240, image::Rgb([20, 30, 40]))
            .write_to(&mut bmp, image::ImageFormat::Bmp)
            .unwrap();
        fs::write(path.join("rf/000/00000000"), bmp.into_inner()).unwrap();
        fs::write(path.join("ri"), b"000\\00000000\0\0\0\0").unwrap();
        let encrypted = staged(&f, C);
        f.device()
            .apply_with_catalogue(action(encrypted, None), &room(), Some(&Catalogue))
            .unwrap();
        if old_story {
            upgrade_v7(&f);
        }
        assert!(f.device().first_screen(C, &Catalogue).is_some());
        fs::write(path.join("rf/000/00000000"), [0x55; 512]).unwrap();
        assert!(f.device().first_screen(C, &Catalogue).is_none());
        assert_eq!(
            f.device().read_first_screen(C, &Catalogue),
            Err(Error::UnreadableStory)
        );
        assert_eq!(
            crate::support::user_message::UserMessage::from(Error::UnreadableStory).code,
            crate::support::user_message::codes::STORYTELLER_STORY_UNREADABLE
        );
    }
}

#[test]
fn v7_changed_key_block_with_same_serial_and_version_refuses_installation() {
    for offset in [0x40, 0x50] {
        let f = Fixture::new();
        upgrade_v7(&f);
        let encrypted = staged(&f, C);
        let before = read::metadata(&f.root).unwrap();
        let mut md = fs::read(f.root.join(".md")).unwrap();
        md[offset] ^= 0x80;
        fs::write(f.root.join(".md"), md).unwrap();
        assert_eq!(read::metadata(&f.root).unwrap(), before);
        assert!(!encrypted.matches_device(&f.root));
        let error = f
            .device()
            .apply_with_catalogue(action(encrypted, None), &room(), Some(&Catalogue))
            .unwrap_err();
        assert_eq!(error, Error::Changed);
        assert_eq!(
            crate::support::user_message::UserMessage::from(error).code,
            crate::support::user_message::codes::STORYTELLER_DEVICE_CHANGED
        );
        assert!(f.backups().is_empty());
        assert_eq!(read::playlist(&f.root).unwrap(), vec![A, B]);
        assert!(!f.root.join(".content").join(folder(C)).exists());
    }
}

#[test]
fn preview_preserves_structural_io_and_metadata_errors() {
    for expected in [Error::IncompleteStory, Error::Io, Error::UnknownFormat] {
        let f = Fixture::new();
        f.story(C);
        let encrypted = staged(&f, C);
        f.device()
            .apply_with_catalogue(action(encrypted, None), &room(), Some(&Catalogue))
            .unwrap();
        let path = f.root.join(".content").join(folder(C));
        match expected {
            Error::IncompleteStory => fs::write(path.join("ni"), [0; 512]).unwrap(),
            Error::Io => fs::remove_file(path.join("ri")).unwrap(),
            Error::UnknownFormat => {
                let mut md = fs::read(f.root.join(".md")).unwrap();
                md[..2].copy_from_slice(&8u16.to_le_bytes());
                fs::write(f.root.join(".md"), md).unwrap();
            }
            _ => unreachable!(),
        }
        assert_eq!(f.device().read_first_screen(C, &Catalogue), Err(expected));
        assert_ne!(
            crate::support::user_message::UserMessage::from(expected).code,
            crate::support::user_message::codes::STORYTELLER_STORY_UNREADABLE
        );
    }
}

#[test]
fn repair_preview_matches_empty_and_truncated_repair_without_writing() {
    let f = Fixture::new();
    let mut bytes = Uuid::nil().as_bytes().to_vec();
    bytes.push(42);
    fs::write(f.root.join(".pi"), &bytes).unwrap();
    let preview = f.device().repair_preview().unwrap();
    assert_eq!(
        preview,
        Outcome::Repaired {
            kept: 0,
            removed: vec![Uuid::nil()],
            empty: true,
            truncated: true,
        }
    );
    assert_eq!(fs::read(f.root.join(".pi")).unwrap(), bytes);
    assert_eq!(f.device().apply(Action::RepairPlaylist).unwrap(), preview);
    assert!(read::playlist(&f.root).unwrap().is_empty());
    assert!(f.root.join(".content").join(folder(A)).is_dir());
}

#[test]
fn parked_orphan_restore_requires_identity_and_never_overwrites_content() {
    let f = Fixture::new();
    let parked = parked_orphan(&f);
    f.device().rename("Test".into()).unwrap();
    let d = f.device();
    let name = format!("parked:{}", folder(B));
    assert_eq!(
        d.apply(Action::Restore {
            folder: name.clone(),
            known_uuid: None
        }),
        Err(Error::UnknownUuid)
    );
    assert!(parked.is_dir());
    f.list(&[A]);
    // An existing content orphan must be explicitly deleted first.
    assert_eq!(
        d.apply(Action::Restore {
            folder: name.clone(),
            known_uuid: Some(B)
        }),
        Err(Error::Duplicate { position: None })
    );
    fs::remove_dir_all(f.root.join(".content").join(folder(B))).unwrap();
    d.apply(Action::Restore {
        folder: name,
        known_uuid: Some(B),
    })
    .unwrap();
    assert!(!parked.exists());
    assert_eq!(read::playlist(&f.root).unwrap(), vec![A, B]);
    f.coherent();
}

#[test]
fn orphan_identity_comes_from_a_validated_full_sidecar() {
    let f = Fixture::new();
    f.list(&[B]);
    let d = f.device();
    assert_eq!(d.orphan_card_uuid(&folder(B)), None);
    d.name_card(B, &EmptyCards, "Nom".into()).unwrap();
    assert_eq!(d.orphan_card_uuid(&folder(B)), Some(B));
    assert_eq!(
        d.orphan_card_uuid(&format!("parked:{}", folder(B))),
        Some(B)
    );
    fs::write(f.root.join(".storystudio").join(format!("{B}.json")), b"{}").unwrap();
    assert_eq!(d.orphan_card_uuid(&folder(B)), None);
}

#[test]
fn parked_restore_cut_keeps_payload_and_never_publishes_a_dangling_entry() {
    for step in 0..8 {
        let f = Fixture::new();
        let parked = parked_orphan(&f);
        f.device().rename("Test".into()).unwrap();
        f.list(&[A]);
        fs::remove_dir_all(f.root.join(".content").join(folder(B))).unwrap();
        let mut d = f.device();
        d.fail_at = Some(step);
        let _ = d.apply(Action::Restore {
            folder: format!("parked:{}", folder(B)),
            known_uuid: Some(B),
        });
        assert!(parked.is_dir() || f.root.join(".content").join(folder(B)).is_dir());
        f.coherent();
    }
}

#[test]
fn parked_restore_checks_content_parent_even_with_an_empty_list() {
    let f = Fixture::new();
    let parked = parked_orphan(&f);
    f.device().rename("Test".into()).unwrap();
    f.list(&[]);
    fs::remove_dir_all(f.root.join(".content")).unwrap();
    fs::write(f.root.join(".content"), b"not a directory").unwrap();
    assert_eq!(
        f.device().apply(Action::Restore {
            folder: format!("parked:{}", folder(B)),
            known_uuid: Some(B),
        }),
        Err(Error::UnsafePath)
    );
    assert!(parked.is_dir());
    assert!(read::playlist(&f.root).unwrap().is_empty());
}

fn parked_restore_fixture() -> (Fixture, PathBuf) {
    let f = Fixture::new();
    let parked = parked_orphan(&f);
    f.device().rename("Test".into()).unwrap();
    f.list(&[A]);
    fs::remove_dir_all(f.root.join(".content").join(folder(B))).unwrap();
    (f, parked)
}
fn restore_parked_b(d: &Device) -> Result<Outcome> {
    d.apply(Action::Restore {
        folder: format!("parked:{}", folder(B)),
        known_uuid: Some(B),
    })
}

#[test]
fn parked_restore_error_after_move_returns_the_folder_to_parking() {
    let (f, parked) = parked_restore_fixture();
    let mut d = f.device();
    // Another tool rewrote the list after the move: Changed before publication.
    d.after_unpark = Some(|root| fs::write(root.join(".pi"), []).unwrap());
    assert_eq!(restore_parked_b(&d), Err(Error::Changed));
    assert!(parked.is_dir());
    assert!(!f.root.join(".content").join(folder(B)).exists());
    assert!(read::playlist(&f.root).unwrap().is_empty());
    // Retryable once the list is stable again.
    f.list(&[A]);
    restore_parked_b(&f.device()).unwrap();
    assert_eq!(read::playlist(&f.root).unwrap(), vec![A, B]);
    f.coherent();
}

#[test]
fn failed_return_keeps_original_error_and_a_visible_orphan() {
    let (f, parked) = parked_restore_fixture();
    let mut d = f.device();
    d.after_unpark = Some(|root| {
        fs::write(root.join(".pi"), []).unwrap();
        // The return target is no longer a directory: the return itself fails.
        let masquees = root.join(".storystudio/masquees");
        fs::remove_dir_all(&masquees).unwrap();
        fs::write(&masquees, b"not a directory").unwrap();
    });
    assert_eq!(restore_parked_b(&d), Err(Error::Changed));
    assert!(!parked.exists());
    assert!(read::playlist(&f.root).unwrap().is_empty());
    assert!(f.root.join(".content").join(folder(B)).is_dir());
    assert!(f
        .inventory()
        .stories
        .iter()
        .any(|s| s.folder == folder(B) && !s.listed && s.directory_present));
}

#[test]
fn parked_copy_of_a_hidden_story_never_returns_under_another_uuid() {
    let f = Fixture::new();
    f.device().apply(Action::Hide(B)).unwrap();
    let parked = f.root.join(".storystudio/masquees").join(folder(B));
    assert!(parked.is_dir());
    let collision = Uuid::from_u128(B.as_u128() | (1 << 96));
    assert_eq!(folder(collision), folder(B));
    assert_eq!(
        f.device().apply(Action::Restore {
            folder: format!("parked:{}", folder(B)),
            known_uuid: Some(collision),
        }),
        Err(Error::SuffixCollision)
    );
    assert!(parked.is_dir());
    assert_eq!(read::playlist(&f.root).unwrap(), vec![A]);
    assert_eq!(read::hidden(&f.root).unwrap(), vec![B]);
}

/// 30 Oct. 2026 incident: on Linux vfat a renamed entry stayed in memory after
/// the directory fsync. Every gesture now ends with one volume barrier, and a
/// failed barrier is never reported as a completed gesture.
#[test]
fn every_gesture_ends_with_a_volume_barrier() {
    let f = Fixture::new();
    let d = f.device();
    let syncs = |d: &Device| d.volume_syncs.get();
    let before = syncs(&d);
    assert_eq!(d.apply(Action::Reorder(vec![B, A])), Ok(Outcome::Complete));
    assert_eq!(syncs(&d), before + 1);
    let before = syncs(&d);
    assert_eq!(
        d.apply_with_catalogue(action(staged(&f, C), None), &room(), Some(&Catalogue)),
        Ok(Outcome::Complete)
    );
    assert_eq!(syncs(&d), before + 1);
    for gesture in [
        Box::new(|d: &Device| d.apply(Action::Hide(C)).map(drop))
            as Box<dyn Fn(&Device) -> Result<()>>,
        Box::new(|d: &Device| d.apply(Action::Show(C)).map(drop)),
        Box::new(|d: &Device| d.apply(Action::Remove(C)).map(drop)),
        Box::new(|d: &Device| d.rename("Salon".into())),
        Box::new(|d: &Device| d.mark_sent(B)),
        Box::new(|d: &Device| {
            d.write_card(
                B,
                Some(&EmptyCards),
                super::super::cards::Card {
                    title: "Titre".into(),
                    description: String::new(),
                    age_min: None,
                    age_max: None,
                    cover_png: None,
                },
            )
            .map(drop)
        }),
    ] {
        let before = syncs(&d);
        gesture(&d).unwrap();
        assert!(syncs(&d) > before);
    }
    // A refusal is also followed by the barrier and keeps its own error.
    let before = syncs(&d);
    assert_eq!(d.apply(Action::Reorder(vec![A])), Err(Error::InvalidOrder));
    assert_eq!(syncs(&d), before + 1);
}

#[test]
fn failed_volume_barrier_is_never_a_completed_gesture() {
    let f = Fixture::new();
    let mut d = f.device();
    d.fail_volume_sync = true;
    assert_eq!(
        d.apply(Action::Reorder(vec![B, A])),
        Ok(Outcome::StateWarning)
    );
    assert_eq!(read::playlist(&f.root).unwrap(), vec![B, A]);
    assert_eq!(
        d.apply_with_catalogue(action(staged(&f, C), None), &room(), Some(&Catalogue)),
        Ok(Outcome::InstalledNotDurable)
    );
    f.coherent();
    assert_eq!(d.apply(Action::Remove(C)), Ok(Outcome::StateWarning));
    assert_eq!(read::playlist(&f.root).unwrap(), vec![B, A]);
    // An orphan put back in the list: the restore-specific warning.
    f.story(C);
    assert_eq!(
        d.apply(Action::Restore {
            folder: folder(C),
            known_uuid: Some(C),
        }),
        Ok(Outcome::RestoredNotDurable)
    );
    // Errors keep their meaning; the barrier never turns one into a success.
    assert_eq!(d.apply(Action::Reorder(vec![A])), Err(Error::InvalidOrder));
    assert_eq!(d.rename("Salon".into()), Err(Error::Io));
    assert_eq!(d.mark_sent(B), Err(Error::Io));
    let card = super::super::cards::Card {
        title: "Titre".into(),
        description: String::new(),
        age_min: None,
        age_max: None,
        cover_png: None,
    };
    assert_eq!(d.write_card(B, Some(&EmptyCards), card), Err(Error::Io));
    f.coherent();
}

#[test]
fn read_only_cause_names_the_volume_first_and_never_the_firmware() {
    let f = Fixture::new();
    let mut inventory = f.inventory();
    assert_eq!(inventory.read_only_cause(true), None);
    assert_eq!(
        inventory.read_only_cause(false),
        Some(ReadOnlyCause::Volume)
    );
    inventory.playlist_state = PlaylistState::Unavailable;
    assert_eq!(
        inventory.read_only_cause(true),
        Some(ReadOnlyCause::Unavailable)
    );
    inventory.metadata.read_only = Some(Error::UnknownFormat);
    assert_eq!(
        inventory.read_only_cause(true),
        Some(ReadOnlyCause::Metadata)
    );
    assert_eq!(
        inventory.read_only_cause(false),
        Some(ReadOnlyCause::Volume)
    );
    // A recent firmware alone is writable (the fixture's .md says 12.34.5).
    let mut md = fs::read(f.root.join(".md")).unwrap();
    md[2..9].copy_from_slice(b"3.3.4\0\0");
    fs::write(f.root.join(".md"), md).unwrap();
    assert_eq!(f.inventory().read_only_cause(true), None);
    assert_eq!(
        serde_json::to_value(ReadOnlyCause::Volume).unwrap(),
        "volume"
    );
    use crate::support::user_message::{codes, UserMessage};
    assert_eq!(
        UserMessage::from(Error::ReadOnly).code,
        codes::STORYTELLER_VOLUME_READ_ONLY
    );
    for metadata in [
        Error::UnknownFormat,
        Error::InvalidMetadata,
        Error::MetadataSize,
    ] {
        assert_eq!(
            UserMessage::from(metadata).code,
            codes::STORYTELLER_READ_ONLY
        );
    }
}

#[test]
fn volume_barrier_accepts_any_path_of_the_volume_and_reports_failures() {
    let f = Fixture::new();
    platform::sync_volume(&f.root).unwrap();
    platform::sync_volume(&f.root.join(".content")).unwrap();
    platform::sync_volume(&f.root.join(".pi")).unwrap();
    #[cfg(unix)]
    assert_eq!(
        platform::sync_volume(&f.root.join("absent")),
        Err(Error::Io)
    );
}

#[test]
fn install_copies_without_per_folder_barrier_then_one_before_the_rename() {
    let f = Fixture::new();
    let d = f.device();
    let story = staged(&f, C);
    // The staged story holds several folders (rf/000, sf/000).
    assert!(story.path.join("rf").join("000").is_dir());
    assert_eq!(
        d.apply_with_catalogue(action(story, None), &room(), Some(&Catalogue)),
        Ok(Outcome::Complete)
    );
    // Before the rename, after it; then the final gesture barrier.
    assert_eq!(d.barriers.get(), 2);
    assert_eq!(d.volume_syncs.get(), 1);
}

struct CopiedCards;
impl OfficialCatalogue for CopiedCards {
    type Error = ();
    fn contains_official(&self, _: &str) -> std::result::Result<bool, ()> {
        Ok(false)
    }
}
impl super::super::cards::CardCatalogue for CopiedCards {
    fn official_title(&self, _: Uuid) -> Result<Option<String>> {
        Ok(None)
    }
    fn card(&self, id: Uuid) -> Result<Option<super::super::cards::CatalogueCard>> {
        Ok(Some(super::super::cards::CatalogueCard {
            card: super::super::cards::Card {
                title: format!("Titre {}", folder(id)),
                description: String::new(),
                age_min: None,
                age_max: None,
                cover_png: None,
            },
            cover_pending: false,
        }))
    }
    fn save_name(&self, _: Uuid, _: &str) -> Result<()> {
        Ok(())
    }
}

type SnapshotEntry = (PathBuf, Option<Vec<u8>>, std::time::SystemTime);
fn device_snapshot(root: &Path) -> Vec<SnapshotEntry> {
    fn visit(root: &Path, path: &Path, out: &mut Vec<SnapshotEntry>) {
        let meta = fs::metadata(path).unwrap();
        out.push((
            path.strip_prefix(root).unwrap().into(),
            meta.is_file().then(|| fs::read(path).unwrap()),
            meta.modified().unwrap(),
        ));
        if meta.is_dir() {
            for entry in fs::read_dir(path).unwrap() {
                visit(root, &entry.unwrap().path(), out);
            }
        }
    }
    let mut out = Vec::new();
    visit(root, root, &mut out);
    out.sort_by(|a, b| a.0.cmp(&b.0));
    out
}

#[test]
fn device_card_quiet_reads_never_publish_sidecars_or_backups() {
    let f = Fixture::new();
    let d = f.device();
    let before = device_snapshot(&f.root);
    for _ in 0..3 {
        let cards = d.read_cards(&[A, B], &CopiedCards);
        assert!(cards
            .iter()
            .all(|card| matches!(card, super::super::cards::Resolution::Known(_))));
        assert_eq!(device_snapshot(&f.root), before);
    }
    assert!(!f.root.join(".storystudio").exists());
    assert!(f.backups().is_empty());
    assert_eq!(d.volume_syncs.get(), 0);
    // The explicit connection still publishes both cards.
    d.sync_cards(&[A, B], &CopiedCards).unwrap();
    let before = device_snapshot(&f.root);
    d.read_cards(&[A, B], &EmptyCards);
    assert_eq!(device_snapshot(&f.root), before);
    // A pending device name differs from the catalogue: a quiet read must
    // neither reconcile it nor rewrite the sidecar like an explicit sync.
    let path = f.root.join(".storystudio").join(format!("{A}.json"));
    let mut record: serde_json::Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
    record["pending_name"] = serde_json::json!(true);
    record["card"]["title"] = serde_json::json!("Pending device name");
    fs::write(path, serde_json::to_vec(&record).unwrap()).unwrap();
    let before = device_snapshot(&f.root);
    let cards = d.read_cards(&[A, B], &CopiedCards);
    assert!(
        matches!(&cards[0], super::super::cards::Resolution::Known(card) if card.title == "Pending device name")
    );
    assert_eq!(device_snapshot(&f.root), before);
}

#[test]
fn device_card_quiet_resolution_matches_sync_without_writes() {
    use crate::services::storyteller_device::cards::{
        Card, CardCatalogue, CatalogueCard, Resolution,
    };
    use std::cell::{Cell, RefCell};
    struct Profile {
        card: RefCell<Option<Card>>,
        cover_pending: bool,
        saves: Cell<usize>,
    }
    impl OfficialCatalogue for Profile {
        type Error = ();
        fn contains_official(&self, _: &str) -> std::result::Result<bool, ()> {
            Ok(false)
        }
    }
    impl CardCatalogue for Profile {
        fn official_title(&self, _: Uuid) -> Result<Option<String>> {
            Ok(None)
        }
        fn card(&self, _: Uuid) -> Result<Option<CatalogueCard>> {
            Ok(self.card.borrow().clone().map(|card| CatalogueCard {
                card,
                cover_pending: self.cover_pending,
            }))
        }
        fn save_name(&self, _: Uuid, title: &str) -> Result<()> {
            self.saves.set(self.saves.get() + 1);
            if let Some(card) = self.card.borrow_mut().as_mut() {
                card.title = title.into();
            }
            Ok(())
        }
    }
    fn card(title: &str, pixel: u8) -> Card {
        let mut png = std::io::Cursor::new(Vec::new());
        image::RgbImage::from_pixel(1, 1, image::Rgb([pixel, 0, 0]))
            .write_to(&mut png, image::ImageFormat::Png)
            .unwrap();
        Card {
            title: title.into(),
            description: title.into(),
            age_min: None,
            age_max: None,
            cover_png: Some(png.into_inner()),
        }
    }
    for (case, sidecar, catalogue, pending_name, cover_pending) in [
        ("sidecar only", true, false, false, false),
        ("catalogue only", false, true, false, false),
        ("catalogue correction", true, true, false, false),
        ("pending device name", true, true, true, false),
        ("pending catalogue cover", true, true, false, true),
        ("both pending", true, true, true, true),
    ] {
        let f = Fixture::new();
        let d = f.device();
        let device_card = card("Device name", 10);
        let catalogue_card = card("Catalogue name", 200);
        let profile = Profile {
            card: RefCell::new(catalogue.then(|| catalogue_card.clone())),
            cover_pending,
            saves: Cell::new(0),
        };
        if sidecar {
            d.write_card(B, Some(&profile), device_card.clone())
                .unwrap();
            if pending_name {
                let path = f.root.join(".storystudio").join(format!("{B}.json"));
                let mut record: serde_json::Value =
                    serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
                record["pending_name"] = serde_json::json!(true);
                fs::write(path, serde_json::to_vec(&record).unwrap()).unwrap();
            }
        }
        let before = device_snapshot(&f.root);
        let catalogue_before = profile.card.borrow().clone();
        let silent = d.read_cards(&[B], &profile);
        assert_eq!(device_snapshot(&f.root), before, "{case}");
        assert_eq!(*profile.card.borrow(), catalogue_before, "{case}");
        assert_eq!(profile.saves.get(), 0, "{case}");
        let mut expected = if catalogue {
            catalogue_card
        } else {
            device_card.clone()
        };
        if pending_name {
            expected.title.clone_from(&device_card.title);
        }
        if cover_pending {
            expected.cover_png.clone_from(&device_card.cover_png);
        }
        assert_eq!(silent, vec![Resolution::Known(expected.clone())], "{case}");
        // cover() uses the same read_cards resolution: it must serve the newly
        // selected PNG, including the old device PNG while a cover is pending.
        let Resolution::Known(resolved) = &silent[0] else {
            panic!("{case}")
        };
        assert_eq!(
            d.read_creation_cover(B, resolved, &profile).unwrap(),
            expected.cover_png.unwrap(),
            "{case}"
        );
        assert_eq!(device_snapshot(&f.root), before, "{case}");
        let explicit = d.sync_cards(&[B], &profile).unwrap();
        assert!(explicit.failures.is_empty(), "{case}");
        assert_eq!(silent, explicit.resolutions, "{case}");
    }
}

#[test]
fn device_card_quiet_resolution_preserves_degraded_sync_behaviour_without_writes() {
    use crate::services::storyteller_device::cards::{
        Card, CardCatalogue, CatalogueCard, Resolution, SyncFailure, SyncStage,
    };
    use std::cell::Cell;
    #[derive(Clone, Copy, Debug)]
    enum Case {
        Future,
        FutureWithoutCatalogue,
        InvalidCatalogue,
        InvalidCatalogueWithoutSidecar,
        Missing,
        CatalogueError,
        CatalogueErrorWithoutSidecar,
        SaveNameError,
        ReadOnly,
        ReadOnlyWithoutSidecar,
    }
    struct Profile {
        card: Option<Card>,
        card_error: bool,
        save_error: bool,
        saves: Cell<usize>,
    }
    impl OfficialCatalogue for Profile {
        type Error = ();
        fn contains_official(&self, _: &str) -> std::result::Result<bool, ()> {
            Ok(false)
        }
    }
    impl CardCatalogue for Profile {
        fn official_title(&self, _: Uuid) -> Result<Option<String>> {
            Ok(None)
        }
        fn card(&self, _: Uuid) -> Result<Option<CatalogueCard>> {
            if self.card_error {
                return Err(Error::Io);
            }
            Ok(self.card.clone().map(|card| CatalogueCard {
                card,
                cover_pending: false,
            }))
        }
        fn save_name(&self, _: Uuid, _: &str) -> Result<()> {
            self.saves.set(self.saves.get() + 1);
            assert!(
                self.save_error,
                "only the failed-save case publishes a name"
            );
            Err(Error::Io)
        }
    }
    fn card(title: &str, description: &str) -> Card {
        Card {
            title: title.into(),
            description: description.into(),
            age_min: None,
            age_max: None,
            cover_png: None,
        }
    }
    for case in [
        Case::Future,
        Case::FutureWithoutCatalogue,
        Case::InvalidCatalogue,
        Case::InvalidCatalogueWithoutSidecar,
        Case::Missing,
        Case::CatalogueError,
        Case::CatalogueErrorWithoutSidecar,
        Case::SaveNameError,
        Case::ReadOnly,
        Case::ReadOnlyWithoutSidecar,
    ] {
        let f = Fixture::new();
        let d = f.device();
        let profile = Profile {
            card: match case {
                Case::Missing | Case::FutureWithoutCatalogue => None,
                Case::InvalidCatalogue | Case::InvalidCatalogueWithoutSidecar => {
                    Some(card("", "Invalid catalogue description"))
                }
                _ => Some(card("Catalogue name", "Catalogue description")),
            },
            card_error: matches!(
                case,
                Case::CatalogueError | Case::CatalogueErrorWithoutSidecar
            ),
            save_error: matches!(case, Case::SaveNameError),
            saves: Cell::new(0),
        };
        if !matches!(
            case,
            Case::Missing
                | Case::InvalidCatalogueWithoutSidecar
                | Case::CatalogueErrorWithoutSidecar
                | Case::ReadOnlyWithoutSidecar
        ) {
            fs::create_dir_all(f.root.join(".storystudio")).unwrap();
            // Independent fixture: do not use write_card/sync_cards to build
            // the sidecar whose precedence this test is meant to verify.
            let record = serde_json::json!({
                "version": if matches!(case, Case::Future | Case::FutureWithoutCatalogue) { 9 } else { 1 },
                "uuid": B,
                "pending_name": matches!(case, Case::SaveNameError),
                "card": {
                    "title": "Device name", "description": "Device description",
                    "age_min": null, "age_max": null, "cover_png": null
                }
            });
            fs::write(
                f.root.join(".storystudio").join(format!("{B}.json")),
                serde_json::to_vec(&record).unwrap(),
            )
            .unwrap();
        }
        if matches!(case, Case::ReadOnly | Case::ReadOnlyWithoutSidecar) {
            // Portable driver read-only refusal, as in the existing read-only
            // fallback tests: unsupported metadata avoids mounting a real
            // read-only volume and does not depend on host privileges/ACLs.
            let path = f.root.join(".md");
            let mut md = fs::read(&path).unwrap();
            md[..2].copy_from_slice(&8u16.to_le_bytes());
            fs::write(path, md).unwrap();
            assert_eq!(
                read::metadata(&f.root).unwrap().read_only,
                Some(Error::UnknownFormat)
            );
        }
        let expected_quiet = match case {
            Case::Future | Case::ReadOnlyWithoutSidecar => {
                Resolution::Known(card("Catalogue name", "Catalogue description"))
            }
            // Read-only Lunii: a local rename cannot be written, so the
            // title shown is the one the Lunii carries.
            Case::ReadOnly | Case::SaveNameError => {
                Resolution::Known(card("Device name", "Catalogue description"))
            }
            Case::InvalidCatalogue | Case::CatalogueError => {
                Resolution::Known(card("Device name", "Device description"))
            }
            Case::FutureWithoutCatalogue
            | Case::InvalidCatalogueWithoutSidecar
            | Case::Missing
            | Case::CatalogueErrorWithoutSidecar => Resolution::Unknown,
        };
        let before = device_snapshot(&f.base);
        let quiet = d.read_cards(&[B], &profile);
        assert_eq!(quiet, vec![expected_quiet], "{case:?}");
        // Includes application data: neither device sidecars nor local backups
        // nor pending-name publication may be changed by a silent read.
        assert_eq!(device_snapshot(&f.base), before, "{case:?}");
        assert_eq!(profile.saves.get(), 0, "{case:?}");
        assert_eq!(d.volume_syncs.get(), 0, "{case:?}");
        let explicit = d.sync_cards(&[B], &profile).unwrap();
        let expected_explicit = match case {
            Case::ReadOnly | Case::SaveNameError => {
                // Accepted divergence: when sync cannot publish the new card
                // or save the pending name, its result retains the old device
                // card; quiet resolution still projects catalogue metadata.
                Resolution::Known(card("Device name", "Device description"))
            }
            Case::Future | Case::ReadOnlyWithoutSidecar => {
                Resolution::Known(card("Catalogue name", "Catalogue description"))
            }
            Case::InvalidCatalogue | Case::CatalogueError => {
                Resolution::Known(card("Device name", "Device description"))
            }
            Case::FutureWithoutCatalogue
            | Case::InvalidCatalogueWithoutSidecar
            | Case::Missing
            | Case::CatalogueErrorWithoutSidecar => Resolution::Unknown,
        };
        assert_eq!(explicit.resolutions, vec![expected_explicit], "{case:?}");
        let expected_failure = match case {
            Case::InvalidCatalogue | Case::InvalidCatalogueWithoutSidecar => {
                Some((SyncStage::Publish, Error::InvalidCard))
            }
            Case::CatalogueError | Case::CatalogueErrorWithoutSidecar => {
                Some((SyncStage::Catalogue, Error::Io))
            }
            Case::SaveNameError => Some((SyncStage::SaveName, Error::Io)),
            Case::ReadOnly | Case::ReadOnlyWithoutSidecar => {
                Some((SyncStage::Publish, Error::UnknownFormat))
            }
            _ => None,
        };
        let expected_failures: Vec<_> = expected_failure
            .into_iter()
            .map(|(stage, error)| SyncFailure {
                uuid: B,
                stage,
                error,
            })
            .collect();
        assert_eq!(explicit.failures, expected_failures, "{case:?}");
        assert_eq!(
            profile.saves.get(),
            usize::from(matches!(case, Case::SaveNameError)),
            "{case:?}"
        );
    }
}

#[test]
fn connection_card_copies_share_one_barrier_and_report_a_failed_one() {
    let f = Fixture::new();
    let d = f.device();
    let report = d.sync_cards(&[A, B], &CopiedCards).unwrap();
    assert!(report.failures.is_empty());
    assert_eq!(d.volume_syncs.get(), 1);
    // Nothing left to copy: no barrier at all.
    d.sync_cards(&[A, B], &CopiedCards).unwrap();
    assert_eq!(d.volume_syncs.get(), 1);

    let f = Fixture::new();
    let mut d = f.device();
    d.fail_volume_sync = true;
    let report = d.sync_cards(&[A, B], &CopiedCards).unwrap();
    let mut failed: Vec<_> = report
        .failures
        .iter()
        .map(|v| (v.uuid, v.stage, v.error))
        .collect();
    failed.sort_by_key(|v| v.0);
    assert_eq!(
        failed,
        vec![
            (A, super::super::cards::SyncStage::Publish, Error::Io),
            (B, super::super::cards::SyncStage::Publish, Error::Io)
        ]
    );
}

#[test]
fn card_barrier_also_runs_after_a_refused_write_and_keeps_its_error() {
    let f = Fixture::new();
    let d = f.device();
    let dir = f.root.join(super::super::cards::DIRECTORY);
    fs::create_dir_all(&dir).unwrap();
    fs::write(dir.join(format!("{B}.json")), br#"{"version":9}"#).unwrap();
    let card = super::super::cards::Card {
        title: "Titre".into(),
        description: String::new(),
        age_min: None,
        age_max: None,
        cover_png: None,
    };
    assert_eq!(
        d.write_card(B, Some(&EmptyCards), card),
        Err(Error::FutureCard)
    );
    assert_eq!(d.volume_syncs.get(), 1);
}

#[test]
fn final_barrier_failure_downgrades_every_success_but_keeps_warnings() {
    use writes::not_durable;
    let repaired = Outcome::Repaired {
        kept: 1,
        removed: vec![A],
        empty: false,
        truncated: true,
    };
    assert_eq!(
        not_durable(repaired, false, false),
        Outcome::RepairedNotDurable {
            kept: 1,
            removed: vec![A],
            empty: false,
            truncated: true,
        }
    );
    assert_eq!(
        not_durable(Outcome::RestoredWithResidue, false, true),
        Outcome::RestoredNotDurable
    );
    for (outcome, install, restore, expected) in [
        (Outcome::Complete, true, false, Outcome::InstalledNotDurable),
        (Outcome::Complete, false, true, Outcome::RestoredNotDurable),
        (Outcome::Complete, false, false, Outcome::StateWarning),
        // Already not durable: unchanged, never back to Complete.
        (
            Outcome::RemovedWithOrphan,
            false,
            false,
            Outcome::RemovedWithOrphan,
        ),
        (
            Outcome::InstalledNotDurable,
            true,
            false,
            Outcome::InstalledNotDurable,
        ),
        (Outcome::StateWarning, false, false, Outcome::StateWarning),
    ] {
        assert_eq!(not_durable(outcome, install, restore), expected);
    }
}

fn v2_encrypt(f: &Fixture, source: &Path) -> crate::services::storyteller::cipher::EncryptedStory {
    let output = f.base.join(format!("encrypted-v2-{}", Uuid::new_v4()));
    fs::create_dir(&output).unwrap();
    crate::services::storyteller::cipher::DeviceCipher::for_writing(&f.root)
        .unwrap()
        .encrypt_story(
            &crate::services::storyteller::PlainStory {
                input: None,
                notices: Vec::new(),
                path: source.to_owned(),
                total_bytes: 0,
                uuid: C,
            },
            &output,
            &AtomicBool::new(false),
        )
        .unwrap()
}

#[test]
fn installed_versions_and_read_only_mirror_v1_v2_v3() {
    use sha2::{Digest, Sha256};
    fn snapshot(root: &Path) -> Vec<(PathBuf, Vec<u8>, std::time::SystemTime)> {
        fn walk(root: &Path, at: &Path, out: &mut Vec<(PathBuf, Vec<u8>, std::time::SystemTime)>) {
            for entry in fs::read_dir(at).unwrap() {
                let path = entry.unwrap().path();
                let meta = fs::metadata(&path).unwrap();
                out.push((
                    path.strip_prefix(root).unwrap().to_owned(),
                    if meta.is_file() {
                        fs::read(&path).unwrap()
                    } else {
                        Vec::new()
                    },
                    meta.modified().unwrap(),
                ));
                if meta.is_dir() {
                    walk(root, &path, out);
                }
            }
        }
        let mut out = Vec::new();
        walk(root, root, &mut out);
        out.sort();
        out
    }
    for metadata_version in [1u16, 5, 6] {
        let f = Fixture::new();
        let mut story = if metadata_version <= 5 {
            let (mut md, _) = super::v2_md_with_key();
            md[..2].copy_from_slice(&metadata_version.to_le_bytes());
            fs::write(f.root.join(".md"), md).unwrap();
            f.story(C);
            let source = f.base.join("plain-version");
            fs::rename(f.root.join(".content").join(folder(C)), &source).unwrap();
            v2_encrypt(&f, &source)
        } else {
            staged(&f, C)
        };
        story.input = Some("saved-project-input".into());
        let receipt = Arc::clone(&story.installed_version);
        let device = f.device();
        device
            .apply_with_catalogue(action(story, None), &room(), Some(&Catalogue))
            .unwrap();
        let written = receipt.lock().unwrap().take().unwrap();
        assert_eq!(written.input.as_deref(), Some("saved-project-input"));
        let installed = f.root.join(".content").join(folder(C));
        // Independently construct the full identity from the bytes that arrived.
        let mut files: Vec<_> = snapshot(&installed)
            .into_iter()
            .filter(|(p, _, _)| installed.join(p).is_file())
            .map(|(p, bytes, _)| {
                (
                    p.to_string_lossy().replace('\\', "/"),
                    bytes.len() as u64,
                    format!("{:x}", Sha256::digest(&bytes)),
                )
            })
            .collect();
        files.sort();
        assert_eq!(
            written.payload,
            format!("{:x}", Sha256::digest(serde_json::to_vec(&files).unwrap()))
        );
        assert_eq!(written.format, 1);
        assert_eq!(written.signature.len(), 64);
        device.mark_sent_version(C, Some(written.clone())).unwrap();
        let saved = state::load(&f.root);
        assert!(saved.sent.contains_key(&C.to_string()));
        assert_eq!(
            serde_json::from_value::<version::Version>(saved.versions[&C.to_string()].clone())
                .unwrap(),
            written
        );
        let queries = vec![
            (C, Some("saved-project-input".into())),
            (C, Some("changed-project-input".into())),
            (C, None),
            (B, Some("input".into())),
            (Uuid::from_u128(42), None),
        ];
        let before = snapshot(&f.root);
        let states: Vec<_> = device
            .mirror(&queries)
            .unwrap()
            .iter()
            .map(|s| s.state)
            .collect();
        assert_eq!(
            states,
            ["current", "outdated", "unknown", "unknown", "absent"]
        );
        assert_eq!(
            snapshot(&f.root),
            before,
            "mirror wrote files or directory entries"
        );
        // A leftover folder without its UUID in the playlist is not current.
        f.list(&[A, B]);
        assert_eq!(device.mirror(&queries[..1]).unwrap()[0].state, "unknown");
        f.list(&[A, B, C]);
        let index = installed.join("ri");
        let original = fs::read(&index).unwrap();
        let mut changed = original.clone();
        changed[0] ^= 1;
        fs::write(&index, changed).unwrap();
        assert_eq!(device.mirror(&queries[..1]).unwrap()[0].state, "unknown");
        fs::write(&index, original).unwrap();
        let sound = installed.join("sf/000/00000000");
        let original = fs::read(&sound).unwrap();
        fs::write(&sound, [original.as_slice(), b"extra"].concat()).unwrap();
        assert_eq!(device.mirror(&queries[..1]).unwrap()[0].state, "unknown");
        fs::write(&sound, original).unwrap();
        device
            .apply_with_catalogue(Action::Hide(C), &room(), Some(&Catalogue))
            .unwrap();
        assert_eq!(device.mirror(&queries[..1]).unwrap()[0].state, "current");
        let mut old = state::load(&f.root);
        old.versions.insert(
            C.to_string(),
            serde_json::json!({"format":99,"future":"opaque"}),
        );
        state::save(&f.root, &old).unwrap();
        assert_eq!(device.mirror(&queries[..1]).unwrap()[0].state, "unknown");
        old.versions.clear();
        state::save(&f.root, &old).unwrap();
        assert_eq!(device.mirror(&queries[..1]).unwrap()[0].state, "unknown");
        let before = snapshot(&f.root);
        device.mirror(&queries).unwrap();
        assert_eq!(snapshot(&f.root), before);
    }
}

#[test]
fn lunii_v2_install_seals_bt_with_the_device_key() {
    use crate::support::xxtea;
    let f = Fixture::new();
    let (md, key) = super::v2_md_with_key();
    fs::write(f.root.join(".md"), &md).unwrap();
    f.story(C);
    let source = f.base.join("plain-v2");
    fs::rename(f.root.join(".content").join(folder(C)), &source).unwrap();

    let story = v2_encrypt(&f, &source);
    let ri = fs::read(story.path.join("ri")).unwrap();
    let bt = fs::read(story.path.join("bt")).unwrap();
    // Exact index length (no 16-byte padding), common key, bt sealed by the device key.
    assert_eq!(ri.len(), 12);
    assert_eq!(
        xxtea::decipher_prefix(&ri, &xxtea::common_key()),
        fs::read(source.join("ri")).unwrap()[..12]
    );
    assert_eq!(bt.len(), 12);
    assert_ne!(bt, ri);
    assert_eq!(xxtea::decipher_prefix(&bt, &key), ri);

    f.device()
        .apply_with_catalogue(action(story, None), &room(), Some(&Catalogue))
        .unwrap();
    assert_eq!(read::playlist(&f.root).unwrap(), vec![A, B, C]);
    let installed = f.root.join(".content").join(folder(C));
    assert_eq!(fs::read(installed.join("bt")).unwrap(), bt);
    assert!(read::complete(&installed, 3));
    // The .md is never written.
    assert_eq!(fs::read(f.root.join(".md")).unwrap(), md);
}

#[test]
fn lunii_v2_story_staged_for_another_device_is_not_installed() {
    let f = Fixture::new();
    let (md, _) = super::v2_md_with_key();
    fs::write(f.root.join(".md"), &md).unwrap();
    f.story(C);
    let source = f.base.join("plain-v2");
    fs::rename(f.root.join(".content").join(folder(C)), &source).unwrap();
    let story = v2_encrypt(&f, &source);
    let mut other = md.clone();
    other[0x1FF] ^= 1;
    fs::write(f.root.join(".md"), other).unwrap();
    assert!(!story.matches_device(&f.root));
    assert!(f
        .device()
        .apply_with_catalogue(action(story, None), &room(), Some(&Catalogue))
        .is_err());
    assert_eq!(read::playlist(&f.root).unwrap(), vec![A, B]);
}

#[test]
fn lunii_v2_truncated_bt_after_copy_never_enters_playlist() {
    for truncate in [0, 7, 11] {
        let f = Fixture::new();
        let (md, _) = super::v2_md_with_key();
        fs::write(f.root.join(".md"), md).unwrap();
        f.story(C);
        let source = f.base.join("plain-v2");
        fs::rename(f.root.join(".content").join(folder(C)), &source).unwrap();
        let story = v2_encrypt(&f, &source);
        let mut d = f.device();
        // Same hook as the existing post-copy completeness regression.
        d.after_install_rename = Some(match truncate {
            0 => |path, _| fs::write(path.join("bt"), []).unwrap(),
            7 => |path, _| fs::write(path.join("bt"), [0; 7]).unwrap(),
            _ => |path, _| fs::write(path.join("bt"), [0; 11]).unwrap(),
        });
        assert_eq!(
            d.apply_with_catalogue(action(story, None), &room(), Some(&Catalogue)),
            Err(Error::IncompleteStory)
        );
        assert_eq!(read::playlist(&f.root).unwrap(), vec![A, B]);
        assert!(!f.root.join(".content").join(folder(C)).exists());
    }
}

#[test]
fn lunii_v2_bt_length_tracks_ri_and_requires_eight_bytes() {
    let f = Fixture::new();
    let path = f.root.join(".content").join(folder(B));
    for ri_len in [0usize, 4, 7, 8, 12, 60, 72] {
        fs::write(path.join("ri"), vec![0; ri_len]).unwrap();
        for bt_len in [0, 7, 8, 11, 12, 32, 60, 64, 72] {
            fs::write(path.join("bt"), vec![0; bt_len]).unwrap();
            assert_eq!(
                read::complete(&path, 3),
                ri_len >= 8 && bt_len == ri_len.min(64),
                "ri={ri_len}, bt={bt_len}"
            );
        }
    }
}

#[test]
fn lunii_v2_story_without_image_is_refused() {
    let f = Fixture::new();
    let (md, _) = super::v2_md_with_key();
    fs::write(f.root.join(".md"), md).unwrap();
    f.story(C);
    let source = f.base.join("plain-v2");
    fs::rename(f.root.join(".content").join(folder(C)), &source).unwrap();
    // No image anywhere: header count 0 and no node references one.
    let mut ni = fs::read(source.join("ni")).unwrap();
    ni[16..20].copy_from_slice(&0u32.to_le_bytes());
    ni[512..516].copy_from_slice(&(-1i32).to_le_bytes());
    fs::write(source.join("ni"), ni).unwrap();
    fs::write(source.join("ri"), []).unwrap();
    let output = f.base.join("encrypted-no-image");
    fs::create_dir(&output).unwrap();
    let result = crate::services::storyteller::cipher::DeviceCipher::for_writing(&f.root)
        .unwrap()
        .encrypt_story(
            &crate::services::storyteller::PlainStory {
                input: None,
                notices: Vec::new(),
                path: source,
                total_bytes: 0,
                uuid: C,
            },
            &output,
            &AtomicBool::new(false),
        );
    assert_eq!(
        crate::services::storyteller::send::safe_reason(result.unwrap_err()).code,
        crate::support::user_message::codes::STORYTELLER_V2_IMAGE_REQUIRED
    );
    assert_eq!(fs::read_dir(&output).unwrap().count(), 0);
}

#[test]
fn missing_input_still_installs_records_unknown_and_removal_cleans_version() {
    for hidden in [false, true] {
        let f = Fixture::new();
        let story = staged(&f, C);
        assert!(story.input.is_none());
        let receipt = Arc::clone(&story.installed_version);
        let device = f.device();
        device
            .apply_with_catalogue(action(story, None), &room(), Some(&Catalogue))
            .unwrap();
        let written = receipt.lock().unwrap().take().unwrap();
        assert!(written.input.is_none());
        device.mark_sent_version(C, Some(written)).unwrap();
        assert_eq!(
            device.mirror(&[(C, Some("local-input".into()))]).unwrap()[0].state,
            "unknown"
        );
        let response = serde_json::to_value(device.mirror(&[(C, None)]).unwrap()).unwrap();
        assert_eq!(
            response,
            serde_json::json!([{"uuid":C,"state":"unknown","expectedPayload":version::light(&state::story_path(&f.root,C)).unwrap()}])
        );
        if hidden {
            device
                .apply_with_catalogue(Action::Hide(C), &room(), Some(&Catalogue))
                .unwrap();
        }
        device
            .apply_with_catalogue(Action::Remove(C), &room(), Some(&Catalogue))
            .unwrap();
        let saved = state::load(&f.root);
        assert!(!saved.versions.contains_key(&C.to_string()));
        assert!(!saved.sent.contains_key(&C.to_string()));
    }
}

#[test]
fn full_device_version_memory_remains_below_one_mebibyte() {
    let version = version::Version {
        format: 1,
        input: Some("a".repeat(64)),
        payload: "b".repeat(64),
        signature: "c".repeat(64),
    };
    let mut memory = state::State::default();
    // Conservative inventory: 1,000 separate packs, each with a sent timestamp.
    for n in 1..=1000 {
        let id = Uuid::from_u128(n).to_string();
        memory
            .versions
            .insert(id.clone(), serde_json::to_value(&version).unwrap());
        memory.sent.insert(id, u64::MAX);
    }
    let f = Fixture::new();
    state::save(&f.root, &memory).unwrap();
    let size = fs::metadata(
        f.root
            .join(crate::services::storyteller_device::cards::DIRECTORY)
            .join("device.json"),
    )
    .unwrap()
    .len();
    assert!(size < 1024 * 1024, "device.json: {size}");
    assert_eq!(state::load(&f.root).versions.len(), 1000);
}

#[test]
fn repair_drops_versions_for_disappearing_uuids() {
    let f = Fixture::new();
    let mut memory = state::load(&f.root);
    for id in [A, B] {
        memory
            .versions
            .insert(id.to_string(), serde_json::json!({"format":99}));
    }
    state::save(&f.root, &memory).unwrap();
    // Both UUIDs have disappeared from the damaged playlist, their folders survive.
    let mut bytes = Uuid::nil().as_bytes().to_vec();
    bytes.push(42);
    fs::write(f.root.join(".pi"), bytes).unwrap();
    f.device().apply(Action::RepairPlaylist).unwrap();
    assert!(state::load(&f.root).versions.is_empty());
}
#[test]
fn replacement_resume_with_invalid_playlist_finishes_with_warning_and_allows_repair() {
    let (f, _, new) = replacement_snapshot(false, "published");
    let journal = f
        .root
        .join(".storystudio")
        .join(format!("replacement-{B}.json"));
    // Damaged from outside during the window: a nil entry is invalid content, not IO.
    let mut pi = fs::read(f.root.join(".pi")).unwrap();
    pi.extend_from_slice(&[0; 16]);
    fs::write(f.root.join(".pi"), &pi).unwrap();
    assert_eq!(read::playlist(&f.root), Err(Error::InvalidPlaylist));
    let before = state::load(&f.root).versions;
    assert_eq!(resume(&f), Ok(Outcome::StateWarning));
    assert_eq!(payload(&state::story_path(&f.root, B)), new);
    assert!(!journal.exists());
    assert!(replacement::pending(&f.root).unwrap().is_empty());
    assert_eq!(fs::read(f.root.join(".pi")).unwrap(), pi);
    assert_eq!(state::load(&f.root).versions, before);
    assert_ne!(
        f.device().apply(Action::RepairPlaylist),
        Err(Error::ReplacementPending)
    );
}
#[cfg(windows)]
#[test]
fn replacement_resume_with_unreadable_playlist_io_keeps_pending_for_later() {
    use std::os::windows::fs::OpenOptionsExt;
    let (f, _, new) = replacement_snapshot(false, "published");
    let journal = f
        .root
        .join(".storystudio")
        .join(format!("replacement-{B}.json"));
    let before = state::load(&f.root).versions;
    let locked = fs::OpenOptions::new()
        .read(true)
        .share_mode(0)
        .open(f.root.join(".pi"))
        .unwrap();
    assert!(resume(&f).is_err());
    assert!(journal.exists());
    assert_eq!(replacement::pending(&f.root).unwrap(), [B].into());
    assert_eq!(state::load(&f.root).versions, before);
    assert_eq!(payload(&state::story_path(&f.root, B)), new);
    drop(locked);
    assert_eq!(resume(&f), Ok(Outcome::Complete));
    assert!(!journal.exists());
    assert_eq!(
        state::load(&f.root).versions[&B.to_string()]["payload"],
        new
    );
}
#[test]
fn replacement_rollback_never_restores_a_partial_previous_over_the_target() {
    for journaled in [true, false] {
        let (f, _, _) = replacement_snapshot(false, "published");
        let target = state::story_path(&f.root, B);
        let previous = replacement::temporary(&f.root, B, "previous");
        // 1st fault: cut during the removal of previous. 2nd: target no longer conforms.
        fs::remove_file(previous.join("ni")).unwrap();
        corrupt_sound_preserving_length(&target);
        let kept = fs::read(target.join("sf/000/00000000")).unwrap();
        if !journaled {
            fs::remove_file(
                f.root
                    .join(".storystudio")
                    .join(format!("replacement-{B}.json")),
            )
            .unwrap();
        }
        resume(&f).unwrap();
        assert_eq!(
            fs::read(target.join("sf/000/00000000")).unwrap(),
            kept,
            "{journaled}"
        );
        assert!(read::complete(&target, 6));
        assert!(!previous.exists());
        assert!(replacement::pending(&f.root).unwrap().is_empty());
        let retained = quarantines(&f);
        assert_eq!(retained.len(), 1, "{journaled}");
        assert!(retained[0].join("li").exists() && !retained[0].join("ni").exists());
    }
}

#[test]
fn replacement_barrier_unavailable_during_resume_has_distinct_message_from_preflight() {
    use crate::support::user_message::{codes, UserMessage};
    let (f, old, _) = replacement_snapshot(false, "prepared");
    let mut volume = room();
    volume.barrier = platform::Barrier::Unavailable;
    let error = f
        .device()
        .apply_with_catalogue(Action::ResumeReplacement, &volume, Some(&Catalogue))
        .unwrap_err();
    assert_eq!(error, Error::BarrierInterrupted);
    assert_eq!(
        UserMessage::from(error).code,
        codes::STORYTELLER_BARRIER_INTERRUPTED
    );
    assert_eq!(
        UserMessage::from(Error::BarrierUnavailable).code,
        codes::STORYTELLER_BARRIER_UNAVAILABLE
    );
    assert_eq!(
        payload(&replacement::temporary(&f.root, B, "previous")),
        old
    );
    assert!(!replacement::pending(&f.root).unwrap().is_empty());
}

#[test]
fn replacement_barrier_lost_after_copy_before_journal_is_unavailable_not_interrupted() {
    struct LostAfterCopy(std::cell::Cell<bool>);
    impl Volumes for LostAfterCopy {
        fn mounted_removable(&self) -> Result<Vec<PathBuf>> {
            Ok(vec![])
        }
        fn capacity(&self, root: &Path) -> Result<(u64, u64)> {
            room().capacity(root)
        }
        fn allocation_unit(&self, root: &Path) -> Result<u64> {
            room().allocation_unit(root)
        }
        fn writable(&self, _: &Path) -> Result<bool> {
            Ok(true)
        }
        fn barrier(&self, root: &Path) -> Result<platform::Barrier> {
            // Permanent loss at the barrier immediately after staging; cleanup also sees it.
            if replacement::temporary(root, B, "install").exists() {
                self.0.set(true);
            }
            if self.0.get() {
                Ok(platform::Barrier::Unavailable)
            } else {
                Ok(platform::Barrier::Done)
            }
        }
    }
    let f = Fixture::new();
    let old = payload(&state::story_path(&f.root, B));
    let expected = version::light(&state::story_path(&f.root, B)).unwrap();
    let story = replacement_story(&f);
    let result = f.device().apply_with_catalogue(
        replacement_action(story, expected),
        &LostAfterCopy(std::cell::Cell::new(false)),
        Some(&Catalogue),
    );
    assert_eq!(result, Err(Error::BarrierUnavailable));
    assert_eq!(
        f.backups().len(),
        1,
        "copy was reached after the initial barrier"
    );
    assert_eq!(payload(&state::story_path(&f.root, B)), old);
    assert!(!replacement::temporary(&f.root, B, "install").exists());
    assert!(!replacement::temporary(&f.root, B, "previous").exists());
    assert!(replacement::pending(&f.root).unwrap().is_empty());
}

// A pending Hide finished by the finalization moved the published
// copy to masquees/ before the journal was cleared. Resume finds it there.
#[test]
fn replacement_resume_finds_published_copy_parked_by_a_pending_hide() {
    let f = Fixture::new();
    let state = state::normalized(&f.root, &[A, B]);
    let (next, _) = f
        .device()
        .transition(
            vec![A, B],
            state,
            state::Phase::Prepare(Some((B, true))),
            &read::metadata(&f.root).unwrap(),
        )
        .unwrap();
    f.list(&next); // Hide cut after .pi, before its move: B stays in .content
    let story = replacement_story(&f);
    let mut version = version::full(&story.path).unwrap();
    version.input = story.input.clone();
    let new = version.payload.clone();
    // Replacement published in .content (parked: false), then the finalization
    // finished the pending Hide and the cut came before the journal was cleared.
    fs::remove_dir_all(f.root.join(".content").join(folder(B))).unwrap();
    let parked = state::parked_path(&f.root, B);
    fs::create_dir_all(parked.parent().unwrap()).unwrap();
    fs::rename(&story.path, &parked).unwrap();
    fs::write(
        f.root.join(".storystudio").join(format!("replacement-{B}.json")),
        serde_json::to_vec(&serde_json::json!({
            "format":1, "uuid":B, "version":version, "stage":"published", "parked":false,
            "card":{"title":"New title","description":"New description","age_min":4,"age_max":8,"cover_png":null}
        }))
        .unwrap(),
    )
    .unwrap();
    assert_eq!(resume(&f), Ok(Outcome::Complete));
    assert!(replacement::pending(&f.root).unwrap().is_empty());
    assert_eq!(payload(&parked), new);
    assert_eq!(
        state::load(&f.root).versions[&B.to_string()]["payload"],
        new
    );
    assert!(quarantines(&f).is_empty());
}

// Both names survived an interrupted Hide move (FAT aliases).
// Parking renames, never unlinks, the old parked name.
#[test]
fn parking_over_surviving_parked_copy_never_deletes_the_old_name() {
    let f = Fixture::new();
    let state = state::normalized(&f.root, &[A, B]);
    let (next, _) = f
        .device()
        .transition(
            vec![A, B],
            state,
            state::Phase::Prepare(Some((B, true))),
            &read::metadata(&f.root).unwrap(),
        )
        .unwrap();
    f.list(&next);
    let content = f.root.join(".content").join(folder(B));
    let parked = state::parked_path(&f.root, B);
    fs::create_dir_all(parked.parent().unwrap()).unwrap();
    alias_tree(&content, &parked);
    f.device().rename("Reprise".into()).unwrap();
    let kept: Vec<_> = fs::read_dir(parked.parent().unwrap())
        .unwrap()
        .map(|e| e.unwrap().path())
        .filter(|p| {
            p.file_name()
                .unwrap()
                .to_string_lossy()
                .starts_with(".story-studio-install-")
        })
        .collect();
    assert_eq!(kept.len(), 1);
    assert!(read::complete(&kept[0], 6));
    assert!(read::complete(&parked, 6));
    assert!(!content.exists());
}

// A transient read error on a complete previous copy is no evidence
// of incompleteness: journal and both folders stay for a later attempt.
#[test]
fn replacement_rollback_read_error_on_complete_previous_keeps_both_copies() {
    let (f, old, _) = replacement_snapshot(false, "published");
    let target = state::story_path(&f.root, B);
    let previous = replacement::temporary(&f.root, B, "previous");
    corrupt_sound_preserving_length(&target);
    // One read error on the complete previous copy (locked file, unplug).
    read::FAIL_COMPLETE_READ.with(|p| *p.borrow_mut() = Some(previous.clone()));
    assert_eq!(resume(&f), Err(Error::Io));
    read::FAIL_COMPLETE_READ.with(|p| *p.borrow_mut() = None);
    assert!(previous.exists() && target.exists());
    assert!(read::complete(&previous, 6));
    assert!(quarantines(&f).is_empty());
    assert_eq!(replacement::pending(&f.root).unwrap(), [B].into());
    resume(&f).unwrap();
    assert_eq!(payload(&state::story_path(&f.root, B)), old);
    assert!(replacement::pending(&f.root).unwrap().is_empty());
}

// A mutation never rewrites device memory built after an IO error,
// and a card is never republished with the catalogue title instead of the
// custom name after such an error.
#[test]
fn memory_read_error_refuses_mutation_and_custom_name_fallback() {
    let f = Fixture::new();
    f.device().apply(Action::Hide(B)).unwrap();
    f.device().rename("Before".into()).unwrap();
    let memory = f.root.join(".storystudio").join("device.json");
    let before = fs::read(&memory).unwrap();
    state::FAIL_DEVICE_READS.with(|n| n.set(1));
    assert_eq!(f.device().rename("After".into()), Err(Error::Io));
    state::FAIL_DEVICE_READS.with(|n| n.set(0));
    assert_eq!(fs::read(&memory).unwrap(), before);
    assert!(state::load(&f.root)
        .hidden
        .iter()
        .any(|h| h.uuid == B.to_string()));

    let mut saved = state::load(&f.root);
    saved
        .custom_names
        .insert(B.to_string(), "My own name".into());
    state::save(&f.root, &saved).unwrap();
    let card = crate::services::storyteller_device::cards::Card {
        title: "Catalogue title".into(),
        description: "Description".into(),
        age_min: None,
        age_max: None,
        cover_png: None,
    };
    let d = f.device();
    state::FAIL_DEVICE_READS.with(|n| n.set(1));
    assert_eq!(d.replace_card_locked(B, card.clone()), Err(Error::Io));
    state::FAIL_DEVICE_READS.with(|n| n.set(0));
    assert!(d
        .repatriation_card(B)
        .is_none_or(|c| c.title != "Catalogue title"));
    d.replace_card_locked(B, card).unwrap();
    assert_eq!(d.repatriation_card(B).unwrap().title, "My own name");
}

#[test]
fn device_name_on_second_computer() {
    let f = Fixture::new();
    f.device().rename("Lunii de Armand".into()).unwrap();
    let data = f.base.join("other");
    fs::create_dir(&data).unwrap();
    let other = Device::open(&f.root, &data).unwrap();
    assert_eq!(other.name().unwrap(), "Lunii de Armand");
}

#[test]
fn story_titles_follow_the_device_between_catalogues() {
    use super::super::cards::{Card, CardCatalogue, CatalogueCard, Resolution};
    use std::cell::RefCell;
    struct Profile(&'static str, RefCell<String>);
    impl OfficialCatalogue for Profile {
        type Error = ();
        fn contains_official(&self, _: &str) -> std::result::Result<bool, ()> {
            Ok(false)
        }
    }
    impl CardCatalogue for Profile {
        fn catalogue_id(&self) -> Option<String> {
            Some(self.0.into())
        }
        fn official_title(&self, _: Uuid) -> Result<Option<String>> {
            Ok(None)
        }
        fn card(&self, _: Uuid) -> Result<Option<CatalogueCard>> {
            Ok(Some(CatalogueCard {
                card: Card {
                    title: self.1.borrow().clone(),
                    description: String::new(),
                    age_min: None,
                    age_max: None,
                    cover_png: None,
                },
                cover_pending: false,
            }))
        }
        fn save_name(&self, _: Uuid, title: &str) -> Result<()> {
            self.1.replace(title.into());
            Ok(())
        }
    }
    let f = Fixture::new();
    let a = f.device();
    let data = f.base.join("other");
    fs::create_dir(&data).unwrap();
    let b = Device::open(&f.root, &data).unwrap();
    let p = Profile("first", RefCell::new("Source".into()));
    let q = Profile("second", RefCell::new("Earlier correction".into()));
    let check = |d: &Device, profile: &Profile, expected: &str| {
        let silent = d.read_cards(&[B], profile);
        let report = d.sync_cards(&[B], profile).unwrap();
        assert!(report.failures.is_empty());
        assert_eq!(silent, report.resolutions);
        assert!(
            matches!(&silent[0], Resolution::Known(card) if card.title == expected),
            "{silent:?}"
        );
    };
    check(&a, &p, "Source");
    a.name_card(B, &p, "D".into()).unwrap();
    check(&b, &q, "D");
    b.name_card(B, &q, "E".into()).unwrap();
    check(&a, &p, "E");
    p.1.replace("Correction".into());
    check(&a, &p, "Correction");
    assert_eq!(
        state::load(&f.root).custom_names[&B.to_string()],
        "Correction"
    );
    check(&b, &q, "Correction");
    q.1.replace("T".into());
    check(&b, &q, "T");
    a.replace_card_locked(B, p.card(B).unwrap().unwrap().card)
        .unwrap();
    assert_eq!(a.repatriation_card(B).unwrap().title, "T");
    check(&a, &p, "T");
    for title in ["Source", "First", "Source", "Second", "Source"] {
        p.1.replace(title.into());
        check(&a, &p, title);
    }
    let barriers = a.volume_syncs.get();
    check(&a, &p, "Source");
    assert_eq!(a.volume_syncs.get(), barriers);

    // Beta 2 device without references, including a non-custom title.
    let path = f.root.join(".storystudio/device.json");
    fs::write(path, br#"{"version":1,"state":{}}"#).unwrap();
    check(&b, &q, "Source");
    let path = f.root.join(".md");
    let mut md = fs::read(&path).unwrap();
    md[..2].copy_from_slice(&8u16.to_le_bytes());
    fs::write(&path, &md).unwrap();
    let before = device_snapshot(&f.base);
    check(&a, &p, "Source");
    q.1.replace("Later".into());
    let report = b.sync_cards(&[B], &q).unwrap();
    assert!(report.failures.is_empty());
    assert!(matches!(&report.resolutions[0], Resolution::Known(card) if card.title == "Source"));
    assert_eq!(device_snapshot(&f.base), before);
    md[..2].copy_from_slice(&6u16.to_le_bytes());
    fs::write(path, md).unwrap();
    check(&b, &q, "Later");
}
