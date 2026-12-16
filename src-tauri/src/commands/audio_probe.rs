//! Sonde acoustique WebAudio (banc) : commandes réservées au profil banc/E2E et à la
//! fonctionnalité `audio-probe` (absentes de toute build normale, voir `lib.rs`).
//!
//! La page de sonde (`src/bench/audioProbe.js`) appelle `audio_probe_begin` une fois, puis boucle sur
//! `audio_probe_next` : elle remet le compte rendu de l'ordre précédent et reçoit le suivant. Le
//! déroulé (niveau, gardes, essais, fichiers) est celui du natif : `acoustic_probe::run`.

use std::path::PathBuf;
use std::sync::Mutex;
use std::time::Duration;

use cpal::traits::HostTrait;
use serde_json::{json, Value};
use tauri::{AppHandle, Manager, State};

use crate::services::audio_output::acoustic_probe::capture::{
    default_output_name, device_names, open_capture, resolve, Capture,
};
use crate::services::audio_output::acoustic_probe::webview::{link, PageEnd};
use crate::services::audio_output::acoustic_probe::{run, write_refusal, ProbeConfig};
use crate::services::audio_output::probe_clock::qpc_100ns;

#[derive(Default)]
pub(crate) struct ProbeState {
    page: Mutex<Option<PageEnd>>,
}

fn env(name: &str) -> Option<String> {
    std::env::var(name).ok().filter(|v| !v.is_empty())
}

/// Instant de l'horloge du moteur (QPC, 100 ns) : encadrement d'horloges de la page.
#[tauri::command]
pub(crate) fn audio_probe_clock() -> u64 {
    qpc_100ns()
}

/// Vérifie les périphériques, ouvre la capture et lance le déroulé sur un fil dédié.
/// Rend les périphériques retenus, ou le motif du refus.
async fn begin(app: AppHandle, state: State<'_, ProbeState>) -> Result<Value, String> {
    let out = PathBuf::from(env("SS_BENCH_OUT").ok_or("SS_BENCH_OUT est requis")?);
    let Some(input_hint) = env("SS_ARA_DEVICE") else {
        let reason = "SS_ARA_DEVICE est requis";
        write_refusal(&out, reason, json!({}));
        return Err(reason.into());
    };
    // Sans `SS_ARA_OUTPUT` : la sortie par défaut du système est suivie et seulement consignée.
    let output_hint = env("SS_ARA_OUTPUT").unwrap_or_default();
    let (driver, page) = link();
    *state.page.lock().unwrap() = Some(page);
    let (ready_tx, ready_rx) = std::sync::mpsc::channel::<Result<Value, String>>();
    std::thread::spawn(move || {
        let mut driver = driver;
        // La capture (flux cpal) naît et vit sur ce fil, comme dans la colonne native.
        let setup = || -> Result<(Capture, Value), String> {
            let resolved = resolve(&input_hint, &output_hint)?;
            let capture =
                open_capture(&resolved.input).map_err(|e| format!("capture impossible : {e}"))?;
            Ok((capture, resolved.report))
        };
        match setup() {
            Err(reason) => {
                let detail = json!({"inputs": device_names(cpal::default_host().input_devices().into_iter().flatten()),
                    "outputs": device_names(cpal::default_host().output_devices().into_iter().flatten()),
                    "defaultOutput": default_output_name()});
                write_refusal(&out, &reason, detail);
                let _ = ready_tx.send(Err(reason));
            }
            Ok((capture, devices)) => {
                let _ = ready_tx.send(Ok(devices.clone()));
                let config = ProbeConfig::from_env("webaudio", env);
                let _ = run(&mut driver, &capture, &config, &out, devices);
            }
        }
        // Laisse la page lire « done » puis ferme l'application de banc.
        std::thread::sleep(Duration::from_millis(1_500));
        app.exit(0);
    });
    tauri::async_runtime::spawn_blocking(move || ready_rx.recv_timeout(Duration::from_secs(30)))
        .await
        .map_err(|e| e.to_string())?
        .map_err(|_| "la sonde ne démarre pas".to_string())?
}

/// Compte rendu de l'ordre précédent (`null` au premier appel) ; rend l'ordre suivant.
async fn next(state: State<'_, ProbeState>, report: Value) -> Result<Value, String> {
    let page = state
        .page
        .lock()
        .unwrap()
        .take()
        .ok_or("la sonde n'a pas démarré")?;
    let (page, answer) = tauri::async_runtime::spawn_blocking(move || {
        let answer = page.next(report);
        (page, answer)
    })
    .await
    .map_err(|e| e.to_string())?;
    *state.page.lock().unwrap() = Some(page);
    answer
}

/// Démarre la sonde. La réponse porte `ok` : un refus rend `{ ok: false, reason }`.
/// (Pas de `State` emprunté : une commande asynchrone qui en reçoit un doit rendre un `Result`.)
#[tauri::command]
pub(crate) async fn audio_probe_begin(app: AppHandle) -> Value {
    let state = app.state::<ProbeState>();
    match begin(app.clone(), state).await {
        Ok(mut devices) => {
            devices["ok"] = json!(true);
            devices
        }
        Err(reason) => json!({"ok": false, "reason": reason}),
    }
}

/// Ordre suivant ; une défaillance du transport devient un ordre `done` portant son motif.
#[tauri::command]
pub(crate) async fn audio_probe_next(app: AppHandle, report: Value) -> Value {
    let state = app.state::<ProbeState>();
    next(state, report)
        .await
        .unwrap_or_else(|reason| json!({"op": "done", "reason": reason}))
}
