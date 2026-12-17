use crate::support::user_message::{codes, MessageLabel, UserMessage};
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc;
use std::time::Instant;

use uuid::Uuid;

use super::super::{
    build_asset_notes, canonicalize_project, end_home_step_is_active, end_prompt_is_active,
    end_sequence_is_active, global_end_message_is_reached, sanitize_stage_label, scoped_label_id,
    CanonicalEntry, CanonicalProject, ExecutorOutputs, ImportedZipBundle,
    NativeAssetPreparationReport, NativeAssetStats, NativeGenerationWarning, PreparedAsset,
};
use super::advanced::executor::TaskExecutor;
use super::advanced::inventory::frames_fit_device;
use super::advanced::probe::DEFAULT_TOOL_DEADLINE;
use super::advanced::workspace::AdvancedWorkspace;
use super::audio::{
    generation_audio_label, included_pack_converted_at_send_warning, stage_audio_label,
};
use super::image::{
    ensure_image_320x240, image_request, plan_image_from_bytes, reencode_png_320x240,
    stage_binary_asset_as, stage_binary_asset_bytes, stage_binary_asset_digested, ImagePlan,
};
use super::menu_sounds::{finish, prepare, MenuSounds, PreparedSound, SoundRequest};
use super::parallel::try_map_parallel;
use super::zip_bundle::stage_imported_zip_bundle;
use crate::domain::project::Project;
use crate::support::audio_norm::analysis::AnalysisContext;
use crate::support::ffmpeg::{get_ffmpeg_path, now_millis};
use crate::support::imported_pack::ensure_studio_pack_zip;

#[derive(Debug, Clone)]
pub(crate) enum AssetSourceKind {
    Audio,
    Image,
    Zip,
}

#[derive(Debug, Clone)]
pub(crate) struct AssetRequest {
    pub(crate) role: String,
    pub(crate) audio_label: MessageLabel,
    pub(crate) source_path: String,
    pub(crate) source_kind: AssetSourceKind,
    pub(crate) leading_silence_sec: f64,
    pub(crate) trailing_silence_sec: f64,
    /// L'entrée d'auteur dont ce média vient, quand il en vient une.
    ///
    /// La production ne s'en sert pas : elle n'a besoin que du rôle. La
    /// **projection d'écoute** s'en sert pour que le simulateur puisse désigner
    /// le nœud de l'arbre qui joue, comme le lecteur de projet le faisait.
    /// Le rôle porte déjà cet identifiant, mais **assaini** ; le reconstituer
    /// hors de Rust demanderait de réécrire cet assainissement ailleurs.
    pub(crate) entry_id: Option<String>,
}

// Resultat du preprocess parallele d'une AssetRequest. Contient tout ce dont
// la phase de staging sequentiel a besoin pour appeler stage_* (qui touche
// seen_assets et n'est pas thread-safe).
struct PreprocessedRequest {
    role: String,
    asset: PreprocessedAsset,
    warnings: Vec<NativeGenerationWarning>,
    /// Temps wall-clock passe dans la phase preprocess pour cette request
    /// (utile pour le cumul CPU par categorie). Peut etre 0 pour les
    /// passes triviales (image as-is, audio passthrough).
    preprocess_ms: u128,
}

enum PreprocessedAsset {
    /// 7z eventuellement converti en zip. Le staging final (extraction
    /// + dedup) reste sequentiel via stage_imported_zip_bundle.
    Zip {
        canonical_zip_path: String,
        label: MessageLabel,
    },
    /// Image deja conforme 320x240, on staged le fichier source tel quel.
    /// Les octets partent tels quels, sous l'extension de leur **vrai** format —
    /// pas sous celle que porte le fichier source.
    ImageAsIs {
        source_path: String,
        extension: &'static str,
    },
    /// Image re-encodee via image crate (resize 320x240). On a deja les
    /// bytes PNG ; la phase suivante les staged via stage_binary_asset_bytes.
    ImageResized { png_bytes: Vec<u8> },
    /// Audio prepare par une tache (instantane, analyse, plan, execution) : la
    /// sortie se relit a son adresse pendant le staging sequentiel, dans l'ordre
    /// d'entree.
    AudioTask {
        prepared: PreparedSound,
        label: MessageLabel,
    },
}

/// Point d'accroche des tests : retarde le début de la préparation d'un son donné
/// (par chemin source), pour éprouver l'ordre des refus indépendamment de la vitesse.
#[cfg(test)]
pub(crate) mod hooks {
    use std::sync::Mutex;
    use std::time::Duration;

    pub(crate) static DELAYS: Mutex<Vec<(String, Duration)>> = Mutex::new(Vec::new());

