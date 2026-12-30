mod commands;
mod domain;
mod native_pack;
mod services;
mod support;

#[cfg(test)]
mod sound_oracle;
#[cfg(test)]
mod test_support;

fn cleanup_old_files_in_dir(dir: &std::path::Path, max_age: std::time::Duration) {
    if !dir.is_dir() {
        return;
    }
    let cutoff = std::time::SystemTime::now()
        .checked_sub(max_age)
        .unwrap_or(std::time::UNIX_EPOCH);
    if let Ok(entries) = std::fs::read_dir(dir) {
        for entry in entries.flatten() {
            let path = entry.path();
            if !path.is_file() {
                continue;
            }
            if let Ok(meta) = entry.metadata() {
                if let Ok(modified) = meta.modified() {
                    if modified < cutoff {
                        let _ = std::fs::remove_file(&path);
                    }
                }
            }
        }
    }
}

fn cleanup_application_cache(dir: &std::path::Path) {
    let max_age = std::time::Duration::from_secs(24 * 3600);
    support::temp::cleanup_orphan_session_workspaces(
        &dir.join(support::temp::SESSION_WORKSPACES_DIR),
        max_age,
    );
    services::project_files::cleanup_old_audio_previews(
        &dir.join(support::temp::AUDIO_PREVIEWS_DIR),
        max_age,
    );
    // Essais de voix : la synthèse les range dans son sous-dossier habituel.
    cleanup_old_files_in_dir(
        &dir.join(support::temp::AUDIO_PREVIEWS_DIR)
            .join("voix-generees"),
        max_age,
    );
    for cache_dir in [
        support::temp::TEMP_IMAGES_DIR,
        support::temp::PODCAST_MEDIA_DIR,
        support::temp::YOUTUBE_MEDIA_DIR,
        support::imported_pack::IMPORTED_PACK_CACHE_DIR,
    ] {
        cleanup_old_files_in_dir(&dir.join(cache_dir), max_age);
    }
}

/// Lancement : les enregistrements interrompus des sessions sont finalisés AVANT la purge
/// des sessions de plus de 24 h (qui supprimerait leur dossier, donc la prise). Sans
/// dossier de données, la purge seule tourne : elle épargne déjà les sessions qui
/// gardent un journal.
fn recover_recordings_then_clean_cache(
    recovery: &services::microphone::recovery::RecoveryState,
    cache_dir: &std::path::Path,
    data_dir: Option<&std::path::Path>,
    clean_cache: impl FnOnce(),
) {
    let Some(data_dir) = data_dir else {
        recovery.finish_sessions();
        clean_cache();
        return;
    };
    services::microphone::recovery::recover_sessions(
        recovery,
        &cache_dir.join(support::temp::SESSION_WORKSPACES_DIR),
        &data_dir.join(services::microphone::recovery::RECOVERED_DIR),
    );
    clean_cache();
}

fn cleanup_temp_images() {
    support::temp::cleanup_orphan_session_workspaces(
        &std::env::temp_dir().join("story_studio_catalogue"),
        std::time::Duration::from_secs(24 * 3600),
    );
    for dir_name in [
        support::temp::TEMP_IMAGES_DIR,
        support::temp::LEGACY_TEMP_IMAGES_DIR,
    ] {
        cleanup_old_files_in_dir(
            &std::env::temp_dir().join(dir_name),
            std::time::Duration::from_secs(24 * 3600),
        );
    }
}

const LOG_MAX_FILE_SIZE: u128 = 5_000_000;

fn log_plugin_builder(disk: Option<tauri_plugin_log::TargetKind>) -> tauri_plugin_log::Builder {
    use tauri_plugin_log::{Target, TargetKind};
    let mut targets = vec![Target::new(disk.unwrap_or(TargetKind::Stderr))];
    if cfg!(debug_assertions) {
        targets.push(Target::new(TargetKind::Stdout));
    }
    tauri_plugin_log::Builder::new()
        .targets(targets)
        .max_file_size(LOG_MAX_FILE_SIZE)
        .rotation_strategy(tauri_plugin_log::RotationStrategy::KeepAll)
        .level(log::LevelFilter::Trace)
}

