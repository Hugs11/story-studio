//! Commandes du moteur audio natif.
//!
//! Production : `audio_output_claim` (prendre la main au geste, avec le jeton né côté
//! interface), `open_file`, `open_recipe`, `update_recipe`, `play`, `shuttle`, `play_range`, `pause`,
//! `seek`, `stop`, `unload`, `state`, toutes soumises à un `loadId` (contrat :
//! `services/audio_output/transport.rs`). Les événements
//! `audio-output-state` sont émis par le moteur, jamais depuis le rappel audio. Banc et E2E
//! seulement : `load_files`, `load_recipe` et `witness_summary` (voir
//! `is_bench_only_command`). Les opérations qui attendent (en-tête, préparation, ouverture
//! du périphérique) tournent sur un fil de travail, jamais sur le fil principal.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::AtomicBool;
use std::sync::{Arc, Mutex};

use tauri::{AppHandle, Emitter, Manager, State};

use crate::services::audio_output::recipe_session::{check_sources, resolver_for};
use crate::services::audio_output::transport::{
    AudioOutputEvent, Claimed, Opened, Reply, StateReply, StateSink, Transport,
};
use crate::services::audio_output::witness::WitnessSummary;
use crate::services::audio_output::{Direction, RecipeSession, ReturnTo};
use crate::services::audio_workshop::provider::{CacheConfig, WorkCache};
use crate::services::audio_workshop::recipe::{Recipe, Source};
use crate::support::ffmpeg::get_ffmpeg_path;
use crate::support::temp::AUDIO_WORK_DIR;
use crate::support::user_message::{codes, UserMessage};

/// Nom de l'événement d'état, côté interface.
pub(crate) const STATE_EVENT: &str = "audio-output-state";

struct TauriSink(AppHandle);

impl StateSink for TauriSink {
    fn emit(&self, event: AudioOutputEvent) {
        if let Err(error) = self.0.emit(STATE_EVENT, event) {
            log::warn!(target: "audio_output", "state event not delivered: {error}");
        }
    }
}

/// Liste FERMÉE des commandes de production du moteur audio. Toute autre commande
/// `audio_output_*` ou `audio_probe_*` est réservée au banc et au binaire E2E : le routeur
/// ordinaire la refuse, y compris une commande ajoutée plus tard par erreur.
pub(crate) const PRODUCTION_COMMANDS: [&str; 15] = [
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
];

pub(crate) fn is_bench_only_command(command: &str) -> bool {
    command.starts_with("audio_probe_")
        || (command.starts_with("audio_output_") && !PRODUCTION_COMMANDS.contains(&command))
}

/// Un jeton de prise : identifiant opaque (UUID) généré côté interface au geste.
fn valid_token(token: &str) -> bool {
    (1..=64).contains(&token.len())
        && token
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_')
}

/// Moteur de l'application (créé au premier `claim` : rien ne tourne avant) et cache de
/// travail de l'atelier pour les chargements de banc (ouvert au premier chargement).
pub(crate) struct OutputService {
    pub(super) transport: Transport,
    cache: Mutex<Option<Arc<WorkCache>>>,
}

impl OutputService {
    pub(crate) fn new(app: AppHandle, identifier: &str) -> Self {
        Self {
            transport: Transport::new(identifier, Arc::new(TauriSink(app))),
            cache: Mutex::new(None),
        }
    }

    /// La page de la webview `owner` se charge : coupe et libère sa prise (court : coupure et
    /// envoi au producteur, jamais d'ouverture de périphérique).
    pub(crate) fn release_owner(&self, owner: &str) {
        self.transport.release_owner(owner);
    }

    /// Session d'écoute d'une recette de l'atelier (même forme que les commandes
    /// `audio_workshop_*` : JSON de la recette et `{ <sourceId>: <chemin> }`), sur la copie de
    /// travail du cache.
    fn recipe_session(
        &self,
        app: &AppHandle,
        recipe: &serde_json::Value,
        sources: HashMap<String, String>,
    ) -> Result<RecipeSession, UserMessage> {
        let recipe = Recipe::from_value(recipe).map_err(|error| {
            UserMessage::new(codes::UNEXPECTED_ERROR)
                .with_detail(format!("invalid recipe: {error}"))
        })?;
        check_sources(&recipe, &sources)?;
        let ffmpeg = ffmpeg()?;
        let cache = self.cache(app, &ffmpeg)?;
        Ok(RecipeSession::new(
            recipe,
            ffmpeg,
            cache,
            resolver_for(sources),
        )?)
    }