    pub(crate) fn before_audio(source_path: &str) {
        let delay = DELAYS
            .lock()
            .unwrap()
            .iter()
            .find(|(path, _)| path == source_path)
            .map(|(_, delay)| *delay);
        if let Some(delay) = delay {
            std::thread::sleep(delay);
        }
    }
}

fn preprocess_request(
    request: &AssetRequest,
    canonical_options: &crate::native_pack::CanonicalOptions,
    sounds: Option<&MenuSounds<'_>>,
    should_cancel: &(dyn Fn() -> bool + Sync),
) -> Result<PreprocessedRequest, String> {
    let start = Instant::now();
    let (asset, warnings) = match request.source_kind {
        AssetSourceKind::Zip => {
            let canonical = ensure_studio_pack_zip(&request.source_path)?
                .zip_path
                .to_string_lossy()
                .to_string();
            (
                PreprocessedAsset::Zip {
                    canonical_zip_path: canonical,
                    label: request.audio_label.clone(),
                },
                Vec::new(),
            )
        }
        AssetSourceKind::Image => {
            let raw = fs::read(&request.source_path).map_err(|e| {
                UserMessage::new(codes::LABEL_IMAGE_READ_OPERATION)
                    .param("request_role", (request.role).to_string())
                    .param("reason", (e).to_string())
                    .with_detail((e).to_string())
                    .into_transport()
            })?;
            // Le sort de l'image se décide sur ses **octets**, jamais sur son
            // nom : un JPEG appelé `.png` partait sous une extension que les
            // passerelles figées croient, et un format hors liste fermée déjà
            // en 320×240 disparaissait en silence.
            let asset = match plan_image_from_bytes(&raw, &request.role)? {
                ImagePlan::ReencodePng => PreprocessedAsset::ImageResized {
                    png_bytes: reencode_png_320x240(&raw, &request.role)?,
                },
                ImagePlan::Verbatim { extension } => {
                    match ensure_image_320x240(&raw, &request.role)? {
                        None => PreprocessedAsset::ImageAsIs {
                            source_path: request.source_path.clone(),
                            extension,
                        },
                        Some(png_bytes) => PreprocessedAsset::ImageResized { png_bytes },
                    }
                }
            };
            (asset, Vec::new())
        }
        AssetSourceKind::Audio => {
            #[cfg(test)]
            hooks::before_audio(&request.source_path);
            let sounds = sounds.ok_or_else(|| {
                UserMessage::new(codes::GENERATION_AUDIO_FFMPEG_MISSING).into_transport()
            })?;
            let prepared = prepare(
                sounds,
                &SoundRequest {
                    source_path: &request.source_path,
                    role: &request.role,
                    label: &request.audio_label,
                    options: canonical_options,
                    leading_silence_sec: request.leading_silence_sec,
                    trailing_silence_sec: request.trailing_silence_sec,
                },
                should_cancel,
            )?;
            (
                PreprocessedAsset::AudioTask {
                    prepared,
                    label: request.audio_label.clone(),
                },
                Vec::new(),
            )
        }
    };
    Ok(PreprocessedRequest {
        role: request.role.clone(),
        asset,
        warnings,
        preprocess_ms: start.elapsed().as_millis(),
    })
}

struct TempDirGuard {
    path: PathBuf,
    active: bool,
}

impl TempDirGuard {
    fn new(path: PathBuf) -> Self {
        Self { path, active: true }
    }
    fn disarm(&mut self) {
        self.active = false;
    }
}

impl Drop for TempDirGuard {
    fn drop(&mut self) {
        if self.active {
            let _ = fs::remove_dir_all(&self.path);
        }
    }
}