fn prepare_logging<R: tauri::Runtime>(
    app: &tauri::AppHandle<R>,
    buffer: &support::startup_log::StartupLog,
    target: tauri_plugin_log::TargetKind,
) -> Result<(), Box<dyn std::error::Error>> {
    let (plugin, _, logger) = log_plugin_builder(Some(target)).split(app)?;
    app.plugin(plugin)?;
    buffer.attach(logger);
    // Keep the plugin permissive for later preference changes, but fail quiet
    // until the frontend explicitly requests a more verbose level.
    log::set_max_level(log::LevelFilter::Warn);
    Ok(())
}

fn initialize_resources<R: tauri::Runtime>(
    app: &tauri::AppHandle<R>,
) -> Result<(), Box<dyn std::error::Error>> {
    use tauri::Manager;
    support::tool_resolver::initialize_resource_dir(app.path().resource_dir()?);
    Ok(())
}

trait StartupWriterWork {
    fn cleanup_temporary(&self);
    fn cleanup_cache(&self);
    fn start_watching(&self);
    fn clean_at_startup(&self);
}

struct NativeStartupWriter<'a>(&'a tauri::AppHandle);
impl StartupWriterWork for NativeStartupWriter<'_> {
    fn cleanup_temporary(&self) {
        std::thread::spawn(cleanup_temp_images);
    }
    fn cleanup_cache(&self) {
        use tauri::Manager;
        if let Ok(dir) = self.0.path().app_cache_dir() {
            let recovery = self
                .0
                .state::<services::microphone::recovery::RecoveryState>()
                .inner()
                .clone();
            let data_dir = self.0.path().app_data_dir().ok();
            // Le compte rendu attend la fin de la récupération des sessions.
            recovery.expect_sessions();
            std::thread::spawn(move || {
                recover_recordings_then_clean_cache(&recovery, &dir, data_dir.as_deref(), || {
                    cleanup_application_cache(&dir)
                })
            });
        }
    }
    fn start_watching(&self) {
        services::catalogue::start_watching(self.0);
    }
    fn clean_at_startup(&self) {
        services::catalogue::open::clean_at_startup(self.0);
    }
}

fn writer_startup(work: &impl StartupWriterWork) {
    work.cleanup_temporary();
    work.cleanup_cache();
    work.start_watching();
    work.clean_at_startup();
}

fn setup_startup<R: tauri::Runtime>(
    app: &tauri::AppHandle<R>,
    buffer: &support::startup_log::StartupLog,
    target: tauri_plugin_log::TargetKind,
    writer_work: &impl StartupWriterWork,
) -> Result<bool, Box<dyn std::error::Error>> {
    use tauri::Manager;
    let admitted = admit_startup(
        app,
        |_| prepare_logging(app, buffer, target),
        || writer_startup(writer_work),
    )?;
    if admitted {
        if let Ok(dir) = app.path().app_log_dir() {
            commands::diagnostics::prune_old_log_files(&dir, 3);
        }
    }
    Ok(admitted)
}

fn startup_builder<R: tauri::Runtime>(
    builder: tauri::Builder<R>,
    single_instance: tauri::plugin::TauriPlugin<R>,
) -> tauri::Builder<R> {
    let builder = builder
        .plugin(single_instance)
        .manage(services::catalogue::CatalogueState::default())
        .manage(services::microphone::recovery::RecoveryState::default())
        .manage(std::sync::Arc::new(
            commands::generation::GenerationCancelState::default(),
        ))
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init());
    // Catalogue covers by stable address (`<img src>`), see the adapter.
    commands::catalogue_cover_protocol::register(builder)
}

/// Shared setup ordering: admission, resources/logging, then writer-only work.
/// Log pruning (`prune_old_log_files`) also runs in degraded mode, on purpose:
/// it only touches this process's own log directory.
/// A blocked process never installs a logger or touches shared startup state.
pub(crate) fn admit_startup<R: tauri::Runtime>(
    app: &tauri::AppHandle<R>,
    prepare: impl FnOnce(bool) -> Result<(), Box<dyn std::error::Error>>,
    cleanup: impl FnOnce(),
) -> Result<bool, Box<dyn std::error::Error>> {
    admit_startup_with_resources(app, || initialize_resources(app), prepare, cleanup)
}

