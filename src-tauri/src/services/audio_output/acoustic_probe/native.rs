//! Colonne native de la sonde : le moteur (`AudioOutput`, `cpal`) joue dans ce processus, sur la
//! sortie nommée, vérifiée comme étant aussi la sortie par défaut du système (celle que suit
//! WebAudio). Instants des gestes : lecture directe de l'horloge du moteur, sans trajet IPC.

use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

use cpal::traits::HostTrait;
use serde_json::{json, Value};

use super::super::bench::env;
use super::super::cpal_backend::CpalBackend;
use super::super::probe_clock::qpc_100ns;
use super::super::{AudioOutput, OutputError, PcmSession};
use super::capture::{
    default_output_name, device_names, follows_system_default, input_device, open_capture,
    require_default_output, resolve, wanted_output_name,
};
use super::{run, write_refusal, ProbeConfig, ProbeDriver, Stamp, TONE_AT_S};

const TONE_HZ: f64 = 1_000.0;
const SOURCE_RATE: u32 = 44_100;
const SILENCE_S: u32 = 10;
const LENGTH_S: u32 = 40;

/// 10 s de silence puis un ton de 30 s (positions : silence < 10 s, ton ≥ 10 s).
pub(crate) struct ToneSession {
    pub(crate) amplitude: f32,
}

impl ToneSession {
    const LENGTH: u64 = LENGTH_S as u64 * SOURCE_RATE as u64;
}

impl PcmSession for ToneSession {
    fn channels(&self) -> usize {
        1
    }
    fn length(&self) -> u64 {
        Self::LENGTH
    }
    fn prepare(&mut self, _: &AtomicBool) -> Result<(), OutputError> {
        Ok(())
    }
    fn render(
        &mut self,
        mut start: u64,
        cancelled: &AtomicBool,
        sink: &mut dyn FnMut(&[f32]) -> bool,
    ) -> Result<(), OutputError> {
        let mut block = Vec::with_capacity(2_205);
        while start < Self::LENGTH && !cancelled.load(Ordering::Acquire) {
            let end = (start + 2_205).min(Self::LENGTH);
            block.clear();
            block.extend((start..end).map(|frame| {
                if frame < u64::from(SILENCE_S) * u64::from(SOURCE_RATE) {
                    0.0
                } else {
                    let phase =
                        frame as f64 * TONE_HZ * std::f64::consts::TAU / f64::from(SOURCE_RATE);
                    phase.sin() as f32 * self.amplitude
                }
            }));
            if !sink(&block) {
                break;
            }
            start = end;
        }
        Ok(())
    }
}

pub(super) struct NativeDriver {
    output: Arc<AudioOutput>,
}

impl NativeDriver {
    /// Sortie nommée (Windows, macOS) ou, comme l'application, la sortie par défaut du système
    /// (`follows_system_default` : sans nom, et toujours sous ALSA).
    pub(super) fn new(output_hint: &str) -> Self {
        let backend = if follows_system_default(output_hint) {
            CpalBackend::system_default()
        } else {
            CpalBackend::named(output_hint)
        };
        Self {
            output: AudioOutput::new(Arc::new(backend)),
        }
    }

    fn at(seconds: u32) -> u64 {
        u64::from(seconds) * u64::from(SOURCE_RATE)
    }
}

fn text(error: OutputError) -> String {
    format!("{error:?}")
}

impl ProbeDriver for NativeDriver {
    fn load(&mut self, amplitude: f32) -> Result<(), String> {
        self.output
            .load(Box::new(ToneSession { amplitude }))
            .map_err(text)
    }
    fn prime(&mut self) -> Result<(), String> {
        self.output.warm().map_err(text)
    }
    fn position_at_tone(&mut self) -> Result<(), String> {
        self.output.stop();
        self.output.seek(Self::at(TONE_AT_S)).map_err(text)
    }
    fn play_gesture(&mut self) -> Result<Stamp, String> {
        let t = qpc_100ns();
        self.output.play(None).map_err(text)?;
        Ok(Stamp { t, bound_ms: 0.0 })
    }
    fn start_quiet(&mut self) -> Result<(), String> {
        self.output.play(Some(Self::at(TONE_AT_S))).map_err(text)
    }
    fn stop_gesture(&mut self) -> Result<Stamp, String> {
        let t = qpc_100ns();
        self.output.stop();
        Ok(Stamp { t, bound_ms: 0.0 })
    }
    fn stop_quiet(&mut self) -> Result<(), String> {
        self.output.stop();
        Ok(())
    }
    fn unload(&mut self) {
        self.output.unload();
    }
    fn meta(&self) -> Value {
        json!({"kind": "native", "outputDeviceRate": self.output.state().device_rate, "maxBoundMs": 0.0})
    }
}