pub(crate) fn prepare_native_pack_assets_report_with_cancel(
    project: &Project,
    emit: &dyn Fn(&str),
    should_cancel: &(dyn Fn() -> bool + Sync),
    analysis: &AnalysisContext,
) -> Result<NativeAssetPreparationReport, String> {
    // Signal « collant » : une fois vu leve, il le reste (le drapeau partage de
    // l'application peut etre remis a zero par une nouvelle generation).
    let seen_cancel = AtomicBool::new(false);
    let should_cancel: &(dyn Fn() -> bool + Sync) = &|| {
        if seen_cancel.load(Ordering::SeqCst) {
            return true;
        }
        if should_cancel() {
            seen_cancel.store(true, Ordering::SeqCst);
            return true;
        }
        false
    };
    let canonical = canonicalize_project(project);
    let requests = collect_asset_requests(
        &canonical,
        project.global_options.leading_silence_duration_sec(),
        project.global_options.trailing_silence_duration_sec(),
    );
    // ffmpeg est requis dès qu'il y a de l'audio : la mesure (niveau + silences)
    // sert à décider entre copie verbatim et ré-encodage.
    let has_audio = requests
        .iter()
        .any(|request| matches!(request.source_kind, AssetSourceKind::Audio));
    let ffmpeg = if has_audio {
        Some(get_ffmpeg_path()?)
    } else {
        None
    };

    let stage_dir = std::env::temp_dir().join(format!(
        "story_studio_native_assets_{}_{}",
        now_millis(),
        Uuid::new_v4()
    ));
    let assets_dir = stage_dir.join("assets");
    let mut stage_guard = TempDirGuard::new(stage_dir.clone());
    fs::create_dir_all(&assets_dir).map_err(|e| e.to_string())?;

    let mut prepared_assets = Vec::new();
    let mut imported_zips = Vec::new();
    let mut seen_assets: HashMap<String, PathBuf> = HashMap::new();
    let mut transformed_audio_count = 0usize;

    // Pipeline d'assets parallelise via rayon, avec instrumentation
    // timing pour comparer parallele vs serie.
    //
    // Phase 1 (PARALLELE) : preprocess de chaque request. Ce sont les
    // operations CPU/IO sans etat partage :
    //   - ffmpeg re-encode audio
    //   - resize image 320x240
    //   - ensure_studio_pack_zip (conversion 7z -> zip si besoin)
    //
    // Phase 2 (SEQUENTIELLE) : staging. Ces operations touchent seen_assets
    // (deduplication via Map) et emit (callback synchrone) :
    //   - stage_binary_asset / stage_binary_asset_bytes
    //   - stage_imported_zip_bundle
    //   - emit callback (non thread-safe par contrat dyn Fn)
    //
    // Le thread pool rayon par defaut utilise tous les cores. Pour un projet
    // 50 stories, ffmpeg etant CPU-bound, on attend un gain ~Nx (N=cores).
    let pipeline_start = Instant::now();
    let preprocess_start = Instant::now();

    emit(&UserMessage::new(codes::GENERATION_NATIVE_ASSETS_PREPARING).into_transport());
    emit(
        &UserMessage::new(codes::GENERATION_LOG_STAGE_DIR)
            .param("stage_dir", (stage_dir.to_string_lossy()).to_string())
            .into_transport(),
    );
    emit(
        &UserMessage::new(codes::GENERATION_ASSETS_PREPROCESS_START)
            .param("requests", (requests.len()).to_string())
            .into_transport(),
    );

    let canonical_options = &canonical.options;
    // Espace de travail des sons : instantanes et sorties adressees par cle de tache.
    // Efface avec le dossier de preparation.
    let workspace = AdvancedWorkspace::open(&stage_dir.join("_analysis")).map_err(|error| {
        UserMessage::new(codes::GENERATION_PREPARED_ASSET_WRITE_FAILED)
            .param("staged_path", error.path)
            .param("reason", error.message.clone())
            .with_detail(error.message)
            .into_transport()
    })?;
    let executor = ffmpeg.as_ref().map(|ffmpeg| {
        TaskExecutor::new(&workspace, ffmpeg, DEFAULT_TOOL_DEADLINE)
            .with_cancel(Some(should_cancel))
    });
    let sound_tools = executor
        .as_ref()
        .map(|executor| MenuSounds::new(analysis, &workspace, executor));
    let sound_tools_ref = sound_tools.as_ref();
    let (progress_tx, progress_rx) = mpsc::channel::<String>();

    let preprocessed: Result<Vec<PreprocessedRequest>, String> = std::thread::scope(|scope| {
        let worker_tx = progress_tx.clone();
        let handle = scope.spawn(move || {
            // Premier refus **dans l'ordre d'entree**, comme le graphe : jamais
            // celui qui arrive le premier dans le temps.
            try_map_parallel(&requests, |request| {
                if should_cancel() {
                    return Err(
                        crate::support::user_message::generation_cancelled().into_transport()
                    );
                }
                let tx = worker_tx.clone();
                let _ = tx.send(
                    UserMessage::new(codes::GENERATION_LOG_ASSET_START)
                        .param("request_role", (request.role).to_string())
                        .into_transport(),
                );
                let result =
                    preprocess_request(request, canonical_options, sound_tools_ref, should_cancel);
                match &result {
                    Ok(pre) => {
                        let _ = tx.send(
                            UserMessage::new(codes::GENERATION_LOG_MS)
                                .param("pre_role", (pre.role).to_string())
                                .param("pre_preprocess_ms", (pre.preprocess_ms).to_string())
                                .into_transport(),
                        );
                    }
                    Err(err) => {
                        let _ = tx.send(
                            UserMessage::new(codes::GENERATION_LOG_ASSET_FAILED)
                                .param("request_role", (request.role).to_string())
                                .param("reason", (err).to_string())
                                .with_detail((err).to_string())
                                .into_transport(),
                        );
                    }
                }
                if should_cancel() {
                    return Err(
                        crate::support::user_message::generation_cancelled().into_transport()
                    );
                }
                result
            })
        });
        drop(progress_tx);
        for message in progress_rx {
            emit(&message);
        }
        handle.join().map_err(|_| {
            UserMessage::new(codes::GENERATION_ASSET_PREPROCESS_INTERRUPTED).into_transport()
        })?
    });
    // L'annulation prime sur un refus deja rendu : l'issue ne depend pas du moment
    // ou le son refuse a fini (le signal est collant).
    if preprocessed.is_err() && should_cancel() {
        return Err(crate::support::user_message::generation_cancelled().into_transport());
    }
    let preprocessed = preprocessed?;
    let preprocess_ms = preprocess_start.elapsed().as_millis();

    let stage_start = Instant::now();
    let mut zip_ms: u128 = 0;
    let mut image_ms: u128 = 0;
    let mut audio_processing_ms: u128 = 0;
    let mut audio_passthrough_ms: u128 = 0;
    let mut image_resize_count: usize = 0;
    // SHA-256 des sons que l'exécuteur de cette génération écrit (jamais un membre de pack
    // inclus) : l'envoi d'un projet les recopie sans décodage de contrôle.
    let mut executor_digests: Vec<String> = Vec::new();
    let mut warnings = Vec::new();

    if should_cancel() {
        return Err(crate::support::user_message::generation_cancelled().into_transport());
    }
    emit(&UserMessage::new(codes::GENERATION_LOG_STAGING_ASSETS).into_transport());

    for pre in preprocessed {
        if should_cancel() {
            return Err(crate::support::user_message::generation_cancelled().into_transport());
        }
        warnings.extend(pre.warnings);
        match pre.asset {
            PreprocessedAsset::Zip {
                canonical_zip_path,
                label,
            } => {
                emit(
                    &UserMessage::new(codes::GENERATION_NATIVE_ZIP_MERGE)
                        .param("pre_role", (pre.role).to_string())
                        .into_transport(),
                );
                let (bundle, mut zip_assets) = stage_imported_zip_bundle(
                    &pre.role,
                    &canonical_zip_path,
                    &assets_dir,
                    &mut seen_assets,
                )?;
                for asset in &zip_assets {
                    emit_asset_result(asset, emit);
                }
                warnings.extend(included_pack_notice(
                    &pre.role,
                    label,
                    &bundle,
                    &assets_dir,
                    emit,
                ));
                prepared_assets.append(&mut zip_assets);
                imported_zips.push(bundle);
                zip_ms += pre.preprocess_ms;
            }
            PreprocessedAsset::ImageAsIs {
                source_path,
                extension,
            } => {
                let prepared = stage_binary_asset_as(
                    &pre.role,
                    &source_path,
                    "image",
                    extension,
                    &assets_dir,
                    &mut seen_assets,
                    false,
                )?;
                emit_asset_result(&prepared, emit);
                prepared_assets.push(prepared);
                image_ms += pre.preprocess_ms;
            }
            PreprocessedAsset::ImageResized { png_bytes } => {
                image_resize_count += 1;
                emit(
                    &UserMessage::new(codes::GENERATION_LOG_RESIZE_320X240)
                        .param("pre_role", (pre.role).to_string())
                        .into_transport(),
                );
                let prepared = stage_binary_asset_bytes(
                    &pre.role,
                    "resized.png",
                    &png_bytes,
                    &assets_dir,
                    &mut seen_assets,
                )?;
                emit_asset_result(&prepared, emit);
                prepared_assets.push(prepared);
                image_ms += pre.preprocess_ms;
            }
            PreprocessedAsset::AudioTask { prepared, label } => {
                // Sortie relue a son adresse, dans l'ordre d'entree.
                let tools = sound_tools_ref.expect("une tache audio vient d'un outil resolu");
                let (prepared_source, audio_warnings) =
                    finish(tools, &prepared, &pre.role, &label, should_cancel)?;
                warnings.extend(audio_warnings);
                if !prepared.verbatim {
                    transformed_audio_count += 1;
                }
                // La sortie adressee n'a pas d'extension : l'asset est un MP3.
                let (prepared_asset, digest) = stage_binary_asset_digested(
                    &pre.role,
                    &prepared_source.to_string_lossy(),
                    "audio",
                    "mp3",
                    &assets_dir,
                    &mut seen_assets,
                    !prepared.verbatim,
                )?;
                executor_digests.push(digest);
                emit_asset_result(&prepared_asset, emit);
                prepared_assets.push(prepared_asset);
                if prepared.verbatim {
                    audio_passthrough_ms += pre.preprocess_ms;
                } else {
                    audio_processing_ms += pre.preprocess_ms;
                }
            }
        }
    }
    // Une annulation levee pendant la mise en dossier (mesure d'un avis) arrete la
    // generation ici, sans attendre le writer : le signal est collant.
    if should_cancel() {
        return Err(crate::support::user_message::generation_cancelled().into_transport());
    }
    let stage_ms = stage_start.elapsed().as_millis();

    let stats = NativeAssetStats {
        requested_asset_count: prepared_assets.len(),
        unique_asset_count: seen_assets.len(),
        transformed_audio_count,
        imported_zip_count: imported_zips.len(),
    };

    let notes = build_asset_notes(&canonical.options, &stats);

    emit(
        &UserMessage::new(codes::GENERATION_ASSETS_PREPARED_SUMMARY)
            .param(
                "stats_unique_asset_count",
                (stats.unique_asset_count).to_string(),
            )
            .param(
                "stats_transformed_audio_count",
                (stats.transformed_audio_count).to_string(),
            )
            .param(
                "stats_imported_zip_count",
                (stats.imported_zip_count).to_string(),
            )
            .into_transport(),
    );
    // Note: les `*_ms` ci-dessous somment le temps WALL-CLOCK passe DANS
    // chaque etape avant la parallelisation. La somme peut depasser le
    // wall-clock total si execute en parallele (c'est attendu : on a 4
    // ffmpeg qui tournent en parallele, chacun comptant 1s, total cpu 4s,
    // wall 1s).
    let total_ms = pipeline_start.elapsed().as_millis();
    emit(
        &UserMessage::new(codes::GENERATION_TIMING_ASSETS_SUMMARY)
            .param("total_ms", (total_ms).to_string())
            .param("preprocess_ms", (preprocess_ms).to_string())
            .param("stage_ms", (stage_ms).to_string())
            .into_transport(),
    );
    emit(
        &UserMessage::new(codes::GENERATION_TIMING_CPU_SUMMARY)
            .param("audio_processing_ms", (audio_processing_ms).to_string())
            .param(
                "transformed_audio_count",
                (transformed_audio_count).to_string(),
            )
            .param("audio_passthrough_ms", (audio_passthrough_ms).to_string())
            .param("image_ms", (image_ms).to_string())
            .param("image_resize_count", (image_resize_count).to_string())
            .param("zip_ms", (zip_ms).to_string())
            .into_transport(),
    );
    emit(&UserMessage::new(codes::GENERATION_ZIP_NOT_PRODUCED).into_transport());
    if !warnings.is_empty() {
        emit(
            &UserMessage::new(codes::GENERATION_AUDIO_WARNINGS_ATTACHED)
                .param("warnings", (warnings.len()).to_string())
                .into_transport(),
        );
    }

    stage_guard.disarm();
    Ok(NativeAssetPreparationReport {
        project: canonical,
        pack_uuid: project.pack_uuid.trim().to_string(),
        stage_dir: stage_dir.to_string_lossy().to_string(),
        assets_dir: assets_dir.to_string_lossy().to_string(),
        assets: prepared_assets,
        imported_zips,
        stats,
        notes,
        warnings,
        for_simulation: false,
        executor_outputs: ExecutorOutputs::from_digests(executor_digests),
    })
}

