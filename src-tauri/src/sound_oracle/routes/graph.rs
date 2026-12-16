//! Route graphe / Avancé : la charge d'auteur du graphe et ses liaisons médias
//! passent par l'export avancé, comme la commande.

use std::path::Path;

use serde_json::Value;

use super::generate::notice;
use super::projects::write_png;
use super::{record_for, Session};
use crate::native_pack::advanced_export::{export_advanced_pack_with_cancel, AdvancedAudioOptions};
use crate::native_pack::persistence::{
    create_advanced_document, decode_authoring_payload, encode_authoring_payload,
    AdvancedMediaBinding, MediaBindingStatus,
};
use crate::native_pack::Presence;
use crate::sound_oracle::config::Setting;
use crate::sound_oracle::inputs::Input;
use crate::sound_oracle::record::{audio_members_of_zip, Record};
use crate::support::audio_norm::EDGE_SILENCE_SEC;
use crate::support::user_message::UserMessage;

/// Identités tirées d'un compteur : aucune dépendance au hasard du système.
pub(super) fn payload(audio_ref: &str, image_ref: &str) -> String {
    let mut next = 0x4000_0000_u128;
    let mut draw = || {
        next += 1;
        let mut bytes = [0_u8; 16];
        bytes.copy_from_slice(&next.to_be_bytes());
        bytes[6] = (bytes[6] & 0x0f) | 0x40;
        bytes[8] = (bytes[8] & 0x3f) | 0x80;
        uuid::Uuid::from_bytes(bytes)
    };
    let created = create_advanced_document("Oracle graphe", &mut draw).expect("document créé");
    let mut decoded = decode_authoring_payload(&created).expect("document relu");
    let entry = &mut decoded.document.stage_nodes[0];
    entry.control_settings.value_mut().expect("contrôles").ok = Presence::Value(false);
    entry.audio = Presence::Value(audio_ref.to_string());
    entry.image = Presence::Value(image_ref.to_string());
    encode_authoring_payload(&decoded).expect("charge réencodée")
}

pub(super) fn binding(asset_ref: &str, path: &Path) -> AdvancedMediaBinding {
    AdvancedMediaBinding {
        asset_ref: asset_ref.to_string(),
        path: Some(path.to_string_lossy().to_string()),
        status: MediaBindingStatus::Resolved,
    }
}

pub(super) fn run(session: &Session, input: &Input, setting: Setting) -> Vec<Record> {
    let scratch = session.scratch();
    let image = scratch.0.join("i.png");
    write_png(&image);
    let extension = input
        .path
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("wav")
        .to_ascii_lowercase();
    let audio_ref = format!("titre.{extension}");
    let payload = payload(&audio_ref, "image.png");
    let bindings = [
        binding(&audio_ref, &input.path),
        binding("image.png", &image),
    ];
    let options = AdvancedAudioOptions {
        silence_mode: setting.mode,
        harmonize_loudness: setting.harmonize,
        leading_silence_sec: EDGE_SILENCE_SEC,
        trailing_silence_sec: EDGE_SILENCE_SEC,
    };
    let mut record = record_for(input, "graphe", setting, "stage");
    let out = scratch.dir("out");
    let exported = super::timed(|| {
        export_advanced_pack_with_cancel(
            &payload,
            &bindings,
            &out,
            &options,
            Some("oracle"),
            None,
            Some("Oracle"),
            None,
            &super::cancellation::emit,
            &super::cancellation::requested,
            &session.analysis,
        )
    });
    match exported {
        Ok(result) => {
            record.notices = result.audio_warnings.iter().map(notice).collect();
            match audio_members_of_zip(Path::new(&result.zip_path)) {
                Ok(members) => record.members = members,
                Err(error) => {
                    record.refusal = Some(serde_json::json!({"text": error}));
                }
            }
        }
        Err(error) => {
            // Le refus tel que l'utilisateur le reçoit : code et paramètres de l'adaptateur.
            let message = UserMessage::from(error);
            record.refusal = Some(serde_json::json!({
                "code": message.code,
                "params": session.scrub.value(&Value::Object(message.params)),
            }));
        }
    }
    vec![record]
}
