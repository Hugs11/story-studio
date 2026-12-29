use super::super::tests::bulk_undo_token;
use super::*;
use crate::services::storyteller::Scratch;
use serde_json::json;
use std::{fs, io::Write};

const ID_A: &str = "bda17862-0d71-41f6-974a-111111111111";
const ID_B: &str = "bda17862-0d71-41f6-974a-222222222222";
const MANAGED: &str = "packs-rapatries";

struct Fixture {
    root: Scratch,
    store: Store,
}
impl Fixture {
    fn new() -> Self {
        let root = Scratch::new(&crate::support::paths::canonical_temp_dir()).unwrap();
        for name in ["work", "downloads"] {
            fs::create_dir(root.0.join(name)).unwrap();
        }
        let store = Store::open(&root.0.join("data"), &root.0.join("cache")).unwrap();
        Self { root, store }
    }
    fn work(&self) -> PathBuf {
        self.root.0.join("work")
    }
    fn download(&self, name: &str, bytes: &[u8]) -> PathBuf {
        let path = self.root.0.join("downloads").join(name);
        fs::write(&path, bytes).unwrap();
        path
    }
    fn add(&self, path: &Path) -> Result<AddedPack> {
        self.store.add_dropped_pack(
            path,
            &self.work(),
            &self.root.0.join("cache"),
            &self.root.0.join("data"),
        )
    }
    fn managed(&self) -> Vec<String> {
        let Ok(entries) = fs::read_dir(self.work().join(MANAGED)) else {
            return Vec::new();
        };
        let mut names: Vec<_> = entries
            .map(|e| e.unwrap().file_name().into_string().unwrap())
            .collect();
        names.sort();
        names
    }
    fn cards(&self) -> Vec<String> {
        self.store
            .list_entries(100, None)
            .unwrap()
            .items
            .iter()
            .map(|card| card["id"].as_str().unwrap().to_owned())
            .collect()
    }
    fn refused(&self, path: &Path) {
        let error = self.add(path).unwrap_err();
        assert_eq!(error.code, codes::CATALOG_PACK_READ_FAILED);
        let name = path.file_name().unwrap().to_str().unwrap();
        assert!(serde_json::to_string(&error).unwrap().contains(name));
    }
}
fn zip(entries: &[(&str, &[u8])]) -> Vec<u8> {
    let mut writer = zip::ZipWriter::new(std::io::Cursor::new(Vec::new()));
    // Date fixe : par défaut, l'heure courante, et deux archives « identiques » pourraient différer.
    let options =
        zip::write::SimpleFileOptions::default().last_modified_time(zip::DateTime::default());
    for (name, bytes) in entries {
        writer.start_file(*name, options).unwrap();
        writer.write_all(bytes).unwrap();
    }
    writer.finish().unwrap().into_inner()
}
fn story(id: &str, version: u32) -> Vec<u8> {
    json!({"title":"Contes du soir","version":version,"stageNodes":[{"uuid":id,"squareOne":true}],"actionNodes":[]})
        .to_string()
        .into_bytes()
}
fn pack(id: &str, version: u32) -> Vec<u8> {
    zip(&[("story.json", &story(id, version))])
}

#[test]
fn dropped_pack_is_copied_published_and_left_untouched() {
    let f = Fixture::new();
    let bytes = pack(ID_A, 1);
    let dropped = f.download("Contes du soir.ZIP", &bytes);
    let added = f.add(&dropped).unwrap();
    assert!(!added.already_present);
    assert_eq!(added.fiche_ids, f.cards());
    assert_eq!(added.fiche_ids.len(), 1);
    assert_eq!(f.managed(), ["Contes du soir.zip"]);
    assert_eq!(
        fs::read(f.work().join(MANAGED).join("Contes du soir.zip")).unwrap(),
        bytes
    );
    assert_eq!(fs::read(&dropped).unwrap(), bytes);
    let sources = f.store.list_sources().unwrap();
    assert_eq!(sources.items.len(), 1);
    assert_eq!(sources.items[0].origin, "repatriated");
    assert_eq!(sources.catalogue_revision, added.catalogue_revision);
    let token = bulk_undo_token(&f.store, &added.fiche_ids[0]);
    let folder = f.root.0.join("downloads");
    let stale = f
        .store
        .add_source(&folder, sources.sources_revision - 1)
        .err()
        .unwrap();
    assert_eq!(stale.code, codes::CATALOG_REVISION_CONFLICT);
    assert_eq!(f.store.last_undo().unwrap()["undoToken"], token);
    f.store
        .add_source(&folder, sources.sources_revision)
        .unwrap();
    assert!(f.store.last_undo().unwrap()["undoToken"].is_null());
}