pub(crate) fn collect_asset_requests(
    project: &CanonicalProject,
    leading_silence_sec: f64,
    trailing_silence_sec: f64,
) -> Vec<AssetRequest> {
    let mut requests = Vec::new();

    if let Some(path) = project.root_audio.as_ref() {
        requests.push(audio_request(
            "rootAudio",
            path,
            leading_silence_sec,
            trailing_silence_sec,
            MessageLabel::literal("Accueil du pack", codes::GENERATION_AUDIO_ROOT_LABEL),
        ));
    }
    if let Some(path) = project.root_image.as_ref() {
        requests.push(image_request("rootImage", path));
    }
    if let Some(ritual) = &project.options.ritual {
        use crate::native_pack::ritual::{MESSAGE_AUDIO, MESSAGE_IMAGE, TITLE_AUDIO, TITLE_IMAGE};
        for (role, path, label) in [
            (TITLE_AUDIO, &ritual.title_audio, &ritual.title),
            (MESSAGE_AUDIO, &ritual.message_audio, &ritual.message),
        ] {
            if let Some(path) = path {
                requests.push(audio_request(
                    role,
                    path,
                    leading_silence_sec,
                    trailing_silence_sec,
                    MessageLabel::data(label),
                ));
            }
        }
        for (role, path) in [
            (TITLE_IMAGE, &ritual.title_image),
            (MESSAGE_IMAGE, &ritual.message_image),
        ] {
            if let Some(path) = path {
                requests.push(image_request(role, path));
            }
        }
    }
    // La vignette catalogue est écrite séparément sous `thumbnail.png` par le
    // writer depuis `project.thumbnail_image`. La préparer comme asset ordinaire
    // ajouterait une copie sous `assets/` qu'aucun élément du pack ne désigne.
    // Le message de fin global n'est écrit que si une histoire l'emprunte :
    // remplacé partout par des fins locales, son audio resterait inutilisé.
    if global_end_message_is_reached(project) {
        if let Some(path) = project.night_mode_audio.as_ref() {
            requests.push(audio_request(
                "nightModeAudio",
                path,
                leading_silence_sec,
                trailing_silence_sec,
                MessageLabel::literal("Mode nuit", codes::GENERATION_AUDIO_NIGHT_LABEL),
            ));
        }
    }

    for entry in &project.entries {
        collect_entry_requests(
            entry,
            "root",
            &mut requests,
            project.options.auto_next,
            leading_silence_sec,
            trailing_silence_sec,
        );
    }
    for entry in &project.shared_entries {
        collect_entry_requests(
            entry,
            "shared",
            &mut requests,
            project.options.auto_next,
            leading_silence_sec,
            trailing_silence_sec,
        );
    }
    if !project.options.auto_next {
        collect_native_graph_requests(
            project.native_graph.as_ref(),
            &mut requests,
            leading_silence_sec,
            trailing_silence_sec,
        );
    }

    requests
}

