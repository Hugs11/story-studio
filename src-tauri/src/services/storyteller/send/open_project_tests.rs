//! « Projet ouvert » selection: delivered by the editor lease, bound to the save,
//! revalidated before any work; and the device card drawn from the project.
use super::*;
use serde_json::json;

struct Fixture {
    root: PathBuf,
    store: Store,
    path: PathBuf,
}
impl Fixture {
    fn new(raw: serde_json::Value) -> Self {
        let root = std::env::temp_dir().join(format!("send-open-project-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(root.join("projet")).unwrap();
        let path = root.join("projet/Conte.mbah");
        fs::write(&path, serde_json::to_vec(&raw).unwrap()).unwrap();
        let store = Store::open(&root.join("data"), &root.join("cache")).unwrap();
        Self { root, store, path }
    }
    fn lease(&self) -> String {
        let token = self
            .store
            .project_access("open", Some(self.path.to_string_lossy().into()), None, None)
            .unwrap()["token"]
            .as_str()
            .unwrap()
            .to_owned();
        self.store
            .project_access("saved", None, Some(token.clone()), None)
            .unwrap();
        token
    }
    fn select(&self, token: &str) -> Result<String> {
        Ok(self.store.project_access(
            "sendSelection",
            Some(self.path.to_string_lossy().into()),
            Some(token.into()),
            None,
        )?["selection"]
            .as_str()
            .unwrap()
            .to_owned())
    }
}
impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.root);
    }
}

fn project() -> serde_json::Value {
    json!({"schemaVersion":3,"authoringMode":"free","projectName":"Conte",
        "packMetadata":{"title":"Le conte","description":"Une histoire du soir","minAge":4,
            "uuid":"11111111-1111-4111-8111-111111111111"},
        "thumbnailImage":"jaquette.png"})
}

#[test]
fn selection_is_delivered_by_a_saved_lease_and_resolves_once_without_a_path() {
    let f = Fixture::new(project());
    let lease = f.lease();
    let id = f.select(&lease).unwrap();
    uuid::Uuid::parse_str(&id).expect("an opaque identifier, never a path");
    let chosen: Chosen = serde_json::from_value(json!({ "openProject": id })).unwrap();
    assert_eq!(chosen.key(), id);
    let target = resolve_chosen(&f.store, std::slice::from_ref(&chosen))
        .remove(0)
        .unwrap();
    assert_eq!(target.path, f.path);
    let observed = target.observation.as_ref().unwrap();
    assert_eq!(observed.format, "project");
    // Same analysis as a catalogue observation: identity and official checks read it.
    assert_eq!(
        observed.raw["identity"]["value"],
        "11111111-1111-4111-8111-111111111111"
    );
    target
        .require_unchanged(std::time::Duration::from_secs(5))
        .unwrap();
    // One selection serves one send.
    assert_eq!(
        resolve_chosen(&f.store, &[chosen])
            .remove(0)
            .unwrap_err()
            .code,
        codes::STORYTELLER_PROJECT_CHANGED
    );
}

#[test]
fn selection_survives_the_editor_closing() {
    let f = Fixture::new(project());
    let lease = f.lease();
    let id = f.select(&lease).unwrap();
    f.store
        .project_access("release", None, Some(lease), None)
        .unwrap();
    let target = open_project_target(&f.store, &id).unwrap();
    target
        .require_unchanged(std::time::Duration::from_secs(5))
        .unwrap();
}

#[test]
fn no_lease_or_a_modified_editor_gets_no_selection() {
    let f = Fixture::new(project());
    assert_eq!(
        f.select("unknown").unwrap_err().code,
        codes::STORYTELLER_PROJECT_SAVE_REQUIRED
    );
    let lease = f.lease();
    f.store
        .project_access("modified", None, Some(lease.clone()), None)
        .unwrap();
    assert_eq!(
        f.select(&lease).unwrap_err().code,
        codes::STORYTELLER_PROJECT_SAVE_REQUIRED
    );
}

#[test]
fn a_save_changed_after_the_click_is_refused_clearly() {
    let f = Fixture::new(project());
    let lease = f.lease();
    let id = f.select(&lease).unwrap();
    // Saved again (other content) between the queueing and the processing.
    let mut changed = project();
    changed["packMetadata"]["title"] = "Le conte, deuxième version, plus long".into();
    fs::write(&f.path, serde_json::to_vec(&changed).unwrap()).unwrap();
    let target = open_project_target(&f.store, &id).unwrap();
    let error = target
        .require_unchanged(std::time::Duration::from_secs(5))
        .unwrap_err();
    assert!(project_changed(&error.code), "{}", error.code);
    // The refusal is a refusal, never a device fault, and names no path.
    let items = run_batch_tracked(
        &[Chosen::OpenProject(OpenProject {
            open_project: id,
            replace: None,
        })],
        &AtomicBool::new(false),
        |_| {},
        |_, _, _| Err(UserMessage::new(codes::STORYTELLER_PROJECT_CHANGED)),
    );
    assert_eq!(items[0].step, "refused");
    assert!(!items[0].device_fault);
    assert_eq!(
        items[0].reason.as_ref().unwrap().code,
        codes::STORYTELLER_PROJECT_CHANGED
    );
}