    fn cache(
        &self,
        app: &AppHandle,
        ffmpeg: &std::path::Path,
    ) -> Result<Arc<WorkCache>, UserMessage> {
        let mut slot = self
            .cache
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if let Some(cache) = slot.as_ref() {
            return Ok(cache.clone());
        }
        let dir = app
            .path()
            .app_cache_dir()
            .map_err(|error| {
                UserMessage::new(codes::UNEXPECTED_ERROR).with_detail(error.to_string())
            })?
            .join(AUDIO_WORK_DIR);
        let cache = Arc::new(
            WorkCache::open(
                dir,
                ffmpeg,
                CacheConfig::default(),
                crate::services::audio_workshop::provider::cache::system_free_space(),
            )
            .map_err(cache_error)?,
        );
        *slot = Some(cache.clone());
        Ok(cache)
    }
}

type Service<'a> = State<'a, Arc<OutputService>>;

fn cache_error(error: crate::services::audio_workshop::provider::ProviderError) -> UserMessage {
    log::warn!(target: "audio_output", "work cache: {error:?}");
    UserMessage::new(codes::UNEXPECTED_ERROR)
}

fn recipe_error(_error: crate::services::audio_workshop::recipe::RecipeError) -> UserMessage {
    UserMessage::new(codes::UNEXPECTED_ERROR)
}

fn join_error(error: tauri::Error) -> UserMessage {
    UserMessage::new(codes::UNEXPECTED_ERROR).with_detail(error.to_string())
}

pub(super) fn ffmpeg() -> Result<PathBuf, UserMessage> {
    get_ffmpeg_path().map_err(|error| UserMessage::new(codes::UNEXPECTED_ERROR).with_detail(error))
}

/// Prend la main au geste de l'utilisateur, avant l'ouverture. Le jeton est un identifiant
/// opaque généré côté interface ; le moteur retient la webview appelante pour couper sa prise
/// quand sa page se recharge.
#[tauri::command]
pub async fn audio_output_claim(
    webview: tauri::Webview,
    service: Service<'_>,
    load_id: String,
) -> Result<Claimed, UserMessage> {
    if !valid_token(&load_id) {
        return Err(UserMessage::new(codes::UNEXPECTED_ERROR).with_detail("invalid load token"));
    }
    let service = service.inner().clone();
    let owner = webview.label().to_owned();
    tauri::async_runtime::spawn_blocking(move || service.transport.claim_for(&load_id, &owner))
        .await
        .map_err(join_error)
}

/// Ouvre un fichier en écoute directe (sans empreinte, sans copie, sans cache). Une prise
/// périmée rend `superseded: true`, pas une erreur.
#[tauri::command]
pub async fn audio_output_open_file(
    service: Service<'_>,
    load_id: String,
    path: String,
) -> Result<Opened, UserMessage> {
    let service = service.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let ffmpeg = ffmpeg()?;
        service
            .transport
            .open_file(&load_id, std::path::Path::new(&path), &ffmpeg)
            .map_err(UserMessage::from)
    })
    .await
    .map_err(join_error)?
}

/// Ouvre une recette de l'atelier (JSON de la recette et `{ <sourceId>: <chemin> }`) sur la prise
/// `load_id` : durée exacte d'emblée, son de la copie de travail. Une prise périmée rend
/// `superseded: true`. Source modifiée : `AUDIO_OUTPUT_SOURCE_CHANGED { path }` ; illisible :
/// `AUDIO_OUTPUT_SOURCE_UNREADABLE`.
#[tauri::command]
pub async fn audio_output_open_recipe(
    app: AppHandle,
    service: Service<'_>,
    load_id: String,
    recipe: serde_json::Value,
    sources: HashMap<String, String>,
) -> Result<Opened, UserMessage> {
    let service = service.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        if !service.transport.holds(&load_id) {
            return Ok(service.transport.lost_open());
        }
        let session = service.recipe_session(&app, &recipe, sources)?;
        service
            .transport
            .install(&load_id, Box::new(session))
            .map_err(UserMessage::from)
    })
    .await
    .map_err(join_error)?
}

