//! Ouverture directe d'une entrée ZIP ou d'un média opaque du catalogue.
use std::sync::Arc;
use tauri::{AppHandle, State};

use super::audio_output::{ffmpeg, OutputService};
use crate::services::audio_output::entry_session::EntrySource;
use crate::services::audio_output::transport::Opened;
use crate::support::user_message::{codes, UserMessage};

/// Même conversion en cache que le graphe et les images du pack ; appel bloquant.
pub(crate) fn zip_entry_source(zip: &str, asset: String) -> Result<EntrySource, UserMessage> {
    let zip = crate::support::imported_pack::ensure_studio_pack_zip(zip)?.zip_path;
    Ok(EntrySource::zip(zip, asset))
}

/// `{ zip, asset }` (entrée d'un pack, lue par tube) ou `{ consultation, media }` (média
/// d'une consultation : entrée d'archive par tube, fichier du projet lu directement).
/// Prise périmée : `superseded: true`. Consultation close : `CATALOG_CONSULTATION_EXPIRED` ;
/// source illisible : `AUDIO_OUTPUT_SOURCE_UNREADABLE { path }`.
#[tauri::command]
pub async fn audio_output_open_entry(
    app: AppHandle,
    service: State<'_, Arc<OutputService>>,
    load_id: String,
    zip: Option<String>,
    asset: Option<String>,
    consultation: Option<String>,
    media: Option<String>,
) -> Result<Opened, UserMessage> {
    let service = service.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        if !service.transport.holds(&load_id) {
            return Ok(service.transport.lost_open());
        }
        let source = match (zip, asset, consultation, media) {
            (Some(zip), Some(asset), None, None) => zip_entry_source(&zip, asset)?,
            (None, None, Some(consultation), Some(media)) => EntrySource::Consultation {
                registry: crate::services::catalogue::open::consultations(&app)?,
                consultation,
                media,
            },
            _ => {
                return Err(UserMessage::new(codes::UNEXPECTED_ERROR)
                    .with_detail("expected {zip, asset} or {consultation, media}"))
            }
        };
        let resolved = source.resolve()?;
        service
            .transport
            .open_entry(&load_id, resolved, &ffmpeg()?)
            .map_err(UserMessage::from)
    })
    .await
    .map_err(|error| UserMessage::new(codes::UNEXPECTED_ERROR).with_detail(error.to_string()))?
}