pub(crate) fn native_graph_asset_role(stage_id: &str, field: &str) -> String {
    format!("nativeGraph/{}/{}", sanitize_stage_label(stage_id), field)
}

fn native_graph_stage_uuid(stage: &serde_json::Value) -> Option<&str> {
    stage
        .get("uuid")
        .or_else(|| stage.get("id"))
        .and_then(|value| value.as_str())
        .filter(|value| !value.trim().is_empty())
}

pub(crate) fn active_native_graph(
    native_graph: Option<&serde_json::Value>,
) -> Option<&serde_json::Value> {
    let graph = native_graph?;
    let preserve_for_roundtrip = graph
        .get("preserveForRoundTrip")
        .and_then(|value| value.as_bool())
        .or_else(|| graph.get("roundTripMode").and_then(|value| value.as_bool()))
        == Some(true);
    if !preserve_for_roundtrip {
        return None;
    }
    graph
        .get("document")
        .and_then(|value| value.as_object())
        .map(|_| graph)
}

fn collect_native_graph_requests(
    native_graph: Option<&serde_json::Value>,
    requests: &mut Vec<AssetRequest>,
    leading_silence_sec: f64,
    trailing_silence_sec: f64,
) {
    let Some(stages) = active_native_graph(native_graph)
        .and_then(|graph| graph.get("document"))
        .and_then(|document| document.get("stageNodes"))
        .and_then(|value| value.as_array())
    else {
        return;
    };

    for stage in stages {
        let stage_id = native_graph_stage_uuid(stage).unwrap_or("stage");
        if let Some(path) = stage.get("audio").and_then(|value| value.as_str()) {
            requests.push(audio_request(
                &native_graph_asset_role(stage_id, "audio"),
                path,
                leading_silence_sec,
                trailing_silence_sec,
                stage_audio_label(stage.get("name").and_then(|v| v.as_str()).unwrap_or("")),
            ));
        }
        if let Some(path) = stage.get("image").and_then(|value| value.as_str()) {
            requests.push(image_request(
                &native_graph_asset_role(stage_id, "image"),
                path,
            ));
        }
    }
}