/// Remplace la recette de la prise sans rechargement visible (statut, position et navette gardés).
/// La nouvelle recette est préparée pendant que l'ancienne joue ; une mise à jour plus récente rend
/// celle-ci caduque (`applied: false`). Un échec garde l'ancienne recette et rend l'erreur.
#[tauri::command]
pub async fn audio_output_update_recipe(
    app: AppHandle,
    service: Service<'_>,
    load_id: String,
    recipe: serde_json::Value,
    sources: HashMap<String, String>,
) -> Result<Reply, UserMessage> {
    let service = service.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        if !service.transport.holds(&load_id) {
            return Ok(service.transport.lost_reply());
        }
        let session = service.recipe_session(&app, &recipe, sources)?;
        service
            .transport
            .update_session(&load_id, Box::new(session))
            .map_err(UserMessage::from)
    })
    .await
    .map_err(join_error)?
}

/// Navette : lecture continue en avant ou en arrière (`direction`) à ×1, ×2, ×4 ou ×8 (`rate`),
/// depuis `from_frame` ou la position courante. Autre vitesse : refus d'argument.
#[tauri::command]
pub async fn audio_output_shuttle(
    service: Service<'_>,
    load_id: String,
    direction: Direction,
    rate: u32,
    from_frame: Option<u64>,
) -> Result<Reply, UserMessage> {
    let service = service.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        service
            .transport
            .shuttle(&load_id, direction, rate, from_frame)
            .map_err(UserMessage::from)
    })
    .await
    .map_err(join_error)?
}

/// Joue `[from_frame, to_frame)` en avant ×1 puis passe en pause à `from_frame` (`return_to`
/// `start`) ou `to_frame` (`end`). Plage nulle ou hors du son : `applied: false`.
#[tauri::command]
pub async fn audio_output_play_range(
    service: Service<'_>,
    load_id: String,
    from_frame: u64,
    to_frame: u64,
    return_to: ReturnTo,
) -> Result<Reply, UserMessage> {
    let service = service.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        service
            .transport
            .play_range(&load_id, from_frame, to_frame, return_to)
            .map_err(UserMessage::from)
    })
    .await
    .map_err(join_error)?
}

/// Joue à partir de `from_frame` (trames à 44,1 kHz) ou de la position courante.
#[tauri::command]
pub async fn audio_output_play(
    service: Service<'_>,
    load_id: String,
    from_frame: Option<u64>,
) -> Result<Reply, UserMessage> {
    let service = service.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        service
            .transport
            .play(&load_id, from_frame)
            .map_err(UserMessage::from)
    })
    .await
    .map_err(join_error)?
}

#[tauri::command]
pub async fn audio_output_pause(
    service: Service<'_>,
    load_id: String,
) -> Result<Reply, UserMessage> {
    let service = service.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        service.transport.pause(&load_id).map_err(UserMessage::from)
    })
    .await
    .map_err(join_error)?
}

#[tauri::command]
pub async fn audio_output_seek(
    service: Service<'_>,
    load_id: String,
    frame: u64,
) -> Result<Reply, UserMessage> {
    let service = service.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        service
            .transport
            .seek(&load_id, frame)
            .map_err(UserMessage::from)
    })
    .await
    .map_err(join_error)?
}

#[tauri::command]
pub async fn audio_output_stop(
    service: Service<'_>,
    load_id: String,
) -> Result<Reply, UserMessage> {
    let service = service.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        service.transport.stop(&load_id).map_err(UserMessage::from)
    })
    .await
    .map_err(join_error)?
}

/// Décharge le son de la prise (la sortie reste ouverte) et annule son ouverture en cours.
#[tauri::command]
pub async fn audio_output_unload(
    service: Service<'_>,
    load_id: String,
) -> Result<Reply, UserMessage> {
    let service = service.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        service
            .transport
            .unload(&load_id)
            .map_err(UserMessage::from)
    })
    .await
    .map_err(join_error)?
}

/// État, position et ancre de la prise, avec la révision de lecture ; `None` si elle est
/// périmée ou close.
#[tauri::command]
pub async fn audio_output_state(
    service: Service<'_>,
    load_id: String,
) -> Result<Option<StateReply>, UserMessage> {
    let service = service.inner().clone();
    tauri::async_runtime::spawn_blocking(move || service.transport.state(&load_id))
        .await
        .map_err(join_error)
}

