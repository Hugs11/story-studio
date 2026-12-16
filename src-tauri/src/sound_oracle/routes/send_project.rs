//! Route « envoi d'un projet » : le projet enregistré (`.mbah`) est généré par la
//! fonction d'envoi de la Conteuse (admission de l'identité, résolution des
//! médias, réglages stockés, générateur du mode du projet), puis l'archive est relue comme
//! l'envoi le fait (`send::project_plain_story`) ; on observe les membres sonores finals.

use serde_json::{json, Value};

use super::catalogue::sound_members;
use super::graph::{binding, payload};
use super::projects::{load_saved, saved_project, write_png, Stored, PACK_UUID};
use super::{precondition_refused, record_for, Scratch, Session};
use crate::sound_oracle::config::Setting;
use crate::sound_oracle::inputs::{Input, Kind};
use crate::sound_oracle::record::Record;

/// Écrit le projet dans un dossier `sauvegardes` neuf, le génère, puis l'envoie.
fn send(session: &Session, scratch: &Scratch, record: &mut Record, name: &str, project: &Value) {
    let file = scratch.dir(&format!("{name}-saved")).join("Oracle.mbah");
    let written = serde_json::to_vec_pretty(project)
        .map_err(|e| e.to_string())
        .and_then(|bytes| std::fs::write(&file, bytes).map_err(|e| e.to_string()));
    if let Err(error) = written {
        record.refusal = Some(json!({"text": error}));
        return;
    }
    let work = scratch.dir(&format!("{name}-work"));
    let out = scratch.dir(&format!("{name}-pack"));
    let plain = scratch.dir(&format!("{name}-device"));
    let cache = scratch.dir(&format!("{name}-cache"));
    // La fonction que l'application emprunte à l'envoi d'un projet : génération, relecture de
    // l'archive, écriture du dossier en clair.
    let sent = super::timed(|| {
        crate::services::storyteller::oracle_route::send_project_file(
            &file,
            &work,
            &out,
            &plain,
            &cache,
            super::cancellation::flag(),
            &session.analysis,
        )
    });
    match sent {
        Ok(story) => match sound_members(&story.path) {
            Ok(members) => record.members = members,
            Err(error) => record.refusal = Some(json!({"text": error})),
        },
        Err(message) => {
            let raw = serde_json::to_string(&message).unwrap_or_default();
            record.refusal = Some(session.scrub.message(&raw));
        }
    }
}

/// L'envoi refuse un pack dont l'identité est celle d'un pack officiel : un projet
/// copié d'un pack officiel (« mon-projet ») ne mesurerait alors rien. La copie de
/// travail du projet (jamais le fichier du corpus) reçoit l'identité des témoins ;
/// seule l'identité change, les sons, les réglages et les écrans restent ceux du projet.
fn neutral_identity(project: &mut Value) {
    for key in ["uuid", "originalUuid"] {
        let carried = project["packMetadata"][key]
            .as_str()
            .is_some_and(|value| !value.trim().is_empty());
        if carried {
            project["packMetadata"][key] = PACK_UUID.into();
        }
    }
}

pub(super) fn run(session: &Session, input: &Input, setting: Setting) -> Vec<Record> {
    let scratch = session.scratch();
    if input.kind == Kind::Project {
        let mut record = record_for(input, "envoi-projet", setting, "project");
        let Ok((mut project, found, total)) = load_saved(&input.path, &session.config.remap) else {
            record.refusal = Some(precondition_refused("envoi-projet", "projet"));
            return vec![record];
        };
        neutral_identity(&mut project);
        if found == 0 && total > 0 {
            record.refusal = Some(json!({"code": "ORACLE_INPUT_UNAVAILABLE", "params": {}}));
        } else {
            send(session, &scratch, &mut record, "project", &project);
        }
        return vec![record];
    }
    let image = scratch.0.join("i.png");
    write_png(&image);
    let filler = scratch.0.join("filler.mp3");
    if crate::sound_oracle::witnesses::filler_mp3(&session.ffmpeg, &scratch.0, &filler).is_err() {
        let mut record = record_for(input, "envoi-projet", setting, "libre");
        record.refusal = Some(precondition_refused("envoi-projet", "remplissage"));
        return vec![record];
    }
    // Les trois façons dont un projet porte ses réglages audio.
    let extension = input
        .path
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("wav")
        .to_ascii_lowercase();
    let audio_ref = format!("titre.{extension}");
    let graph = || -> Option<(String, Vec<Value>)> {
        let bindings = [
            binding(&audio_ref, &input.path),
            binding("image.png", &image),
        ];
        let bindings = bindings
            .iter()
            .map(serde_json::to_value)
            .collect::<Result<Vec<_>, _>>()
            .ok()?;
        Some((payload(&audio_ref, "image.png"), bindings))
    };
    let mut records = Vec::new();
    for (role, style) in [
        ("libre", Stored::Free),
        ("libre-historique", Stored::FreeHistoric),
        ("avance", Stored::Advanced),
    ] {
        let graph = matches!(style, Stored::Advanced).then(graph).flatten();
        let project = saved_project(style, &filler, &input.path, &image, graph);
        let mut record = record_for(input, "envoi-projet", setting, role);
        send(session, &scratch, &mut record, role, &project);
        records.push(record);
    }
    records
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn identity_is_neutralised_only_where_one_is_carried() {
        let mut project =
            json!({"packMetadata": {"uuid": "4563d17e", "originalUuid": "4563d17e", "title": "A"}});
        neutral_identity(&mut project);
        assert_eq!(project["packMetadata"]["uuid"], PACK_UUID);
        assert_eq!(project["packMetadata"]["originalUuid"], PACK_UUID);
        assert_eq!(project["packMetadata"]["title"], "A");
        let mut empty = json!({"packMetadata": {"uuid": "", "originalUuid": ""}});
        neutral_identity(&mut empty);
        assert_eq!(empty["packMetadata"]["uuid"], "");
    }
}