pub(crate) fn admit_startup_with_resources<R: tauri::Runtime>(
    app: &tauri::AppHandle<R>,
    resources: impl FnOnce() -> Result<(), Box<dyn std::error::Error>>,
    prepare: impl FnOnce(bool) -> Result<(), Box<dyn std::error::Error>>,
    cleanup: impl FnOnce(),
) -> Result<bool, Box<dyn std::error::Error>> {
    let owns_writer = match services::catalogue::initialize(app) {
        Ok(()) => true,
        Err(cause) if cause.code == support::user_message::codes::CATALOG_ALREADY_OPEN => {
            return Ok(false)
        }
        Err(_) => false,
    };
    // Automatic scans may need bundled 7-Zip immediately. Resolve tools before
    // installing logging or starting any writer-owned background work.
    resources()?;
    prepare(owns_writer)?;
    if owns_writer {
        cleanup();
    } else {
        log::warn!(target: "boot", "Catalogue unavailable: shared startup cleanup skipped");
    }
    Ok(true)
}

fn invoke_with_audio_bench<T>(
    bench_only: bool,
    audio_bench: bool,
    invoke: T,
    ordinary: impl FnOnce(T) -> bool,
    bench: impl FnOnce(T) -> bool,
) -> bool {
    if bench_only {
        audio_bench && bench(invoke)
    } else {
        ordinary(invoke)
    }
}

#[cfg(test)]
#[test]
fn production_audio_commands_are_ordinary_and_bench_commands_are_not() {
    use commands::audio_output::is_bench_only_command;
    use commands::audio_output::PRODUCTION_COMMANDS;
    // Liste fermée : toute commande `audio_output_*` hors de cette liste est de banc.
    assert_eq!(
        PRODUCTION_COMMANDS,
        [
            "audio_output_claim",
            "audio_output_open_file",
            "audio_output_open_entry",
            "audio_output_play",
            "audio_output_pause",
            "audio_output_seek",
            "audio_output_stop",
            "audio_output_unload",
            "audio_output_state",
            "audio_output_warm",
            "audio_output_notify",
            "audio_output_open_recipe",
            "audio_output_update_recipe",
            "audio_output_shuttle",
            "audio_output_play_range",
        ]
    );
    assert!(is_bench_only_command("audio_output_added_later_by_mistake"));
    assert!(is_bench_only_command("audio_probe_added_later_by_mistake"));
    for name in PRODUCTION_COMMANDS {
        assert!(!is_bench_only_command(name), "{name}");
        // Réservée à rien : le routeur ordinaire la sert, banc ou non.
        for audio_bench in [false, true] {
            assert!(invoke_with_audio_bench(
                is_bench_only_command(name),
                audio_bench,
                (),
                |_| true,
                |_| panic!("bench")
            ));
        }
    }
    for name in [
        "audio_output_load_files",
        "audio_output_load_recipe",
        "audio_output_witness_summary",
        "audio_probe_clock",
        "audio_probe_begin",
        "audio_probe_next",
    ] {
        assert!(is_bench_only_command(name), "{name}");
        // Production : refusée sans atteindre aucun des deux routeurs.
        assert!(!invoke_with_audio_bench(
            is_bench_only_command(name),
            false,
            (),
            |_| panic!("ordinary"),
            |_| panic!("bench")
        ));
        // Binaire E2E : servie par le routeur de banc seulement.
        assert!(invoke_with_audio_bench(
            is_bench_only_command(name),
            true,
            (),
            |_| panic!("ordinary"),
            |_| true
        ));
    }
    assert!(invoke_with_audio_bench(
        is_bench_only_command("microphone_start"),
        false,
        (),
        |_| true,
        |_| panic!("bench")
    ));
}