fn out_dir() -> PathBuf {
    let out = PathBuf::from(env("SS_BENCH_OUT").expect("SS_BENCH_OUT"));
    std::fs::create_dir_all(&out).unwrap();
    out
}

/// Vérification de 10 s avant la mesure : périphériques, sortie par défaut, correspondances.
#[test]
#[ignore = "vérification de la séance : liste les périphériques, ne joue rien"]
fn acoustic_probe_check() {
    let out = out_dir();
    let host = cpal::default_host();
    let inputs = device_names(host.input_devices().unwrap());
    let outputs = device_names(host.output_devices().unwrap());
    let default_output = default_output_name();
    let input_hint = env("SS_ARA_DEVICE").unwrap_or_default();
    // Sans `SS_ARA_OUTPUT` : la sortie par défaut du système est suivie et seulement consignée.
    let output_hint = env("SS_ARA_OUTPUT").unwrap_or_default();
    let input = input_device(&input_hint).map(|d| super::capture::device_name(&d));
    let output = wanted_output_name(&output_hint);
    let default = require_default_output(&output_hint);
    let ok = input.is_ok() && output.is_ok() && default.is_ok();
    let refusals: Vec<String> = [
        input.clone().err(),
        output.clone().err(),
        default.clone().err(),
    ]
    .into_iter()
    .flatten()
    .collect();
    let report = json!({
        "ok": ok, "inputs": inputs, "outputs": outputs, "defaultOutput": default_output,
        "inputDevice": input.clone().unwrap_or_else(|e| format!("REFUS : {e}")),
        "outputDevice": output.clone().unwrap_or_else(|e| format!("REFUS : {e}")),
        "defaultIsWanted": default.clone().map(|_| true).unwrap_or_else(|e| { eprintln!("{e}"); false }),
        "refusals": refusals,
    });
    std::fs::write(out.join("probe-check.json"), report.to_string()).unwrap();
    println!("PROBE_CHECK {report}");
}

/// Colonne native : `SS_ARA_DEVICE` (capture, ex. « Micro USB »), `SS_ARA_OUTPUT` (sortie, ex.
/// « Casque (Realtek »), `SS_ARA_AMP` (palier fixe, facultatif), `SS_ARA_TRIALS` (25), `SS_BENCH_OUT`.
#[test]
#[ignore = "banc : joue un ton dans le casque ; lancé par bench/audio-output-n/probe.mjs"]
fn acoustic_probe_native() {
    let out = out_dir();
    let Some(input_hint) = env("SS_ARA_DEVICE") else {
        return write_refusal(&out, "SS_ARA_DEVICE est requis", json!({}));
    };
    let output_hint = env("SS_ARA_OUTPUT").unwrap_or_default();
    let host = cpal::default_host();
    let resolved = match resolve(&input_hint, &output_hint) {
        Ok(resolved) => resolved,
        Err(reason) => {
            let detail = json!({
                "inputs": device_names(host.input_devices().unwrap()),
                "outputs": device_names(host.output_devices().unwrap()),
                "defaultOutput": default_output_name(),
            });
            return write_refusal(&out, &reason, detail);
        }
    };
    let capture = match open_capture(&resolved.input) {
        Ok(capture) => capture,
        Err(reason) => {
            return write_refusal(&out, &format!("capture impossible : {reason}"), json!({}))
        }
    };
    let devices = resolved.report;
    println!("PROBE_DEVICES {devices}");
    let config = ProbeConfig::from_env("native", env);
    let mut driver = NativeDriver::new(&output_hint);
    let _ = run(&mut driver, &capture, &config, &out, devices);
}