// -- banc et E2E seulement -------------------------------------------------

/// Forme du son chargé par le banc.
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Loaded {
    pub load_id: String,
    pub duration_frames: u64,
    pub sources: usize,
}

fn install(
    service: &OutputService,
    app: &AppHandle,
    recipe: Recipe,
) -> Result<Loaded, UserMessage> {
    let ffmpeg = ffmpeg()?;
    let cache = service.cache(app, &ffmpeg)?;
    let duration_frames = recipe.length;
    let sources = recipe.sources.len();
    let session = RecipeSession::new(
        recipe,
        ffmpeg,
        cache,
        Arc::new(|source: &Source| Some(PathBuf::from(&source.path))),
    )?;
    let load_id = service.transport.claim_next().load_id;
    service.transport.install(&load_id, Box::new(session))?;
    Ok(Loaded {
        load_id,
        duration_frames,
        sources,
    })
}

/// Charge un son de banc : un fichier par source, à la suite (`layers = false`) ou
/// superposés (`layers = true`, pour la charge à plusieurs sources).
#[tauri::command]
pub async fn audio_output_load_files(
    app: AppHandle,
    service: Service<'_>,
    paths: Vec<String>,
    layers: bool,
) -> Result<Loaded, UserMessage> {
    let service = service.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let paths: Vec<PathBuf> = paths.into_iter().map(PathBuf::from).collect();
        let recipe = crate::services::audio_output::recipe_session::recipe_from_files(
            &paths,
            layers,
            &ffmpeg()?,
            &AtomicBool::new(false),
        )?;
        install(&service, &app, recipe)
    })
    .await
    .map_err(join_error)?
}

/// Charge une recette de l'atelier (JSON) ; les chemins sont ceux de la recette.
#[tauri::command]
pub async fn audio_output_load_recipe(
    app: AppHandle,
    service: Service<'_>,
    recipe_json: String,
) -> Result<Loaded, UserMessage> {
    let service = service.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let recipe = Recipe::from_json(&recipe_json).map_err(recipe_error)?;
        install(&service, &app, recipe)
    })
    .await
    .map_err(join_error)?
}

/// Ouvre la sortie sans jouer (le premier Play ne paie pas l'ouverture du périphérique) : appelée au
/// survol ou au focus du bouton ▶ d'un champ, sans prise. Démarre le moteur si besoin ; le flux resté
/// sans lecture est relâché au bout de 30 s.
#[tauri::command]
pub async fn audio_output_warm(service: Service<'_>) -> Result<(), UserMessage> {
    let service = service.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        service.transport.warm().map_err(UserMessage::from)
    })
    .await
    .map_err(join_error)?
}

/// Bip de fin de rendu, indépendant de toute prise. Échec ignoré par l'appelant JS.
#[tauri::command]
pub async fn audio_output_notify(
    service: Service<'_>,
    notification: crate::services::audio_output::signal::Notification,
) -> Result<(), UserMessage> {
    let service = service.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        service
            .transport
            .play_notification(notification)
            .map_err(UserMessage::from)
    })
    .await
    .map_err(join_error)?
}

/// Ce que la sortie témoin a reçu depuis le dernier `reset` (binaire E2E seulement ;
/// `None` avant le premier `claim`). `reset` ouvre une fenêtre d'enregistrement fraîche.
#[tauri::command]
pub async fn audio_output_witness_summary(
    service: Service<'_>,
    reset: bool,
) -> Result<Option<WitnessSummary>, UserMessage> {
    let service = service.inner().clone();
    tauri::async_runtime::spawn_blocking(move || service.transport.witness_summary(reset))
        .await
        .map_err(join_error)
}

#[cfg(test)]
mod message_tests {
    use super::*;

    #[test]
    fn cache_failure_has_no_internal_debug_detail() {
        let message = cache_error(std::io::Error::from(std::io::ErrorKind::NotFound).into());
        assert_eq!(message.code, codes::UNEXPECTED_ERROR);
        assert_eq!(message.detail, None);
    }

    #[test]
    fn malformed_recipe_has_no_internal_debug_detail() {
        let error = Recipe::from_json("invalid JSON").expect_err("malformed recipe");
        let message = recipe_error(error);
        assert_eq!(message.code, codes::UNEXPECTED_ERROR);
        assert_eq!(message.detail, None);
    }
}