fn with_audio_bench(
    audio_bench: bool,
    ordinary: fn(tauri::ipc::Invoke<tauri::Wry>) -> bool,
) -> impl Fn(tauri::ipc::Invoke<tauri::Wry>) -> bool {
    #[cfg(feature = "audio-probe")]
    let bench: fn(tauri::ipc::Invoke<tauri::Wry>) -> bool = tauri::generate_handler![
        commands::audio_output::audio_output_load_files,
        commands::audio_output::audio_output_load_recipe,
        commands::audio_output::audio_output_witness_summary,
        commands::audio_probe::audio_probe_clock,
        commands::audio_probe::audio_probe_begin,
        commands::audio_probe::audio_probe_next,
    ];
    #[cfg(not(feature = "audio-probe"))]
    let bench: fn(tauri::ipc::Invoke<tauri::Wry>) -> bool = tauri::generate_handler![
        commands::audio_output::audio_output_load_files,
        commands::audio_output::audio_output_load_recipe,
        commands::audio_output::audio_output_witness_summary,
    ];
    move |invoke| {
        let bench_only = commands::audio_output::is_bench_only_command(invoke.message.command());
        invoke_with_audio_bench(bench_only, audio_bench, invoke, ordinary, bench)
    }
}

// The default macOS Quit item sends terminate: without a window close request.
#[cfg(target_os = "macos")]
fn guard_quit_menu<R: tauri::Runtime>(app: &tauri::AppHandle<R>) -> tauri::Result<()> {
    use tauri::menu::{MenuItem, MenuItemKind, PredefinedMenuItem};
    let Some(menu) = app.menu() else {
        return Ok(());
    };
    let items = menu.items()?;
    let Some(MenuItemKind::Submenu(application)) = items.first() else {
        return Ok(());
    };
    let title = PredefinedMenuItem::quit(app, None)?.text()?;
    for item in application.items()? {
        let MenuItemKind::Predefined(quit) = item else {
            continue;
        };
        if quit.text()? != title {
            continue;
        }
        let guarded = MenuItem::new(app, &title, true, Some("CmdOrCtrl+Q"))?;
        let id = guarded.id().clone();
        application.append(&guarded)?;
        application.remove(&quit)?;
        app.on_menu_event(move |app, event| {
            if event.id() == &id {
                request_main_close(app);
            }
        });
        break;
    }
    Ok(())
}

