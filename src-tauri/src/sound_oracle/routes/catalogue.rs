//! Route « envoi d'un pack du catalogue » : le pack ZIP devient le dossier en
//! clair d'une Lunii ; on observe les membres sonores finals (`sf/`). Un son
//! entre dans un pack minimal tel quel (jamais traité par un générateur), comme
//! dans un pack du catalogue ; un pack réel entre tel quel.

use std::path::{Path, PathBuf};

use serde_json::json;

use super::projects::{story_pack, write_png};
use super::{precondition_refused, record_for, Scratch, Session};
use crate::sound_oracle::config::Setting;
use crate::sound_oracle::inputs::{Input, Kind};
use crate::sound_oracle::record::{sha256_file, Member, Record};

pub(super) fn sound_members(root: &Path) -> Result<Vec<Member>, String> {
    fn walk(root: &Path, dir: &Path, out: &mut Vec<Member>) -> Result<(), String> {
        for entry in std::fs::read_dir(dir).map_err(|e| e.to_string())? {
            let path = entry.map_err(|e| e.to_string())?.path();
            if path.is_dir() {
                walk(root, &path, out)?;
            } else {
                out.push(Member {
                    path: path
                        .strip_prefix(root)
                        .unwrap_or(&path)
                        .to_string_lossy()
                        .replace('\\', "/"),
                    sha256: sha256_file(&path).map_err(|e| e.to_string())?,
                    size: std::fs::metadata(&path).map_err(|e| e.to_string())?.len(),
                });
            }
        }
        Ok(())
    }
    let mut members = Vec::new();
    let sounds = root.join("sf");
    if sounds.is_dir() {
        walk(root, &sounds, &mut members)?;
    }
    members.sort_by(|a, b| a.path.cmp(&b.path));
    Ok(members)
}

pub(super) fn run(session: &Session, input: &Input, setting: Setting) -> Vec<Record> {
    let scratch = session.scratch();
    let image = scratch.0.join("i.png");
    write_png(&image);
    let mut record = record_for(input, "envoi-catalogue", setting, "story");
    let zip: PathBuf = match input.kind {
        Kind::Pack => input.path.clone(),
        _ => {
            let filler = scratch.0.join("filler.mp3");
            let packed =
                crate::sound_oracle::witnesses::filler_mp3(&session.ffmpeg, &scratch.0, &filler)
                    .and_then(|()| story_pack(&scratch.dir("pack"), &filler, &input.path, &image));
            match packed {
                Ok(zip) => zip,
                Err(_) => {
                    record.refusal = Some(precondition_refused("envoi-catalogue", "pack"));
                    return vec![record];
                }
            }
        }
    };
    deliver(session, &scratch, &mut record, &zip, "story");
    vec![record]
}

/// Écrit le dossier en clair d'un pack ZIP (chaîne d'envoi du catalogue) et
/// enregistre ses membres sonores finals, ou le refus.
pub(super) fn deliver(
    session: &Session,
    scratch: &Scratch,
    record: &mut Record,
    zip: &Path,
    name: &str,
) {
    let output = scratch.dir(&format!("{name}-device"));
    let cache = scratch.dir(&format!("{name}-cache"));
    let cancel = super::cancellation::flag();
    let sent = super::timed(|| {
        crate::services::storyteller::oracle_route::send_zip(
            zip,
            &output,
            &cache,
            cancel,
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
