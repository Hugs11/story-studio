//! Sonde acoustique à deux colonnes : Play puis Stop × N mesurés au micro, avec le moteur natif
//! ou avec le transport WebAudio réel de l'application, sur la même sortie.
//!
//! Une seule boucle (`run`) tient le déroulé : niveau, gardes (bruit, saturation, larsen),
//! pauses, essais, fichiers de sortie. Seul le pilote des gestes diffère :
//! - `native::NativeDriver` (test `#[ignore]`) appelle le moteur dans le même processus ;
//! - `webview::WebviewDriver` demande à la page de sonde (WebView, code réel de
//!   `src/utils/audioPlayer.js`) de jouer et d'arrêter, puis date le geste dans la base de temps
//!   du moteur (QPC) par encadrement d'horloges (voir `webview::best_offset`).
//!
//! La capture (cpal, micro USB) date ses tampons dans cette même base. L'analyse est
//! `bench/audio-output-n/probe-analyze.mjs`, identique pour les deux colonnes.

pub(crate) mod capture;
#[cfg(test)]
pub(crate) mod native;
#[cfg(test)]
mod tests;
pub(crate) mod webview;

use std::path::Path;
use std::time::Duration;

use serde_json::{json, Value};

/// Amplitudes essayées, de la plus basse (−40 dBFS) à −10 dBFS, par palier de 6 dB.
pub(crate) const LEVELS: [f32; 6] = [0.01, 0.02, 0.04, 0.08, 0.16, 0.32];
/// Rapport minimal (RMS du son capturé / RMS du bruit) pour accepter un niveau.
const MIN_SIGNAL_OVER_NOISE: f32 = 10.0;
const MAX_NOISE_RMS: f32 = 0.02;
const SATURATION_PEAK: f32 = 0.95;
/// Les gestes se font à `TONE_AT_S`, dans le ton (silence de 10 s puis ton de 1 kHz, mono 44,1 kHz,
/// 40 s : la source du moteur natif et le fichier de la page).
pub(crate) const TONE_AT_S: u32 = 12;

/// Instant d'un geste (QPC, 100 ns) et incertitude de la datation (ms, demi-largeur).
#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) struct Stamp {
    pub(crate) t: u64,
    pub(crate) bound_ms: f64,
}

pub(crate) trait ProbeDriver {
    /// Prépare la source (silence 10 s puis ton) à l'amplitude donnée.
    fn load(&mut self, amplitude: f32) -> Result<(), String>;
    /// Ouvre la chaîne de sortie sans rien faire entendre.
    fn prime(&mut self) -> Result<(), String>;
    /// Arrête et se place dans le ton (non daté).
    fn position_at_tone(&mut self) -> Result<(), String>;
    /// Joue depuis la position courante ; renvoie l'instant du geste.
    fn play_gesture(&mut self) -> Result<Stamp, String>;
    /// Se place dans le ton et joue, sans dater.
    fn start_quiet(&mut self) -> Result<(), String>;
    /// Arrête ; renvoie l'instant du geste.
    fn stop_gesture(&mut self) -> Result<Stamp, String>;
    fn stop_quiet(&mut self) -> Result<(), String>;
    fn unload(&mut self);
    /// Mesures propres au pilote, versées au résumé.
    fn meta(&self) -> Value;
}

pub(crate) trait ProbeCapture {
    fn now_index(&self) -> usize;
    fn since(&self, index: usize) -> Vec<f32>;
    fn rate(&self) -> u32;
    fn dump(&self, out: &Path, started: usize);
}

pub(crate) struct ProbeConfig {
    pub(crate) mode: &'static str,
    pub(crate) trials: u64,
    pub(crate) levels: Vec<f32>,
    /// Échelle des pauses (1,0 en mesure ; 0 dans les tests).
    pub(crate) pause_scale: f64,
}

