//! Production input identity. Only this Rust function hashes project inputs;
//! callers share `prepare_input` with generation, including effective audio options.
use super::*;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    io::Read,
    sync::{Mutex, OnceLock},
    time::SystemTime,
};

/// Bump when production rules change device output (not on each app release).
const PRODUCTION_RULES: u32 = 1;

struct CachedMedia {
    size: u64,
    modified: SystemTime,
    digest: String,
}
// Process-local, bounded, one entry per source, like the source stamps of the
// media caches. Paths/stamps accelerate reads; only bytes enter the identity.
static MEDIA: OnceLock<Mutex<HashMap<PathBuf, CachedMedia>>> = OnceLock::new();

fn media(path: &Path, roots: &materialize::MediaRoots) -> Result<Value> {
    let admitted = roots
        .admit(path)
        .ok_or_else(|| failure("media confinement"))?;
    let path = admitted.as_path();
    let metadata = match fs::metadata(path) {
        Ok(metadata) => metadata,
        // An inactive saved field can name a removed medium. Generation owns
        // its ordinary missing-media refusal; fingerprinting must not mask it.
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return Ok(json!({"missing":true}))
        }
        Err(error) => return Err(failure(error)),
    };
    let modified = metadata.modified().map_err(failure)?;
    let cache = MEDIA.get_or_init(Default::default);
    let mut entries = cache.lock().map_err(failure)?;
    let digest = if let Some(hit) = entries
        .get(path)
        .filter(|v| v.size == metadata.len() && v.modified == modified)
    {
        hit.digest.clone()
    } else {
        let mut file = fs::File::open(path).map_err(failure)?;
        let mut hash = Sha256::new();
        let mut buffer = [0; 128 * 1024];
        loop {
            let n = file.read(&mut buffer).map_err(failure)?;
            if n == 0 {
                break;
            }
            hash.update(&buffer[..n]);
        }
        let digest = format!("{:x}", hash.finalize());
        if entries.len() >= 4096 {
            entries.clear();
        }
        entries.insert(
            path.to_owned(),
            CachedMedia {
                size: metadata.len(),
                modified,
                digest: digest.clone(),
            },
        );
        digest
    };
    Ok(
        json!({"sha256":digest,"extension":path.extension().and_then(|v| v.to_str()).unwrap_or("").to_ascii_lowercase()}),
    )
}

fn normalize(value: &mut Value, hash_media: bool, roots: &materialize::MediaRoots) -> Result<()> {
    match value {
        Value::Object(map) => {
            // Presentation only; document positions are deliberately excluded.
            for key in [
                "position",
                "editorPositions",
                "editor_positions",
                "nodeColors",
                "node_colors",
                "treeColor",
                "positionExportDecisions",
                "position_export_decisions",
            ] {
                map.remove(key);
            }
            for (key, value) in map.iter_mut() {
                if [
                    "valueProvenance",
                    "value_provenance",
                    "opaqueMembers",
                    "opaque_members",
                    "diagnostics",
                    "exportQualifications",
                    "export_qualifications",
                ]
                .contains(&key.as_str())
                {
                    if let Some(entries) = value.as_array_mut() {
                        // A real position gesture also updates provenance and
                        // invalidates layout decisions. None changes device audio/navigation.
                        entries.retain(|entry| {
                            entry["scope"] != "position"
                                && !entry["path"]
                                    .as_str()
                                    .is_some_and(|p| p.split('/').any(|part| part == "position"))
                        });
                    }
                }
                if hash_media
                    && [
                        "audio",
                        "image",
                        "rootImage",
                        "rootAudio",
                        "thumbnailImage",
                        "zipPath",
                        "nightModeAudio",
                        "itemAudio",
                        "itemImage",
                        "afterPlaybackPromptAudio",
                        "root_audio",
                        "root_image",
                        "thumbnail_image",
                        "night_mode_audio",
                        "item_audio",
                        "item_image",
                        "zip_path",
                        "after_playback_prompt_audio",
                    ]
                    .contains(&key.as_str())
                {
                    if let Some(path) = value.as_str().filter(|s| !s.is_empty()) {
                        *value = media(Path::new(path), roots)?;
                        continue;
                    }
                }
                normalize(value, hash_media, roots)?;
            }
            let mut sorted: Vec<_> = std::mem::take(map).into_iter().collect();
            sorted.sort_by(|a, b| a.0.cmp(&b.0));
            map.extend(sorted);
        }
        Value::Array(values) => {
            for value in values {
                normalize(value, hash_media, roots)?;
            }
        }
        _ => {}
    }
    Ok(())
}

