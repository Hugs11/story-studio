//! Route « pastille » : le rapport complet de la commande `measure_audio_level`,
//! avec sa session (admission, regroupement, cache).

use super::{record_for, Session};
use crate::sound_oracle::config::Setting;
use crate::sound_oracle::inputs::Input;
use crate::sound_oracle::record::{opt_num, Record};

pub(super) fn run(session: &Session, input: &Input, setting: Setting) -> Vec<Record> {
    let scratch = session.scratch();
    // La session de la commande garde un cache par chemin : chaque mesure part d'un
    // chemin neuf (lien dur, sinon copie), hors chronomètre.
    let extension = input
        .path
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("bin");
    let fresh = scratch.0.join(format!("level.{extension}"));
    if std::fs::hard_link(&input.path, &fresh).is_err()
        && std::fs::copy(&input.path, &fresh).is_err()
    {
        return vec![super::precondition_record(
            input, "pastille", setting, "level", "copie",
        )];
    }
    let mut record = record_for(input, "pastille", setting, "level");
    let measured = super::timed(|| {
        tauri::async_runtime::block_on(crate::commands::audio_level::measure_with_context(
            session.analysis.clone(),
            fresh.to_string_lossy().to_string(),
        ))
    });
    match measured {
        Ok(Some(report)) => {
            record.measures = serde_json::json!({
                "silent": report.silent,
                "integratedLufs": opt_num(report.integrated_lufs),
                "truePeakDb": opt_num(report.true_peak_db),
                "notice": report.notice,
            });
        }
        Ok(None) => record.measures = serde_json::json!({"obsolete": true}),
        Err(error) => record.refusal = Some(session.scrub.message(&error)),
    }
    vec![record]
}