impl ProbeConfig {
    pub(crate) fn from_env(mode: &'static str, env: impl Fn(&str) -> Option<String>) -> Self {
        let amplitude = env("SS_ARA_AMP").and_then(|v| v.parse::<f32>().ok());
        Self {
            mode,
            trials: env("SS_ARA_TRIALS")
                .and_then(|v| v.parse().ok())
                .unwrap_or(25),
            levels: amplitude.map_or_else(|| LEVELS.to_vec(), |a| vec![a]),
            pause_scale: 1.0,
        }
    }
}

/// Résultat d'une tentative de niveau : décision pure, testée sans périphérique.
#[derive(Debug, PartialEq)]
pub(crate) enum LevelDecision {
    Accept,
    /// Trop faible : monter d'un palier.
    Raise,
    TooNoisy,
    Saturated,
    /// Un son persiste après la fin du signal : arrêt immédiat.
    Feedback,
}

pub(crate) fn judge_level(
    noise_rms: f32,
    signal_rms: f32,
    signal_peak: f32,
    after_rms: f32,
) -> LevelDecision {
    if noise_rms > MAX_NOISE_RMS {
        return LevelDecision::TooNoisy;
    }
    // Après la fin du signal, la capture doit revenir au bruit de fond : sinon, boucle
    // d'écoute de contrôle (larsen).
    if after_rms > (noise_rms * 3.0).max(0.002) && after_rms > signal_rms * 0.25 {
        return LevelDecision::Feedback;
    }
    if signal_peak >= SATURATION_PEAK {
        return LevelDecision::Saturated;
    }
    // Plancher de bruit de 2e-5 : un micro USB à porte de bruit rend un silence
    // numérique ; la sonde détecte nettement un ton capté à −62 dBFS.
    if signal_rms >= MIN_SIGNAL_OVER_NOISE * noise_rms.max(2e-5) {
        LevelDecision::Accept
    } else {
        LevelDecision::Raise
    }
}

pub(crate) fn rms(samples: &[f32]) -> f32 {
    if samples.is_empty() {
        return 0.0;
    }
    (samples.iter().map(|s| s * s).sum::<f32>() / samples.len() as f32).sqrt()
}

pub(crate) fn peak(samples: &[f32]) -> f32 {
    samples.iter().fold(0.0, |m, s| m.max(s.abs()))
}

struct Refusal {
    reason: String,
    detail: Value,
}

fn refuse(reason: impl Into<String>, detail: Value) -> Refusal {
    Refusal {
        reason: reason.into(),
        detail,
    }
}

fn driver_error(error: String) -> Refusal {
    refuse(format!("pilote : {error}"), json!({}))
}

/// Écrit le refus (`probe-summary.json`, `ok: false`) lisible par l'exécuteur.
pub(crate) fn write_refusal(out: &Path, reason: &str, detail: Value) {
    let _ = std::fs::create_dir_all(out);
    let _ = std::fs::write(
        out.join("probe-summary.json"),
        json!({"ok": false, "reason": reason, "detail": detail}).to_string(),
    );
    eprintln!("PROBE_REFUS {reason}");
}

/// Déroulé complet. En cas de refus, écrit `probe-summary.json` (`ok: false`) et renvoie la raison.
pub(crate) fn run<C: ProbeCapture, D: ProbeDriver>(
    driver: &mut D,
    capture: &C,
    config: &ProbeConfig,
    out: &Path,
    devices: Value,
) -> Result<(), String> {
    std::fs::create_dir_all(out).map_err(|e| e.to_string())?;
    let result = run_inner(driver, capture, config, out, &devices);
    driver.unload();
    match result {
        Ok(()) => {
            println!("PROBE_DONE");
            Ok(())
        }
        Err(refusal) => {
            write_refusal(out, &refusal.reason, refusal.detail);
            Err(refusal.reason)
        }
    }
}

fn pause(config: &ProbeConfig, ms: u64) {
    if config.pause_scale > 0.0 {
        std::thread::sleep(Duration::from_millis(
            (ms as f64 * config.pause_scale) as u64,
        ));
    }
}