/// Rattache à leur entrée d'auteur les requêtes qu'une branche vient de
/// produire. `get_or_insert` laisse intactes celles qu'une entrée fille a déjà
/// estampillées : une requête appartient à l'entrée la plus proche, pas au
/// dossier qui la contient.
fn stamp_entry_id(requests: &mut [AssetRequest], first: usize, entry_id: &str) {
    if entry_id.is_empty() {
        return;
    }
    for request in &mut requests[first..] {
        request.entry_id.get_or_insert_with(|| entry_id.to_string());
    }
}

fn collect_entry_requests(
    entry: &CanonicalEntry,
    prefix: &str,
    requests: &mut Vec<AssetRequest>,
    auto_next: bool,
    leading_silence_sec: f64,
    trailing_silence_sec: f64,
) {
    match entry {
        CanonicalEntry::Menu(menu) => {
            let label = scoped_label_id(prefix, &menu.id, &menu.name);
            let first = requests.len();
            if let Some(path) = menu.audio.as_ref() {
                requests.push(audio_request(
                    &format!("{}/menuAudio", label),
                    path,
                    leading_silence_sec,
                    trailing_silence_sec,
                    generation_audio_label(&menu.name, false, None),
                ));
            }
            // « Écran transparent » : le constructeur écrit `image: null`.
            if let Some(path) = menu.image.as_ref().filter(|_| !menu.auto_black_image) {
                requests.push(image_request(&format!("{}/menuImage", label), path));
            }
            for child in &menu.children {
                collect_entry_requests(
                    child,
                    &label,
                    requests,
                    auto_next,
                    leading_silence_sec,
                    trailing_silence_sec,
                );
            }
            stamp_entry_id(requests, first, &menu.id);
        }
        CanonicalEntry::Story(story) => {
            let label = scoped_label_id(prefix, &story.id, &story.name);
            let first = requests.len();
            if let Some(path) = story.audio.as_ref() {
                requests.push(audio_request(
                    &format!("{}/storyAudio", label),
                    path,
                    leading_silence_sec,
                    trailing_silence_sec,
                    generation_audio_label(&story.name, true, None),
                ));
            }
            if let Some(path) = story.item_audio.as_ref() {
                requests.push(audio_request(
                    &format!("{}/itemAudio", label),
                    path,
                    leading_silence_sec,
                    trailing_silence_sec,
                    generation_audio_label(&story.name, true, None),
                ));
            }
            let sequence_len = story.after_playback_sequence.len();
            if end_prompt_is_active(auto_next, sequence_len) {
                if let Some(path) = story.after_playback_prompt_audio.as_ref() {
                    requests.push(audio_request(
                        &format!("{}/afterPlaybackPromptAudio", label),
                        path,
                        leading_silence_sec,
                        trailing_silence_sec,
                        generation_audio_label(&story.name, true, None),
                    ));
                }
            }
            if end_sequence_is_active(auto_next, sequence_len) {
                for (index, step) in story.after_playback_sequence.iter().enumerate() {
                    if let Some(path) = step.audio.as_ref() {
                        requests.push(audio_request(
                            &format!("{}/afterPlaybackSequence/{}/audio", label, index),
                            path,
                            leading_silence_sec,
                            trailing_silence_sec,
                            generation_audio_label(&story.name, true, Some(&step.name)),
                        ));
                    }
                    if let Some(path) = step.image.as_ref() {
                        requests.push(image_request(
                            &format!("{}/afterPlaybackSequence/{}/image", label, index),
                            path,
                        ));
                    }
                }
            }
            if end_home_step_is_active(auto_next, sequence_len, story.home) {
                if let Some(step) = story.after_playback_home_step.as_ref() {
                    if let Some(path) = step.audio.as_ref() {
                        requests.push(audio_request(
                            &format!("{}/afterPlaybackHomeStep/audio", label),
                            path,
                            leading_silence_sec,
                            trailing_silence_sec,
                            generation_audio_label(&story.name, true, Some(&step.name)),
                        ));
                    }
                    if let Some(path) = step.image.as_ref() {
                        requests.push(image_request(
                            &format!("{}/afterPlaybackHomeStep/image", label),
                            path,
                        ));
                    }
                }
            }
            if let Some(path) = story.item_image.as_ref() {
                requests.push(image_request(&format!("{}/itemImage", label), path));
            }
            stamp_entry_id(requests, first, &story.id);
        }
        CanonicalEntry::Zip(zip) => {
            let first = requests.len();
            if let Some(path) = zip.zip_path.as_ref() {
                requests.push(zip_request(
                    &format!("{}/zip", scoped_label_id(prefix, &zip.id, &zip.name)),
                    &zip.name,
                    path,
                ));
            }
            stamp_entry_id(requests, first, &zip.id);
        }
    }
}

