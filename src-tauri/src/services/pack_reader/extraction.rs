use crate::support::user_message;
use crate::support::user_message::codes;
use std::collections::{BTreeSet, HashMap, HashSet};
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};

use serde::Serialize;
use unicode_normalization::UnicodeNormalization;

use super::after_playback::is_named_night_bridge_stage;
use super::projection::{walk_story_doc_to_entries, walk_story_doc_to_entries_named};
use super::stage::{is_stage_autoplay, stage_action_options, stage_control_bool, stage_uuid};
use super::validation::*;
use crate::domain::project::{GlobalOptions, Project, ProjectEntry};
use crate::domain::validation::validate_project_structure_for_generation;
use crate::native_pack::fidelity_judge::{canonical_roundtrip_is_faithful, FidelityReport};
use crate::native_pack::persistence::{
    initialize_advanced_document, media_bindings_for_document, system_pack_identity,
    AdvancedAcquisition, AssetLocation, PackIdentitySource,
};
use crate::native_pack::{
    canonicalize_project, decode_story_document, graph_integrity_import_diagnostics,
    pack_identity_from_story, DecodedStoryDocument, ImportDiagnostic, StoryDecodeError,
};
use crate::support::imported_pack::{ensure_studio_pack_zip, ImportedStudioPack};
use crate::support::paths::path_for_frontend;

const PACK_EDITABILITY_STACK_BYTES: usize = 32 * 1024 * 1024;

/// Lit le `story.json` d'un pack importé et le décode **avec** le contexte de sa
/// conversion.
///
/// La provenance d'une projection FS n'est pas dans les octets relus : sans ce
/// raccord, tout pack converti repartirait en `imported-studio`, sans quadrillage
/// d'éditeur, sans provenance native et sans qualification d'export. Le cache de
/// conversion la restitue à l'identique, y compris sur une relecture qui ne
/// reconvertit rien.
fn decode_imported_pack(
    imported: &ImportedStudioPack,
    story_json: &str,
) -> Result<DecodedStoryDocument, StoryDecodeError> {
    let decoded = decode_story_document(story_json)?;
    let context = imported.conversion_context(&decoded.document);
    let mut decoded = decoded.with_conversion_context(context);
    decoded.context.official_provenance = crate::domain::official_provenance::imported_provenance(
        decoded
            .context
            .pack_identity
            .value
            .as_deref()
            .unwrap_or_default(),
        None,
    )
    .expect("no catalogue lookup");
    decoded.context.official_origin_uuid = (decoded.context.official_provenance
        == crate::domain::official_provenance::OfficialProvenance::Official)
        .then(|| decoded.context.pack_identity.value.clone())
        .flatten();
    Ok(decoded)
}

/// Acquisition d'un projet avancé depuis un pack importé.
///
/// Elle passe par la frontière de conversion réelle, jamais par une relecture
/// nue de la copie JSON : sans `decode_imported_pack`, un pack FS repartirait en
/// `imported-studio` et perdrait sa provenance native, son quadrillage
/// d'éditeur séparé et la qualification `UNTESTED` de sa `version`.
///
/// Le payload rendu est la **chaîne** du codec : aucun code JavaScript ne lit
/// à l'intérieur, et aucun arbre hiérarchique n'est projeté ici. Les assets du
/// pack sont déposés dans `assets_dir`, et l'acquisition rend en même temps les
/// liaisons qui les rattachent aux références du document : sans elles, le
/// projet acquis désignerait des médias que personne ne saurait retrouver.
pub(crate) fn import_pack_as_advanced_document_with_catalogue(
    pack_path: &str,
    assets_dir: &str,
    catalogue: Option<&crate::services::catalogue::CatalogueState>,
) -> Result<AdvancedAcquisition, String> {
    let imported = ensure_studio_pack_zip(pack_path)?;
    advanced_document_from_imported_pack_with_catalogue(
        &imported,
        Path::new(assets_dir),
        &mut system_pack_identity,
        catalogue,
    )
}

/// Le corps de l'acquisition, séparé pour que la source d'identité et le cache
/// de conversion restent injectables : une preuve d'unicité de génération ne
/// peut pas dépendre du CSPRNG du système.
///
/// Les liaisons sont produites **avant** l'encodage, depuis le document qui va
/// être persisté — c'est ce qui garantit qu'aucune référence ne manque et
/// qu'aucune n'est inventée. Deux Stages qui partagent une image n'ont qu'une
/// liaison ; deux fichiers homonymes venus de dossiers distincts en ont deux.
#[cfg(test)]
pub(crate) fn advanced_document_from_imported_pack(
    imported: &ImportedStudioPack,
    assets_dir: &Path,
    identities: PackIdentitySource<'_>,
) -> Result<AdvancedAcquisition, String> {
    advanced_document_from_imported_pack_with_catalogue(imported, assets_dir, identities, None)
}

pub(crate) fn advanced_document_from_imported_pack_with_catalogue(
    imported: &ImportedStudioPack,
    assets_dir: &Path,
    identities: PackIdentitySource<'_>,
    catalogue: Option<&crate::services::catalogue::CatalogueState>,
) -> Result<AdvancedAcquisition, String> {
    let story_json = read_story_json_from_zip(&imported.zip_path)?;
    let mut decoded = decode_imported_pack(imported, &story_json).map_err(|error| {
        let _msg_error = user_message::UserMessage::from(error).into_transport();
        user_message::UserMessage::new(codes::IMPORT_INVALID_STORY_JSON)
            .param("error", user_message::transport_param(_msg_error.clone()))
            .with_detail(format!(
                "story.json invalide : {_msg_error}",
                _msg_error = user_message::transport_detail(&_msg_error)
            ))
            .into_transport()
    })?;
    decoded.context.official_provenance = crate::domain::official_provenance::imported_provenance(
        decoded
            .context
            .pack_identity
            .value
            .as_deref()
            .unwrap_or_default(),
        catalogue,
    )
    .map_err(user_message::UserMessage::into_transport)?;
    decoded.context.official_origin_uuid = (decoded.context.official_provenance
        == crate::domain::official_provenance::OfficialProvenance::Official)
        .then(|| decoded.context.pack_identity.value.clone())
        .flatten();
    decoded.context.log_warnings();
    fs::create_dir_all(assets_dir).map_err(|e| {
        let _msg_error = (e).to_string();
        user_message::UserMessage::new(codes::IMPORT_MEDIA_FOLDER_CREATE_FAILED)
            .param("error", user_message::transport_param(_msg_error.clone()))
            .with_detail(format!(
                "Impossible de créer le dossier des médias : {_msg_error}",
                _msg_error = user_message::transport_detail(&_msg_error)
            ))
            .into_transport()
    })?;
    let extracted = extract_all_zip_assets(&imported.zip_path, assets_dir)?;
    let media_bindings = media_bindings_for_document(&decoded.document, |asset_ref| {
        let short = asset_ref.strip_prefix("assets/").unwrap_or(asset_ref);
        if let Some(path) = extracted.get(short) {
            return AssetLocation::present(path_for_frontend(path));
        }
        // Référencé mais absent de l'archive : la liaison garde le chemin que le
        // fichier aurait eu, pour rester réparable, et son statut dit qu'il n'y
        // est pas. Le nom passe par la **même** garde que les entrées réelles du
        // ZIP : une référence de dialecte est une donnée du pack, et une qui
        // remonterait hors du dossier d'extraction sort sans chemin plutôt
        // qu'avec un chemin qui désigne ailleurs.
        AssetLocation::absent(
            validate_pack_asset_name(&format!("assets/{short}"))
                .ok()
                .map(|_| path_for_frontend(assets_dir.join(short))),
        )
    });
    let official_provenance = decoded.context.official_provenance;
    let official_origin_uuid = decoded.context.official_origin_uuid.clone();
    let document = &mut decoded.document;
    for name in std::iter::once(&mut document.title)
        .chain(document.stage_nodes.iter_mut().map(|node| &mut node.name))
        .chain(document.action_nodes.iter_mut().map(|node| &mut node.name))
    {
        if matches!(name, crate::native_pack::Presence::Value(s) if super::studio_placeholder(s)) {
            *name = crate::native_pack::Presence::Absent;
        }
    }
    let payload = initialize_advanced_document(decoded, identities)
        .map_err(|error| user_message::UserMessage::from(error).into_transport())?;
    // La vignette catalogue voyage hors du document, par le même extracteur que
    // l'import hiérarchique. Son absence n'est pas une faute : un pack sans
    // `thumbnail.png` s'acquiert comme avant.
    let thumbnail_image =
        extract_zip_thumbnail(&imported.zip_path, assets_dir)?.map(|path| path_for_frontend(&path));
    Ok(AdvancedAcquisition {
        official_provenance,
        official_origin_uuid,
        payload,
        media_bindings,
        thumbnail_image,
    })
}

pub(crate) fn read_pack_uuid(zip_path: &Path) -> Result<String, String> {
    let story = read_story_json_from_zip(zip_path)?;
    let value = serde_json::from_str(&story).map_err(|e| e.to_string())?;
    Ok(pack_identity_from_story(&value).unwrap_or_default())
}

pub fn load_pack_zip(zip_path: &str) -> Result<String, String> {
    load_pack_zip_with_policy(zip_path, false)
}

pub fn load_pack_zip_for_simulation(zip_path: &str) -> Result<String, String> {
    load_pack_zip_with_policy(zip_path, true)
}

fn load_pack_zip_with_policy(zip_path: &str, for_simulation: bool) -> Result<String, String> {
    let imported = ensure_studio_pack_zip(zip_path)?;
    let story_json = read_story_json_from_zip(&imported.zip_path)?;
    let decoded = decode_imported_pack(&imported, &story_json).map_err(|error| {
        let _msg_error = user_message::UserMessage::from(error).into_transport();
        user_message::UserMessage::new(codes::IMPORT_INVALID_STORY_JSON)
            .param("error", user_message::transport_param(_msg_error.clone()))
            .with_detail(format!(
                "story.json invalide : {_msg_error}",
                _msg_error = user_message::transport_detail(&_msg_error)
            ))
            .into_transport()
    })?;
    if for_simulation {
        let incomplete = decoded
            .context
            .diagnostics
            .iter()
            .filter(|diagnostic| diagnostic.code == "control-settings-incomplete")
            .map(|diagnostic| {
                let message = user_message::UserMessage {
                    code: diagnostic.code.clone(),
                    params: diagnostic.params.clone(),
                    detail: Some(diagnostic.message.clone()),
                    device_fault: None,
                }
                .into_transport();
                crate::support::user_message::compose_messages(
                    &[diagnostic.path.clone(), message],
                    " : ",
                )
            })
            .collect::<Vec<_>>();
        if !incomplete.is_empty() {
            return Err({
                let _msg_incomplete_join =
                    crate::support::user_message::compose_messages(&incomplete, " ; ");
                user_message::UserMessage::new(
                    codes::IMPORT_SIMULATION_CONTROLS_REQUIRED,
                )
                    .param(
                        "incompleteControls",
                        user_message::transport_param(_msg_incomplete_join.clone()),
                    )
                    .with_detail(format!(
                        "Simulation indisponible : renseignez explicitement les contrôles manquants. {_msg_incomplete_join}",
                        _msg_incomplete_join = user_message::transport_detail(&_msg_incomplete_join),
                    ))
                    .into_transport()
            });
        }
    }
    decoded.context.log_warnings();
    Ok(story_json)
}

/// Préfère le nom exact ; accepte aussi les séparateurs des ZIP PowerShell.
pub(crate) fn resolve_zip_asset_name<R: std::io::Read + std::io::Seek>(
    archive: &zip::ZipArchive<R>,
    asset_name: &str,
) -> String {
    archive
        .file_names()
        .find(|name| *name == asset_name)
        .or_else(|| {
            archive
                .file_names()
                .find(|name| name.replace('\\', "/") == asset_name)
        })
        .unwrap_or(asset_name)
        .to_string()
}

pub fn get_pack_asset(zip_path: &str, asset_name: &str) -> Result<Vec<u8>, String> {
    let zip_path = ensure_studio_pack_zip(zip_path)?.zip_path;
    let asset_name = validate_pack_asset_name(asset_name)?;
    let file = fs::File::open(&zip_path).map_err(|e| {
        let _msg_error = (e).to_string();
        user_message::UserMessage::new(codes::IMPORT_SOURCE_ZIP_OPEN_FAILED)
            .param("error", user_message::transport_param(_msg_error.clone()))
            .with_detail(format!(
                "Impossible d'ouvrir le ZIP : {_msg_error}",
                _msg_error = user_message::transport_detail(&_msg_error)
            ))
            .into_transport()
    })?;
    let mut archive = zip::ZipArchive::new(file).map_err(|e| e.to_string())?;
    ensure_zip_entry_count(archive.len(), &zip_path)?;
    let asset_name = resolve_zip_asset_name(&archive, &asset_name);
    let mut entry = archive.by_name(&asset_name).map_err(|_| {
        let _msg_asset_name = (asset_name).to_string();
        user_message::UserMessage::new(codes::IMPORT_ASSET_NOT_FOUND)
            .param(
                "assetName",
                user_message::transport_param(_msg_asset_name.clone()),
            )
            .with_detail(format!(
                "Asset introuvable : {_msg_asset_name}",
                _msg_asset_name = user_message::transport_detail(&_msg_asset_name)
            ))
            .into_transport()
    })?;
    ensure_zip_entry_size("Asset", &asset_name, entry.size(), ARCHIVE_MAX_FILE_BYTES)?;
    let mut buf = Vec::new();
    entry.read_to_end(&mut buf).map_err(|e| e.to_string())?;
    Ok(buf)
}

/// Dézipe un ZIP/7z Lunii et retourne `{ rootAudio, rootImage, entries }`.
/// Les fichiers audio et image sont copiés dans `dest_dir`.
/// Refuse un pack que l’éditeur par menus ne sait pas reprendre : le code
/// PACK_NOT_EDITABLE permet à l’interface de renvoyer vers le graphe.
pub fn unpack_zip_to_entries(zip_path: &str, dest_dir: &str) -> Result<serde_json::Value, String> {
    unpack_zip_to_entries_named(zip_path, dest_dir, None)
}

pub fn unpack_zip_to_entries_named(
    zip_path: &str,
    dest_dir: &str,
    proposed_pack_name: Option<&str>,
) -> Result<serde_json::Value, String> {
    let editability = classify_pack_editability(zip_path)?;
    if !editability.authoring_editable {
        return Err(crate::support::user_message::coded_error(
            codes::PACK_NOT_EDITABLE,
            {
                let _msg_editability_reason = (editability.reason).to_string();
                user_message::UserMessage::new(codes::IMPORT_AUTHORING_EDITING_REFUSED)
                    .param(
                        "reason",
                        user_message::transport_param(_msg_editability_reason.clone()),
                    )
                    .with_detail(format!(
                        "Pack non éditable dans Story Studio : {_msg_editability_reason}",
                        _msg_editability_reason =
                            user_message::transport_detail(&_msg_editability_reason),
                    ))
                    .into_transport()
            },
        ));
    }
    match proposed_pack_name {
        Some(name) => unpack_zip_to_entries_unchecked_named(zip_path, dest_dir, Some(name)),
        None => unpack_zip_to_entries_unchecked(zip_path, dest_dir),
    }
}

/// Projection brute d'un pack, réservée aux tests et outils de mesure. Les chemins
/// produit doivent passer par `unpack_zip_to_entries`, qui applique le verdict
/// d'éditabilité avant de transformer un ZIP en arbre modifiable.
pub(crate) fn unpack_zip_to_entries_unchecked(
    zip_path: &str,
    dest_dir: &str,
) -> Result<serde_json::Value, String> {
    unpack_zip_to_entries_unchecked_named(zip_path, dest_dir, None)
}

