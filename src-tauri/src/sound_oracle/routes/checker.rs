//! Route « vérificateur » : analyse du pack (codes, mesures, prévision,
//! dispositions des corrections), « tout corriger » (corrections automatiques) puis
//! « tout corriger » avec toutes les suggestions de silence facultatives, comme
//! l'interface les envoie (membres du ZIP corrigé).

use std::path::{Path, PathBuf};

use serde_json::{json, Value};

use super::projects::{story_pack, write_png};
use super::{precondition_refused, record_for, Session};
use crate::services::community_pack_checker::{
    analyze_pack, create_fixed_pack_with_log, PackCorrectionSelection,
};
use crate::sound_oracle::config::Setting;
use crate::sound_oracle::inputs::{Input, Kind};
use crate::sound_oracle::record::{audio_members_of_zip, Record};

/// Le rapport sans ce qui dépend de la séance : chemin du ZIP, journal
/// technique, détails d'outil.
pub(crate) fn clean_report(session: &Session, report: &Value) -> Value {
    let mut value = report.clone();
    if let Some(map) = value.as_object_mut() {
        for key in ["zipPath", "technicalLog", "packName"] {
            map.remove(key);
        }
        if let Some(issues) = map.get_mut("issues").and_then(Value::as_array_mut) {
            for issue in issues {
                if let Some(issue) = issue.as_object_mut() {
                    issue.remove("technicalDetails");
                }
            }
        }
    }
    session.scrub.deep(&value)
}

/// Le ZIP que le vérificateur ouvre pour une entrée : le pack réel, ou un pack
/// minimal portant le son tel quel.
pub(crate) fn build_pack(
    session: &Session,
    scratch: &super::Scratch,
    input: &Input,
) -> Result<PathBuf, String> {
    match input.kind {
        Kind::Pack => Ok(input.path.clone()),
        _ => {
            let image = scratch.0.join("i.png");
            write_png(&image);
            let filler = scratch.0.join("filler.mp3");
            crate::sound_oracle::witnesses::filler_mp3(&session.ffmpeg, &scratch.0, &filler)?;
            story_pack(&scratch.dir("pack"), &filler, &input.path, &image)
        }
    }
}

/// La sélection que l'interface envoie quand on accepte toutes les suggestions de
/// silence : un bord facultatif proposé par fichier, lu dans le rapport.
fn all_optional_silences(report: &Value) -> Option<PackCorrectionSelection> {
    let selected: Vec<Value> = report["issues"]
        .as_array()?
        .iter()
        .filter(|issue| issue["fixDisposition"] == "optional" && issue["autoFixAvailable"] == true)
        .filter_map(|issue| {
            let edge = match issue["code"].as_str()? {
                "audioLeadingSilenceLong" => "leading",
                "audioTrailingSilenceLong" => "trailing",
                _ => return None,
            };
            Some(json!({"filePath": issue["filePath"], "edge": edge}))
        })
        .collect();
    serde_json::from_value(json!({"optionalAudioSilences": selected})).ok()
}

fn fixed(
    session: &Session,
    record: &mut Record,
    zip: &Path,
    output: &Path,
    selection: Option<PackCorrectionSelection>,
) {
    let result =
        super::timed(|| create_fixed_pack_with_log(zip, Some(output), None, selection, &|_| {}));
    match result {
        Ok(result) => {
            record.measures = json!({
                "fixedCount": result.fixed_count, "audioFixed": result.audio_fixed,
                "imageFixed": result.image_fixed, "metadataFixed": result.metadata_fixed,
                "automaticCorrectionsApplied": result.automatic_corrections_applied,
                "optionalAudioSilencesFixed": result.optional_audio_silences_fixed,
            });
            match audio_members_of_zip(Path::new(&result.fixed_zip_path)) {
                Ok(members) => record.members = members,
                Err(error) => record.refusal = Some(json!({"text": error})),
            }
        }
        Err(error) => record.refusal = Some(session.scrub.message(&error)),
    }
}

pub(super) fn run(session: &Session, input: &Input, setting: Setting) -> Vec<Record> {
    let scratch = session.scratch();
    let Ok(zip) = build_pack(session, &scratch, input) else {
        let mut record = record_for(input, "verificateur", setting, "analyse");
        record.refusal = Some(precondition_refused("verificateur", "pack"));
        return vec![record];
    };
    let mut analysis = record_for(input, "verificateur", setting, "analyse");
    let report = super::timed(|| analyze_pack(&zip));
    let report = serde_json::to_value(&report).unwrap_or(Value::Null);
    analysis.measures = clean_report(session, &report);

    let mut fix = record_for(input, "verificateur", setting, "corriger");
    fixed(session, &mut fix, &zip, &scratch.dir("fixed"), None);

    let mut everything = record_for(input, "verificateur", setting, "corriger-tout");
    fixed(
        session,
        &mut everything,
        &zip,
        &scratch.dir("fixed-all"),
        all_optional_silences(&report),
    );
    vec![analysis, fix, everything]
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_selection_takes_every_optional_silence_the_report_offers() {
        let report = json!({"issues": [
            {"code": "audioTrailingSilenceLong", "fixDisposition": "optional", "autoFixAvailable": true, "filePath": "assets/a.mp3"},
            {"code": "audioLeadingSilenceLong", "fixDisposition": "optional", "autoFixAvailable": true, "filePath": "assets/b.mp3"},
            {"code": "audioTrailingSilenceLong", "fixDisposition": "automatic", "autoFixAvailable": true, "filePath": "assets/c.mp3"},
            {"code": "other", "fixDisposition": "optional", "autoFixAvailable": true, "filePath": "assets/d.mp3"},
        ]});
        let selection = all_optional_silences(&report).expect("sélection");
        let value = serde_json::to_value(&selection).unwrap();
        assert_eq!(value["optionalAudioSilences"].as_array().unwrap().len(), 2);
    }
}