#[cfg(target_os = "macos")]
fn request_main_close<R: tauri::Runtime>(app: &tauri::AppHandle<R>) {
    use tauri::Manager;
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
        let _ = window.close();
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // Warn stays the threshold if the frontend never loads or set_log_level fails.
    // At boot the frontend always calls set_log_level: warn, or info when verbose.
    log::set_logger(&support::startup_log::LOGGER).expect("startup logger");
    log::set_max_level(log::LevelFilter::Warn);

    let context = tauri::generate_context!();
    let audio_bench = services::audio_output::is_bench_profile(&context.config().identifier);

    startup_builder(
        tauri::Builder::default(),
        tauri_plugin_single_instance::init(|app, _, _| {
            use tauri::Manager;
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.show();
                let _ = window.unminimize();
                let _ = window.set_focus();
            }
        }),
    )
    .manage(commands::lunii_device::Registry::default())
    .manage(commands::audio_workshop::AudioWorkshopState::default())
    .manage(support::audio_norm::analysis::SoundAnalysisState::default())
    .on_page_load(|webview, payload| {
        // Une page qui se (re)charge n'a plus de lecteur : le moteur coupe sa prise lui-même.
        if payload.event() == tauri::webview::PageLoadEvent::Started {
            use tauri::Manager;
            if let Some(service) =
                webview.try_state::<std::sync::Arc<commands::audio_output::OutputService>>()
            {
                service.release_owner(webview.label());
            }
        }
    })
    .register_asynchronous_uri_scheme_protocol("lunii-cover", |context, request, responder| {
        let app = context.app_handle().clone();
        tauri::async_runtime::spawn_blocking(move || {
            let bytes = commands::lunii_device::cover(&app, request.uri().path());
            let response = tauri::http::Response::builder()
                .status(if bytes.is_ok() { 200 } else { 404 })
                .header("Content-Type", "image/png")
                .header("Cache-Control", "no-store")
                .header("Access-Control-Allow-Origin", "*")
                .body(bytes.unwrap_or_default())
                .unwrap_or_default();
            responder.respond(response);
        });
    })
    .setup(move |app| {
        use tauri::Manager;
        if !setup_startup(
            app.handle(),
            &support::startup_log::LOGGER,
            tauri_plugin_log::TargetKind::LogDir {
                file_name: Some("story-studio".into()),
            },
            &NativeStartupWriter(app.handle()),
        )? {
            return Ok(());
        }
        #[cfg(target_os = "macos")]
        if let Err(error) = guard_quit_menu(app.handle()) {
            log::warn!("Failed to install the Quit menu guard: {error}");
        }
        services::storyteller_device::platform::initialize_discovery(
            &app.config().identifier,
            std::env::var("SS_E2E_LUNII").ok().as_deref(),
        );
        commands::lunii_device::watch(app.handle().clone());
        // Cache disque des analyses de sons, à côté de celui des pics.
        if let Ok(root) = app.path().app_cache_dir() {
            native_pack::initialize_mp3_cache(root.join(native_pack::MP3_CACHE_DIR));
            app.state::<support::audio_norm::analysis::SoundAnalysisState>()
                .use_disk_cache(root.join(support::audio_norm::analysis::DISK_CACHE_DIR));
        }
        app.manage(std::sync::Arc::new(
            services::microphone::MicrophoneRecorder::new(
                services::microphone::source::select_source(
                    &app.config().identifier,
                    std::env::var("SS_E2E_MICROPHONE").ok().as_deref(),
                ),
            ),
        ));
        #[cfg(feature = "audio-probe")]
        if audio_bench {
            app.manage(commands::audio_probe::ProbeState::default());
        }
        // Le service est léger : le moteur (pilote, fils) ne naît qu'au premier `claim`.
        app.manage(std::sync::Arc::new(
            commands::audio_output::OutputService::new(
                app.handle().clone(),
                &app.config().identifier,
            ),
        ));
        #[cfg(target_os = "linux")]
        {
            let default_icon = app.default_window_icon().cloned();
            if let Some(window) = app.get_webview_window("main") {
                if let Some(icon) = default_icon {
                    if let Err(error) = window.set_icon(icon) {
                        log::warn!(
                            target: "boot",
                            "Linux window icon could not be applied: {error}"
                        );
                    }
                }
                let pinch_window = window.clone();
                if let Err(error) = window.with_webview(move |platform_webview| {
                    if let Err(error) = support::linux_webview_gestures::install_pinch_bridge(
                        pinch_window,
                        platform_webview,
                    ) {
                        log::warn!(
                            target: "viewport",
                            "Linux pinch bridge could not be installed: {error}"
                        );
                    }
                }) {
                    log::warn!(
                        target: "viewport",
                        "Linux WebView is unavailable for pinch handling: {error}"
                    );
                }
            }
        }
        log::warn!(target: "boot",
            "Story Studio {} started (os = {})",
            env!("CARGO_PKG_VERSION"),
            std::env::consts::OS,
        );
        Ok(())
    })
    .invoke_handler(with_audio_bench(
        audio_bench,
        tauri::generate_handler![
            commands::audio_output::audio_output_claim,
            commands::audio_output::audio_output_open_file,
            commands::audio_output_entry::audio_output_open_entry,
            commands::audio_output::audio_output_play,
            commands::audio_output::audio_output_pause,
            commands::audio_output::audio_output_seek,
            commands::audio_output::audio_output_stop,
            commands::audio_output::audio_output_unload,
            commands::audio_output::audio_output_state,
            commands::audio_output::audio_output_warm,
            commands::audio_output::audio_output_notify,
            // Écoute de la recette de l'atelier : ouverture, mise à jour, navette, plage.
            commands::audio_output::audio_output_open_recipe,
            commands::audio_output::audio_output_update_recipe,
            commands::audio_output::audio_output_shuttle,
            commands::audio_output::audio_output_play_range,
            commands::release_check::check_stable_release,
            commands::catalogue::catalogue_start_scan,
            commands::catalogue::catalogue_cancel_operation,
            commands::catalogue::catalogue_get_operation,
            commands::catalogue::catalogue_list_operations,
            commands::catalogue::catalogue_reveal_exemplar,
            commands::catalogue::catalogue_reveal_path,
            commands::catalogue_open::catalogue_open_consultation,
            commands::catalogue_open::catalogue_prepare_editor_entry,
            commands::catalogue_backup::catalogue_plan_export,
            commands::catalogue_backup::catalogue_start_export,
            commands::catalogue_backup::catalogue_preview_import,
            commands::catalogue_backup::catalogue_apply_import,
            commands::catalogue_backup::catalogue_get_import_preview,
            commands::catalogue_assembly::catalogue_prepare_assembly,
            commands::catalogue_assembly::catalogue_transfer_assembly,
            commands::catalogue_assembly::catalogue_release_assembly,
            commands::catalogue_assembly::catalogue_retain_assembly_task,
            commands::catalogue_assembly::catalogue_finish_assembly_task,
            commands::catalogue_open::catalogue_release_editor_extractions,
            commands::catalogue_open::catalogue_record_generation,
            commands::catalogue_open::catalogue_read_consultation_asset,
            commands::catalogue_open::catalogue_close_consultation,
            commands::catalogue_files::catalogue_plan_file_operation,
            commands::catalogue_files::catalogue_release_file_plan,
            commands::catalogue_files::catalogue_start_file_operation,
            commands::catalogue_files::catalogue_prepare_permanent_delete,
            commands::catalogue_files::catalogue_confirm_file_removal,
            commands::catalogue_files::catalogue_identical_copies,
            commands::catalogue_files::catalogue_cancel_identical_copies,
            commands::catalogue_files::catalogue_find_duplicates,
            commands::catalogue_files::catalogue_get_duplicate_results,
            commands::catalogue_files::catalogue_release_duplicate_results,
            commands::catalogue_files::catalogue_prepare_checker_entry,
            commands::catalogue_files::catalogue_release_checker_entry,
            commands::catalogue_files::catalogue_project_access,
            commands::catalogue_data::catalogue_get_card,
            commands::catalogue_lunii::catalogue_lunii_open,
            commands::catalogue_lunii::catalogue_lunii_permission,
            commands::catalogue_lunii::catalogue_lunii_set_permission,
            commands::catalogue_data::catalogue_list_tags,
            commands::catalogue_data::catalogue_list_unreferenced,
            commands::catalogue_data::catalogue_preview_forget,
            commands::catalogue_data::catalogue_preview_remove_cards,
            commands::catalogue_data::catalogue_remove_cards,
            commands::catalogue_data::catalogue_remove_missing_exemplar,
            commands::catalogue_data::catalogue_last_undo,
            commands::catalogue_data::catalogue_mutate,
            commands::catalogue_data::catalogue_stage_cover,
            commands::catalogue_data::catalogue_discard_covers,
            commands::catalogue::catalogue_list_entries,
            commands::lunii_device::lunii_device_list,
            commands::lunii_device::lunii_device_open,
            commands::lunii_device::lunii_device_inspect,
            commands::lunii_device::lunii_device_mirror,
            commands::lunii_device::lunii_device_send,
            commands::lunii_device::lunii_device_cancel,
            commands::lunii_device::lunii_device_remove,
            commands::lunii_device::lunii_device_reorder,
            commands::lunii_device::lunii_device_hide,
            commands::lunii_device::lunii_device_repair,
            commands::lunii_device::lunii_device_restore,
            commands::lunii_device::lunii_device_resume_replacement,
            commands::lunii_device::lunii_device_release_quarantines,
            commands::lunii_device::lunii_device_orphan,
            commands::lunii_device::lunii_device_orphans_restore,
            commands::lunii_device::lunii_device_name_story,
            commands::lunii_device::lunii_device_rename,
            commands::lunii_device::lunii_device_repatriate,
            commands::lunii_device::lunii_device_eject,
            commands::catalogue::catalogue_list_sources,
            commands::catalogue::catalogue_add_source,
            commands::catalogue::catalogue_add_pack,
            commands::catalogue::catalogue_remove_source,
            commands::catalogue::catalogue_preview_remove_source,
            commands::catalogue::catalogue_get_source_exclusions,
            commands::catalogue::catalogue_begin_write,
            commands::catalogue::catalogue_finish_write,
            commands::generation::generate_pack,
            commands::generation::cancel_generate_pack,
            commands::generation::project_pack_for_simulation,
            commands::generation::copy_project_to_graph,
            commands::generation::verify_project_graph_copy,
            commands::files::path_kinds,
            commands::files::resolve_project_folder,
            commands::files::rename_project_folder,
            commands::files::rename_media_file,
            commands::files::validate_media_rename_name,
            commands::files::copy_project_media,
            commands::files::audio_workshop_check_source,
            commands::files::audio_workshop_inspect_source,
            commands::files::audio_workshop_source_quick_key,
            commands::files::audio_workshop_relink_fingerprints,
            commands::audio_workshop::audio_workshop_apply_gesture,
            commands::audio_workshop::audio_workshop_publish,
            commands::audio_workshop::audio_workshop_confirm_assigned,
            commands::audio_workshop::audio_workshop_roll_back,
            commands::audio_workshop::audio_workshop_recover,
            commands::files::media::deletable_project_media,
            commands::files::media::delete_workspace_media_file,
            commands::files::extract_audio_embedded_image,
            commands::files::audio_original_available,
            commands::files::restore_audio_original,
            commands::files::validate_lunii_zip_cmd,
            commands::pack::acquire_advanced_pack_document,
            commands::project_codec::validate_advanced_payload,
            commands::project_codec::ipc::read_advanced_graph_view,
            commands::advanced_view::read_advanced_view_state,
            commands::advanced_view::write_advanced_view_state,
            commands::advanced_view::rename_advanced_view_state,
            commands::project_codec::create_advanced_document,
            commands::project_codec::assess_advanced_payload_readiness,
            commands::project_codec::ipc::apply_advanced_gesture,
            commands::advanced_export::export_advanced_pack,
            commands::files::scan_import_folder,
            commands::files::list_folder_media_files,
            commands::pack::load_pack_zip,
            commands::pack::get_pack_asset,
            commands::pack::unpack_zip_to_entries,
            commands::pack::convert_folder_pack_to_zip,
            commands::pack::convert_folder_pack_to_named_zip,
            commands::pack::inspect_pack_archive,
            commands::pack::extract_pack_bundle_child,
            commands::pack::classify_pack_editability,
            commands::pack::check_pack_identity,
            commands::pack::read_pack_identity_lock,
            commands::pack::analyze_community_pack,
            commands::pack::create_fixed_community_pack,
            commands::xtts::xtts_get_status,
            commands::xtts::xtts_generate_audio,
            commands::piper::piper_list_voices,
            commands::piper::piper_ensure_voice,
            commands::piper::piper_generate_audio,
            commands::comfyui::comfyui_check,
            commands::comfyui::comfyui_list_workflows,
            commands::comfyui::comfyui_import_workflow,
            commands::comfyui::comfyui_delete_workflow,
            commands::comfyui::comfyui_watch_progress,
            commands::comfyui::comfyui_submit_job,
            commands::comfyui::comfyui_poll_job,
            commands::comfyui::comfyui_download_output,
            commands::media_probe::probe_media_files,
            commands::media_probe::media_file_stamps,
            commands::audio_level::measure_audio_level,
            commands::audio_peaks::audio_waveform_peaks,
            commands::source_requests::audio_source_request,
            commands::source_requests::audio_source_cancel,
            commands::podcast::fetch_podcast_feed,
            commands::podcast::search_podcasts,
            commands::podcast::download_podcast_media,
            commands::youtube::fetch_youtube_list,
            commands::youtube::fetch_youtube_audio_languages,
            commands::youtube::download_youtube_audio,
            commands::youtube::split_youtube_audio,
            commands::youtube::update_ytdlp,
            commands::session::create_session_workspace,
            commands::session::cleanup_session_workspace,
            commands::session::retain_session_workspace,
            commands::session::list_session_recoveries,
            commands::microphone::microphone_start,
            commands::microphone::microphone_stop,
            commands::microphone::microphone_set_paused,
            commands::microphone::microphone_cancel,
            commands::microphone::microphone_commit,
            commands::microphone::microphone_prepare,
            commands::microphone::microphone_recovery_notice,
            commands::diagnostics::startup_blocked,
            commands::diagnostics::exit_secondary_instance,
            commands::diagnostics::set_log_level,
            commands::diagnostics::get_current_log_file
        ],
    ))
    .run(context)
    .expect("error while running tauri application");
}