fn unpack_zip_to_entries_unchecked_named(
    zip_path: &str,
    dest_dir: &str,
    proposed_pack_name: Option<&str>,
) -> Result<serde_json::Value, String> {
    let imported = ensure_studio_pack_zip(zip_path)?;
    let zip_path = imported.zip_path.clone();
    let dest = Path::new(dest_dir);
    fs::create_dir_all(dest).map_err(|e| {
        let _msg_error = (e).to_string();
        user_message::UserMessage::new(codes::IMPORT_DESTINATION_CREATE_FAILED)
            .param("error", user_message::transport_param(_msg_error.clone()))
            .with_detail(format!(
                "Impossible de créer le dossier de destination : {_msg_error}",
                _msg_error = user_message::transport_detail(&_msg_error),
            ))
            .into_transport()
    })?;

    let story_json = read_story_json_from_zip(&zip_path)?;
    let mut decoded = decode_imported_pack(&imported, &story_json).map_err(|error| {
        let _msg_error = user_message::UserMessage::from(error).into_transport();
        user_message::UserMessage::new(codes::IMPORT_INVALID_STORY_JSON)
            .param("error", user_message::transport_param(_msg_error.clone()))
            .with_detail(format!(
                "story.json invalide : {_msg_error}",
                _msg_error = user_message::transport_detail(&_msg_error)
            ))
            .into_transport()
    })?;
    decoded.context.log_warnings();
    let doc = &mut decoded.source_value;
    if doc["title"].as_str().is_some_and(super::studio_placeholder) {
        doc.as_object_mut().unwrap().remove("title");
    }
    for key in ["stageNodes", "actionNodes"] {
        for node in doc
            .get_mut(key)
            .and_then(|v| v.as_array_mut())
            .into_iter()
            .flatten()
        {
            if node["name"].as_str().is_some_and(super::studio_placeholder) {
                node.as_object_mut().unwrap().remove("name");
            }
        }
    }

    let asset_map = extract_all_zip_assets(&zip_path, dest)?;
    let thumbnail_path = extract_zip_thumbnail(&zip_path, dest)?;

    let mut result = if let Some(mut project) = super::recipe::resolve(&zip_path, doc) {
        super::recipe::extract_media(&mut project, &asset_map);
        project
    } else {
        walk_story_doc_to_entries_named(doc, &asset_map, proposed_pack_name)?
    };
    result["importDiagnostics"] =
        serde_json::to_value(&decoded.context.diagnostics).map_err(|error| {
            let _msg_error = (error).to_string();
            user_message::UserMessage::new(codes::IMPORT_DIAGNOSTICS_ENCODE_FAILED)
                .param("error", user_message::transport_param(_msg_error.clone()))
                .with_detail(format!(
                    "Diagnostics d'import non sérialisables : {_msg_error}",
                    _msg_error = user_message::transport_detail(&_msg_error),
                ))
                .into_transport()
        })?;
    result["officialProvenance"] =
        serde_json::to_value(decoded.context.official_provenance).unwrap();
    if let Some(uuid) = &decoded.context.official_origin_uuid {
        result["officialOriginUuid"] = serde_json::json!(uuid);
    }
    if let Some(uuid) = pack_identity_from_story(doc) {
        result["uuid"] = serde_json::Value::String(uuid);
    }
    if let Some(thumb) = thumbnail_path {
        result["thumbnailImage"] = serde_json::Value::String(path_for_frontend(&thumb));
    }
    Ok(result)
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PackEditabilityReport {
    pub project_type: Option<String>,
    pub round_trip_faithful: bool,
    pub authoring_editable: bool,
    pub read_only_inspectable: bool,
    pub reason: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason_code: Option<&'static str>,
    pub fidelity: Option<FidelityReport>,
    pub projected_entry_count: usize,
    pub root_entry_count: usize,
    pub shared_entry_count: usize,
    pub has_native_graph: bool,
    pub uses_graph_projection: bool,
    pub shared_entry_ratio: f64,
    pub has_unmodeled_wheel: bool,
    pub(crate) import_diagnostics: Vec<ImportDiagnostic>,
}

impl PackEditabilityReport {
    fn with_reason_code(mut self, code: &'static str) -> Self {
        self.reason_code = Some(code);
        self
    }
    fn unsupported(reason: String) -> Self {
        Self {
            project_type: None,
            round_trip_faithful: false,
            authoring_editable: false,
            read_only_inspectable: false,
            reason,
            reason_code: None,
            fidelity: None,
            projected_entry_count: 0,
            root_entry_count: 0,
            shared_entry_count: 0,
            has_native_graph: false,
            uses_graph_projection: false,
            shared_entry_ratio: 0.0,
            has_unmodeled_wheel: false,
            import_diagnostics: Vec::new(),
        }
    }

    fn unsupported_with_diagnostics(
        reason: String,
        import_diagnostics: Vec<ImportDiagnostic>,
    ) -> Self {
        Self {
            import_diagnostics,
            ..Self::unsupported(reason)
        }
    }

    fn read_only_unprojected(reason: String, import_diagnostics: Vec<ImportDiagnostic>) -> Self {
        Self {
            read_only_inspectable: true,
            reason,
            import_diagnostics,
            ..Self::unsupported(String::new())
        }
    }
}

/// Classe un pack en séparant fidélité round-trip, éditabilité authoring et
/// inspection read-only. La fidélité seule ne rend jamais un pack éditable.
pub fn classify_pack_editability(zip_path: &str) -> Result<PackEditabilityReport, String> {
    std::thread::scope(|scope| {
        let worker = std::thread::Builder::new()
            .name("story-studio-pack-editability".to_string())
            .stack_size(PACK_EDITABILITY_STACK_BYTES)
            .spawn_scoped(scope, || classify_pack_editability_inner(zip_path))
            .map_err(|error| {
                let _msg_error = (error).to_string();
                user_message::UserMessage::new(codes::IMPORT_ANALYSIS_START_FAILED)
                    .param("error", user_message::transport_param(_msg_error.clone()))
                    .with_detail(format!(
                        "Impossible de démarrer l'analyse du pack : {_msg_error}",
                        _msg_error = user_message::transport_detail(&_msg_error)
                    ))
                    .into_transport()
            })?;
        worker.join().map_err(|_| {
            user_message::UserMessage::new(codes::IMPORT_EDITABILITY_ANALYSIS_INTERRUPTED)
                .with_detail(
                    "L'analyse d'éditabilité du pack s'est interrompue de façon inattendue."
                        .to_string(),
                )
                .into_transport()
        })?
    })
}

fn classify_pack_editability_inner(zip_path: &str) -> Result<PackEditabilityReport, String> {
    let imported = ensure_studio_pack_zip(zip_path)?;
    let zip_path = imported.zip_path.clone();
    let story_json = read_story_json_from_zip(&zip_path)?;
    let decoded = match decode_imported_pack(&imported, &story_json) {
        Ok(decoded) => decoded,
        Err(error) => {
            return Ok(PackEditabilityReport::unsupported_with_diagnostics(
                {
                    let _msg_error =
                        user_message::UserMessage::from(error.clone()).into_transport();
                    user_message::UserMessage::new(codes::IMPORT_STORY_SIMULATION_UNAVAILABLE)
                        .param("error", user_message::transport_param(_msg_error.clone()))
                        .with_detail(format!(
                            "story.json non simulable par Story Studio ({_msg_error}).",
                            _msg_error = user_message::transport_detail(&_msg_error),
                        ))
                        .into_transport()
                },
                error.diagnostics,
            ));
        }
    };
    decoded.context.log_warnings();
    let story_document_is_simulable = true;
    // Clause d'entrée : le décodeur conserve un `controlSettings` incomplet,
    // mais aucun consommateur ne doit lui donner un sens implicite. La
    // projection d'authoring et la simulation supposeraient toutes deux un
    // booléen ; le pack est donc refusé ici, avec le diagnostic exact, jusqu'à
    // ce que les cinq valeurs soient explicitement renseignées.
    let incomplete_controls = decoded
        .document
        .stage_nodes
        .iter()
        .filter(|stage| !stage.control_settings.is_complete())
        .map(|stage| format!("'{}' ({})", stage.label(), stage.uuid))
        .collect::<Vec<_>>();
    if !incomplete_controls.is_empty() {
        return Ok(PackEditabilityReport::unsupported_with_diagnostics(
            {
            let _msg_incomplete_controls_join = (incomplete_controls.join(", ")).to_string();
            user_message::UserMessage::new(
                codes::IMPORT_INCOMPLETE_CONTROLS_PRESERVED,
            )
                .param(
                    "incompleteControls",
                    user_message::transport_param(_msg_incomplete_controls_join.clone()),
                )
                .with_detail(format!(
                    "Contrôles incomplets, conservés mais non interprétés : {_msg_incomplete_controls_join}. Les cinq valeurs (wheel, ok, home, pause, autoplay) doivent être renseignées explicitement.",
                    _msg_incomplete_controls_join = user_message::transport_detail(&_msg_incomplete_controls_join),
                ))
                .into_transport()
            },
            decoded.context.diagnostics,
        ).with_reason_code(codes::IMPORT_INCOMPLETE_CONTROLS));
    }
    let mut import_diagnostics = decoded.context.diagnostics;
    // L'intégrité abstraite du graphe est mesurée à l'entrée et exposée, sans
    // rendre le pack non éditable : elle bloque la préparation d'export et la
    // readiness, pas la lecture.
    import_diagnostics.extend(graph_integrity_import_diagnostics(&decoded.document));
    let doc = decoded.source_value;
    let missing_assets = missing_referenced_assets(&zip_path, &doc)?;
    if !missing_assets.is_empty() {
        let rendered = missing_assets
            .iter()
            .map(|name| format!("assets/{name}"))
            .collect::<Vec<_>>()
            .join(", ");
        return Ok(PackEditabilityReport::unsupported_with_diagnostics(
            user_message::UserMessage::new(codes::IMPORT_REFERENCED_ASSETS_MISSING)
                .param("assets", rendered.as_str())
                .with_detail(format!(
                    "Asset(s) référencé(s) absent(s) du ZIP : {rendered}"
                ))
                .into_transport(),
            import_diagnostics,
        )
        .with_reason_code(codes::IMPORT_MISSING_MEDIA));
    }
    if let Some(project) = super::recipe::resolve(&zip_path, &doc) {
        let entries: Vec<ProjectEntry> =
            serde_json::from_value(project["entries"].clone()).map_err(|e| e.to_string())?;
        let count = count_project_entries(&entries);
        return Ok(PackEditabilityReport {
            project_type: project["projectType"].as_str().map(str::to_owned),
            round_trip_faithful: true,
            authoring_editable: true,
            read_only_inspectable: false,
            reason: user_message::UserMessage::new(codes::IMPORT_AUTHORING_CANONICAL_FAITHFUL)
                .into_transport(),
            reason_code: None,
            fidelity: None,
            projected_entry_count: count,
            root_entry_count: count,
            shared_entry_count: 0,
            has_native_graph: false,
            uses_graph_projection: false,
            shared_entry_ratio: 0.0,
            has_unmodeled_wheel: false,
            import_diagnostics,
        });
    }
    let assets = presence_faithful_asset_map(&doc);
    let imported = match walk_story_doc_to_entries(&doc, &assets) {
        Ok(imported) => imported,
        Err(error) => {
            return Ok(PackEditabilityReport::read_only_unprojected(
                {
                    let _msg_error = (error).to_string();
                    user_message::UserMessage::new(
                    codes::IMPORT_AUTHORING_PROJECTION_UNAVAILABLE,
                )
                    .param("error", user_message::transport_param(_msg_error.clone()))
                    .with_detail(format!(
                        "Lecture seule : simulation native possible, projection authoring impossible ({_msg_error}).",
                        _msg_error = user_message::transport_detail(&_msg_error),
                    ))
                    .into_transport()
                },
                import_diagnostics,
            ))
        }
    };

    let title = doc
        .get("title")
        .and_then(|value| value.as_str())
        .filter(|value| !value.trim().is_empty())
        .unwrap_or("");
    let mut project = project_from_imported_entries(&imported, title)?;
    // L'extraction doit pouvoir ouvrir un pack existant incomplet pour que
    // l'éditeur le signale et propose l'exception silencieuse. Cette tolérance
    // ne concerne que le verdict d'import : le projet réellement retourné à
    // l'UI garde son marqueur à false et la génération reste bloquante.
    allow_missing_selection_audio_for_import_validation(&mut project.root_entries);
    allow_missing_selection_audio_for_import_validation(&mut project.shared_entries);
    let root_entry_count = count_project_entries(&project.root_entries);
    let shared_entry_count = count_project_entries(&project.shared_entries);
    let projected_entry_count = root_entry_count + shared_entry_count;
    // Arêtes que l'arbre par menus ne porte pas (convergence, boucle) : la
    // projection les consigne sans nœud, et elles la rendent non éditable.
    let out_of_tree_edge_count = imported
        .get("outOfTreeEdgeCount")
        .and_then(serde_json::Value::as_u64)
        .unwrap_or(0) as usize;
    let shared_entry_ratio = ratio(shared_entry_count, projected_entry_count);
    let has_native_graph = imported
        .get("nativeGraph")
        .filter(|value| !value.is_null())
        .is_some();
    let uses_graph_projection = imported
        .get("usesGraphProjection")
        .and_then(|value| value.as_bool())
        .unwrap_or(false);
    let graph_projection_is_authoring_compatible = graph_projection_is_authoring_compatible(
        uses_graph_projection,
        shared_entry_count,
        out_of_tree_edge_count,
    );
    let has_unmodeled_wheel = has_unmodeled_wheel(&doc);
    let structural_validation = validate_project_structure_for_generation(&project);
    let structural_validation_ok = structural_validation.is_ok();
    let structural_error = structural_validation.err().and_then(|error| {
        error
            .lines()
            .next()
            .map(str::trim)
            .filter(|line| !line.is_empty())
            .map(str::to_string)
    });
    project.native_graph = Some(serde_json::json!({
        "preserveForRoundTrip": true,
        "document": doc,
    }));

    let canonical = canonicalize_project(&project);
    let fidelity = canonical_roundtrip_is_faithful(&canonical)?;
    let canonical_round_trip_faithful = fidelity.faithful;
    let round_trip_faithful = canonical_round_trip_faithful;
    let aggregate_wrapper_count = story_studio_aggregation_wrapper_count(&doc);
    let aggregate_end_gap_tolerated = aggregate_end_gap_is_tolerated(
        aggregate_wrapper_count,
        named_night_bridge_count(&doc),
        &fidelity,
    );
    let end_home_or_night_gap_tolerated = end_home_or_night_gap_is_tolerated(&fidelity);
    let authoring_editable = projected_entry_count > 0
        && structural_validation_ok
        && graph_projection_is_authoring_compatible
        && shared_entry_count == 0
        && !has_unmodeled_wheel
        && (round_trip_faithful || aggregate_end_gap_tolerated || end_home_or_night_gap_tolerated);
    let read_only_inspectable = !authoring_editable && story_document_is_simulable;
    let reason = if authoring_editable {
        if round_trip_faithful {
            user_message::UserMessage::new(
                codes::IMPORT_AUTHORING_CANONICAL_FAITHFUL,
            )
                .with_detail("Pack authoring éditable : génération canonique fidèle au story.json d'origine.".to_string())
                .into_transport()
        } else if aggregate_end_gap_tolerated {
            user_message::UserMessage::new(
                codes::IMPORT_AUTHORING_AGGREGATE_FAITHFUL,
            )
                .with_detail("Pack authoring éditable : agrégat Story Studio projeté, écart strict limité aux retours de fin/night par sous-pack.".to_string())
                .into_transport()
        } else {
            user_message::UserMessage::new(
                codes::IMPORT_AUTHORING_RETURNS_FAITHFUL,
            )
                .with_detail("Pack authoring éditable : écart strict limité aux retours/prompts de fin/night, sans perte de nœud ni d'asset.".to_string())
                .into_transport()
        }
    } else if projected_entry_count == 0 {
        user_message::UserMessage::new(codes::IMPORT_AUTHORING_ENTRY_ABSENT)
            .with_detail(
                "Lecture seule : aucune entrée authoring projetée depuis le story.json."
                    .to_string(),
            )
            .into_transport()
    } else if has_unmodeled_wheel {
        user_message::UserMessage::new(codes::IMPORT_AUTHORING_CAROUSEL_UNSUPPORTED)
            .with_detail(
                "Lecture seule : roue/carrousel natif non modélisé en authoring.".to_string(),
            )
            .into_transport()
    } else if let Some(error) = structural_error {
        error
    } else if shared_entry_count > 0 {
        user_message::UserMessage::new(
            codes::IMPORT_AUTHORING_SHARED_UNSUPPORTED,
        )
            .with_detail("Lecture seule : projection hors arbre avec éléments partagés non prise en charge en authoring.".to_string())
            .into_transport()
    } else if uses_graph_projection && !graph_projection_is_authoring_compatible {
        user_message::UserMessage::new(
            codes::IMPORT_AUTHORING_HIERARCHY_INCOMPLETE,
        )
            .with_detail("Lecture seule : graph_import a produit une projection avec des éléments hors hiérarchie.".to_string())
            .into_transport()
    } else if !round_trip_faithful {
        user_message::UserMessage::new(
            codes::IMPORT_CANONICAL_GENERATION_UNFAITHFUL,
        )
            .with_detail("Lecture seule : simulation native possible, génération canonique non fidèle au story.json d'origine.".to_string())
            .into_transport()
    } else {
        user_message::UserMessage::new(codes::IMPORT_AUTHORING_CRITERIA_UNMET)
            .with_detail(
                "Lecture seule : le pack est fidèle en round-trip mais hors critères authoring."
                    .to_string(),
            )
            .into_transport()
    };

    Ok(PackEditabilityReport {
        project_type: Some("pack".into()),
        round_trip_faithful,
        authoring_editable,
        read_only_inspectable,
        reason,
        reason_code: None,
        fidelity: Some(fidelity),
        projected_entry_count,
        root_entry_count,
        shared_entry_count,
        has_native_graph,
        uses_graph_projection,
        shared_entry_ratio,
        has_unmodeled_wheel,
        import_diagnostics,
    })
}

/// Reproduit, pour les bancs de mesure, l'affectation exacte du document brut
/// dans `Project.native_graph` effectuée par `classify_pack_editability_inner`.
///
/// Cette fonction n'existe qu'en test : elle permet aux tests de comparaison
/// structurelle (famille A) de prouver par égalité de `serde_json::Value` que
/// le `story.json` soumis aux passerelles est bien le document conservé à
/// l'import, sans exposer ce parachute dans un chemin de production.
#[cfg(test)]
pub(crate) fn imported_native_graph_document_for_test(
    zip_path: &str,
) -> Result<serde_json::Value, String> {
    let imported = ensure_studio_pack_zip(zip_path)?;
    let story_json = read_story_json_from_zip(&imported.zip_path)?;
    let decoded = decode_imported_pack(&imported, &story_json)
        .map_err(|error| format!("story.json invalide : {error}"))?;
    let doc = decoded.source_value;
    let assets = presence_faithful_asset_map(&doc);
    let imported = walk_story_doc_to_entries(&doc, &assets)?;
    let title = doc
        .get("title")
        .and_then(|value| value.as_str())
        .filter(|value| !value.trim().is_empty())
        .unwrap_or("");
    let mut project = project_from_imported_entries(&imported, title)?;
    project.native_graph = Some(serde_json::json!({
        "preserveForRoundTrip": true,
        "document": doc,
    }));
    project
        .native_graph
        .as_ref()
        .and_then(|value| value.get("document"))
        .cloned()
        .ok_or_else(|| "nativeGraph.document absent après import de test".to_string())
}

fn story_studio_aggregation_wrapper_count(doc: &serde_json::Value) -> usize {
    let stages: HashMap<&str, &serde_json::Value> = doc
        .get("stageNodes")
        .and_then(|value| value.as_array())
        .map(|values| {
            values
                .iter()
                .filter_map(|stage| stage_uuid(stage).map(|id| (id, stage)))
                .collect()
        })
        .unwrap_or_default();
    let actions: HashMap<&str, &serde_json::Value> = doc
        .get("actionNodes")
        .and_then(|value| value.as_array())
        .map(|values| {
            values
                .iter()
                .filter_map(|action| {
                    action
                        .get("id")
                        .and_then(|id| id.as_str())
                        .map(|id| (id, action))
                })
                .collect()
        })
        .unwrap_or_default();
    let Some(square_one) = stages.values().find(|stage| {
        stage
            .get("squareOne")
            .and_then(|value| value.as_bool())
            .unwrap_or(false)
    }) else {
        return 0;
    };
    let mut visited = HashSet::new();
    story_studio_aggregation_wrapper_count_from(square_one, &stages, &actions, &mut visited)
}

fn story_studio_aggregation_wrapper_count_from(
    stage: &serde_json::Value,
    stages: &HashMap<&str, &serde_json::Value>,
    actions: &HashMap<&str, &serde_json::Value>,
    visited: &mut HashSet<String>,
) -> usize {
    let Some(stage_id) = stage_uuid(stage) else {
        return 0;
    };
    if !visited.insert(stage_id.to_string()) {
        return 0;
    }

    let options = stage_action_options(stage, actions);
    if options.len() >= 2
        && options.iter().all(|option| {
            stages.get(option).is_some_and(|candidate| {
                is_story_studio_aggregation_wrapper(candidate, stages, actions)
            })
        })
    {
        return options.len();
    }

    options
        .iter()
        .filter_map(|option| stages.get(option).copied())
        .map(|child| story_studio_aggregation_wrapper_count_from(child, stages, actions, visited))
        .sum()
}

fn is_story_studio_aggregation_wrapper(
    stage: &serde_json::Value,
    stages: &HashMap<&str, &serde_json::Value>,
    actions: &HashMap<&str, &serde_json::Value>,
) -> bool {
    if is_stage_autoplay(stage)
        || !stage_control_bool(stage, "wheel", false)
        || !stage_control_bool(stage, "ok", false)
        || !stage_has_audio(stage)
    {
        return false;
    }

    let options = stage_action_options(stage, actions);
    let Some(first_id) = options.first().copied().filter(|_| options.len() == 1) else {
        return false;
    };
    let Some(first) = stages.get(first_id).copied() else {
        return false;
    };

    if !is_stage_autoplay(first) {
        return stage_has_media(first) && !stage_action_options(first, actions).is_empty();
    }
    if !is_aggregation_intro_stage(first) {
        return false;
    }

    let mut current = first;
    let mut visited = HashSet::new();
    loop {
        let current_id = stage_uuid(current).unwrap_or("");
        if !visited.insert(current_id) {
            return false;
        }
        let current_options = stage_action_options(current, actions);
        if current_options.len() >= 2 {
            return true;
        }
        let Some(next_id) = current_options
            .first()
            .copied()
            .filter(|_| current_options.len() == 1)
        else {
            return false;
        };
        let Some(next) = stages.get(next_id).copied() else {
            return false;
        };
        if !is_stage_autoplay(next) {
            return stage_control_bool(next, "wheel", false)
                && stage_action_options(next, actions).len() >= 2;
        }
        if !is_aggregation_intro_stage(next) {
            return false;
        }
        current = next;
    }
}

fn stage_has_media(stage: &serde_json::Value) -> bool {
    stage
        .get("audio")
        .and_then(|value| value.as_str())
        .is_some()
        || stage
            .get("image")
            .and_then(|value| value.as_str())
            .is_some()
}

fn stage_has_audio(stage: &serde_json::Value) -> bool {
    stage
        .get("audio")
        .and_then(|value| value.as_str())
        .is_some()
}

fn is_aggregation_intro_stage(stage: &serde_json::Value) -> bool {
    is_stage_autoplay(stage) && stage_control_bool(stage, "ok", false)
}

/// Les ponts nuit que Story Studio pose sur chaque sous-pack d'un agrégat.
fn named_night_bridge_count(doc: &serde_json::Value) -> usize {
    doc.get("stageNodes")
        .and_then(|value| value.as_array())
        .map(|stages| {
            stages
                .iter()
                .filter(|stage| is_named_night_bridge_stage(stage))
                .count()
        })
        .unwrap_or(0)
}

/// Un agrégat Story Studio perd, en Libre, ses retours de fin par sous-pack :
/// des Écrans sans média, et les ponts nuit `nightStage` de ses enfants. Un
/// Écran perdu qui porte un média n'est toléré que s'il est l'un de ces ponts.
/// Un message de fin partagé qui n'en est pas un (un « menu de sous-menus »
/// quelconque, reconnu à tort comme agrégat) serait une perte de contenu : le
/// pack reste alors fidèle dans le Graphe.
fn aggregate_end_gap_is_tolerated(
    wrapper_count: usize,
    night_bridge_count: usize,
    fidelity: &FidelityReport,
) -> bool {
    if wrapper_count < 2
        || fidelity.faithful
        || fidelity.invalid_transition_count != 0
        || fidelity.generated_stage_count >= fidelity.oracle_stage_count
    {
        return false;
    }
    let missing_stage_count = fidelity.oracle_stage_count - fidelity.generated_stage_count;
    missing_stage_count <= wrapper_count
        && fidelity.asset_presence_gap_count <= missing_stage_count
        && fidelity.asset_presence_gap_count <= night_bridge_count
        && !fidelity
            .topology_gap_kinds
            .iter()
            .any(|gap| gap.blocks_aggregate_tolerance())
}

fn end_home_or_night_gap_is_tolerated(fidelity: &FidelityReport) -> bool {
    if fidelity.faithful
        || fidelity.invalid_transition_count != 0
        || fidelity.asset_presence_gap_count != 0
        || fidelity.generated_stage_count != fidelity.oracle_stage_count
        || fidelity.topology_gaps.is_empty()
    {
        return false;
    }

    fidelity
        .topology_gap_kinds
        .iter()
        .all(|gap| gap.is_end_home_or_night())
}

fn presence_faithful_asset_map(doc: &serde_json::Value) -> HashMap<String, PathBuf> {
    let mut map = HashMap::new();
    let Some(stages) = doc.get("stageNodes").and_then(|value| value.as_array()) else {
        return map;
    };
    for stage in stages {
        for key in ["audio", "image"] {
            let Some(raw) = stage.get(key).and_then(|value| value.as_str()) else {
                continue;
            };
            let trimmed = raw.trim();
            if trimmed.is_empty() {
                continue;
            }
            let short = trimmed.strip_prefix("assets/").unwrap_or(trimmed);
            if short.is_empty() {
                continue;
            }
            map.entry(short.to_string())
                .or_insert_with(|| PathBuf::from(short));
        }
    }
    map
}

fn referenced_asset_names(doc: &serde_json::Value) -> BTreeSet<String> {
    let mut names = BTreeSet::new();
    let Some(stages) = doc.get("stageNodes").and_then(|value| value.as_array()) else {
        return names;
    };
    for stage in stages {
        for key in ["audio", "image"] {
            let Some(raw) = stage.get(key).and_then(|value| value.as_str()) else {
                continue;
            };
            let trimmed = raw.trim();
            if trimmed.is_empty() {
                continue;
            }
            let short = trimmed.strip_prefix("assets/").unwrap_or(trimmed);
            if !short.trim().is_empty() {
                names.insert(short.to_string());
            }
        }
    }
    names
}

fn zip_asset_names(zip_path: &Path) -> Result<HashSet<String>, String> {
    let file = fs::File::open(zip_path).map_err(|e| {
        let _msg_error = (e).to_string();
        user_message::UserMessage::new(codes::IMPORT_ASSETS_ZIP_OPEN_FAILED)
            .param("error", user_message::transport_param(_msg_error.clone()))
            .with_detail(format!(
                "Impossible d'ouvrir le ZIP assets : {_msg_error}",
                _msg_error = user_message::transport_detail(&_msg_error)
            ))
            .into_transport()
    })?;
    let mut archive = zip::ZipArchive::new(file).map_err(|e| e.to_string())?;
    ensure_zip_entry_count(archive.len(), zip_path)?;
    let mut names = HashSet::new();
    for index in 0..archive.len() {
        let entry = archive.by_index(index).map_err(|e| {
            let _msg_index = (index).to_string();
            let _msg_error = (e).to_string();
            user_message::UserMessage::new(codes::IMPORT_EXTRACTION_ZIP_INDEX_FAILED)
                .param("index", user_message::transport_param(_msg_index.clone()))
                .param("error", user_message::transport_param(_msg_error.clone()))
                .with_detail(format!(
                    "Erreur lecture ZIP index {_msg_index} : {_msg_error}",
                    _msg_error = user_message::transport_detail(&_msg_error),
                    _msg_index = user_message::transport_detail(&_msg_index)
                ))
                .into_transport()
        })?;
        let name = entry.name().replace('\\', "/");
        if name.ends_with('/') {
            continue;
        }
        let Ok(asset_name) = validate_pack_asset_name(&name) else {
            continue;
        };
        let short = asset_name.strip_prefix("assets/").ok_or_else(|| {
            let _msg_asset_name = (asset_name).to_string();
            user_message::UserMessage::new(codes::IMPORT_ASSET_FOLDER_OUTSIDE)
                .param(
                    "assetName",
                    user_message::transport_param(_msg_asset_name.clone()),
                )
                .with_detail(format!(
                    "Nom d'asset hors dossier assets/ : {_msg_asset_name}",
                    _msg_asset_name = user_message::transport_detail(&_msg_asset_name)
                ))
                .into_transport()
        })?;
        names.insert(short.to_string());
    }
    Ok(names)
}

fn missing_referenced_assets(
    zip_path: &Path,
    doc: &serde_json::Value,
) -> Result<Vec<String>, String> {
    let available = zip_asset_names(zip_path)?;
    Ok(referenced_asset_names(doc)
        .into_iter()
        .filter(|name| !available.contains(name))
        .collect())
}

fn project_from_imported_entries(
    imported: &serde_json::Value,
    title: &str,
) -> Result<Project, String> {
    let root_audio = imported
        .get("rootAudio")
        .and_then(|value| value.as_str())
        .map(str::to_string);
    let root_image = imported
        .get("rootImage")
        .and_then(|value| value.as_str())
        .map(str::to_string);
    let night_mode = imported
        .get("nightMode")
        .and_then(|value| value.as_bool())
        .unwrap_or(false);
    let auto_next = imported
        .get("autoNext")
        .and_then(|value| value.as_bool())
        .unwrap_or(false);
    let night_mode_audio = imported
        .get("nightModeAudio")
        .and_then(|value| value.as_str())
        .map(str::to_string);
    let night_mode_return = imported
        .get("nightModeReturn")
        .and_then(|value| value.as_str())
        .map(str::to_string);
    let night_mode_home_return = imported
        .get("nightModeHomeReturn")
        .and_then(|value| value.as_str())
        .map(str::to_string);
    let wrapper_id = imported
        .get("rootId")
        .and_then(|value| value.as_str())
        .unwrap_or("")
        .to_string();

    let mut entries: Vec<ProjectEntry> = serde_json::from_value(
        imported.get("entries").cloned().unwrap_or_default(),
    )
    .map_err(|error| {
        let _msg_error = (error).to_string();
        user_message::UserMessage::new(codes::IMPORT_INVALID_IMPORTED_ENTRIES)
            .param("error", user_message::transport_param(_msg_error.clone()))
            .with_detail(format!(
                "Entrées importées invalides : {_msg_error}",
                _msg_error = user_message::transport_detail(&_msg_error)
            ))
            .into_transport()
    })?;
    for entry in &mut entries {
        rewrite_imported_root_targets(entry, &wrapper_id);
    }
    let mut shared_entries: Vec<ProjectEntry> =
        serde_json::from_value(imported.get("sharedEntries").cloned().unwrap_or_default())
            .map_err(|error| {
                let _msg_error = (error).to_string();
                user_message::UserMessage::new(codes::IMPORT_INVALID_IMPORTED_SHARED_ENTRIES)
                    .param("error", user_message::transport_param(_msg_error.clone()))
                    .with_detail(format!(
                        "Entrées partagées importées invalides : {_msg_error}",
                        _msg_error = user_message::transport_detail(&_msg_error)
                    ))
                    .into_transport()
            })?;
    for entry in &mut shared_entries {
        rewrite_imported_root_targets(entry, &wrapper_id);
    }

    Ok(Project {
        root_name: String::new(),
        end_node_name: String::new(),
        tree_color: None,
        name: title.to_string(),
        project_type: Some("pack".to_string()),
        root_audio: root_audio.clone(),
        root_image: root_image.clone(),
        thumbnail_image: root_image,
        // Le message de fin ne dépend pas du mode nuit : un pack sans mode nuit
        // peut jouer un message partagé après chaque histoire. `nightMode`
        // reste ce que l'original déclare, et gouverne seul `nightModeAvailable`.
        night_mode_audio,
        night_mode_return,
        night_mode_home_return,
        native_graph: imported
            .get("nativeGraph")
            .filter(|value| !value.is_null())
            .cloned(),
        pack_version: imported
            .get("packVersion")
            .and_then(|value| value.as_i64())
            .and_then(|value| i32::try_from(value).ok())
            .unwrap_or(1),
        pack_description: imported
            .get("packDescription")
            .and_then(|value| value.as_str())
            .unwrap_or("")
            .to_string(),
        pack_title: None,
        official_origin_uuid: imported
            .get("officialOriginUuid")
            .and_then(|v| v.as_str())
            .map(str::to_owned),
        contains_official_content: imported
            .get("containsOfficialContent")
            .and_then(|v| v.as_bool())
            .unwrap_or(false),
        official_provenance: serde_json::from_value(
            imported
                .get("officialProvenance")
                .cloned()
                .unwrap_or(serde_json::Value::Null),
        )
        .unwrap_or_default(),
        pack_uuid: imported
            .get("uuid")
            .and_then(|value| value.as_str())
            .unwrap_or("")
            .trim()
            .to_string(),
        root_entries: entries,
        shared_entries,
        global_options: GlobalOptions {
            end_node: false,
            add_silence: false,
            silence_mode: None,
            add_silence_duration_sec: crate::domain::project::AudioEdgeSilenceDuration::uniform(
                1.0,
            ),
            auto_next,
            night_mode,
            end_message_autoplay: imported
                .get("endMessageAutoplay")
                .and_then(|value| value.as_bool())
                .unwrap_or(true),
            harmonize_loudness: true,
        },
    })
}

/// Ouvre un pack de la bibliothèque comme le mode Libre l'ouvre, et rend le
/// projet éditable correspondant.
///
/// Réservée aux bancs de mesure : le parcours d'import produit met le même
/// projet entre les mains de l'auteur, mais il passe par l'interface, qui ne
/// s'automatise pas. Mesurer la chaîne de production Libre sur le corpus exige
/// d'obtenir ce projet sans écran ; c'est tout ce que cette fonction fait, et
/// elle n'ajoute aucune étape que l'import produit n'effectue pas.
///
/// Les médias sont extraits dans `dest_dir`, dont l'appelant a la charge.
#[cfg(test)]
pub(crate) fn import_pack_as_free_project(
    zip_path: &str,
    dest_dir: &str,
) -> Result<Project, String> {
    let imported = unpack_zip_to_entries_unchecked(zip_path, dest_dir)?;
    let title = imported
        .get("title")
        .and_then(|value| value.as_str())
        .filter(|value| !value.trim().is_empty())
        .unwrap_or("")
        .to_string();
    project_from_imported_entries(&imported, &title)
}

fn allow_missing_selection_audio_for_import_validation(entries: &mut [ProjectEntry]) {
    for entry in entries {
        if entry.entry_type == "story"
            && entry
                .item_audio
                .as_deref()
                .map(str::trim)
                .is_none_or(str::is_empty)
        {
            entry.silent_title_stage = true;
        }
        allow_missing_selection_audio_for_import_validation(&mut entry.children);
    }
}

fn rewrite_imported_navigation_target(target: Option<String>, wrapper_id: &str) -> Option<String> {
    let target = target?;
    if target.is_empty() {
        return None;
    }
    if target == format!("menu:{wrapper_id}") {
        Some("root".to_string())
    } else {
        Some(target)
    }
}

fn rewrite_imported_root_targets(entry: &mut ProjectEntry, wrapper_id: &str) {
    entry.return_after_play =
        rewrite_imported_navigation_target(entry.return_after_play.take(), wrapper_id);
    entry.return_on_home =
        rewrite_imported_navigation_target(entry.return_on_home.take(), wrapper_id);
    entry.title_return_on_home =
        rewrite_imported_navigation_target(entry.title_return_on_home.take(), wrapper_id);
    entry.after_playback_prompt_ok_target = rewrite_imported_navigation_target(
        entry.after_playback_prompt_ok_target.take(),
        wrapper_id,
    );
    entry.after_playback_prompt_home_target = rewrite_imported_navigation_target(
        entry.after_playback_prompt_home_target.take(),
        wrapper_id,
    );
    for step in &mut entry.after_playback_sequence {
        step.ok_target = rewrite_imported_navigation_target(step.ok_target.take(), wrapper_id);
        step.ok_choice_targets = step
            .ok_choice_targets
            .drain(..)
            .filter_map(|target| rewrite_imported_navigation_target(Some(target), wrapper_id))
            .collect();
        step.home_target = rewrite_imported_navigation_target(step.home_target.take(), wrapper_id);
    }
    if let Some(step) = &mut entry.after_playback_home_step {
        step.ok_target = rewrite_imported_navigation_target(step.ok_target.take(), wrapper_id);
        step.ok_choice_targets = step
            .ok_choice_targets
            .drain(..)
            .filter_map(|target| rewrite_imported_navigation_target(Some(target), wrapper_id))
            .collect();
        step.home_target = rewrite_imported_navigation_target(step.home_target.take(), wrapper_id);
    }
    for child in &mut entry.children {
        rewrite_imported_root_targets(child, wrapper_id);
    }
}

fn count_project_entries(entries: &[ProjectEntry]) -> usize {
    entries
        .iter()
        .map(|entry| 1 + count_project_entries(&entry.children))
        .sum()
}

fn graph_projection_is_authoring_compatible(
    uses_graph_projection: bool,
    shared_entry_count: usize,
    out_of_tree_edge_count: usize,
) -> bool {
    !uses_graph_projection || (shared_entry_count == 0 && out_of_tree_edge_count == 0)
}

fn ratio(part: usize, total: usize) -> f64 {
    if total == 0 {
        0.0
    } else {
        part as f64 / total as f64
    }
}

fn story_doc_indexes(
    doc: &serde_json::Value,
) -> (
    HashMap<&str, &serde_json::Value>,
    HashMap<&str, &serde_json::Value>,
) {
    let stages = doc
        .get("stageNodes")
        .and_then(|value| value.as_array())
        .map(|stages| {
            stages
                .iter()
                .filter_map(|stage| stage_uuid(stage).map(|id| (id, stage)))
                .collect()
        })
        .unwrap_or_default();
    let actions = doc
        .get("actionNodes")
        .and_then(|value| value.as_array())
        .map(|actions| {
            actions
                .iter()
                .filter_map(|action| {
                    action
                        .get("id")
                        .and_then(|value| value.as_str())
                        .filter(|id| !id.trim().is_empty())
                        .map(|id| (id, action))
                })
                .collect()
        })
        .unwrap_or_default();
    (stages, actions)
}

/// Un carrousel natif — une roue en lecture automatique qui se propose
/// elle-même parmi ses choix — n'a pas d'équivalent dans le Libre.
///
/// Seule l'auto-référence directe compte. Un menu Libre en lecture automatique
/// voit ses histoires revenir à lui par le chemin OK : c'est son retour de fin,
/// que le Libre modélise, pas un carrousel. Suivre ce chemin rendait un pack
/// produit par le Libre lui-même non éditable dans le Libre.
fn has_unmodeled_wheel(doc: &serde_json::Value) -> bool {
    let (stages, actions) = story_doc_indexes(doc);
    stages.iter().any(|(stage_id, stage)| {
        if !stage_control_bool(stage, "wheel", false)
            || !stage_control_bool(stage, "autoplay", false)
        {
            return false;
        }
        let targets = stage_action_options(stage, &actions);
        targets.len() >= 2 && targets.contains(stage_id)
    })
}

fn read_story_json_from_zip(zip_path: &Path) -> Result<String, String> {
    let file = fs::File::open(zip_path).map_err(|e| {
        let _msg_error = (e).to_string();
        user_message::UserMessage::new(codes::IMPORT_SOURCE_ZIP_OPEN_FAILED)
            .param("error", user_message::transport_param(_msg_error.clone()))
            .with_detail(format!(
                "Impossible d'ouvrir le ZIP : {_msg_error}",
                _msg_error = user_message::transport_detail(&_msg_error)
            ))
            .into_transport()
    })?;
    let mut archive = zip::ZipArchive::new(file).map_err(|e| e.to_string())?;
    ensure_zip_entry_count(archive.len(), zip_path)?;
    let mut entry = archive.by_name("story.json").map_err(|_| {
        user_message::UserMessage::new(codes::IMPORT_STORY_JSON_MISSING)
            .with_detail("story.json introuvable dans le ZIP".to_string())
            .into_transport()
    })?;
    ensure_zip_entry_size(
        "story.json",
        "story.json",
        entry.size(),
        MAX_STORY_JSON_BYTES,
    )?;
    let mut content = String::new();
    entry
        .read_to_string(&mut content)
        .map_err(|e| e.to_string())?;
    Ok(content)
}

/// Extrait tous les fichiers `assets/*` du ZIP dans `dest_dir`.
/// Retourne une map nom_court → chemin absolu sur disque.
fn extract_all_zip_assets(
    zip_path: &Path,
    dest: &Path,
) -> Result<HashMap<String, PathBuf>, String> {
    let file = fs::File::open(zip_path).map_err(|e| {
        let _msg_error = (e).to_string();
        user_message::UserMessage::new(codes::IMPORT_ASSETS_ZIP_OPEN_FAILED)
            .param("error", user_message::transport_param(_msg_error.clone()))
            .with_detail(format!(
                "Impossible d'ouvrir le ZIP assets : {_msg_error}",
                _msg_error = user_message::transport_detail(&_msg_error)
            ))
            .into_transport()
    })?;
    let mut archive = zip::ZipArchive::new(file).map_err(|e| e.to_string())?;
    ensure_zip_entry_count(archive.len(), zip_path)?;
    let mut map = HashMap::new();
    let mut portable_names = HashSet::new();
    let mut total_asset_bytes = 0_u64;

    for i in 0..archive.len() {
        let mut entry = archive.by_index(i).map_err(|e| {
            let _msg_i = (i).to_string();
            let _msg_error = (e).to_string();
            user_message::UserMessage::new(codes::IMPORT_PREFLIGHT_ZIP_INDEX_FAILED)
                .param("index", user_message::transport_param(_msg_i.clone()))
                .param("error", user_message::transport_param(_msg_error.clone()))
                .with_detail(format!(
                    "Erreur lecture ZIP index {_msg_i} : {_msg_error}",
                    _msg_error = user_message::transport_detail(&_msg_error),
                    _msg_i = user_message::transport_detail(&_msg_i)
                ))
                .into_transport()
        })?;
        let name = entry.name().replace('\\', "/");
        if name.ends_with('/') {
            continue;
        }
        let Ok(asset_name) = validate_pack_asset_name(&name) else {
            continue;
        };
        let short = asset_name.strip_prefix("assets/").ok_or_else(|| {
            let _msg_asset_name = (asset_name).to_string();
            user_message::UserMessage::new(codes::IMPORT_ASSET_FOLDER_OUTSIDE)
                .param(
                    "assetName",
                    user_message::transport_param(_msg_asset_name.clone()),
                )
                .with_detail(format!(
                    "Nom d'asset hors dossier assets/ : {_msg_asset_name}",
                    _msg_asset_name = user_message::transport_detail(&_msg_asset_name)
                ))
                .into_transport()
        })?;
        // NFC + minuscules : couvre les collisions des volumes Windows/macOS
        // insensibles à la casse et les formes Unicode composées/décomposées.
        let portable_name: String = short.nfc().flat_map(char::to_lowercase).collect();
        if !portable_names.insert(portable_name) {
            return Err({
                let _msg_short = (short).to_string();
                user_message::UserMessage::new(codes::IMPORT_ASSET_NAME_COLLISION)
                    .param(
                        "assetName",
                        user_message::transport_param(_msg_short.clone()),
                    )
                    .with_detail(format!(
                        "Collision de nom d'asset non portable entre plateformes : {_msg_short}",
                        _msg_short = user_message::transport_detail(&_msg_short),
                    ))
                    .into_transport()
            });
        }
        ensure_zip_entry_size("Asset", &name, entry.size(), ARCHIVE_MAX_FILE_BYTES)?;
        total_asset_bytes = total_asset_bytes.checked_add(entry.size()).ok_or_else(|| {
            user_message::UserMessage::new(codes::IMPORT_ASSET_TOTAL_SIZE_LIMIT)
                .with_detail("Taille totale des assets ZIP trop volumineuse.".to_string())
                .into_transport()
        })?;
        ensure_total_asset_size(total_asset_bytes)?;
        let out_path = dest.join(short);
        if let Some(parent) = out_path.parent() {
            fs::create_dir_all(parent).map_err(|e| {
                let _msg_short = (short).to_string();
                let _msg_error = (e).to_string();
                user_message::UserMessage::new(codes::IMPORT_ASSET_FOLDER_CREATE_FAILED)
                    .param(
                        "assetName",
                        user_message::transport_param(_msg_short.clone()),
                    )
                    .param("error", user_message::transport_param(_msg_error.clone()))
                    .with_detail(format!(
                        "Création dossier asset {_msg_short} impossible : {_msg_error}",
                        _msg_error = user_message::transport_detail(&_msg_error),
                        _msg_short = user_message::transport_detail(&_msg_short)
                    ))
                    .into_transport()
            })?;
        }
        let mut output = fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&out_path)
            .map_err(|e| {
                let _msg_short = (short).to_string();
                let _msg_error = (e).to_string();
                user_message::UserMessage::new(codes::IMPORT_ASSET_CREATE_FAILED)
                    .param(
                        "assetName",
                        user_message::transport_param(_msg_short.clone()),
                    )
                    .param("error", user_message::transport_param(_msg_error.clone()))
                    .with_detail(format!(
                        "Création asset {_msg_short} impossible : {_msg_error}",
                        _msg_error = user_message::transport_detail(&_msg_error),
                        _msg_short = user_message::transport_detail(&_msg_short)
                    ))
                    .into_transport()
            })?;
        std::io::copy(&mut entry, &mut output).map_err(|e| {
            let _msg_short = (short).to_string();
            let _msg_error = (e).to_string();
            user_message::UserMessage::new(codes::IMPORT_ASSET_WRITE_FAILED)
                .param(
                    "assetName",
                    user_message::transport_param(_msg_short.clone()),
                )
                .param("error", user_message::transport_param(_msg_error.clone()))
                .with_detail(format!(
                    "Écriture asset {_msg_short} impossible : {_msg_error}",
                    _msg_error = user_message::transport_detail(&_msg_error),
                    _msg_short = user_message::transport_detail(&_msg_short)
                ))
                .into_transport()
        })?;
        map.insert(short.to_string(), out_path);
    }
    Ok(map)
}

