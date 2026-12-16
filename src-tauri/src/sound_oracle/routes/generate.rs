//! Routes de génération par menus : Libre, Simplifié et agrégateur.

use std::path::{Path, PathBuf};

use serde_json::{json, Value};

use super::projects::{
    aggregate_project, from_mbah, pair_project, role_project, story_pack, write_png,
};
use super::{precondition_record, precondition_refused, record_for, Scratch, Session};
use crate::native_pack::NativeGenerationWarning;
use crate::sound_oracle::config::Setting;
use crate::sound_oracle::inputs::{Input, Kind};
use crate::sound_oracle::record::{audio_members_of_zip, num, opt_num, Member, Record};

pub(super) struct Generated {
    pub(super) notices: Vec<Value>,
    pub(super) members: Vec<Member>,
}

pub(super) fn notice(warning: &NativeGenerationWarning) -> Value {
    json!({
        "code": warning.code, "role": warning.role, "label": warning.label,
        "initialIntegratedLufs": opt_num(warning.initial_integrated_lufs),
        "finalIntegratedLufs": opt_num(warning.final_integrated_lufs),
        "gainDb": num(warning.gain_db),
        "expectedLimitingDb": num(warning.expected_limiting_db),
    })
}

/// Génère un projet comme la commande `generate_pack` : lecture du JSON,
/// validation de production, puis le moteur. Le refus est rendu en `{code, params}`.
pub(super) fn generate_project(
    session: &Session,
    project: &Value,
    out: &Path,
) -> Result<Generated, Value> {
    let result = super::timed(|| {
        let parsed = crate::commands::generation::parse_project_json(&project.to_string())?;
        crate::domain::validation::validate_project_for_generation(&parsed)?;
        crate::native_pack::generate_native_pack_v1_with_analysis(
            &parsed,
            &out.to_string_lossy(),
            &super::cancellation::emit,
            &super::cancellation::requested,
            &session.analysis,
        )
    })
    .map_err(|e| session.scrub.message(&e))?;
    let zip = PathBuf::from(&result.zip_path);
    let members = audio_members_of_zip(&zip).map_err(|e| json!({"text": e}))?;
    Ok(Generated {
        notices: result.warnings.iter().map(notice).collect(),
        members,
    })
}

fn settle(record: &mut Record, outcome: Result<Generated, Value>) {
    match outcome {
        Ok(generated) => {
            record.notices = generated.notices;
            record.members = generated.members;
        }
        Err(refusal) => record.refusal = Some(refusal),
    }
}

/// Le son de remplissage (accueil des projets où le son éprouvé n'est pas l'accueil).
fn filler(session: &Session, scratch: &Scratch) -> Result<PathBuf, String> {
    let path = scratch.0.join("filler.mp3");
    crate::sound_oracle::witnesses::filler_mp3(&session.ffmpeg, &scratch.0, &path)?;
    Ok(path)
}

pub(super) fn menus(session: &Session, input: &Input, setting: Setting, kind: &str) -> Vec<Record> {
    let route = if kind == "simple" { "simple" } else { "menus" };
    let scratch = session.scratch();
    let image = scratch.0.join("i.png");
    write_png(&image);
    // Chaque projet est généré dans son propre dossier, supprimé avec `scratch`.
    let generate =
        |project: &Value, name: &str| generate_project(session, project, &scratch.dir(name));
    if input.kind == Kind::Project {
        let loaded = from_mbah(&input.path, &session.config.remap, setting);
        let Ok((project, found, total)) = loaded else {
            return vec![precondition_record(
                input, route, setting, "project", "projet",
            )];
        };
        if project["projectType"].as_str().unwrap_or("pack") != kind {
            return Vec::new();
        }
        let mut record = record_for(input, route, setting, "project");
        if found == 0 && total > 0 {
            record.refusal = Some(json!({"code": "ORACLE_INPUT_UNAVAILABLE", "params": {}}));
        } else {
            settle(&mut record, generate(&project, "out"));
        }
        return vec![record];
    }
    let Ok(filler) = filler(session, &scratch) else {
        return vec![precondition_record(
            input,
            route,
            setting,
            "menu",
            "remplissage",
        )];
    };
    // Deux sons refusés dans un même projet : le premier refus dans l'ordre d'entrée.
    if let Some(second) = &input.second {
        let project = pair_project(kind, setting, &filler, &input.path, second, &image);
        let mut record = record_for(input, route, setting, "pair");
        settle(&mut record, generate(&project, "out"));
        // Constat : quand deux sons sont refusés, l'étiquette du refus que rend le moteur
        // varie d'un lancement à l'autre (course entre les tâches parallèles). On ne
        // garde donc que le code ; le défaut d'ordre est noté à la place.
        if let Some(refusal) = record.refusal.as_mut() {
            refusal["params"] = json!({});
            record.measures = json!({"orderNote": "étiquette du premier refus non déterministe sur le code actuel"});
        }
        return vec![record];
    }
    // Le son seul dans son projet, un rôle à la fois : si le moteur le refuse, ce
    // refus ne dépend ni d'un autre rôle ni de l'ordre de fin des tâches.
    // Le Simplifié n'a pas de titre d'histoire : un son placé là resterait inutilisé,
    // et la porte d'archive refuse un pack qui l'embarque.
    let roles: &[&str] = if kind == "simple" {
        &["menu", "story"]
    } else {
        &["menu", "title", "story"]
    };
    // Le banc d'annulation n'éprouve qu'un seul projet : un rôle.
    let wanted = session.config.role.as_deref();
    roles
        .iter()
        .copied()
        .filter(|role| wanted.is_none_or(|wanted| wanted == *role))
        .map(|role| {
            let project = role_project(kind, setting, &filler, &input.path, role, &image);
            let mut record = record_for(input, route, setting, role);
            settle(&mut record, generate(&project, role));
            record
        })
        .collect()
}

pub(super) fn aggregate(session: &Session, input: &Input, setting: Setting) -> Vec<Record> {
    let scratch = session.scratch();
    let image = scratch.0.join("i.png");
    write_png(&image);
    let Ok(filler) = filler(session, &scratch) else {
        return vec![precondition_record(
            input,
            "agregat",
            setting,
            "included",
            "remplissage",
        )];
    };
    let mut record = record_for(input, "agregat", setting, "included");
    // Le pack inclus porte le son brut, tel qu'un pack du catalogue le porte.
    let Ok(included) = story_pack(&scratch.dir("included"), &filler, &input.path, &image) else {
        record.refusal = Some(precondition_refused("agregat", "pack-inclus"));
        return vec![record];
    };
    let project = aggregate_project(setting, &filler, &included, &image);
    settle(
        &mut record,
        generate_project(session, &project, &scratch.dir("out")),
    );
    vec![record]
}