/// Avis d'un pack inclus : ses sons **distincts** (nommés par contenu après la mise en
/// dossier) qui ne vérifient pas le prédicat de trames. Deux lectures d'octets par son,
/// aucun ffmpeg ; aucun octet du ZIP ne change. Un son illisible ne donne ni avis ni
/// refus : une ligne de journal.
fn included_pack_notice(
    role: &str,
    label: MessageLabel,
    bundle: &ImportedZipBundle,
    assets_dir: &Path,
    emit: &dyn Fn(&str),
) -> Option<NativeGenerationWarning> {
    let mut sounds: Vec<&str> = bundle
        .document
        .stage_nodes
        .iter()
        .filter_map(|stage| stage.audio.value().map(String::as_str))
        .collect();
    sounds.sort_unstable();
    sounds.dedup();
    let mut count = 0usize;
    for sound in sounds {
        match frames_fit_device(&assets_dir.join(sound)) {
            Ok(true) => {}
            Ok(false) => count += 1,
            Err(error) => emit(
                &UserMessage::new(codes::FILES_NAMED_FILE_READ_FAILED)
                    .param("role", format!("{role} / {sound}"))
                    .param("reason", error.to_string())
                    .into_transport(),
            ),
        }
    }
    (count > 0).then(|| included_pack_converted_at_send_warning(role.to_string(), label, count))
}