fn extract_zip_thumbnail(zip_path: &Path, dest: &Path) -> Result<Option<PathBuf>, String> {
    let file = fs::File::open(zip_path).map_err(|e| {
        let _msg_error = (e).to_string();
        user_message::UserMessage::new(codes::IMPORT_THUMBNAIL_ZIP_OPEN_FAILED)
            .param("error", user_message::transport_param(_msg_error.clone()))
            .with_detail(format!(
                "Impossible d'ouvrir le ZIP thumbnail : {_msg_error}",
                _msg_error = user_message::transport_detail(&_msg_error)
            ))
            .into_transport()
    })?;
    let mut archive = zip::ZipArchive::new(file).map_err(|e| e.to_string())?;
    for name in &["thumbnail.png", "thumbnail.jpg", "thumbnail.jpeg"] {
        if let Ok(mut entry) = archive.by_name(name) {
            ensure_zip_entry_size("Thumbnail", name, entry.size(), ARCHIVE_MAX_FILE_BYTES)?;
            return write_project_thumbnail(dest, name, &mut entry).map(Some);
        }
    }
    Ok(None)
}

/// Pack thumbnails and catalogue covers share the same isolated project asset path.
pub(crate) fn write_project_thumbnail(
    dest: &Path,
    name: &str,
    input: &mut impl std::io::Read,
) -> Result<PathBuf, String> {
    let file_name = Path::new(name).file_name().unwrap_or_default();
    let thumbnail_dir = dest.join(".story-studio-thumbnail");
    fs::create_dir_all(&thumbnail_dir).map_err(|e| {
        let _msg_error = (e).to_string();
        user_message::UserMessage::new(codes::IMPORT_THUMBNAIL_FOLDER_CREATE_FAILED)
            .param("error", user_message::transport_param(_msg_error.clone()))
            .with_detail(format!(
                "Création dossier thumbnail impossible : {_msg_error}",
                _msg_error = user_message::transport_detail(&_msg_error),
            ))
            .into_transport()
    })?;
    let out_path = thumbnail_dir.join(file_name);
    let mut output = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&out_path)
        .map_err(|e| {
            let _msg_error = (e).to_string();
            user_message::UserMessage::new(codes::IMPORT_THUMBNAIL_CREATE_FAILED)
                .param("error", user_message::transport_param(_msg_error.clone()))
                .with_detail(format!(
                    "Création thumbnail impossible : {_msg_error}",
                    _msg_error = user_message::transport_detail(&_msg_error)
                ))
                .into_transport()
        })?;
    std::io::copy(input, &mut output).map_err(|e| {
        let _msg_error = (e).to_string();
        user_message::UserMessage::new(codes::IMPORT_THUMBNAIL_WRITE_FAILED)
            .param("error", user_message::transport_param(_msg_error.clone()))
            .with_detail(format!(
                "Écriture thumbnail impossible : {_msg_error}",
                _msg_error = user_message::transport_detail(&_msg_error)
            ))
            .into_transport()
    })?;
    Ok(out_path)
}