#[test]
fn read_only_download_is_accepted_and_its_copy_stays_removable() {
    let f = Fixture::new();
    let dropped = f.download("Pack.zip", &pack(ID_A, 1));
    let writable = fs::metadata(&dropped).unwrap().permissions();
    let mut locked = writable.clone();
    locked.set_readonly(true);
    fs::set_permissions(&dropped, locked).unwrap();
    let added = f.add(&dropped);
    let still_locked = fs::metadata(&dropped).unwrap().permissions().readonly();
    fs::set_permissions(&dropped, writable).unwrap();
    added.unwrap();
    assert!(still_locked);
    assert!(!fs::metadata(f.work().join(MANAGED).join("Pack.zip"))
        .unwrap()
        .permissions()
        .readonly());
}

#[test]
fn same_content_is_not_copied_twice_even_under_another_name() {
    let f = Fixture::new();
    let first = f.add(&f.download("Contes.zip", &pack(ID_A, 1))).unwrap();
    let again = f.add(&f.download("Autre nom.zip", &pack(ID_A, 1))).unwrap();
    assert!(again.already_present);
    assert_eq!(again.fiche_ids, first.fiche_ids);
    assert_eq!(again.catalogue_revision, first.catalogue_revision);
    assert_eq!(f.managed(), ["Contes.zip"]);
}

#[test]
fn another_version_joins_the_same_card_beside_a_taken_name() {
    let f = Fixture::new();
    let first = f.add(&f.download("Contes.zip", &pack(ID_A, 1))).unwrap();
    let second = f.add(&f.download("Contes.zip", &pack(ID_A, 12))).unwrap();
    assert!(!second.already_present);
    assert_eq!(second.fiche_ids, first.fiche_ids);
    assert_eq!(f.managed(), ["Contes (2).zip", "Contes.zip"]);
    assert_eq!(f.store.list_sources().unwrap().exemplar_count, 2);
    let other = f.add(&f.download("Contes.zip", &pack(ID_B, 1))).unwrap();
    assert_ne!(other.fiche_ids, first.fiche_ids);
    assert_eq!(f.cards().len(), 2);
}

#[test]
fn file_of_a_followed_folder_is_indexed_in_place() {
    let f = Fixture::new();
    f.store.add_source(&f.root.0.join("downloads"), 0).unwrap();
    let dropped = f.download("Contes.zip", &pack(ID_A, 1));
    let added = f.add(&dropped).unwrap();
    assert!(!added.already_present, "not indexed yet");
    assert_eq!(added.fiche_ids, f.cards());
    let token = bulk_undo_token(&f.store, &added.fiche_ids[0]);
    let again = f.add(&dropped).unwrap();
    assert_eq!(f.store.last_undo().unwrap()["undoToken"], token);
    assert!(again.already_present);
    assert_eq!(again.fiche_ids, added.fiche_ids);
    f.refused(&f.download("cassé.zip", b"not an archive"));
    assert_eq!(f.store.last_undo().unwrap()["undoToken"], token);
    f.add(&f.download("Autre.zip", &pack(ID_B, 1))).unwrap();
    assert!(f.store.last_undo().unwrap()["undoToken"].is_null());
    assert!(!f.work().join(MANAGED).exists());
    assert_eq!(f.store.all_sources().unwrap().items.len(), 1);
}

#[test]
fn excluded_place_of_a_followed_folder_is_copied() {
    let f = Fixture::new();
    f.store.add_source(&f.work(), 0).unwrap();
    let hidden = f.work().join(".story-studio-backups");
    fs::create_dir(&hidden).unwrap();
    let dropped = hidden.join("Contes.zip");
    fs::write(&dropped, pack(ID_A, 1)).unwrap();
    assert!(!f.add(&dropped).unwrap().already_present);
    assert_eq!(f.managed(), ["Contes.zip"]);
}

#[test]
fn unreadable_files_and_plain_archives_leave_no_trace() {
    let f = Fixture::new();
    f.refused(&f.download("cassé.zip", b"not an archive"));
    f.refused(&f.download("cassé.7z", b"not an archive"));
    f.refused(&f.download("photos.zip", &zip(&[("photo.jpg", b"jpeg")])));
    f.refused(&f.download("projet.mbah", b"{}"));
    f.refused(&f.root.0.join("downloads/absent.zip"));
    fs::create_dir(f.root.0.join("downloads/dossier.zip")).unwrap();
    f.refused(&f.root.0.join("downloads/dossier.zip"));
    assert!(!f.work().join(MANAGED).exists());
    assert!(f.store.all_sources().unwrap().items.is_empty());
    assert!(f.cards().is_empty());
    // The other files of the same drop still go through.
    assert!(f.add(&f.download("Bon.zip", &pack(ID_A, 1))).is_ok());
}