#[test]
fn modified_editor_at_processing_is_refused_under_the_lease() {
    let f = Fixture::new(project());
    let lease = f.lease();
    let id = f.select(&lease).unwrap();
    let mut target = open_project_target(&f.store, &id).unwrap();
    f.store
        .project_access("modified", None, Some(lease), None)
        .unwrap();
    assert_eq!(
        project::prepare(&f.store, &mut target).unwrap_err().code,
        codes::STORYTELLER_PROJECT_SAVE_REQUIRED
    );
    let error = selected_project_error(project::prepare(&f.store, &mut target).unwrap_err(), true);
    assert_eq!(error.code, codes::STORYTELLER_PROJECT_CHANGED);
    assert!(error.params.is_empty());
}

#[test]
fn selection_refuses_the_previous_lease_after_save_as() {
    let f = Fixture::new(project());
    let lease = f.lease();
    let other = f.path.with_file_name("New.mbah");
    assert_eq!(
        f.store
            .project_access(
                "sendSelection",
                Some(other.to_string_lossy().into()),
                Some(lease),
                None
            )
            .unwrap_err()
            .code,
        codes::STORYTELLER_PROJECT_SAVE_REQUIRED
    );
}

#[test]
fn device_card_reduces_a_phone_cover_and_a_png_over_ten_mib() {
    let f = Fixture::new(project());
    let path = f.path.with_file_name("jaquette.png");
    image::RgbImage::from_pixel(4608, 3456, image::Rgb([200, 40, 40]))
        .save(&path)
        .unwrap();
    let lease = f.lease();
    for oversized_bytes in [false, true] {
        if oversized_bytes {
            // A valid uncompressed PNG, without relying on compressibility.
            let image = image::RgbImage::from_pixel(2304, 1728, image::Rgb([10, 70, 40]));
            use image::ImageEncoder;
            image::codecs::png::PngEncoder::new_with_quality(
                fs::File::create(&path).unwrap(),
                image::codecs::png::CompressionType::Uncompressed,
                image::codecs::png::FilterType::NoFilter,
            )
            .write_image(
                image.as_raw(),
                image.width(),
                image.height(),
                image::ExtendedColorType::Rgb8,
            )
            .unwrap();
            assert!(fs::metadata(&path).unwrap().len() > 10 * 1024 * 1024);
        }
        let id = f.select(&lease).unwrap();
        let card = project_card(&f.store, &open_project_target(&f.store, &id).unwrap())
            .unwrap()
            .unwrap();
        let cover = image::load_from_memory(&card.cover_png.unwrap()).unwrap();
        assert!(cover.width() <= 320 && cover.height() <= 240);
    }
}

#[test]
fn device_card_without_a_declared_cover_matches_catalogue_absence() {
    let mut raw = project();
    raw.as_object_mut().unwrap().remove("thumbnailImage");
    let f = Fixture::new(raw);
    let id = f.select(&f.lease()).unwrap();
    assert!(
        project_card(&f.store, &open_project_target(&f.store, &id).unwrap())
            .unwrap()
            .unwrap()
            .cover_png
            .is_none()
    );
}

#[test]
fn device_card_refuses_a_cover_outside_the_media_roots() {
    let f = Fixture::new(project());
    let path = f.root.join("outside.png");
    image::RgbImage::new(10, 10).save(&path).unwrap();
    let id = f.select(&f.lease()).unwrap();
    let mut target = open_project_target(&f.store, &id).unwrap();
    target.observation.as_mut().unwrap().raw["cover"] =
        json!({"path":path.to_string_lossy(),"available":true});
    assert_eq!(
        project_card(&f.store, &target).unwrap_err().code,
        codes::CATALOG_COVER_INVALID
    );
}

#[test]
fn selection_forms_are_exclusive() {
    assert!(
        serde_json::from_value::<Chosen>(json!({"exemplarId":"e","expectedRevision":1})).is_ok()
    );
    assert!(serde_json::from_value::<Chosen>(json!({"openProject":"p"})).is_ok());
    for refused in [
        json!({"openProject":"p","exemplarId":"e","expectedRevision":1}),
        json!({"openProject":"p","projectPath":"/home/alice/Conte.mbah"}),
        json!({"exemplarId":"e"}),
        json!({}),
    ] {
        assert!(
            serde_json::from_value::<Chosen>(refused.clone()).is_err(),
            "{refused}"
        );
    }
}

#[test]
fn device_card_is_drawn_from_the_project_with_its_cover() {
    let f = Fixture::new(project());
    image::RgbImage::from_pixel(640, 480, image::Rgb([200, 40, 40]))
        .save(f.path.with_file_name("jaquette.png"))
        .unwrap();
    let lease = f.lease();
    let id = f.select(&lease).unwrap();
    let target = open_project_target(&f.store, &id).unwrap();
    let card = project_card(&f.store, &target).unwrap().unwrap();
    assert_eq!(card.title, "Le conte");
    assert_eq!(card.description, "Une histoire du soir");
    assert_eq!(card.age_min, Some(4));
    assert_eq!(card.age_max, None);
    let cover = card
        .cover_png
        .expect("the cover is on the card from the send");
    let image = image::load_from_memory(&cover).unwrap();
    assert!(image.width() <= 320 && image.height() <= 240);
}

#[test]
fn device_card_with_an_unreadable_cover_is_not_written_without_it() {
    let f = Fixture::new(project());
    fs::write(f.path.with_file_name("jaquette.png"), b"not an image").unwrap();
    let lease = f.lease();
    let id = f.select(&lease).unwrap();
    let card = project_card(&f.store, &open_project_target(&f.store, &id).unwrap());
    assert_eq!(card.unwrap_err().code, codes::CATALOG_COVER_INVALID);
}