#[cfg(test)]
pub(crate) fn import_pack_as_advanced_document(
    pack_path: &str,
    assets_dir: &str,
) -> Result<AdvancedAcquisition, String> {
    import_pack_as_advanced_document_with_catalogue(pack_path, assets_dir, None)
}

#[cfg(test)]
mod tests {
    use super::{
        classify_pack_editability, decode_imported_pack, extract_all_zip_assets,
        extract_zip_thumbnail, graph_projection_is_authoring_compatible,
        project_from_imported_entries, read_story_json_from_zip, unpack_zip_to_entries,
        unpack_zip_to_entries_unchecked,
    };
    use crate::support::user_message::MessageTransportAssertions as _;
    use crate::support::user_message::{self, codes};
    use std::fs;
    use std::io::Write;
    use std::path::{Path, PathBuf};

    /// La frontière d'import rend le document **et** le contexte de sa
    /// conversion, y compris quand le ZIP vient du cache.
    ///
    /// Sans ce raccord, la relecture du ZIP produit par une projection FS
    /// reclassait le pack en `imported-studio` : plus de quadrillage d'éditeur,
    /// plus de provenance native, et la qualification `UNTESTED` de
    /// `version:256` disparaissait alors que la valeur, elle, restait intacte.
    #[test]
    fn a_cached_fs_conversion_still_delivers_its_context_at_the_import_frontier() {
        use crate::native_pack::{
            DocumentOrigin, InteroperabilityStatus, PackIdentityOrigin, ValueOrigin,
        };
        use crate::support::fs_pack_reader::fs_fixtures::{
            write_dialect_fixture_pack, DIALECT_PACK_UUID,
        };
        use crate::support::imported_pack::ensure_studio_pack_zip_from_dir;

        let dir = temp_dir("fs_conversion_context_frontier");
        let pack_dir = dir.join(DIALECT_PACK_UUID);
        let cache_dir = dir.join(crate::support::imported_pack::IMPORTED_PACK_CACHE_DIR);
        write_dialect_fixture_pack(&pack_dir);
        let ni_path = pack_dir.join("ni");
        let mut ni = fs::read(&ni_path).expect("read node index");
        ni[2..4].copy_from_slice(&256_i16.to_le_bytes());
        fs::write(&ni_path, ni).expect("write node index version");

        let mut contexts = Vec::new();
        for pass in ["conversion", "cache", "frontend-path"] {
            let imported = ensure_studio_pack_zip_from_dir(
                pack_dir.to_str().expect("pack path utf8"),
                &cache_dir,
            )
            .unwrap_or_else(|error| panic!("{pass} : {error}"));
            // La commande Tauri rend uniquement un chemin à l'interface.
            let imported = if pass == "frontend-path" {
                super::ensure_studio_pack_zip(imported.zip_path.to_str().expect("zip path utf8"))
                    .expect("réouverture du chemin transmis par l'interface")
            } else {
                imported
            };
            let story_json = read_story_json_from_zip(&imported.zip_path)
                .unwrap_or_else(|error| panic!("{pass} : {error}"));
            let decoded = decode_imported_pack(&imported, &story_json)
                .unwrap_or_else(|error| panic!("{pass} : {error}"));

            assert_eq!(
                decoded.context.document_origin,
                DocumentOrigin::ImportedFs,
                "{pass}"
            );
            assert_eq!(
                decoded.context.default_value_origin,
                ValueOrigin::SourceNativeDerived,
                "{pass}"
            );
            assert_eq!(
                decoded.document.version.value().copied(),
                Some(256),
                "{pass}"
            );
            assert!(
                !decoded.context.editor_positions.is_empty(),
                "{pass} : le quadrillage de projection doit rester disponible"
            );
            assert!(
                decoded
                    .context
                    .editor_positions
                    .iter()
                    .all(|position| { position.origin == ValueOrigin::ProjectionDerived }),
                "{pass}"
            );
            assert!(
                decoded
                    .context
                    .export_qualifications
                    .iter()
                    .any(|qualification| {
                        qualification.dimension == "studio-export-version"
                            && qualification.path == "/version"
                            && qualification.status == InteroperabilityStatus::Untested
                    }),
                "{pass} : version:256 reste UNTESTED en sortie Studio"
            );
            assert_eq!(
                decoded.context.pack_identity.origin,
                PackIdentityOrigin::FsEntryStage,
                "{pass}"
            );
            assert_eq!(
                decoded.context.pack_identity.value.as_deref(),
                Some(DIALECT_PACK_UUID),
                "{pass}"
            );
            contexts.push(decoded.context);
        }

        // Les chemins d'ancrage portent les UUID tirés à la conversion : deux
        // contextes égaux prouvent que la seconde passe a bien relu le cache
        // sans reconvertir, et qu'elle en restitue exactement le contexte.
        assert_eq!(contexts[0], contexts[1]);
        assert_eq!(contexts[0], contexts[2]);

        fs::remove_dir_all(dir).expect("cleanup frontier fixture");
    }

    #[test]
    fn hierarchical_graph_projection_is_authoring_compatible() {
        assert!(graph_projection_is_authoring_compatible(true, 0, 0));
        assert!(!graph_projection_is_authoring_compatible(true, 1, 0));
        assert!(!graph_projection_is_authoring_compatible(true, 0, 1));
        assert!(graph_projection_is_authoring_compatible(false, 1, 1));
    }

    fn temp_dir(name: &str) -> PathBuf {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        std::env::temp_dir().join(format!(
            "story_studio_editability_test_{}_{}_{}",
            name,
            std::process::id(),
            nanos
        ))
    }