fn emit_asset_result(asset: &PreparedAsset, emit: &dyn Fn(&str)) {
    let suffix = if asset.deduplicated {
        UserMessage::new(codes::GENERATION_ASSET_DEDUPLICATED).into_transport()
    } else {
        String::new()
    };
    let transform = if asset.transformed {
        UserMessage::new(codes::GENERATION_ASSET_TRANSFORMED).into_transport()
    } else {
        UserMessage::new(codes::GENERATION_ASSET_COPIED).into_transport()
    };
    emit(
        &UserMessage::new(codes::GENERATION_LOG_ASSET_READY)
            .param("asset_role", (asset.role).to_string())
            .param(
                "asset_staged_asset_name",
                (asset.staged_asset_name).to_string(),
            )
            .param("transform", (transform).to_string())
            .param("suffix", (suffix).to_string())
            .into_transport(),
    );
}

fn audio_request(
    role: &str,
    source_path: &str,
    leading_silence_sec: f64,
    trailing_silence_sec: f64,
    audio_label: MessageLabel,
) -> AssetRequest {
    AssetRequest {
        role: role.to_string(),
        source_path: source_path.to_string(),
        source_kind: AssetSourceKind::Audio,
        leading_silence_sec,
        trailing_silence_sec,
        audio_label,
        entry_id: None,
    }
}

fn zip_request(role: &str, name: &str, source_path: &str) -> AssetRequest {
    AssetRequest {
        role: role.to_string(),
        source_path: source_path.to_string(),
        source_kind: AssetSourceKind::Zip,
        leading_silence_sec: 0.0,
        trailing_silence_sec: 0.0,
        audio_label: MessageLabel::data(name),
        entry_id: None,
    }
}

#[cfg(test)]
mod label_tests {
    use super::*;
    use serde_json::{json, Value};

    // Fixture écrite à la main depuis la décision produit, commune au test JS.
    #[test]
    fn collected_audio_labels_match_shared_js_fixture() {
        let cases: Value = serde_json::from_str(include_str!(
            "../../../../scripts/fixtures/audio-level-labels.json"
        ))
        .unwrap();
        let catalogues: [Value; 3] = [
            serde_json::from_str(include_str!("../../../../src/locales/fr/rust.json")).unwrap(),
            serde_json::from_str(include_str!("../../../../src/locales/en/rust.json")).unwrap(),
            serde_json::from_str(include_str!("../../../../src/locales/it/rust.json")).unwrap(),
        ];
        fn render(value: &Value, catalogue: &Value) -> String {
            if let Some(text) = value.as_str() {
                return text.to_string();
            }
            let mut text = catalogue[value["code"].as_str().unwrap()]
                .as_str()
                .unwrap()
                .to_string();
            for (key, value) in value["params"].as_object().unwrap() {
                text = text.replace(&format!("{{{{{key}}}}}"), &render(value, catalogue));
            }
            text
        }
        for case in cases.as_array().unwrap() {
            let source = &case["source"];
            let field = case["field"].as_str().unwrap();
            let mut entry = json!({"type":"story", "id":"entry", "name": source["entry"].as_str().unwrap_or(""), "audio":"story.mp3", "itemAudio":"title.mp3", "controlSettings":{"home":true}});
            if source["kind"] == "menu" {
                entry["type"] = json!("menu");
            }
            if field.contains("Sequence") || field.contains("HomeStep") {
                entry["afterPlaybackSequence"] = json!([
                    {"id":"step", "name":source["step"], "audio":"step.mp3"},
                    {"id":"second", "name":"Autre", "audio":"second.mp3"}
                ]);
                entry["afterPlaybackHomeStep"] =
                    json!({"id":"home", "name":source["step"], "audio":"home.mp3"});
            }
            if field == "afterPlaybackPromptAudio" {
                entry["afterPlaybackPromptAudio"] = json!("prompt.mp3");
            }
            let project: Project = serde_json::from_value(json!({
                "name":"Labels", "projectType":"pack", "globalOptions":{"autoNext":false,"nightMode":false},
                "rootAudio":"root.mp3", "nightModeAudio":"night.mp3", "rootEntries":[entry],
                "nativeGraph":{"preserveForRoundTrip":true,"document":{"stageNodes":[
                    {"id":"id", "name":source["stage"].as_str().unwrap_or(""), "audio":"graph.mp3"}
                ]}}
            }))
            .unwrap();
            let project = canonicalize_project(&project);
            let requests = collect_asset_requests(&project, 0.0, 0.0);
            let request = requests
                .iter()
                .find(|request| {
                    request.role == field || request.role.ends_with(&format!("/{field}"))
                })
                .unwrap_or_else(|| panic!("requête absente : {case}"));
            assert_eq!(
                request.audio_label.to_string(),
                case["expected"]["fr"].as_str().unwrap(),
                "{case}"
            );
            for (language, catalogue) in ["fr", "en", "it"].into_iter().zip(&catalogues) {
                assert_eq!(
                    render(&request.audio_label.value(), catalogue),
                    case["expected"][language].as_str().unwrap(),
                    "{language}: {case}"
                );
            }
        }
    }
}