pub(super) fn input(
    raw: &Value,
    audio: &crate::native_pack::advanced_export::AdvancedAudioOptions,
    path: &Path,
    store: &Store,
) -> Result<String> {
    let roots = &materialize::MediaRoots::for_project(path, &store.workspace_roots()?, raw);
    let edges = if audio.silence_mode == crate::domain::project::SilenceMode::Off {
        Value::Null
    } else {
        json!({"leading":audio.leading_silence_sec,"trailing":audio.trailing_silence_sec})
    };
    let mut engine = if raw["authoringMode"] == "advanced" {
        let payload = raw
            .pointer("/authoring/payload")
            .and_then(Value::as_str)
            .ok_or_else(|| failure("payload"))?;
        let decoded =
            crate::native_pack::persistence::decode_authoring_payload(payload).map_err(failure)?;
        let refs = crate::native_pack::persistence::referenced_asset_refs(&decoded.document);
        let mut bindings: Vec<Value> = raw["authoring"]["mediaBindings"]
            .as_array()
            .cloned()
            .unwrap_or_default()
            .into_iter()
            .filter(|v| {
                v["assetRef"]
                    .as_str()
                    .is_some_and(|r| refs.iter().any(|a| a == r))
            })
            .collect();
        for binding in &mut bindings {
            if let Some(path) = binding["path"].as_str().filter(|s| !s.is_empty()) {
                binding["path"] = media(Path::new(path), roots)?;
            }
        }
        bindings.sort_by(|a, b| a["assetRef"].as_str().cmp(&b["assetRef"].as_str()));
        json!({"document":decoded.document,"context":decoded.context,"mediaBindings":bindings,
            "audio":{"silenceMode":audio.silence_mode,"harmonizeLoudness":audio.harmonize_loudness,
                "edges":edges}})
    } else {
        let project =
            crate::commands::generation::parse_project_json(&raw.to_string()).map_err(failure)?;
        let canonical = crate::native_pack::canonicalize_project(&project);
        json!({"project":canonical,"uuid":project.pack_uuid,
            "edges":edges})
    };
    normalize(&mut engine, raw["authoringMode"] != "advanced", roots)?;
    let bytes =
        serde_json::to_vec(&json!({"rules":PRODUCTION_RULES,"engine":engine})).map_err(failure)?;
    Ok(format!("{:x}", Sha256::digest(bytes)))
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ProjectAccess {
    pub token: String,
    pub editor_path: String,
}

/// Read only: the path comes from a live lease, never from a send selection.
/// JSON/token under the project mutex, media outside it, then revalidate.
pub(crate) fn project_input(
    store: &Store,
    access: &ProjectAccess,
    defaults: AudioEdgeSilenceDefaults,
) -> Result<(uuid::Uuid, String)> {
    project_input_with(store, access, defaults, input)
}

fn project_input_with(
    store: &Store,
    access: &ProjectAccess,
    defaults: AudioEdgeSilenceDefaults,
    hash: impl FnOnce(
        &Value,
        &crate::native_pack::advanced_export::AdvancedAudioOptions,
        &Path,
        &Store,
    ) -> Result<String>,
) -> Result<(uuid::Uuid, String)> {
    let (path, token, raw) =
        store.with_editor_project(&access.token, &access.editor_path, |path| {
            let token =
                catalogue::open::target::current_token(path, std::time::Duration::from_secs(5))
                    .ok_or_else(|| failure("project"))?;
            let raw = catalogue::analyze::project(path).map_err(failure)?.raw;
            Ok((path.to_owned(), token, raw))
        })?;
    let (raw, audio) = prepare_input(raw, &path, store, defaults)?;
    let id = if raw["authoringMode"] == "advanced" {
        let payload = raw["authoring"]["payload"]
            .as_str()
            .ok_or_else(|| failure("payload"))?;
        output_identity::authorize_storyteller(payload, Some(store))?.uuid()
    } else {
        uuid::Uuid::parse_str(project::saved_uuid(&raw).unwrap_or_default()).map_err(failure)?
    };
    let fingerprint = hash(&raw, &audio, &path, store)?;
    store.with_editor_project(&access.token, &access.editor_path, |current| {
        if catalogue::open::target::current_token(current, std::time::Duration::from_secs(5))
            .as_ref()
            != Some(&token)
        {
            return Err(UserMessage::new(codes::STORYTELLER_PROJECT_CHANGED));
        }
        Ok(())
    })?;
    Ok((id, fingerprint))
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Fixture(PathBuf, Store);
    impl Fixture {
        fn lease(&self, path: &Path) -> ProjectAccess {
            let access = self
                .1
                .project_access("open", Some(path.to_string_lossy().into()), None, None)
                .unwrap();
            let token = access["token"].as_str().unwrap().to_owned();
            self.1
                .project_access("saved", None, Some(token.clone()), None)
                .unwrap();
            ProjectAccess {
                token,
                editor_path: path.to_string_lossy().into(),
            }
        }
        fn new() -> Self {
            let root = std::env::current_dir()
                .unwrap()
                .join("target")
                .join(format!("input-{}", uuid::Uuid::new_v4()));
            fs::create_dir_all(&root).unwrap();
            let store = Store::open(&root.join("data"), &root.join("cache")).unwrap();
            Self(root, store)
        }
        fn raw(&self, copy: &str, advanced: bool) -> (PathBuf, Value) {
            let dir = self.0.join(copy);
            fs::create_dir_all(&dir).unwrap();
            let sound = dir.join("sound.wav");
            let image = dir.join("image.png");
            fs::write(&sound, b"sound bytes").unwrap();
            fs::write(&image, b"image bytes").unwrap();
            let raw = if advanced {
                super::super::trust_fixtures::graph_project(&sound, &image)
            } else {
                super::super::trust_fixtures::menus_project("pack", &sound, &[&sound], &image)
            };
            (dir.join("saved.mbah"), raw)
        }
        fn hash(&self, path: &Path, raw: Value, defaults: AudioEdgeSilenceDefaults) -> String {
            let (raw, options) = prepare_input(raw, path, &self.1, defaults).unwrap();
            input(&raw, &options, path, &self.1).unwrap()
        }
    }
    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }
    #[test]
    fn mirror_requires_live_saved_lease_and_matching_editor_path() {
        let f = Fixture::new();
        let (path, raw) = f.raw("lease", false);
        fs::write(&path, serde_json::to_vec(&raw).unwrap()).unwrap();
        let mut access = f.lease(&path);
        let defaults = AudioEdgeSilenceDefaults::default();
        let selection =
            f.1.project_access(
                "sendSelection",
                Some(access.editor_path.clone()),
                Some(access.token.clone()),
                None,
            )
            .unwrap();
        assert!(project_input(&f.1, &access, defaults).is_ok());
        assert!(f
            .1
            .take_send_selection(selection["selection"].as_str().unwrap())
            .unwrap()
            .is_some());
        access.editor_path.push_str(".other");
        assert!(project_input(&f.1, &access, defaults).is_err());
        access.editor_path = path.to_string_lossy().into();
        f.1.project_access("modified", None, Some(access.token.clone()), None)
            .unwrap();
        assert!(project_input(&f.1, &access, defaults).is_err());
        f.1.project_access("release", None, Some(access.token.clone()), None)
            .unwrap();
        assert!(project_input(&f.1, &access, defaults).is_err());
    }

    #[test]
    fn save_is_not_blocked_by_hashing_and_changed_save_cannot_be_current() {
        let f = Fixture::new();
        let (path, mut raw) = f.raw("concurrent", false);
        fs::write(&path, serde_json::to_vec(&raw).unwrap()).unwrap();
        let access = f.lease(&path);
        let (entered, waiting) = std::sync::mpsc::channel();
        let (resume, continue_hash) = std::sync::mpsc::channel();
        std::thread::scope(|scope| {
            let store = &f.1;
            let designation = &access;
            let worker = scope.spawn(move || {
                project_input_with(
                    store,
                    designation,
                    AudioEdgeSilenceDefaults::default(),
                    |_, _, _, _| {
                        entered.send(()).unwrap();
                        continue_hash
                            .recv_timeout(crate::test_support::timeout())
                            .unwrap();
                        Ok("hash".into())
                    },
                )
            });
            waiting
                .recv_timeout(crate::test_support::timeout())
                .unwrap();
            // Same access mutex as a real save, while the hash is suspended.
            let save =
                f.1.project_access("save", Some(access.editor_path.clone()), None, None)
                    .unwrap();
            raw["projectName"] = "saved again".into();
            fs::write(&path, serde_json::to_vec(&raw).unwrap()).unwrap();
            f.1.project_access(
                "release",
                None,
                Some(save["token"].as_str().unwrap().into()),
                None,
            )
            .unwrap();
            resume.send(()).unwrap();
            assert_eq!(
                worker.join().unwrap().unwrap_err().code,
                codes::STORYTELLER_PROJECT_CHANGED
            );
        });
    }

    #[test]
    fn confinement_rejects_media_before_cache_or_content_read() {
        let f = Fixture::new();
        let (path, raw) = f.raw("confined", false);
        let outside = f.0.join("foreign.wav");
        fs::write(&outside, b"must not be hashed").unwrap();
        let roots = materialize::MediaRoots::for_project(&path, &[], &raw);
        assert!(roots.admit(&outside).is_none());
        assert!(media(&outside, &roots).is_err());
        assert!(!MEDIA
            .get_or_init(Default::default)
            .lock()
            .unwrap()
            .contains_key(&outside));
        assert!(media(Path::new("foreign.wav"), &roots).is_err());
    }

    #[test]
    fn input_is_portable_and_covers_same_size_media_edits_and_audio_options() {
        for advanced in [false, true] {
            let f = Fixture::new();
            let (path, mut raw) = f.raw("one", advanced);
            let (clone_path, clone_raw) = f.raw("two", advanced);
            let defaults = AudioEdgeSilenceDefaults::default();
            let hash = f.hash(&path, raw.clone(), defaults);
            assert_eq!(f.hash(&path, raw.clone(), defaults), hash);
            assert_eq!(f.hash(&clone_path, clone_raw, defaults), hash);
            if !advanced {
                // Off means the preference is inactive in production.
                assert_eq!(
                    f.hash(
                        &path,
                        raw.clone(),
                        AudioEdgeSilenceDefaults {
                            leading: 0.9,
                            trailing: 0.7
                        }
                    ),
                    hash
                );
            }
            raw["globalOptions"]["silenceMode"] = "normalize".into();
            let normalized = f.hash(&path, raw.clone(), defaults);
            assert_ne!(
                f.hash(
                    &path,
                    raw.clone(),
                    AudioEdgeSilenceDefaults {
                        leading: 0.9,
                        trailing: 0.7
                    }
                ),
                normalized
            );
            raw["globalOptions"]["harmonizeLoudness"] =
                (!raw["globalOptions"]["harmonizeLoudness"].as_bool().unwrap()).into();
            assert_ne!(f.hash(&path, raw.clone(), defaults), normalized);
            let before = f.hash(&path, raw.clone(), defaults);
            let sound = path.parent().unwrap().join("sound.wav");
            let size = fs::metadata(&sound).unwrap().len();
            fs::write(&sound, b"other bytes").unwrap();
            fs::File::options()
                .write(true)
                .open(&sound)
                .unwrap()
                .set_modified(SystemTime::now() + std::time::Duration::from_secs(2))
                .unwrap();
            assert_eq!(fs::metadata(&sound).unwrap().len(), size);
            assert_ne!(f.hash(&path, raw, defaults), before);
        }
    }
    #[test]
    fn graph_positions_interface_state_and_json_order_are_ignored() {
        let f = Fixture::new();
        let (path, mut raw) = f.raw("graph", true);
        let defaults = AudioEdgeSilenceDefaults::default();
        let hash = f.hash(&path, raw.clone(), defaults);
        raw["selectedNodeId"] = "anything".into();
        raw["viewport"] = json!({"x":100,"zoom":2});
        let mut payload: Value =
            serde_json::from_str(raw["authoring"]["payload"].as_str().unwrap()).unwrap();
        payload["document"]["stageNodes"][0]["position"] = json!({"x":22,"y":44});
        // Whitespace and key ordering of this embedded JSON must not matter.
        raw["authoring"]["payload"] = serde_json::to_string_pretty(&payload).unwrap().into();
        assert_eq!(f.hash(&path, raw.clone(), defaults), hash);
        use crate::native_pack::{
            editing::positions::{self, NodeKind, NodeRef, PositionInput, PositionReport},
            persistence::{decode_authoring_payload, encode_authoring_payload},
        };
        let mut decoded =
            decode_authoring_payload(raw["authoring"]["payload"].as_str().unwrap()).unwrap();
        let node = NodeRef {
            kind: NodeKind::Stage,
            id: decoded.document.stage_nodes[0].uuid.clone(),
        };
        let position: PositionInput = serde_json::from_value(json!({"x":55,"y":66})).unwrap();
        positions::set_position(
            &mut decoded,
            &node,
            &position,
            &mut PositionReport::default(),
        )
        .unwrap();
        raw["authoring"]["payload"] = encode_authoring_payload(&decoded).unwrap().into();
        assert_eq!(f.hash(&path, raw, defaults), hash);
    }
    #[test]
    fn project_mirror_reads_the_saved_file_without_assigning_an_identity() {
        let f = Fixture::new();
        let (path, raw) = f.raw("saved", false);
        fs::write(&path, serde_json::to_vec(&raw).unwrap()).unwrap();
        let before = fs::read(&path).unwrap();
        let access =
            f.1.project_access("open", Some(path.to_string_lossy().into()), None, None)
                .unwrap();
        let token = access["token"].as_str().unwrap().to_owned();
        f.1.project_access("saved", None, Some(token.clone()), None)
            .unwrap();
        let access = ProjectAccess {
            token,
            editor_path: path.to_string_lossy().into(),
        };
        let (id, hash) = project_input(&f.1, &access, AudioEdgeSilenceDefaults::default()).unwrap();
        assert_eq!(id.to_string(), super::super::trust_fixtures::PACK_UUID);
        assert_eq!(
            hash,
            f.hash(&path, raw, AudioEdgeSilenceDefaults::default())
        );
        assert_eq!(fs::read(&path).unwrap(), before);
    }
}