fn run_inner<C: ProbeCapture, D: ProbeDriver>(
    driver: &mut D,
    capture: &C,
    config: &ProbeConfig,
    out: &Path,
    devices: &Value,
) -> Result<(), Refusal> {
    pause(config, 1_000);
    // -- niveau : montée par paliers depuis le plus bas ------------------------------------
    let mut chosen = None;
    let mut tried = Vec::new();
    for &amplitude in &config.levels {
        driver.load(amplitude).map_err(driver_error)?;
        driver.prime().map_err(driver_error)?;
        let before = capture.now_index();
        pause(config, 400);
        let noise = capture.since(before);
        driver.start_quiet().map_err(driver_error)?;
        // Marges larges : une capture USB peut livrer ses tampons en retard (mesure
        // relevée : le ton tombait dans la fenêtre « après » avec 600 ms).
        pause(config, 1_200);
        let mark = capture.now_index();
        pause(config, 300);
        let signal = capture.since(mark);
        driver.stop_quiet().map_err(driver_error)?;
        pause(config, 1_500);
        let mark = capture.now_index();
        pause(config, 400);
        let after = capture.since(mark);
        let decision = judge_level(rms(&noise), rms(&signal), peak(&signal), rms(&after));
        tried.push(json!({"amplitude": amplitude, "noiseRms": rms(&noise), "signalRms": rms(&signal),
            "signalPeak": peak(&signal), "afterRms": rms(&after), "decision": format!("{decision:?}")}));
        match decision {
            LevelDecision::Accept => {
                chosen = Some((amplitude, rms(&noise), rms(&signal), peak(&signal)));
                break;
            }
            LevelDecision::Raise => continue,
            refusal => {
                let reason = match refusal {
                    LevelDecision::TooNoisy => "capture trop bruitée",
                    LevelDecision::Saturated => "capture saturée",
                    _ => "larsen suspecté : un son persiste après la fin du signal",
                };
                return Err(refuse(reason, json!({"levels": tried})));
            }
        }
    }
    let Some((amplitude, noise_rms, signal_rms, plateau_peak)) = chosen else {
        return Err(refuse(
            "niveau capturé insuffisant (micro mal placé, ou son trop bas dans le casque ?)",
            json!({"levels": tried}),
        ));
    };

    // -- essais : Play puis Stop ----------------------------------------------------------
    let started = capture.now_index();
    let mut gestures = Vec::new();
    for trial in 0..config.trials {
        driver.stop_quiet().map_err(driver_error)?;
        driver.position_at_tone().map_err(driver_error)?;
        pause(config, 400);
        let stamp = driver.play_gesture().map_err(driver_error)?;
        gestures
            .push(json!({"trial": trial, "kind": "play", "t": stamp.t, "boundMs": stamp.bound_ms}));
        pause(config, 600);
        driver.stop_quiet().map_err(driver_error)?;
        pause(config, 400);

        driver.start_quiet().map_err(driver_error)?;
        pause(config, 600);
        let stamp = driver.stop_gesture().map_err(driver_error)?;
        gestures
            .push(json!({"trial": trial, "kind": "stop", "t": stamp.t, "boundMs": stamp.bound_ms}));
        pause(config, 600);
        // Garde de larsen entre les essais : le silence doit être revenu.
        let mark = capture.now_index();
        pause(config, 300);
        if rms(&capture.since(mark)) > (noise_rms * 3.0).max(0.002) {
            return Err(refuse(
                "larsen suspecté en cours d'essai",
                json!({"trial": trial}),
            ));
        }
    }

    // -- preuves --------------------------------------------------------------------------
    capture.dump(out, started);
    std::fs::write(
        out.join("probe-gestures.json"),
        Value::Array(gestures).to_string(),
    )
    .map_err(|e| refuse(format!("écriture : {e}"), json!({})))?;
    std::fs::write(
        out.join("probe-summary.json"),
        json!({
            "ok": true, "mode": config.mode, "trials": config.trials,
            "captureRate": capture.rate(), "amplitude": amplitude, "noiseRms": noise_rms,
            "signalRms": signal_rms, "plateauPeak": plateau_peak, "levels": tried,
            "devices": devices, "driver": driver.meta(),
        })
        .to_string(),
    )
    .map_err(|e| refuse(format!("écriture : {e}"), json!({})))?;
    Ok(())
}