    fn write_zip(path: &Path, entries: &[(&str, &[u8])]) {
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).expect("create zip parent");
        }
        let file = fs::File::create(path).expect("create zip");
        let mut writer = zip::ZipWriter::new(file);
        let options = zip::write::SimpleFileOptions::default()
            .compression_method(zip::CompressionMethod::Stored);
        for (name, bytes) in entries {
            writer.start_file(*name, options).expect("start zip file");
            writer.write_all(bytes).expect("write zip file");
        }
        writer.finish().expect("finish zip");
    }

    fn write_story_zip(path: &Path, story: &serde_json::Value) {
        let raw = serde_json::to_vec(story).expect("serialize story");
        write_zip(
            path,
            &[
                ("story.json", raw.as_slice()),
                ("assets/root.mp3", b"root"),
                ("assets/cover.png", b"cover"),
                ("assets/item.mp3", b"item"),
                ("assets/item.png", b"item-image"),
                ("assets/story.mp3", b"story"),
                ("assets/extra.mp3", b"extra"),
            ],
        );
    }

    /// L'acquisition avancée traverse la **vraie** frontière de
    /// conversion, pour les deux provenances.
    ///
    /// Un pack FS relu comme une simple copie JSON repartirait en
    /// `imported-studio` : le test compare donc le payload acquis au contexte
    /// que la frontière produit avant initialisation, et vérifie que seule
    /// l'identité peut différer. Le ZIP STUdio, lui, garde son identité source
    /// bit-à-bit et ne fait tirer aucun UUID.
    #[test]
    fn advanced_acquisition_keeps_each_provenance_and_generates_at_most_once() {
        use crate::native_pack::persistence::decode_authoring_payload;
        use crate::native_pack::{DocumentOrigin, PackIdentityOrigin, ValueOrigin};
        use crate::support::fs_pack_reader::fs_fixtures::{
            write_dialect_fixture_pack, DIALECT_PACK_UUID,
        };
        use crate::support::imported_pack::ensure_studio_pack_zip_from_dir;

        let dir = temp_dir("advanced_acquisition_frontier");
        let cache_dir = dir.join(crate::support::imported_pack::IMPORTED_PACK_CACHE_DIR);
        let pack_dir = dir.join(DIALECT_PACK_UUID);
        write_dialect_fixture_pack(&pack_dir);

        let mut drawn = Vec::new();
        let mut identities = || {
            let value = uuid::Uuid::from_u128(
                0xd1_0000_0000_4000_8000_0000_0000_0000 | drawn.len() as u128,
            );
            drawn.push(value);
            value
        };

        // Pack FS : deux passes, dont une servie par le cache de conversion.
        let mut acquired = Vec::new();
        for pass in ["conversion", "cache"] {
            let imported = ensure_studio_pack_zip_from_dir(
                pack_dir.to_str().expect("pack path utf8"),
                &cache_dir,
            )
            .unwrap_or_else(|error| panic!("{pass} : {error}"));
            let story_json = read_story_json_from_zip(&imported.zip_path)
                .unwrap_or_else(|error| panic!("{pass} : {error}"));
            let before = decode_imported_pack(&imported, &story_json)
                .unwrap_or_else(|error| panic!("{pass} : {error}"));

            let acquisition = super::advanced_document_from_imported_pack(
                &imported,
                &dir.join(format!("assets-{pass}")),
                &mut identities,
            )
            .unwrap_or_else(|error| panic!("{pass} : {error}"));
            let payload = acquisition.payload;
            let reopened = decode_authoring_payload(&payload)
                .unwrap_or_else(|error| panic!("{pass} : {error}"));

            assert_eq!(
                reopened.context.document_origin,
                DocumentOrigin::ImportedFs,
                "{pass}"
            );
            assert_eq!(
                reopened.context.pack_identity.origin,
                PackIdentityOrigin::FsEntryStage,
                "{pass} : l'entrée FS reste l'identité, sans génération"
            );
            assert_eq!(
                reopened.context.pack_identity.value.as_deref(),
                Some(DIALECT_PACK_UUID),
                "{pass}"
            );
            // Provenance et layout séparé identiques à l'avant-initialisation.
            assert_eq!(reopened.context, before.context, "{pass}");
            assert!(
                reopened
                    .context
                    .editor_positions
                    .iter()
                    .all(|position| position.origin == ValueOrigin::ProjectionDerived),
                "{pass} : le quadrillage reste hors du document"
            );
            assert!(
                reopened
                    .document
                    .stage_nodes
                    .iter()
                    .all(|stage| stage.position.is_absent()),
                "{pass}"
            );
            acquired.push(payload);
        }
        assert_eq!(
            acquired[0], acquired[1],
            "cache et conversion : même payload"
        );
        assert!(drawn.is_empty(), "aucune identité générée pour un pack FS");

        // ZIP STUdio : identité source bridge-compatible, conservée telle quelle.
        let entry = "0F9C2A411D3E4A8B9C772F5B6E10AB34";
        let zip_path = dir.join("studio.zip");
        write_story_zip(
            &zip_path,
            &serde_json::json!({
                "format": "v1", "version": 1, "title": "Pack STUdio",
                "stageNodes": [{
                    "uuid": entry, "squareOne": true,
                    "audio": "story.mp3", "image": "cover.png",
                    "controlSettings": {"wheel": false, "ok": true, "home": false,
                        "pause": false, "autoplay": false},
                    "okTransition": {"actionNode": "menu", "optionIndex": 0},
                    "homeTransition": null
                }],
                "actionNodes": [{"id": "menu", "options": [entry]}]
            }),
        );
        let acquired = super::import_pack_as_advanced_document(
            zip_path.to_str().expect("zip utf8"),
            dir.join("assets-studio")
                .to_str()
                .expect("assets path utf8"),
        )
        .expect("acquisition STUdio");
        let studio = decode_authoring_payload(&acquired.payload).expect("réouverture STUdio");
        assert_eq!(
            studio.context.document_origin,
            DocumentOrigin::ImportedStudio
        );
        assert_eq!(
            studio.context.pack_identity.origin,
            PackIdentityOrigin::SquareOneStage
        );
        assert_eq!(studio.context.pack_identity.value.as_deref(), Some(entry));
        assert_eq!(studio.document.stage_nodes[0].uuid, entry);

        fs::remove_dir_all(dir).expect("cleanup advanced acquisition fixture");
    }

    /// L'acquisition produit **toutes** les liaisons du document, et
    /// seulement elles.
    ///
    /// Le pack porte trois cas à distinguer : deux audios homonymes
    /// par leur rôle mais distincts par leurs octets, une image partagée par
    /// deux Stages, et une référence dont l'archive ne contient pas le fichier.
    /// Un quatrième asset présent dans le ZIP mais référencé par personne ne
    /// doit produire aucune liaison : la liste vient du document, pas du
    /// dossier. Le média absent garde son chemin — sans lui, il ne serait ni
    /// retrouvable ni remplaçable — mais une référence qui remonterait hors du
    /// dossier d'extraction reste liée **sans** chemin : la référence d'un pack
    /// est une donnée, jamais une autorisation de désigner ailleurs.
    #[test]
    fn advanced_acquisition_binds_every_referenced_asset_and_only_those() {
        use crate::native_pack::persistence::MediaBindingStatus;

        let dir = temp_dir("advanced_acquisition_bindings");
        let zip_path = dir.join("medias.zip");
        let assets_dir = dir.join("assets");
        let stage_a = "1A9C2A411D3E4A8B9C772F5B6E10AB34";
        let stage_b = "2B9C2A411D3E4A8B9C772F5B6E10AB34";
        let stage_c = "3C9C2A411D3E4A8B9C772F5B6E10AB34";
        let stage_d = "4D9C2A411D3E4A8B9C772F5B6E10AB34";
        write_zip(
            &zip_path,
            &[
                (
                    "story.json",
                    serde_json::to_vec(&serde_json::json!({
                        "format": "v1", "version": 1, "title": "Pack médias",
                        "stageNodes": [
                            {"uuid": stage_a, "squareOne": true,
                             "audio": "voix-a.mp3", "image": "commune.png",
                             "controlSettings": {"wheel": false, "ok": true, "home": false,
                                 "pause": false, "autoplay": false},
                             "okTransition": {"actionNode": "menu", "optionIndex": 0},
                             "homeTransition": null},
                            {"uuid": stage_b,
                             "audio": "voix-b.mp3", "image": "commune.png",
                             "controlSettings": {"wheel": false, "ok": true, "home": false,
                                 "pause": false, "autoplay": false},
                             "okTransition": {"actionNode": "menu", "optionIndex": 0},
                             "homeTransition": null},
                            {"uuid": stage_c,
                             "audio": "absent.mp3",
                             "controlSettings": {"wheel": false, "ok": true, "home": false,
                                 "pause": false, "autoplay": false},
                             "okTransition": {"actionNode": "menu", "optionIndex": 0},
                             "homeTransition": null},
                            {"uuid": stage_d,
                             "audio": "../evasion.mp3",
                             "controlSettings": {"wheel": false, "ok": true, "home": false,
                                 "pause": false, "autoplay": false},
                             "okTransition": {"actionNode": "menu", "optionIndex": 0},
                             "homeTransition": null}
                        ],
                        "actionNodes": [
                            {"id": "menu", "options": [stage_a, stage_b, stage_c, stage_d]}
                        ]
                    }))
                    .expect("serialize story")
                    .as_slice(),
                ),
                ("assets/voix-a.mp3", b"octets de A"),
                ("assets/voix-b.mp3", b"octets de B, differents"),
                ("assets/commune.png", b"image partagee"),
                ("assets/inutilise.mp3", b"jamais reference"),
            ],
        );

        let acquired = super::import_pack_as_advanced_document(
            zip_path.to_str().expect("zip utf8"),
            assets_dir.to_str().expect("assets utf8"),
        )
        .expect("acquisition du pack média");

        assert_eq!(
            acquired
                .media_bindings
                .iter()
                .map(|binding| (binding.asset_ref.as_str(), binding.status))
                .collect::<Vec<_>>(),
            vec![
                ("voix-a.mp3", MediaBindingStatus::Resolved),
                ("commune.png", MediaBindingStatus::Resolved),
                ("voix-b.mp3", MediaBindingStatus::Resolved),
                ("absent.mp3", MediaBindingStatus::Missing),
                ("../evasion.mp3", MediaBindingStatus::Missing),
            ],
            "ordre du document, image partagée liée une fois, asset inutilisé absent"
        );

        for (asset_ref, bytes) in [
            ("voix-a.mp3", b"octets de A".as_slice()),
            ("voix-b.mp3", b"octets de B, differents".as_slice()),
            ("commune.png", b"image partagee".as_slice()),
        ] {
            let binding = acquired
                .media_bindings
                .iter()
                .find(|binding| binding.asset_ref == asset_ref)
                .expect("liaison présente");
            let path = binding.path.as_deref().expect("chemin résolu");
            assert_eq!(
                fs::read(path).expect("média lisible"),
                bytes,
                "{asset_ref} : les octets du pack sont ceux du disque"
            );
        }

        let missing = acquired
            .media_bindings
            .iter()
            .find(|binding| binding.asset_ref == "absent.mp3")
            .expect("liaison du média absent");
        assert_eq!(
            missing.path.as_deref(),
            Some(crate::support::paths::path_for_frontend(assets_dir.join("absent.mp3")).as_str()),
            "un média absent garde le chemin qu'il aurait eu"
        );
        assert!(
            !assets_dir.join("absent.mp3").exists(),
            "et ce chemin ne fabrique aucun fichier"
        );
        assert!(
            assets_dir.join("inutilise.mp3").exists(),
            "l'asset non référencé est extrait mais reste sans liaison"
        );

        let escaping = acquired
            .media_bindings
            .iter()
            .find(|binding| binding.asset_ref == "../evasion.mp3")
            .expect("liaison de la référence hors dossier");
        assert_eq!(
            escaping.path, None,
            "une référence qui remonterait hors du dossier reste liée, sans chemin"
        );

        fs::remove_dir_all(dir).expect("cleanup advanced bindings fixture");
    }

    #[test]
    fn asset_extraction_rejects_case_collisions_portably() {
        let dir = temp_dir("asset_case_collision");
        let zip_path = dir.join("pack.zip");
        let output_dir = dir.join("out");
        fs::create_dir_all(&output_dir).expect("create output");
        write_zip(
            &zip_path,
            &[
                ("assets/Été/Voice.mp3", b"upper"),
                ("assets/E\u{301}té/voice.mp3", b"lower"),
            ],
        );

        let error =
            extract_all_zip_assets(&zip_path, &output_dir).expect_err("collision must fail");
        assert!(error.contains_any_code(&[codes::IMPORT_ASSET_NAME_COLLISION]));

        fs::remove_dir_all(dir).expect("cleanup");
    }

    #[test]
    fn root_thumbnail_does_not_overwrite_asset_with_same_name() {
        let dir = temp_dir("thumbnail_asset_collision");
        let zip_path = dir.join("pack.zip");
        let output_dir = dir.join("out");
        fs::create_dir_all(&output_dir).expect("create output");
        write_zip(
            &zip_path,
            &[
                ("thumbnail.png", b"root-thumbnail"),
                ("assets/thumbnail.png", b"asset-thumbnail"),
            ],
        );

        let assets = extract_all_zip_assets(&zip_path, &output_dir).expect("extract assets");
        let thumbnail = extract_zip_thumbnail(&zip_path, &output_dir)
            .expect("extract root thumbnail")
            .expect("thumbnail path");
        let asset = assets.get("thumbnail.png").expect("asset thumbnail");

        assert_ne!(thumbnail, *asset);
        assert_eq!(
            fs::read(&thumbnail).expect("read root thumbnail"),
            b"root-thumbnail"
        );
        assert_eq!(
            fs::read(asset).expect("read asset thumbnail"),
            b"asset-thumbnail"
        );

        fs::remove_dir_all(dir).expect("cleanup");
    }

    fn write_story_zip_with_assets(path: &Path, story: &serde_json::Value, assets: &[&str]) {
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).expect("create zip parent");
        }
        let file = fs::File::create(path).expect("create zip");
        let mut writer = zip::ZipWriter::new(file);
        let options = zip::write::SimpleFileOptions::default()
            .compression_method(zip::CompressionMethod::Stored);
        let raw = serde_json::to_vec(story).expect("serialize story");
        writer
            .start_file("story.json", options)
            .expect("start story");
        writer.write_all(&raw).expect("write story");
        for asset in assets {
            writer
                .start_file(format!("assets/{asset}"), options)
                .expect("start asset");
            writer.write_all(asset.as_bytes()).expect("write asset");
        }
        writer.finish().expect("finish zip");
    }

    fn write_story_zip_raw_with_assets(path: &Path, story: &str, assets: &[&str]) {
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).expect("create zip parent");
        }
        let file = fs::File::create(path).expect("create zip");
        let mut writer = zip::ZipWriter::new(file);
        let options = zip::write::SimpleFileOptions::default()
            .compression_method(zip::CompressionMethod::Stored);
        writer
            .start_file("story.json", options)
            .expect("start story");
        writer.write_all(story.as_bytes()).expect("write story");
        for asset in assets {
            writer
                .start_file(format!("assets/{asset}"), options)
                .expect("start asset");
            writer.write_all(asset.as_bytes()).expect("write asset");
        }
        writer.finish().expect("finish zip");
    }

    #[test]
    fn proposed_pack_names_preserve_authored_titles_and_all_graph_fields() {
        let dir = temp_dir("proposed_pack_names");
        let mut story = editable_story_json();
        story.as_object_mut().expect("object").remove("title");
        let zip = dir.join("untitled.zip");
        write_story_zip(&zip, &story);
        let path = zip.to_str().expect("utf8");
        let legacy =
            unpack_zip_to_entries_unchecked(path, dir.join("legacy").to_str().expect("utf8"))
                .expect("legacy import");
        assert_eq!(legacy["title"], "");
        for name in ["Imported audiobook", "Audiolibro importato"] {
            let result = super::unpack_zip_to_entries_unchecked_named(
                path,
                dir.join(name).to_str().expect("utf8"),
                Some(name),
            )
            .expect("named import");
            assert_eq!(result["title"], name);
            // Seuls les noms proposés et la racine physique de l’extraction diffèrent.
            let from = serde_json::to_string(&super::path_for_frontend(dir.join(name))).unwrap();
            let to = serde_json::to_string(&super::path_for_frontend(dir.join("legacy"))).unwrap();
            let entries = serde_json::to_string(&result["entries"])
                .expect("entries")
                .replace(&from[1..from.len() - 1], &to[1..to.len() - 1]);
            let mut expected = legacy["entries"].clone();
            expected[0]["name"] = serde_json::json!(name);
            assert_eq!(
                serde_json::from_str::<serde_json::Value>(&entries).expect("normalized paths"),
                expected
            );
        }
        story["title"] = serde_json::json!("Titre auteur");
        let authored = dir.join("authored.zip");
        write_story_zip(&authored, &story);
        let result = super::unpack_zip_to_entries_unchecked_named(
            authored.to_str().expect("utf8"),
            dir.join("authored-out").to_str().expect("utf8"),
            Some("Imported audiobook"),
        )
        .expect("authored import");
        assert_eq!(result["title"], "Titre auteur");
        fs::remove_dir_all(dir).expect("cleanup");
    }

    /// L'ouverture dans l'éditeur graphe n'invente aucun titre : un pack sans
    /// titre reste sans titre dans le document comme dans la source de fidélité,
    /// et donc à l'export. Aucun nom par défaut, localisé ou non, n'y est écrit.
    #[test]
    fn advanced_acquisition_of_untitled_pack_injects_no_default_name() {
        use crate::native_pack::persistence::decode_authoring_payload;
        let dir = temp_dir("advanced_untitled_no_name");
        let mut story = editable_story_json();
        story.as_object_mut().expect("object").remove("title");
        let zip = dir.join("untitled.zip");
        write_story_zip(&zip, &story);
        let acquisition = super::import_pack_as_advanced_document(
            zip.to_str().expect("utf8"),
            dir.join("advanced").to_str().expect("utf8"),
        )
        .expect("advanced import");
        let decoded = decode_authoring_payload(&acquisition.payload).expect("payload");
        assert_eq!(decoded.document.title, crate::native_pack::Presence::Absent);
        let raw = serde_json::to_value(&decoded.document).expect("serialize");
        assert!(!raw
            .as_object()
            .expect("document object")
            .contains_key("title"));
        assert_eq!(raw["stageNodes"], story["stageNodes"]);
        assert_eq!(raw["actionNodes"], story["actionNodes"]);
        fs::remove_dir_all(dir).expect("cleanup");
    }

    #[test]
    fn studio_title_markers_are_missing_in_both_editors() {
        use crate::native_pack::persistence::decode_authoring_payload;
        let dir = temp_dir("studio_names");
        let mut story = editable_story_json();
        story["title"] = "MISSING_PACK_TITLE".into();
        story["stageNodes"][0]["name"] = "My MISSING NAME".into();
        story["stageNodes"][1]["name"] = "MISSING_NAME".into();
        story["stageNodes"][2]["name"] = "MISSING NAME 2".into();
        story["actionNodes"][0]["name"] = "MISSING_NAME 12".into();
        story["actionNodes"][1]["name"] = "Missing Name".into();
        let zip = dir.join("stories.zip");
        write_story_zip(&zip, &story);
        let path = zip.to_str().unwrap();
        let menus =
            unpack_zip_to_entries_unchecked(path, dir.join("menus").to_str().unwrap()).unwrap();
        assert_eq!(menus["title"], "");
        assert!(!menus["entries"].to_string().contains("MISSING_NAME"));
        let graph =
            super::import_pack_as_advanced_document(path, dir.join("graph").to_str().unwrap())
                .unwrap();
        let doc = serde_json::to_value(decode_authoring_payload(&graph.payload).unwrap().document)
            .unwrap();
        assert!(doc["title"].is_null());
        assert_eq!(doc["stageNodes"][0]["name"], "My MISSING NAME");
        assert!(doc["stageNodes"][1]["name"].is_null());
        assert!(doc["stageNodes"][2]["name"].is_null());
        assert!(doc["actionNodes"][0]["name"].is_null());
        assert_eq!(doc["actionNodes"][1]["name"], "Missing Name");
    }

    fn editable_story_json() -> serde_json::Value {
        serde_json::json!({
            "title": "Pack editable",
            "version": 1,
            "description": "",
            "format": "v1",
            "nightModeAvailable": false,
            "stageNodes": [
                {
                    "uuid": "cover", "name": "Cover", "type": "stage", "squareOne": true,
                    "audio": "root.mp3", "image": "cover.png",
                    "controlSettings": { "wheel": true, "ok": true, "home": false, "pause": false, "autoplay": false },
                    "okTransition": { "actionNode": "root-action", "optionIndex": 0 },
                    "homeTransition": null
                },
                {
                    "uuid": "title", "name": "Titre", "type": "stage", "squareOne": false,
                    "audio": "item.mp3", "image": "item.png",
                    "controlSettings": { "wheel": true, "ok": true, "home": true, "pause": false, "autoplay": false },
                    "okTransition": { "actionNode": "play-action", "optionIndex": 0 },
                    "homeTransition": null
                },
                {
                    "uuid": "play", "name": "Lecture", "type": "stage", "squareOne": false,
                    "audio": "story.mp3", "image": null,
                    "controlSettings": { "wheel": false, "ok": false, "home": true, "pause": true, "autoplay": false },
                    "okTransition": null,
                    "homeTransition": { "actionNode": "root-action", "optionIndex": 0 }
                }
            ],
            "actionNodes": [
                { "id": "root-action", "name": "Root", "options": ["title"] },
                { "id": "play-action", "name": "Play", "options": ["play"] }
            ]
        })
    }

    #[test]
    fn product_import_observes_duplicate_root_members_before_value_parsing() {
        let dir = temp_dir("duplicate_root_product_path");
        let zip_path = dir.join("pack.zip");
        let output_dir = dir.join("out");
        let raw = serde_json::to_string(&editable_story_json()).expect("serialize fixture");
        let raw = raw.replacen(
            r#""title":"Pack editable""#,
            r#""title":"écartée","title":"retenue""#,
            1,
        );
        assert!(raw.contains(r#""title":"écartée","title":"retenue""#));
        write_story_zip_raw_with_assets(
            &zip_path,
            &raw,
            &["root.mp3", "cover.png", "item.mp3", "item.png", "story.mp3"],
        );

        let report = classify_pack_editability(zip_path.to_str().expect("utf8")).expect("report");
        let diagnostic = report
            .import_diagnostics
            .iter()
            .find(|diagnostic| diagnostic.path == "/title")
            .expect("duplicate warning in product report");
        assert_eq!(
            diagnostic.retained,
            crate::native_pack::Presence::from_json(serde_json::json!("retenue"))
        );
        assert_eq!(diagnostic.discarded, vec![serde_json::json!("écartée")]);

        let unpacked = unpack_zip_to_entries_unchecked(
            zip_path.to_str().expect("utf8"),
            output_dir.to_str().expect("utf8"),
        )
        .expect("product unpack");
        assert_eq!(unpacked["title"], serde_json::json!("retenue"));
        assert!(unpacked["importDiagnostics"]
            .as_array()
            .is_some_and(|items| items.iter().any(|item| item["path"] == "/title")));

        fs::remove_dir_all(dir).ok();
    }

    #[test]
    fn product_import_rejects_an_incomplete_transition_with_a_precise_diagnostic() {
        let dir = temp_dir("incomplete_transition_product_path");
        let zip_path = dir.join("pack.zip");
        let mut story = editable_story_json();
        story["stageNodes"][0]["okTransition"] = serde_json::json!({ "actionNode": "root-action" });
        write_story_zip_with_assets(
            &zip_path,
            &story,
            &["root.mp3", "cover.png", "item.mp3", "item.png", "story.mp3"],
        );

        let report = classify_pack_editability(zip_path.to_str().expect("utf8")).expect("report");
        assert!(!report.authoring_editable);
        assert!(!report.read_only_inspectable);
        assert!(report.import_diagnostics.iter().any(|diagnostic| {
            diagnostic.code == "transition-missing-option-index"
                && diagnostic.path.contains("/okTransition")
        }));

        let error = unpack_zip_to_entries_unchecked(
            zip_path.to_str().expect("utf8"),
            dir.join("out").to_str().expect("utf8"),
        )
        .expect_err("incomplete transition must be rejected before projection");
        assert!(error.contains("transition-missing-option-index"), "{error}");

        fs::remove_dir_all(dir).ok();
    }

    fn nested_menu_story_json(depth: usize) -> serde_json::Value {
        let selection_controls = serde_json::json!({
            "wheel": true, "ok": true, "home": true, "pause": false, "autoplay": false
        });
        let mut stages = vec![serde_json::json!({
            "uuid": "cover", "name": "Cover", "type": "stage", "squareOne": true,
            "audio": "root.mp3", "image": "cover.png",
            "controlSettings": selection_controls,
            "okTransition": { "actionNode": "root-action", "optionIndex": 0 },
            "homeTransition": null
        })];
        let mut actions = vec![serde_json::json!({
            "id": "root-action", "name": "Racine", "options": ["menu-1"]
        })];

        for level in 1..=depth {
            let stage_id = format!("menu-{level}");
            let action_id = format!("menu-{level}-action");
            let next_id = if level == depth {
                "title".to_string()
            } else {
                format!("menu-{}", level + 1)
            };
            let side_id = format!("side-{level}");
            stages.push(serde_json::json!({
                "uuid": stage_id, "name": format!("Dossier {level}"), "type": "stage",
                "squareOne": false, "audio": "menu.mp3", "image": "menu.png",
                "controlSettings": selection_controls,
                "okTransition": { "actionNode": action_id, "optionIndex": 0 },
                "homeTransition": null
            }));
            stages.push(serde_json::json!({
                "uuid": side_id, "name": format!("Histoire sœur {level}"), "type": "stage",
                "squareOne": false, "audio": "story.mp3", "image": "item.png",
                "controlSettings": {
                    "wheel": false, "ok": false, "home": true, "pause": true, "autoplay": false
                },
                "okTransition": null, "homeTransition": null
            }));
            actions.push(serde_json::json!({
                "id": action_id, "name": format!("Choix {level}"), "options": [side_id, next_id]
            }));
        }

        let return_action = if depth == 1 {
            "root-action".to_string()
        } else {
            format!("menu-{}-action", depth - 1)
        };
        stages.extend([
            serde_json::json!({
                "uuid": "title", "name": "Titre", "type": "stage", "squareOne": false,
                "audio": "item.mp3", "image": "item.png",
                "controlSettings": selection_controls,
                "okTransition": { "actionNode": "play-action", "optionIndex": 0 },
                "homeTransition": { "actionNode": return_action, "optionIndex": 0 }
            }),
            serde_json::json!({
                "uuid": "play", "name": "Lecture", "type": "stage", "squareOne": false,
                "audio": "story.mp3", "image": null,
                "controlSettings": {
                    "wheel": false, "ok": false, "home": true, "pause": true, "autoplay": false
                },
                "okTransition": null,
                "homeTransition": { "actionNode": return_action, "optionIndex": 0 }
            }),
        ]);
        actions.push(serde_json::json!({
            "id": "play-action", "name": "Lecture", "options": ["play"]
        }));

        serde_json::json!({
            "title": "Profondeur importée",
            "version": 1,
            "description": "",
            "format": "v1",
            "nightModeAvailable": false,
            "stageNodes": stages,
            "actionNodes": actions
        })
    }

    fn nested_menu_assets() -> [&'static str; 7] {
        [
            "root.mp3",
            "cover.png",
            "menu.mp3",
            "menu.png",
            "item.mp3",
            "item.png",
            "story.mp3",
        ]
    }

    #[test]
    fn sixty_two_imported_folders_stay_simulable_but_read_only() {
        let observed = crate::domain::project_limits::max_menu_depth() + 1;
        let story = nested_menu_story_json(observed);
        let imported =
            super::walk_story_doc_to_entries(&story, &super::presence_faithful_asset_map(&story))
                .expect("projection authoring");
        let project = project_from_imported_entries(&imported, "Profondeur importée")
            .expect("projet projeté");
        let diagnostic = crate::domain::project_limits::project_menu_depth_diagnostic(&project)
            .expect_err("la projection doit conserver les 62 niveaux");
        assert_eq!(diagnostic.observed_depth, observed);

        let dir = temp_dir("depth_62_read_only");
        let zip_path = dir.join("depth-62.zip");
        write_story_zip_with_assets(&zip_path, &story, &nested_menu_assets());
        let report =
            classify_pack_editability(zip_path.to_str().expect("utf8")).expect("verdict d'import");
        assert!(!report.authoring_editable);
        assert!(report.read_only_inspectable);
        assert_eq!(
            report.reason,
            crate::domain::project_limits::project_menu_depth_error(observed)
        );

        fs::remove_dir_all(dir).expect("cleanup");
    }

    fn nested_next_story_night_mode_story_json() -> serde_json::Value {
        let selection_controls = serde_json::json!({
            "wheel": true, "ok": true, "home": true, "pause": false, "autoplay": false
        });
        let playback_controls = serde_json::json!({
            "wheel": false, "ok": false, "home": true, "pause": true, "autoplay": true
        });
        let night_controls = serde_json::json!({
            "wheel": false, "ok": true, "home": true, "pause": false, "autoplay": false
        });
        serde_json::json!({
            "title": "0.9.3 nested night fallback",
            "version": 1,
            "description": "",
            "format": "v1",
            "nightModeAvailable": true,
            "stageNodes": [
                {
                    "uuid": "root", "name": "Racine", "type": "stage", "squareOne": true,
                    "audio": "root.mp3", "image": "cover.png",
                    "controlSettings": selection_controls,
                    "okTransition": { "actionNode": "root-action", "optionIndex": 0 },
                    "homeTransition": null
                },
                {
                    "uuid": "outer-menu", "name": "Menu principal", "type": "stage", "squareOne": false,
                    "audio": "menu.mp3", "image": "menu.png",
                    "controlSettings": selection_controls,
                    "okTransition": { "actionNode": "outer-action", "optionIndex": 0 },
                    "homeTransition": null
                },
                {
                    "uuid": "menu-a", "name": "Menu A", "type": "stage", "squareOne": false,
                    "audio": "menu.mp3", "image": "menu.png",
                    "controlSettings": selection_controls,
                    "okTransition": { "actionNode": "menu-a-action", "optionIndex": 0 },
                    "homeTransition": { "actionNode": "root-action", "optionIndex": 0 }
                },
                {
                    "uuid": "menu-b", "name": "Menu B", "type": "stage", "squareOne": false,
                    "audio": "menu.mp3", "image": "menu.png",
                    "controlSettings": selection_controls,
                    "okTransition": { "actionNode": "menu-b-action", "optionIndex": 0 },
                    "homeTransition": { "actionNode": "root-action", "optionIndex": 0 }
                },
                {
                    "uuid": "story-a1", "name": "A1", "type": "stage", "squareOne": false,
                    "audio": "title.mp3", "image": "title.png",
                    "controlSettings": selection_controls,
                    "okTransition": { "actionNode": "story-a1-title-action", "optionIndex": 0 },
                    "homeTransition": { "actionNode": "menu-a-home-action", "optionIndex": 0 }
                },
                {
                    "uuid": "story-a1-play", "name": "Histoire A1", "type": "stage", "squareOne": false,
                    "audio": "story.mp3", "image": null,
                    "controlSettings": playback_controls,
                    "okTransition": { "actionNode": "story-a1-play-action", "optionIndex": 0 },
                    "homeTransition": { "actionNode": "menu-a-home-action", "optionIndex": 0 }
                },
                {
                    "uuid": "story-a1-night", "name": "nightStage", "type": "stage", "squareOne": false,
                    "audio": "night.mp3", "image": null,
                    "controlSettings": night_controls,
                    "okTransition": { "actionNode": "story-a1-night-action", "optionIndex": 0 },
                    "homeTransition": null
                },
                {
                    "uuid": "story-a2", "name": "A2", "type": "stage", "squareOne": false,
                    "audio": "title.mp3", "image": "title.png",
                    "controlSettings": selection_controls,
                    "okTransition": { "actionNode": "story-a2-title-action", "optionIndex": 0 },
                    "homeTransition": { "actionNode": "menu-a-home-action", "optionIndex": 0 }
                },
                {
                    "uuid": "story-a2-play", "name": "Histoire A2", "type": "stage", "squareOne": false,
                    "audio": "story.mp3", "image": null,
                    "controlSettings": playback_controls,
                    "okTransition": { "actionNode": "terminal-night-entry-action", "optionIndex": 0 },
                    "homeTransition": { "actionNode": "menu-a-home-action", "optionIndex": 0 }
                },
                {
                    "uuid": "story-b1", "name": "B1", "type": "stage", "squareOne": false,
                    "audio": "title.mp3", "image": "title.png",
                    "controlSettings": selection_controls,
                    "okTransition": { "actionNode": "story-b1-title-action", "optionIndex": 0 },
                    "homeTransition": { "actionNode": "menu-b-home-action", "optionIndex": 0 }
                },
                {
                    "uuid": "story-b1-play", "name": "Histoire B1", "type": "stage", "squareOne": false,
                    "audio": "story.mp3", "image": null,
                    "controlSettings": playback_controls,
                    "okTransition": { "actionNode": "story-b1-play-action", "optionIndex": 0 },
                    "homeTransition": { "actionNode": "menu-b-home-action", "optionIndex": 0 }
                },
                {
                    "uuid": "story-b1-night", "name": "nightStage", "type": "stage", "squareOne": false,
                    "audio": "night.mp3", "image": null,
                    "controlSettings": night_controls,
                    "okTransition": { "actionNode": "story-b1-night-action", "optionIndex": 0 },
                    "homeTransition": null
                },
                {
                    "uuid": "story-b2", "name": "B2", "type": "stage", "squareOne": false,
                    "audio": "title.mp3", "image": "title.png",
                    "controlSettings": selection_controls,
                    "okTransition": { "actionNode": "story-b2-title-action", "optionIndex": 0 },
                    "homeTransition": { "actionNode": "menu-b-home-action", "optionIndex": 0 }
                },
                {
                    "uuid": "story-b2-play", "name": "Histoire B2", "type": "stage", "squareOne": false,
                    "audio": "story.mp3", "image": null,
                    "controlSettings": playback_controls,
                    "okTransition": { "actionNode": "terminal-night-entry-action", "optionIndex": 0 },
                    "homeTransition": { "actionNode": "menu-b-home-action", "optionIndex": 0 }
                },
                {
                    "uuid": "terminal-night", "name": "nightStage", "type": "stage", "squareOne": false,
                    "audio": "night.mp3", "image": null,
                    "controlSettings": night_controls,
                    "okTransition": { "actionNode": "terminal-night-action", "optionIndex": 0 },
                    "homeTransition": null
                }
            ],
            "actionNodes": [
                { "id": "root-action", "name": "Racine", "options": ["outer-menu"] },
                { "id": "outer-action", "name": "Menu principal", "options": ["menu-a", "menu-b"] },
                { "id": "menu-a-action", "name": "Menu A", "options": ["story-a1", "story-a2"] },
                { "id": "menu-b-action", "name": "Menu B", "options": ["story-b1", "story-b2"] },
                { "id": "menu-a-home-action", "name": "Retour A", "options": ["menu-a"] },
                { "id": "menu-b-home-action", "name": "Retour B", "options": ["menu-b"] },
                { "id": "story-a1-title-action", "name": "Titre A1", "options": ["story-a1-play"] },
                { "id": "story-a1-play-action", "name": "Lecture A1", "options": ["story-a1-night"] },
                { "id": "story-a1-night-action", "name": "Suite A1", "options": ["story-a2"] },
                { "id": "story-a2-title-action", "name": "Titre A2", "options": ["story-a2-play"] },
                { "id": "story-b1-title-action", "name": "Titre B1", "options": ["story-b1-play"] },
                { "id": "story-b1-play-action", "name": "Lecture B1", "options": ["story-b1-night"] },
                { "id": "story-b1-night-action", "name": "Suite B1", "options": ["story-b2"] },
                { "id": "story-b2-title-action", "name": "Titre B2", "options": ["story-b2-play"] },
                { "id": "terminal-night-entry-action", "name": "Message final", "options": ["terminal-night"] },
                { "id": "terminal-night-action", "name": "Retour principal", "options": ["outer-menu"] }
            ]
        })
    }

    fn example_shared_entry_story_json() -> serde_json::Value {
        serde_json::json!({
            "title": "Example shared-entry synthetic",
            "version": 1,
            "description": "",
            "format": "v1",
            "nightModeAvailable": false,
            "stageNodes": [
                {
                    "uuid": "root", "name": "Depart", "type": "stage", "squareOne": true,
                    "audio": "root.mp3", "image": "cover.png",
                    "controlSettings": { "wheel": true, "ok": true, "home": false, "pause": false, "autoplay": false },
                    "okTransition": { "actionNode": "root-action", "optionIndex": 0 },
                    "homeTransition": null
                },
                {
                    "uuid": "dispatcher", "name": "Dispatcher", "type": "stage", "squareOne": false,
                    "audio": "dispatcher.mp3", "image": null,
                    "controlSettings": { "wheel": false, "ok": true, "home": false, "pause": false, "autoplay": true },
                    "okTransition": { "actionNode": "dispatcher-action", "optionIndex": 0 },
                    "homeTransition": null
                },
                {
                    "uuid": "branch-a", "name": "Choix A", "type": "stage", "squareOne": false,
                    "audio": "branch-a.mp3", "image": null,
                    "controlSettings": { "wheel": true, "ok": true, "home": true, "pause": false, "autoplay": false },
                    "okTransition": { "actionNode": "branch-a-action", "optionIndex": 0 },
                    "homeTransition": { "actionNode": "home-action", "optionIndex": 0 }
                },
                {
                    "uuid": "branch-b", "name": "Choix B", "type": "stage", "squareOne": false,
                    "audio": "branch-b.mp3", "image": null,
                    "controlSettings": { "wheel": true, "ok": true, "home": true, "pause": false, "autoplay": false },
                    "okTransition": { "actionNode": "branch-b-action", "optionIndex": 0 },
                    "homeTransition": { "actionNode": "home-action", "optionIndex": 0 }
                },
                {
                    "uuid": "branch-c", "name": "Choix C", "type": "stage", "squareOne": false,
                    "audio": "branch-c.mp3", "image": null,
                    "controlSettings": { "wheel": true, "ok": true, "home": true, "pause": false, "autoplay": false },
                    "okTransition": { "actionNode": "branch-c-action", "optionIndex": 0 },
                    "homeTransition": { "actionNode": "home-action", "optionIndex": 0 }
                },
                {
                    "uuid": "hub-title", "name": "Titre partage", "type": "stage", "squareOne": false,
                    "audio": "hub-title.mp3", "image": null,
                    "controlSettings": { "wheel": true, "ok": true, "home": true, "pause": false, "autoplay": false },
                    "okTransition": { "actionNode": "hub-title-action", "optionIndex": 0 },
                    "homeTransition": { "actionNode": "home-action", "optionIndex": 0 }
                },
                {
                    "uuid": "hub-play", "name": "Lecture partagee", "type": "stage", "squareOne": false,
                    "audio": "hub-play.mp3", "image": null,
                    "controlSettings": { "wheel": false, "ok": false, "home": true, "pause": true, "autoplay": true },
                    "okTransition": { "actionNode": "hub-play-return-action", "optionIndex": 0 },
                    "homeTransition": { "actionNode": "home-action", "optionIndex": 0 }
                },
                {
                    "uuid": "cycle-a", "name": "Cycle A", "type": "stage", "squareOne": false,
                    "audio": "cycle-a.mp3", "image": null,
                    "controlSettings": { "wheel": true, "ok": true, "home": true, "pause": false, "autoplay": false },
                    "okTransition": { "actionNode": "cycle-a-action", "optionIndex": 0 },
                    "homeTransition": { "actionNode": "home-action", "optionIndex": 0 }
                },
                {
                    "uuid": "cycle-b", "name": "Cycle B", "type": "stage", "squareOne": false,
                    "audio": "cycle-b.mp3", "image": null,
                    "controlSettings": { "wheel": true, "ok": true, "home": true, "pause": false, "autoplay": false },
                    "okTransition": { "actionNode": "cycle-b-action", "optionIndex": 0 },
                    "homeTransition": { "actionNode": "home-action", "optionIndex": 0 }
                }
            ],
            "actionNodes": [
                { "id": "root-action", "name": "Root", "options": ["dispatcher"] },
                { "id": "dispatcher-action", "name": "Dispatcher", "options": ["branch-a", "branch-b", "branch-c"] },
                { "id": "branch-a-action", "name": "A", "options": ["hub-title"] },
                { "id": "branch-b-action", "name": "B", "options": ["cycle-a"] },
                { "id": "branch-c-action", "name": "C", "options": ["hub-title"] },
                { "id": "hub-title-action", "name": "Hub", "options": ["hub-play"] },
                { "id": "hub-play-return-action", "name": "Hub return", "options": ["hub-title", "cycle-a"] },
                { "id": "cycle-a-action", "name": "Cycle A", "options": ["cycle-b"] },
                { "id": "cycle-b-action", "name": "Cycle B", "options": ["cycle-a"] },
                { "id": "home-action", "name": "Home", "options": ["dispatcher"] }
            ]
        })
    }

    fn unmodeled_wheel_story_json() -> serde_json::Value {
        serde_json::json!({
            "title": "Wheel synthetic",
            "version": 1,
            "description": "",
            "format": "v1",
            "nightModeAvailable": false,
            "stageNodes": [
                {
                    "uuid": "root", "name": "Root", "type": "stage", "squareOne": true,
                    "audio": "root.mp3", "image": "cover.png",
                    "controlSettings": { "wheel": true, "ok": true, "home": false, "pause": false, "autoplay": false },
                    "okTransition": { "actionNode": "root-action", "optionIndex": 0 },
                    "homeTransition": null
                },
                {
                    "uuid": "carousel", "name": "Carousel", "type": "stage", "squareOne": false,
                    "audio": "story.mp3", "image": null,
                    "controlSettings": { "wheel": true, "ok": true, "home": true, "pause": false, "autoplay": true },
                    "okTransition": { "actionNode": "carousel-action", "optionIndex": 0 },
                    "homeTransition": { "actionNode": "root-action", "optionIndex": 0 }
                },
                {
                    "uuid": "exit", "name": "Exit", "type": "stage", "squareOne": false,
                    "audio": "extra.mp3", "image": null,
                    "controlSettings": { "wheel": false, "ok": false, "home": true, "pause": true, "autoplay": true },
                    "okTransition": null,
                    "homeTransition": { "actionNode": "root-action", "optionIndex": 0 }
                }
            ],
            "actionNodes": [
                { "id": "root-action", "name": "Root", "options": ["carousel"] },
                { "id": "carousel-action", "name": "Carousel", "options": ["carousel", "exit"] }
            ]
        })
    }

    fn autoplay_multi_ok_without_wheel_story_json() -> serde_json::Value {
        serde_json::json!({
            "title": "Autoplay multi OK synthetic",
            "version": 1,
            "description": "",
            "format": "v1",
            "nightModeAvailable": false,
            "stageNodes": [
                {
                    "uuid": "root", "name": "Root", "type": "stage", "squareOne": true,
                    "audio": "root.mp3", "image": "cover.png",
                    "controlSettings": { "wheel": true, "ok": true, "home": false, "pause": false, "autoplay": false },
                    "okTransition": { "actionNode": "root-action", "optionIndex": 0 },
                    "homeTransition": null
                },
                {
                    "uuid": "prompt", "name": "Prompt", "type": "stage", "squareOne": false,
                    "audio": "item.mp3", "image": "item.png",
                    "controlSettings": { "wheel": false, "ok": true, "home": true, "pause": false, "autoplay": true },
                    "okTransition": { "actionNode": "prompt-action", "optionIndex": 0 },
                    "homeTransition": { "actionNode": "root-action", "optionIndex": 0 }
                },
                {
                    "uuid": "story-a", "name": "A", "type": "stage", "squareOne": false,
                    "audio": "story.mp3", "image": null,
                    "controlSettings": { "wheel": false, "ok": false, "home": true, "pause": true, "autoplay": true },
                    "okTransition": null,
                    "homeTransition": { "actionNode": "root-action", "optionIndex": 0 }
                },
                {
                    "uuid": "story-b", "name": "B", "type": "stage", "squareOne": false,
                    "audio": "extra.mp3", "image": null,
                    "controlSettings": { "wheel": false, "ok": false, "home": true, "pause": true, "autoplay": true },
                    "okTransition": null,
                    "homeTransition": { "actionNode": "root-action", "optionIndex": 0 }
                }
            ],
            "actionNodes": [
                { "id": "root-action", "name": "Root", "options": ["prompt"] },
                { "id": "prompt-action", "name": "Prompt", "options": ["story-a", "story-b"] }
            ]
        })
    }

    fn aggregate_with_child_night_bridges_story_json() -> serde_json::Value {
        serde_json::json!({
            "title": "Aggregate night bridge synthetic",
            "version": 1,
            "description": "",
            "format": "v1",
            "nightModeAvailable": false,
            "stageNodes": [
                {
                    "uuid": "root", "name": "Root", "type": "stage", "squareOne": true,
                    "audio": "root.mp3", "image": "cover.png",
                    "controlSettings": { "wheel": true, "ok": true, "home": false, "pause": false, "autoplay": false },
                    "okTransition": { "actionNode": "root-action", "optionIndex": 0 },
                    "homeTransition": null
                },
                {
                    "uuid": "wrap-a", "name": "Pack A", "type": "stage", "squareOne": false,
                    "audio": "wrap-a.mp3", "image": "wrap-a.png",
                    "controlSettings": { "wheel": true, "ok": true, "home": true, "pause": false, "autoplay": false },
                    "okTransition": { "actionNode": "wrap-a-action", "optionIndex": 0 },
                    "homeTransition": null
                },
                {
                    "uuid": "title-a", "name": "A", "type": "stage", "squareOne": false,
                    "audio": "title-a.mp3", "image": "title-a.png",
                    "controlSettings": { "wheel": true, "ok": true, "home": true, "pause": false, "autoplay": false },
                    "okTransition": { "actionNode": "title-a-action", "optionIndex": 0 },
                    "homeTransition": { "actionNode": "root-action", "optionIndex": 0 }
                },
                {
                    "uuid": "play-a", "name": "Lecture A", "type": "stage", "squareOne": false,
                    "audio": "play-a.mp3", "image": null,
                    "controlSettings": { "wheel": false, "ok": false, "home": true, "pause": true, "autoplay": true },
                    "okTransition": { "actionNode": "play-a-action", "optionIndex": 0 },
                    "homeTransition": { "actionNode": "root-action", "optionIndex": 0 }
                },
                {
                    "uuid": "night-a", "name": "nightStage", "type": "stage", "squareOne": false,
                    "audio": "night-a.mp3", "image": null,
                    "controlSettings": { "wheel": false, "ok": true, "home": true, "pause": false, "autoplay": true },
                    "okTransition": { "actionNode": "night-a-action", "optionIndex": 0 },
                    "homeTransition": { "actionNode": "root-action", "optionIndex": 0 }
                },
                {
                    "uuid": "wrap-b", "name": "Pack B", "type": "stage", "squareOne": false,
                    "audio": "wrap-b.mp3", "image": "wrap-b.png",
                    "controlSettings": { "wheel": true, "ok": true, "home": true, "pause": false, "autoplay": false },
                    "okTransition": { "actionNode": "wrap-b-action", "optionIndex": 0 },
                    "homeTransition": null
                },
                {
                    "uuid": "title-b", "name": "B", "type": "stage", "squareOne": false,
                    "audio": "title-b.mp3", "image": "title-b.png",
                    "controlSettings": { "wheel": true, "ok": true, "home": true, "pause": false, "autoplay": false },
                    "okTransition": { "actionNode": "title-b-action", "optionIndex": 0 },
                    "homeTransition": { "actionNode": "root-action", "optionIndex": 1 }
                },
                {
                    "uuid": "play-b", "name": "Lecture B", "type": "stage", "squareOne": false,
                    "audio": "play-b.mp3", "image": null,
                    "controlSettings": { "wheel": false, "ok": false, "home": true, "pause": true, "autoplay": true },
                    "okTransition": { "actionNode": "play-b-action", "optionIndex": 0 },
                    "homeTransition": { "actionNode": "root-action", "optionIndex": 1 }
                },
                {
                    "uuid": "night-b", "name": "nightStage", "type": "stage", "squareOne": false,
                    "audio": "night-b.mp3", "image": null,
                    "controlSettings": { "wheel": false, "ok": true, "home": true, "pause": false, "autoplay": true },
                    "okTransition": { "actionNode": "night-b-action", "optionIndex": 0 },
                    "homeTransition": { "actionNode": "root-action", "optionIndex": 1 }
                }
            ],
            "actionNodes": [
                { "id": "root-action", "name": "Root", "options": ["wrap-a", "wrap-b"] },
                { "id": "wrap-a-action", "name": "Pack A", "options": ["title-a"] },
                { "id": "title-a-action", "name": "A", "options": ["play-a"] },
                { "id": "play-a-action", "name": "Fin A", "options": ["night-a"] },
                { "id": "night-a-action", "name": "Retour A", "options": ["wrap-a"] },
                { "id": "wrap-b-action", "name": "Pack B", "options": ["title-b"] },
                { "id": "title-b-action", "name": "B", "options": ["play-b"] },
                { "id": "play-b-action", "name": "Fin B", "options": ["night-b"] },
                { "id": "night-b-action", "name": "Retour B", "options": ["wrap-b"] }
            ]
        })
    }

    /// La forme de C3a-02 : une couverture, une question principale, deux menus
    /// qui ont chacun leur question puis deux titres, et des histoires qui
    /// finissent sur un Écran de fin, avec son, qui n'est pas un pont nuit
    /// Story Studio, avant de revenir à la question principale. Les deux menus
    /// y ressemblent aux enveloppes d'un agrégat.
    ///
    /// `per_menu_end` donne à chaque menu son propre message de fin (packs
    /// bilingues du corpus) ; sinon un seul message est partagé par toutes les
    /// histoires (packs officiels du corpus).
    fn end_message_story(per_menu_end: bool) -> (serde_json::Value, Vec<String>) {
        let end_of = |menu: usize| {
            if per_menu_end {
                format!("end-{menu}")
            } else {
                "end".to_string()
            }
        };
        let controls = |wheel: bool, ok: bool, home: bool, autoplay: bool| {
            serde_json::json!({
                "wheel": wheel,
                "ok": ok,
                "home": home,
                "pause": false,
                "autoplay": autoplay
            })
        };
        let to = |action: &str| serde_json::json!({ "actionNode": action, "optionIndex": 0 });
        let mut stages = vec![
            serde_json::json!({
                "uuid": "cover", "squareOne": true, "audio": "cover.mp3", "image": "cover.png",
                "controlSettings": controls(true, true, false, false),
                "okTransition": to("to-main"), "homeTransition": null
            }),
            serde_json::json!({
                "uuid": "main", "squareOne": false, "audio": "main.mp3", "image": null,
                "controlSettings": controls(false, true, true, true),
                "okTransition": to("menus"), "homeTransition": null
            }),
        ];
        let mut actions = vec![serde_json::json!({ "id": "to-main", "options": ["main"] })];
        let mut assets: Vec<String> = ["cover.mp3", "cover.png", "main.mp3", "question.mp3"]
            .iter()
            .map(|name| name.to_string())
            .collect();
        let mut menus = Vec::new();
        for menu in 0..2 {
            menus.push(format!("menu-{menu}"));
            stages.push(serde_json::json!({
                "uuid": format!("menu-{menu}"), "squareOne": false,
                "audio": format!("menu-{menu}.mp3"), "image": format!("menu-{menu}.png"),
                "controlSettings": controls(true, true, true, false),
                "okTransition": to(&format!("to-question-{menu}")), "homeTransition": null
            }));
            stages.push(serde_json::json!({
                "uuid": format!("question-{menu}"), "squareOne": false, "audio": "question.mp3", "image": null,
                "controlSettings": controls(false, true, true, true),
                "okTransition": to(&format!("titles-{menu}")), "homeTransition": to("to-main")
            }));
            actions.push(serde_json::json!({ "id": format!("to-question-{menu}"), "options": [format!("question-{menu}")] }));
            assets.extend([format!("menu-{menu}.mp3"), format!("menu-{menu}.png")]);
            let mut titles = Vec::new();
            for story in 0..2 {
                let key = format!("{menu}-{story}");
                titles.push(format!("title-{key}"));
                stages.push(serde_json::json!({
                    "uuid": format!("title-{key}"), "squareOne": false,
                    "audio": format!("title-{key}.mp3"), "image": format!("title-{key}.png"),
                    "controlSettings": controls(true, true, true, false),
                    "okTransition": to(&format!("to-story-{key}")), "homeTransition": to("to-main")
                }));
                stages.push(serde_json::json!({
                    "uuid": format!("story-{key}"), "squareOne": false,
                    "audio": format!("story-{key}.mp3"), "image": null,
                    "controlSettings": controls(false, false, true, true),
                    "okTransition": to(&format!("to-{}", end_of(menu))), "homeTransition": to("to-main")
                }));
                actions.push(serde_json::json!({ "id": format!("to-story-{key}"), "options": [format!("story-{key}")] }));
                assets.extend([
                    format!("title-{key}.mp3"),
                    format!("title-{key}.png"),
                    format!("story-{key}.mp3"),
                ]);
            }
            actions.push(serde_json::json!({ "id": format!("titles-{menu}"), "options": titles }));
        }
        actions.push(serde_json::json!({ "id": "menus", "options": menus }));
        let ends: std::collections::BTreeSet<String> = (0..2).map(end_of).collect();
        for end in ends {
            stages.push(serde_json::json!({
                "uuid": end, "squareOne": false, "audio": format!("{end}.mp3"), "image": null,
                "controlSettings": controls(false, true, true, true),
                "okTransition": to("to-main"), "homeTransition": to("to-main")
            }));
            actions.push(serde_json::json!({ "id": format!("to-{end}"), "options": [end] }));
            assets.push(format!("{end}.mp3"));
        }
        let story = serde_json::json!({
            "format": "v1", "version": 1, "title": "Message de fin",
            "nightModeAvailable": false, "stageNodes": stages, "actionNodes": actions
        });
        (story, assets)
    }

    fn classify_end_message_story(
        label: &str,
        per_menu_end: bool,
    ) -> (super::PackEditabilityReport, serde_json::Value) {
        let dir = temp_dir(label);
        let zip_path = dir.join("pack.zip");
        let (story, assets) = end_message_story(per_menu_end);
        assert_eq!(super::story_studio_aggregation_wrapper_count(&story), 2);
        let asset_names: Vec<&str> = assets.iter().map(String::as_str).collect();
        write_story_zip_with_assets(&zip_path, &story, &asset_names);
        let zip = zip_path.to_str().expect("utf8");
        let report = classify_pack_editability(zip).expect("verdict");
        let imported =
            unpack_zip_to_entries_unchecked(zip, dir.join("imported").to_str().expect("utf8"))
                .expect("import");
        fs::remove_dir_all(dir).expect("cleanup");
        (report, imported)
    }

    #[test]
    fn a_shared_end_message_without_night_mode_is_kept_in_the_free_editor() {
        let (report, imported) = classify_end_message_story("shared_end_message", false);

        assert!(
            report.round_trip_faithful,
            "{} | {:?}",
            report.reason, report.fidelity
        );
        assert!(report.authoring_editable, "{}", report.reason);
        // Le message devient le message de fin du projet, sans activer le mode
        // nuit que l'original ne déclare pas.
        assert!(imported["nightModeAudio"]
            .as_str()
            .is_some_and(|audio| audio.ends_with("end.mp3")));
        assert_eq!(imported["nightMode"].as_bool(), Some(false));
    }

    #[test]
    fn a_lost_end_message_is_not_tolerated_as_an_aggregate_gap() {
        // Un message de fin par menu : il n'est pas repris comme message
        // partagé, et le juge voit les deux Écrans perdus.
        let (report, _) = classify_end_message_story("per_menu_end_message", true);

        let fidelity = report.fidelity.as_ref().expect("verdict du juge");
        assert_eq!(
            fidelity.oracle_stage_count - fidelity.generated_stage_count,
            2
        );
        assert_eq!(fidelity.asset_presence_gap_count, 2);
        // Sans la borne des ponts nuit, la tolérance d'agrégat l'aurait laissé
        // passer en Libre, message de fin perdu.
        assert!(
            !report.authoring_editable,
            "un message de fin perdu n'est pas un retour d'agrégat : {}",
            report.reason
        );
        assert!(
            !report
                .reason
                .contains_any_code(&[codes::IMPORT_AUTHORING_AGGREGATE_FAITHFUL]),
            "{}",
            report.reason
        );
    }

    fn aggregate_night_bridge_assets() -> Vec<&'static str> {
        vec![
            "root.mp3",
            "cover.png",
            "selector.mp3",
            "selector.png",
            "wrap-a.mp3",
            "wrap-a.png",
            "title-a.mp3",
            "title-a.png",
            "play-a.mp3",
            "night-a.mp3",
            "wrap-b.mp3",
            "wrap-b.png",
            "title-b.mp3",
            "title-b.png",
            "play-b.mp3",
            "night-b.mp3",
        ]
    }

    fn nested_aggregate_with_child_night_bridges_story_json() -> serde_json::Value {
        let mut story = aggregate_with_child_night_bridges_story_json();
        {
            let stages = story["stageNodes"].as_array_mut().expect("stage nodes");
            stages.push(serde_json::json!({
                "uuid": "selector", "name": "Choisis ton histoire", "type": "stage", "squareOne": false,
                "audio": "selector.mp3", "image": "selector.png",
                "controlSettings": { "wheel": false, "ok": true, "home": true, "pause": false, "autoplay": true },
                "okTransition": { "actionNode": "selector-action", "optionIndex": 0 },
                "homeTransition": null
            }));
            for (stage_id, option_index) in [
                ("title-a", 0),
                ("play-a", 0),
                ("night-a", 0),
                ("title-b", 1),
                ("play-b", 1),
                ("night-b", 1),
            ] {
                let stage = stages
                    .iter_mut()
                    .find(|stage| stage["uuid"].as_str() == Some(stage_id))
                    .expect("nested aggregate child stage");
                stage["homeTransition"] = serde_json::json!({
                    "actionNode": "selector-action",
                    "optionIndex": option_index,
                });
            }
        }
        {
            let actions = story["actionNodes"].as_array_mut().expect("action nodes");
            let root_action = actions
                .iter_mut()
                .find(|action| action["id"].as_str() == Some("root-action"))
                .expect("root action");
            root_action["options"] = serde_json::json!(["selector"]);
            actions.push(serde_json::json!({
                "id": "selector-action", "name": "Selector", "options": ["wrap-a", "wrap-b"]
            }));
        }
        story
    }

    /// Un menu Libre en roue et lecture automatique : ses deux histoires
    /// reviennent à lui à la fin. C'est le retour du Libre, pas un carrousel.
    #[test]
    fn libre_autoplay_menu_returning_from_its_stories_is_not_unmodeled() {
        let story = serde_json::json!({
            "title": "Menu Libre en lecture automatique",
            "version": 1,
            "description": "",
            "format": "v1",
            "nightModeAvailable": false,
            "stageNodes": [
                {
                    "uuid": "cover", "name": "Cover", "type": "stage", "squareOne": true,
                    "audio": "cover.mp3", "image": "cover.png",
                    "controlSettings": { "wheel": true, "ok": true, "home": false, "pause": false, "autoplay": false },
                    "okTransition": { "actionNode": "cover-action", "optionIndex": 0 },
                    "homeTransition": null
                },
                {
                    "uuid": "menu", "name": "Menu", "type": "stage", "squareOne": false,
                    "audio": "menu.mp3", "image": null,
                    "controlSettings": { "wheel": true, "ok": true, "home": true, "pause": false, "autoplay": true },
                    "okTransition": { "actionNode": "menu-action", "optionIndex": 0 },
                    "homeTransition": null
                },
                {
                    "uuid": "a", "name": "A", "type": "stage", "squareOne": false,
                    "audio": "a.mp3", "image": "a.png",
                    "controlSettings": { "wheel": true, "ok": true, "home": true, "pause": false, "autoplay": false },
                    "okTransition": { "actionNode": "a-play", "optionIndex": 0 },
                    "homeTransition": null
                },
                {
                    "uuid": "a-story", "name": "A story", "type": "stage", "squareOne": false,
                    "audio": "a-story.mp3", "image": null,
                    "controlSettings": { "wheel": false, "ok": false, "home": true, "pause": true, "autoplay": true },
                    "okTransition": { "actionNode": "back-to-menu", "optionIndex": 0 },
                    "homeTransition": null
                },
                {
                    "uuid": "b", "name": "B", "type": "stage", "squareOne": false,
                    "audio": "b.mp3", "image": "b.png",
                    "controlSettings": { "wheel": true, "ok": true, "home": true, "pause": false, "autoplay": false },
                    "okTransition": { "actionNode": "b-play", "optionIndex": 0 },
                    "homeTransition": null
                },
                {
                    "uuid": "b-story", "name": "B story", "type": "stage", "squareOne": false,
                    "audio": "b-story.mp3", "image": null,
                    "controlSettings": { "wheel": false, "ok": false, "home": true, "pause": true, "autoplay": true },
                    "okTransition": { "actionNode": "back-to-menu", "optionIndex": 0 },
                    "homeTransition": null
                }
            ],
            "actionNodes": [
                { "id": "cover-action", "name": "Cover", "options": ["menu"] },
                { "id": "menu-action", "name": "Menu", "options": ["a", "b"] },
                { "id": "a-play", "name": "A", "options": ["a-story"] },
                { "id": "b-play", "name": "B", "options": ["b-story"] },
                { "id": "back-to-menu", "name": "Back", "options": ["menu"] }
            ]
        });
        assert!(!super::has_unmodeled_wheel(&story));
    }

    #[test]
    fn wheel_autoplay_cycle_is_unmodeled() {
        assert!(super::has_unmodeled_wheel(&unmodeled_wheel_story_json()));
    }

    /// L'identité que le Libre récupère, depuis un `story.json` décodé comme à
    /// l'import réel.
    fn libre_identity(root_uuid: Option<&str>, entry_uuid: &str) -> Option<String> {
        let mut story = serde_json::json!({
            "format": "v1",
            "version": 1,
            "title": "Identité",
            "stageNodes": [{
                "uuid": entry_uuid,
                "type": "stage",
                "squareOne": true,
                "audio": null,
                "image": null,
                "okTransition": null,
                "homeTransition": null,
                "controlSettings": {
                    "wheel": false, "ok": false, "home": false,
                    "pause": false, "autoplay": false
                }
            }],
            "actionNodes": []
        });
        if let Some(root) = root_uuid {
            story["uuid"] = serde_json::json!(root);
        }
        let decoded =
            super::decode_story_document(&story.to_string()).expect("story.json décodable");
        crate::native_pack::pack_identity_from_story(&decoded.source_value)
    }

    const ENTRY: &str = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
    const ROOT: &str = "11111111-2222-4333-8444-555555555555";

    #[test]
    fn pack_uuid_reads_the_entry_stage_of_a_studio_pack_without_root_uuid() {
        assert_eq!(libre_identity(None, ENTRY).as_deref(), Some(ENTRY));
    }

    /// Un pack Libre exporté avant la réparation porte l'identité choisie en
    /// tête et un UUID aléatoire sur l'Écran d'entrée : c'est ce dernier que
    /// l'appareil connaît, c'est lui qui est récupéré.
    #[test]
    fn pack_uuid_prefers_the_entry_stage_to_a_diverging_root_uuid() {
        assert_eq!(libre_identity(Some(ROOT), ENTRY).as_deref(), Some(ENTRY));
    }

    #[test]
    fn pack_uuid_keeps_a_hyphenless_entry_stage_as_written() {
        let hyphenless = "AAAAAAAABBBB4CCC8DDDEEEEEEEEEEEE";
        assert_eq!(
            libre_identity(Some(ROOT), hyphenless).as_deref(),
            Some(hyphenless)
        );
    }

    #[test]
    fn pack_uuid_falls_back_to_a_readable_root_uuid_when_the_entry_is_textual() {
        assert_eq!(libre_identity(Some(ROOT), "cover").as_deref(), Some(ROOT));
        let braced = "{aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee}";
        assert_eq!(libre_identity(Some(ROOT), braced).as_deref(), Some(ROOT));
    }

    #[test]
    fn pack_uuid_is_absent_when_neither_entry_nor_root_is_readable() {
        assert_eq!(libre_identity(None, "cover"), None);
        assert_eq!(libre_identity(Some("mon pack"), "cover"), None);
        assert_eq!(
            libre_identity(Some("{11111111-2222-4333-8444-555555555555}"), "cover"),
            None
        );
    }

    #[test]
    fn autoplay_multi_ok_without_wheel_is_not_unmodeled() {
        assert!(!super::has_unmodeled_wheel(
            &autoplay_multi_ok_without_wheel_story_json()
        ));
    }

    /// Clause d'entrée : le décodeur conserve un `controlSettings` incomplet,
    /// mais aucun consommateur ne lui donne un sens implicite. Le pack n'est ni
    /// éditable ni simulé tant que les cinq valeurs ne sont pas explicites, et
    /// le diagnostic exact remonte avec le verdict.
    #[test]
    fn a_pack_with_incomplete_controls_is_preserved_but_never_interpreted() {
        let dir = temp_dir("incomplete_controls");
        let zip_path = dir.join("pack.zip");
        let mut story = editable_story_json();
        story["stageNodes"][2]["controlSettings"] = serde_json::json!({
            "wheel": false, "ok": false, "home": true, "pause": null
        });
        write_story_zip(&zip_path, &story);

        let report =
            classify_pack_editability(zip_path.to_str().expect("utf8")).expect("verdict d'import");
        assert!(!report.authoring_editable);
        assert!(!report.read_only_inspectable);
        assert!(
            report
                .reason
                .contains_any_code(&[codes::IMPORT_INCOMPLETE_CONTROLS_PRESERVED]),
            "{}",
            report.reason
        );
        assert!(report.import_diagnostics.iter().any(|diagnostic| {
            diagnostic.code == "control-settings-incomplete"
                && diagnostic.path.ends_with("/controlSettings")
        }));

        // Le document reste lisible : la clause conserve, elle ne détruit pas.
        let raw = super::load_pack_zip(zip_path.to_str().expect("utf8"))
            .expect("story.json toujours décodable");
        let reread: serde_json::Value = serde_json::from_str(&raw).expect("story.json valide");
        assert!(reread["stageNodes"][2]["controlSettings"]["pause"].is_null());
        assert!(reread["stageNodes"][2]["controlSettings"]
            .get("autoplay")
            .is_none());

        let error = super::load_pack_zip_for_simulation(zip_path.to_str().expect("utf8"))
            .expect_err("la simulation directe ne contourne pas CTL-004");
        assert!(
            error.contains_any_code(&[codes::IMPORT_SIMULATION_CONTROLS_REQUIRED]),
            "{error}"
        );
        assert!(error.contains("/controlSettings"), "{error}");

        fs::remove_dir_all(dir).expect("cleanup");
    }

    #[test]
    fn simulation_requires_complete_controls_even_on_unreachable_stages() {
        let dir = temp_dir("simulation_controls");
        let zip_path = dir.join("pack.zip");
        let original = editable_story_json();
        write_story_zip(&zip_path, &original);
        assert!(super::load_pack_zip_for_simulation(zip_path.to_str().unwrap()).is_ok());
        for shape in ["absent", "null", "partial", "null-member"] {
            let mut story = original.clone();
            // Inaccessible dans le graphe : aucun chemin ne doit lui inventer de contrôles.
            let mut stage = story["stageNodes"][2].clone();
            stage["uuid"] = serde_json::json!("unreachable");
            match shape {
                "absent" => {
                    stage.as_object_mut().unwrap().remove("controlSettings");
                }
                "null" => stage["controlSettings"] = serde_json::Value::Null,
                "partial" => {
                    stage["controlSettings"]
                        .as_object_mut()
                        .unwrap()
                        .remove("ok");
                }
                "null-member" => stage["controlSettings"]["ok"] = serde_json::Value::Null,
                _ => unreachable!(),
            }
            story["stageNodes"].as_array_mut().unwrap().push(stage);
            write_story_zip(&zip_path, &story);
            let raw = super::load_pack_zip(zip_path.to_str().unwrap()).expect("lecture conservée");
            assert_eq!(
                serde_json::from_str::<serde_json::Value>(&raw).unwrap(),
                story
            );
            let error =
                super::load_pack_zip_for_simulation(zip_path.to_str().unwrap()).expect_err(shape);
            assert!(
                error.contains("unreachable") && error.contains("/controlSettings"),
                "{shape}: {error}"
            );
        }
        fs::remove_dir_all(dir).expect("cleanup");
    }

    #[test]
    fn faithful_pack_is_editable() {
        let dir = temp_dir("editable");
        let zip_path = dir.join("pack.zip");
        write_story_zip(&zip_path, &editable_story_json());

        let report = classify_pack_editability(zip_path.to_str().expect("utf8")).expect("ok");
        assert!(report.round_trip_faithful);
        assert!(report.authoring_editable);
        assert!(!report.read_only_inspectable);
        assert!(!report.uses_graph_projection);

        fs::remove_dir_all(dir).expect("cleanup");
    }

    #[test]
    fn nested_093_next_story_night_fallback_preserves_end_message_model() {
        let dir = temp_dir("nested_093_night_fallback");
        let zip_path = dir.join("pack.zip");
        write_story_zip_with_assets(
            &zip_path,
            &nested_next_story_night_mode_story_json(),
            &[
                "root.mp3",
                "cover.png",
                "menu.mp3",
                "menu.png",
                "title.mp3",
                "title.png",
                "story.mp3",
                "night.mp3",
            ],
        );

        let imported = unpack_zip_to_entries_unchecked(
            zip_path.to_str().expect("utf8"),
            dir.join("out").to_str().expect("utf8"),
        )
        .expect("0.9.3 import");
        assert_eq!(imported["nightMode"].as_bool(), Some(true));
        assert!(imported["nightModeAudio"]
            .as_str()
            .map(|path| path.replace('\\', "/"))
            .is_some_and(|path| path.ends_with("/night.mp3")));
        assert_eq!(imported["nightModeReturn"].as_str(), Some("next_story"));
        assert_eq!(imported["endMessageAutoplay"].as_bool(), Some(false));

        let outer = &imported["entries"][0];
        let menu_a = &outer["children"][0];
        let menu_b = &outer["children"][1];
        assert!(menu_a["children"][0]["returnAfterPlay"].is_null());
        assert_eq!(
            menu_a["children"][1]["returnAfterPlay"].as_str(),
            Some("outer-menu")
        );
        assert!(menu_b["children"][0]["returnAfterPlay"].is_null());
        assert_eq!(
            menu_b["children"][1]["returnAfterPlay"].as_str(),
            Some("outer-menu")
        );

        fs::remove_dir_all(dir).expect("cleanup");
    }

    #[test]
    fn pack_with_missing_selection_audio_is_importable_for_editor_correction() {
        let dir = temp_dir("missing_selection_audio");
        let zip_path = dir.join("pack.zip");
        let mut story = editable_story_json();
        let title_stage = story["stageNodes"]
            .as_array_mut()
            .expect("stage nodes")
            .iter_mut()
            .find(|stage| stage["uuid"].as_str() == Some("title"))
            .expect("title stage");
        title_stage["audio"] = serde_json::Value::Null;
        write_story_zip(&zip_path, &story);

        let report = classify_pack_editability(zip_path.to_str().expect("utf8")).expect("report");
        assert!(report.authoring_editable, "{}", report.reason);

        let imported = unpack_zip_to_entries(
            zip_path.to_str().expect("utf8"),
            dir.join("out").to_str().expect("utf8"),
        )
        .expect("the editor must be able to correct missing selection audio");
        let imported_story = imported["entries"]
            .as_array()
            .expect("entries")
            .iter()
            .find(|entry| entry["name"].as_str() == Some("Pack editable"))
            .expect("silent title story");
        assert!(imported_story["itemAudio"].is_null());
        assert_eq!(imported_story["silentTitleStage"].as_bool(), Some(true));

        fs::remove_dir_all(dir).expect("cleanup");
    }

    #[test]
    fn missing_selection_audio_field_is_not_marked_as_explicit_silence() {
        let dir = temp_dir("missing_selection_audio_field");
        let zip_path = dir.join("pack.zip");
        let mut story = editable_story_json();
        let title_stage = story["stageNodes"]
            .as_array_mut()
            .expect("stage nodes")
            .iter_mut()
            .find(|stage| stage["uuid"].as_str() == Some("title"))
            .expect("title stage");
        title_stage
            .as_object_mut()
            .expect("title stage object")
            .remove("audio");
        write_story_zip(&zip_path, &story);

        let imported = unpack_zip_to_entries(
            zip_path.to_str().expect("utf8"),
            dir.join("out").to_str().expect("utf8"),
        )
        .expect("the editor must be able to correct the malformed title stage");
        let imported_story = imported["entries"]
            .as_array()
            .expect("entries")
            .iter()
            .find(|entry| entry["name"].as_str() == Some("Pack editable"))
            .expect("title story");
        assert!(imported_story["itemAudio"].is_null());
        assert!(imported_story.get("silentTitleStage").is_none());

        fs::remove_dir_all(dir).expect("cleanup");
    }

    #[test]
    fn nested_assets_are_classified_and_extracted() {
        let dir = temp_dir("nested_assets");
        let zip_path = dir.join("pack.zip");
        let mut story = editable_story_json();
        let stages = story
            .get_mut("stageNodes")
            .and_then(|value| value.as_array_mut())
            .expect("stage nodes");
        for stage in stages {
            match stage.get("uuid").and_then(|value| value.as_str()) {
                Some("cover") => {
                    stage["audio"] = serde_json::Value::String("audio/root.mp3".to_string());
                    stage["image"] = serde_json::Value::String("images/cover.png".to_string());
                }
                Some("title") => {
                    stage["audio"] = serde_json::Value::String("audio/item.mp3".to_string());
                    stage["image"] = serde_json::Value::String("images/item.png".to_string());
                }
                Some("play") => {
                    stage["audio"] = serde_json::Value::String("audio/story.mp3".to_string());
                }
                _ => {}
            }
        }
        write_story_zip_with_assets(
            &zip_path,
            &story,
            &[
                "audio/root.mp3",
                "images/cover.png",
                "audio/item.mp3",
                "images/item.png",
                "audio/story.mp3",
            ],
        );

        let report = classify_pack_editability(zip_path.to_str().expect("utf8")).expect("ok");
        assert!(report.authoring_editable, "{}", report.reason);

        let out_dir = dir.join("out");
        let imported = unpack_zip_to_entries(
            zip_path.to_str().expect("utf8"),
            out_dir.to_str().expect("utf8"),
        )
        .expect("nested assets unpack");
        assert!(out_dir.join("audio").join("root.mp3").exists());
        assert!(out_dir.join("images").join("cover.png").exists());
        assert!(imported["rootAudio"]
            .as_str()
            .unwrap_or_default()
            .replace('\\', "/")
            .ends_with("/audio/root.mp3"));

        fs::remove_dir_all(dir).expect("cleanup");
    }

    #[test]
    fn example_shared_entry_branching_graph_is_read_only_for_the_graph_editor() {
        let dir = temp_dir("example_shared_entry_graph");
        let zip_path = dir.join("pack.zip");
        let story = example_shared_entry_story_json();
        write_story_zip_with_assets(
            &zip_path,
            &story,
            &[
                "root.mp3",
                "cover.png",
                "dispatcher.mp3",
                "branch-a.mp3",
                "branch-b.mp3",
                "branch-c.mp3",
                "hub-title.mp3",
                "hub-play.mp3",
                "cycle-a.mp3",
                "cycle-b.mp3",
            ],
        );

        let report = classify_pack_editability(zip_path.to_str().expect("utf8")).expect("ok");
        // Convergence et boucle n'ont pas de nœud dans l'arbre par menus : sa
        // régénération ne reproduit plus ces arêtes (non fidèle), et le pack va à
        // l'éditeur graphe avec le même refus qu'avant le retrait des liens.
        assert!(
            !report.round_trip_faithful,
            "diagnostic inattendu : {}",
            report.reason
        );
        assert!(
            report
                .reason
                .contains_any_code(&[codes::VALIDATION_AUTHORING_SHARED_UNSUPPORTED]),
            "{}",
            report.reason
        );
        assert!(!report.authoring_editable);
        assert!(report.read_only_inspectable);
        assert!(report.uses_graph_projection);
        assert!(report.shared_entry_ratio > 0.0);
        assert!(!report.has_native_graph);

        let public_error = unpack_zip_to_entries(
            zip_path.to_str().expect("utf8"),
            dir.join("public-out").to_str().expect("utf8"),
        )
        .expect_err("graph projection must not open as authoring");
        assert!(public_error.contains_any_code(&[codes::IMPORT_AUTHORING_EDITING_REFUSED]));

        let imported = unpack_zip_to_entries_unchecked(
            zip_path.to_str().expect("utf8"),
            dir.join("out").to_str().expect("utf8"),
        )
        .expect("unpack graph for read-only inspection");
        assert!(imported["nativeGraph"].is_null());
        assert_eq!(imported["usesGraphProjection"], true);
        let shared_entries = imported["sharedEntries"]
            .as_array()
            .expect("shared entries");
        assert_eq!(shared_entries.len(), 2);
        let shared_hub = shared_entries
            .iter()
            .find(|entry| entry["id"] == "hub-title")
            .expect("shared convergence title");
        assert_eq!(shared_hub["type"], "story");
        assert!(shared_hub["itemAudio"]
            .as_str()
            .is_some_and(|value| value.ends_with("hub-title.mp3")));
        assert!(shared_hub["audio"]
            .as_str()
            .is_some_and(|value| value.ends_with("hub-play.mp3")));
        assert!(shared_entries.iter().any(|entry| entry["id"] == "cycle-a"));

        fs::remove_dir_all(dir).expect("cleanup");
    }

    #[test]
    fn branching_graph_with_unfaithful_orphan_native_helper_is_not_editable() {
        let dir = temp_dir("orphan_helper_graph");
        let zip_path = dir.join("pack.zip");
        let mut story = example_shared_entry_story_json();
        story["stageNodes"]
            .as_array_mut()
            .expect("stages")
            .push(serde_json::json!({
                "uuid": "orphan-helper", "name": "Helper orphelin", "type": "stage", "squareOne": false,
                "audio": null, "image": null,
                "controlSettings": { "wheel": false, "ok": true, "home": true, "pause": false, "autoplay": true },
                "okTransition": { "actionNode": "orphan-helper-action", "optionIndex": 0 },
                "homeTransition": null
            }));
        story["actionNodes"]
            .as_array_mut()
            .expect("actions")
            .push(serde_json::json!({
                "id": "orphan-helper-action", "name": "Helper orphelin", "options": ["branch-a"]
            }));
        write_story_zip_with_assets(
            &zip_path,
            &story,
            &[
                "root.mp3",
                "cover.png",
                "dispatcher.mp3",
                "branch-a.mp3",
                "branch-b.mp3",
                "branch-c.mp3",
                "hub-title.mp3",
                "hub-play.mp3",
                "cycle-a.mp3",
                "cycle-b.mp3",
            ],
        );

        let report = classify_pack_editability(zip_path.to_str().expect("utf8")).expect("ok");

        assert!(
            !report.authoring_editable,
            "un helper orphelin non fidèle ne doit pas être annoncé éditable"
        );

        fs::remove_dir_all(dir).expect("cleanup");
    }

    #[test]
    fn aggregate_with_only_child_night_bridge_gap_is_authoring_editable() {
        let dir = temp_dir("aggregate_night_bridge");
        let zip_path = dir.join("pack.zip");
        let story = aggregate_with_child_night_bridges_story_json();
        assert_eq!(super::story_studio_aggregation_wrapper_count(&story), 2);
        write_story_zip_with_assets(&zip_path, &story, &aggregate_night_bridge_assets());

        let report = classify_pack_editability(zip_path.to_str().expect("utf8")).expect("ok");

        assert!(
            !report.round_trip_faithful,
            "le verdict strict doit rester visible"
        );
        assert!(
            report.authoring_editable,
            "{} | fidelity={:?}",
            report.reason, report.fidelity
        );
        assert!(
            report
                .reason
                .contains_any_code(&[codes::IMPORT_AUTHORING_AGGREGATE_FAITHFUL]),
            "{}",
            report.reason
        );

        fs::remove_dir_all(dir).expect("cleanup");
    }

    #[test]
    fn nested_aggregation_wrapper_count_tracks_selector_island() {
        let story = nested_aggregate_with_child_night_bridges_story_json();

        assert_eq!(super::story_studio_aggregation_wrapper_count(&story), 2);
    }

    fn fidelity_with_topology_gaps(
        kinds: Vec<crate::native_pack::fidelity_judge::TopologyGapKind>,
    ) -> super::FidelityReport {
        let gaps: Vec<_> = kinds
            .iter()
            .map(|_| "Détail technique arbitraire".to_string())
            .collect();
        super::FidelityReport {
            faithful: false,
            generated_stage_count: 10,
            oracle_stage_count: 10,
            invalid_transition_count: 0,
            asset_presence_gap_count: 0,
            topology_gap_kinds: kinds,
            topology_gaps: gaps.clone(),
            asset_presence_gaps: Vec::new(),
            gaps,
        }
    }

    #[test]
    fn tolerance_uses_typed_evidence_even_if_french_details_change() {
        use crate::native_pack::fidelity_judge::TopologyGapKind;
        let mut report = fidelity_with_topology_gaps(vec![TopologyGapKind::NightMode]);
        assert!(super::end_home_or_night_gap_is_tolerated(&report));
        report.topology_gaps = vec!["Details changed, no French matcher tokens".into()];
        assert!(super::end_home_or_night_gap_is_tolerated(&report));
        report.generated_stage_count = 8;
        report.topology_gap_kinds = vec![TopologyGapKind::Other];
        report.topology_gaps =
            vec!["nightModeAvailable squareOne manquant transition invalide".into()];
        assert!(super::aggregate_end_gap_is_tolerated(2, 0, &report));
        for kind in [
            TopologyGapKind::NightMode,
            TopologyGapKind::MissingEntry,
            TopologyGapKind::InvalidTransition,
        ] {
            report.topology_gap_kinds = vec![kind];
            report.topology_gaps = vec!["Details changed".into()];
            assert!(!super::aggregate_end_gap_is_tolerated(2, 0, &report));
        }
    }

    #[test]
    fn end_home_or_night_gap_is_authoring_tolerated() {
        use crate::native_pack::fidelity_judge::{test_end_gap, TopologyGapKind};
        let fidelity = fidelity_with_topology_gaps(vec![
            TopologyGapKind::NightMode,
            test_end_gap(true),
            test_end_gap(false),
        ]);

        assert!(super::end_home_or_night_gap_is_tolerated(&fidelity));
    }

    #[test]
    fn end_home_or_night_gap_requires_equal_stage_counts() {
        let mut fidelity =
            fidelity_with_topology_gaps(vec![crate::native_pack::fidelity_judge::test_end_gap(
                true,
            )]);
        fidelity.generated_stage_count = 9;

        assert!(!super::end_home_or_night_gap_is_tolerated(&fidelity));
    }

    #[test]
    fn aggregate_with_extra_unmodeled_gap_stays_read_only() {
        let dir = temp_dir("aggregate_extra_gap");
        let zip_path = dir.join("pack.zip");
        let mut story = aggregate_with_child_night_bridges_story_json();
        let stages = story["stageNodes"].as_array_mut().expect("stage nodes");
        for index in 0..3 {
            stages.push(serde_json::json!({
                "uuid": format!("orphan-{index}"),
                "name": format!("Orphelin {index}"),
                "type": "stage",
                "squareOne": false,
                "audio": "extra.mp3",
                "image": null,
                "controlSettings": { "wheel": false, "ok": false, "home": true, "pause": true, "autoplay": false },
                "okTransition": null,
                "homeTransition": null
            }));
        }
        let mut assets = aggregate_night_bridge_assets();
        assets.push("extra.mp3");
        write_story_zip_with_assets(&zip_path, &story, &assets);

        let report = classify_pack_editability(zip_path.to_str().expect("utf8")).expect("ok");

        assert!(!report.round_trip_faithful);
        assert!(!report.authoring_editable);

        fs::remove_dir_all(dir).expect("cleanup");
    }

    fn corrupt_branching_graph_story_json() -> serde_json::Value {
        // Graphe branchant interactif (dispatcher autoplay -> deux roues) dont une histoire
        // a une okTransition pendante vers un stage inexistant. C'est l'ancien declencheur
        // de `needs_native_graph_projection` (transition non resolue, cible absente, que
        // graph_import decline). Doit rester lisible en lecture seule, sans projecteur natif.
        serde_json::json!({
            "title": "Corrupt branching synthetic",
            "version": 1,
            "description": "",
            "format": "v1",
            "nightModeAvailable": false,
            "stageNodes": [
                {
                    "uuid": "root", "name": "Depart", "type": "stage", "squareOne": true,
                    "audio": "root.mp3", "image": "cover.png",
                    "controlSettings": { "wheel": true, "ok": true, "home": false, "pause": false, "autoplay": false },
                    "okTransition": { "actionNode": "root-action", "optionIndex": 0 },
                    "homeTransition": null
                },
                {
                    "uuid": "dispatcher", "name": "Dispatcher", "type": "stage", "squareOne": false,
                    "audio": "dispatcher.mp3", "image": null,
                    "controlSettings": { "wheel": false, "ok": true, "home": false, "pause": false, "autoplay": true },
                    "okTransition": { "actionNode": "dispatcher-action", "optionIndex": 0 },
                    "homeTransition": null
                },
                {
                    "uuid": "branch-a", "name": "Choix A", "type": "stage", "squareOne": false,
                    "audio": "branch-a.mp3", "image": null,
                    "controlSettings": { "wheel": true, "ok": true, "home": true, "pause": false, "autoplay": false },
                    "okTransition": { "actionNode": "branch-a-action", "optionIndex": 0 },
                    "homeTransition": { "actionNode": "home-action", "optionIndex": 0 }
                },
                {
                    "uuid": "branch-b", "name": "Choix B", "type": "stage", "squareOne": false,
                    "audio": "branch-b.mp3", "image": null,
                    "controlSettings": { "wheel": true, "ok": true, "home": true, "pause": false, "autoplay": false },
                    "okTransition": { "actionNode": "branch-b-action", "optionIndex": 0 },
                    "homeTransition": { "actionNode": "home-action", "optionIndex": 0 }
                },
                {
                    "uuid": "play-a", "name": "Lecture A", "type": "stage", "squareOne": false,
                    "audio": "story.mp3", "image": null,
                    "controlSettings": { "wheel": false, "ok": true, "home": true, "pause": true, "autoplay": true },
                    "okTransition": { "actionNode": "play-a-action", "optionIndex": 0 },
                    "homeTransition": { "actionNode": "home-action", "optionIndex": 0 }
                },
                {
                    "uuid": "play-b", "name": "Lecture B", "type": "stage", "squareOne": false,
                    "audio": "extra.mp3", "image": null,
                    "controlSettings": { "wheel": false, "ok": false, "home": true, "pause": true, "autoplay": true },
                    "okTransition": null,
                    "homeTransition": { "actionNode": "home-action", "optionIndex": 0 }
                }
            ],
            "actionNodes": [
                { "id": "root-action", "name": "Root", "options": ["dispatcher"] },
                { "id": "dispatcher-action", "name": "Dispatcher", "options": ["branch-a", "branch-b"] },
                { "id": "branch-a-action", "name": "A", "options": ["play-a"] },
                { "id": "branch-b-action", "name": "B", "options": ["play-b"] },
                { "id": "play-a-action", "name": "Suite A", "options": ["missing-ghost"] },
                { "id": "home-action", "name": "Home", "options": ["dispatcher"] }
            ]
        })
    }

    #[test]
    fn corrupt_branching_graph_with_dangling_transition_is_read_only_without_native_graph() {
        let dir = temp_dir("corrupt_branching_graph");
        let zip_path = dir.join("pack.zip");
        write_story_zip_with_assets(
            &zip_path,
            &corrupt_branching_graph_story_json(),
            &[
                "root.mp3",
                "cover.png",
                "dispatcher.mp3",
                "branch-a.mp3",
                "branch-b.mp3",
                "story.mp3",
                "extra.mp3",
            ],
        );

        // Aucun panic malgre la transition pendante.
        let report = classify_pack_editability(zip_path.to_str().expect("utf8")).expect("ok");
        assert!(!report.authoring_editable);
        assert!(report.read_only_inspectable);
        assert!(
            !report.has_native_graph,
            "plus de projecteur natif lossy : nativeGraph doit rester absent"
        );

        let imported = unpack_zip_to_entries_unchecked(
            zip_path.to_str().expect("utf8"),
            dir.join("out").to_str().expect("utf8"),
        )
        .expect("unpack corrupt graph for read-only inspection");
        assert!(imported["nativeGraph"].is_null());
        assert!(!imported["entries"].as_array().expect("entries").is_empty());

        fs::remove_dir_all(dir).expect("cleanup");
    }

    #[test]
    #[ignore = "requires STORY_STUDIO_GRAPH_PACK"]
    fn graph_pack_from_env_is_read_only_without_native_graph() {
        let zip_path = std::env::var_os("STORY_STUDIO_GRAPH_PACK")
            .expect("STORY_STUDIO_GRAPH_PACK must point to a graph ZIP");
        let zip_path = PathBuf::from(zip_path);
        let report = classify_pack_editability(zip_path.to_str().expect("utf8")).expect("ok");
        assert!(
            report.round_trip_faithful,
            "diagnostic inattendu : {}",
            report.reason
        );
        assert!(!report.authoring_editable);
        assert!(report.read_only_inspectable);
        assert!(
            !report.has_native_graph,
            "le pack est encore passé par le parachute nativeGraph"
        );
    }

    #[test]
    fn projectable_but_unfaithful_pack_is_not_editable() {
        let dir = temp_dir("unfaithful");
        let zip_path = dir.join("pack.zip");
        let mut story = editable_story_json();
        story["stageNodes"]
            .as_array_mut()
            .expect("stages")
            .push(serde_json::json!({
                "uuid": "unreachable", "name": "Inatteignable", "type": "stage", "squareOne": false,
                "audio": "extra.mp3", "image": null,
                "controlSettings": { "wheel": false, "ok": false, "home": true, "pause": true, "autoplay": false },
                "okTransition": null,
                "homeTransition": null
            }));
        write_story_zip(&zip_path, &story);

        let report = classify_pack_editability(zip_path.to_str().expect("utf8")).expect("ok");
        assert!(!report.authoring_editable);
        assert!(report.fidelity.as_ref().is_some_and(|f| !f.faithful));

        fs::remove_dir_all(dir).expect("cleanup");
    }

    #[test]
    fn canonical_generation_failure_is_not_editable() {
        let dir = temp_dir("canonical_failure");
        let zip_path = dir.join("pack.zip");
        let mut story = editable_story_json();
        story["stageNodes"][1]["audio"] = serde_json::Value::Null;
        story["stageNodes"][1]["image"] = serde_json::Value::Null;
        story["stageNodes"][2]["audio"] = serde_json::Value::Null;
        write_story_zip(&zip_path, &story);

        let report = classify_pack_editability(zip_path.to_str().expect("utf8")).expect("ok");
        assert!(!report.authoring_editable);
        assert!(
            crate::support::user_message::contains_code(
                &report.reason,
                codes::IMPORT_CANONICAL_GENERATION_UNFAITHFUL
            ) || report
                .fidelity
                .as_ref()
                .is_some_and(|fidelity| !fidelity.faithful),
            "diagnostic inattendu : {}",
            report.reason,
        );

        fs::remove_dir_all(dir).expect("cleanup");
    }

    #[test]
    fn referenced_but_missing_asset_is_not_editable() {
        let dir = temp_dir("missing_asset");
        let zip_path = dir.join("pack.zip");
        let raw = serde_json::to_vec(&editable_story_json()).expect("serialize story");
        write_zip(
            &zip_path,
            &[
                ("story.json", raw.as_slice()),
                ("assets/root.mp3", b"root"),
                ("assets/cover.png", b"cover"),
                ("assets/item.mp3", b"item"),
                ("assets/item.png", b"item-image"),
            ],
        );

        let report = classify_pack_editability(zip_path.to_str().expect("utf8")).expect("ok");

        assert!(!report.authoring_editable);
        assert!(
            report.reason.contains("assets/story.mp3"),
            "diagnostic inattendu : {}",
            report.reason,
        );

        fs::remove_dir_all(dir).expect("cleanup");
    }

    #[test]
    fn public_unpack_refuses_unfaithful_pack() {
        let dir = temp_dir("unpack_refuses_unfaithful");
        let zip_path = dir.join("pack.zip");
        let mut story = editable_story_json();
        story["stageNodes"]
            .as_array_mut()
            .expect("stages")
            .push(serde_json::json!({
                "uuid": "unreachable", "name": "Inatteignable", "type": "stage", "squareOne": false,
                "audio": "extra.mp3", "image": null,
                "controlSettings": { "wheel": false, "ok": false, "home": true, "pause": true, "autoplay": false },
                "okTransition": null,
                "homeTransition": null
            }));
        write_story_zip(&zip_path, &story);

        let error = unpack_zip_to_entries(
            zip_path.to_str().expect("utf8"),
            dir.join("out").to_str().expect("utf8"),
        )
        .expect_err("public extraction must enforce editability");

        assert!(
            serde_json::from_str::<user_message::UserMessage>(&error)
                .unwrap()
                .code
                == codes::PACK_NOT_EDITABLE,
            "diagnostic inattendu : {error}",
        );

        fs::remove_dir_all(dir).expect("cleanup");
    }

    #[test]
    fn non_pack_archive_errors() {
        let dir = temp_dir("invalid");
        let zip_path = dir.join("pack.zip");
        write_zip(&zip_path, &[("readme.txt", b"not a pack")]);

        assert!(classify_pack_editability(zip_path.to_str().expect("utf8")).is_err());

        fs::remove_dir_all(dir).expect("cleanup");
    }

    #[test]
    #[ignore = "requires STORY_STUDIO_EXTERNAL_AUTHORING_PACK"]
    fn external_authoring_pack_from_env_stays_authoring_editable() {
        let zip_path = std::env::var_os("STORY_STUDIO_EXTERNAL_AUTHORING_PACK")
            .expect("STORY_STUDIO_EXTERNAL_AUTHORING_PACK must point to the external ZIP");
        let zip_path = PathBuf::from(zip_path);
        let report = classify_pack_editability(zip_path.to_str().expect("utf8")).expect("ok");
        assert!(
            report.round_trip_faithful,
            "diagnostic inattendu : {}",
            report.reason
        );
        assert!(
            report.authoring_editable,
            "diagnostic inattendu : {}",
            report.reason
        );
        assert!(!report.read_only_inspectable);
        assert!(!report.uses_graph_projection);
        assert_eq!(report.shared_entry_count, 0);
        assert!(!report.has_unmodeled_wheel);
    }

    #[test]
    #[ignore = "requires STORY_STUDIO_AUTHORING_PACK"]
    fn authoring_pack_from_env_is_editable() {
        let zip_path = std::env::var_os("STORY_STUDIO_AUTHORING_PACK")
            .expect("STORY_STUDIO_AUTHORING_PACK must point to the external ZIP");
        let zip_path = PathBuf::from(zip_path);
        let report = classify_pack_editability(zip_path.to_str().expect("utf8")).expect("ok");
        eprintln!(
            "[AUTHORING] roundTripFaithful={} authoringEditable={} reason={}",
            report.round_trip_faithful, report.authoring_editable, report.reason
        );
        if let Some(fidelity) = report.fidelity.as_ref() {
            eprintln!(
                "[AUTHORING] fidelity stages={}/{} invalidTransitions={} assetGaps={} topologyGaps={}",
                fidelity.generated_stage_count,
                fidelity.oracle_stage_count,
                fidelity.invalid_transition_count,
                fidelity.asset_presence_gap_count,
                fidelity.topology_gaps.len()
            );
            if !report.authoring_editable {
                for gap in fidelity.topology_gaps.iter().take(8) {
                    eprintln!("[AUTHORING] gap {gap}");
                }
                for gap in fidelity
                    .topology_gap_kinds
                    .iter()
                    .filter(|gap| !gap.is_end_home_or_night())
                    .take(8)
                {
                    eprintln!("[AUTHORING] non-tolerated gap {gap:?}");
                }
            }
        }
        assert!(report.authoring_editable, "{}", report.reason);
        let unpack_dir = temp_dir("authoring_pack_from_env");
        let imported = unpack_zip_to_entries(
            zip_path.to_str().expect("utf8"),
            unpack_dir.to_str().expect("utf8"),
        )
        .expect("unpack authoring pack");
        eprintln!(
            "[AUTHORING] unpack entries={}",
            imported
                .get("entries")
                .and_then(|value| value.as_array())
                .map_or(0, Vec::len)
        );
        fs::remove_dir_all(unpack_dir).expect("cleanup");
    }
}
#[cfg(test)]
#[path = "tests/menu_reopening.rs"]
mod menu_reopening;
#[cfg(test)]
#[path = "tests/recipe_baseline.rs"]
mod recipe_baseline;