#[test]
fn missing_space_or_workspace_is_refused_before_the_copy() {
    let f = Fixture::new();
    let dropped = f.download("Contes.zip", &pack(ID_A, 1));
    let available = &super::super::files::publish::AVAILABLE_BYTES;
    available.with(|v| v.set(Some(1)));
    let refused = f.add(&dropped);
    available.with(|v| v.set(None));
    assert_eq!(refused.unwrap_err().code, codes::CATALOG_FILE_NO_SPACE);
    assert!(!f.work().join(MANAGED).exists());
    let error = f
        .store
        .add_dropped_pack(&dropped, Path::new(""), &f.root.0, &f.root.0)
        .unwrap_err();
    assert_eq!(error.code, codes::STORYTELLER_WORKSPACE_UNAVAILABLE);
    assert!(f.store.all_sources().unwrap().items.is_empty());
}

#[test]
fn multipack_gives_every_readable_story() {
    let f = Fixture::new();
    let bytes = zip(&[
        ("Un/story.json", &story(ID_A, 1)),
        ("Deux/story.json", &story(ID_B, 1)),
        ("Trois/story.json", b"broken"),
    ]);
    let added = f.add(&f.download("Lot.zip", &bytes)).unwrap();
    let mut found = added.fiche_ids.clone();
    found.sort();
    assert_eq!(found.len(), 2);
    assert_eq!(found, f.cards());
}

#[test]
fn seven_zip_keeps_its_format() {
    let f = Fixture::new();
    let payload = f.root.0.join("payload");
    fs::create_dir(&payload).unwrap();
    fs::write(payload.join("story.json"), story(ID_A, 1)).unwrap();
    let dropped = f.root.0.join("downloads/Contes.7z");
    let tool = crate::support::imported_pack::resolve_7z_path().expect("7z for the fixtures");
    assert!(std::process::Command::new(tool)
        .args(["a", "-t7z"])
        .arg(&dropped)
        .arg("story.json")
        .current_dir(&payload)
        .output()
        .unwrap()
        .status
        .success());
    let added = f.add(&dropped).unwrap();
    assert_eq!(added.fiche_ids, f.cards());
    assert_eq!(f.managed(), ["Contes.7z"]);
}

#[test]
fn forgotten_card_comes_back_with_its_pack() {
    let f = Fixture::new();
    let other = f.add(&f.download("Autre.zip", &pack(ID_B, 1))).unwrap();
    let added = f.add(&f.download("Contes.zip", &pack(ID_A, 1))).unwrap();
    f.store
        .write(|tx| {
            tx.execute(
                "INSERT INTO fiche_forgotten VALUES (?1)",
                [&added.fiche_ids[0]],
            )
            .map_err(super::super::store::error)?;
            Ok(())
        })
        .unwrap();
    bulk_undo_token(&f.store, &other.fiche_ids[0]);
    let before = f.store.list_sources().unwrap().catalogue_revision;
    assert_eq!(before, added.catalogue_revision + 1);
    let back = f.add(&f.download("Contes.zip", &pack(ID_A, 1))).unwrap();
    assert!(f.store.last_undo().unwrap()["undoToken"].is_null());
    assert_eq!(back.fiche_ids, added.fiche_ids);
    assert_eq!(back.catalogue_revision, before + 1);
    assert_eq!(
        f.store.list_sources().unwrap().catalogue_revision,
        back.catalogue_revision
    );
}

#[test]
fn dropped_pack_and_repatriated_story_share_one_source() {
    let f = Fixture::new();
    let added = f.add(&f.download("Contes.zip", &pack(ID_A, 1))).unwrap();
    bulk_undo_token(&f.store, &added.fiche_ids[0]);
    let before = f.store.list_sources().unwrap();
    let id = uuid::Uuid::parse_str(ID_B).unwrap();
    f.store
        .publish_repatriated_story(
            &f.download("lunii.zip", &pack(ID_B, 1)),
            id,
            &f.work(),
            "Contes",
        )
        .unwrap();
    assert!(f.store.last_undo().unwrap()["undoToken"].is_null());
    let after = f.store.list_sources().unwrap();
    assert_eq!(after.items.len(), 1);
    assert_eq!(after.items[0].id, before.items[0].id);
    assert_eq!(after.sources_revision, before.sources_revision);
    assert_eq!(f.managed(), ["Contes (2).zip", "Contes.zip"]);
}
