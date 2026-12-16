//! Pilote WebAudio : la page de sonde (`src/bench/audioProbe.js`) joue avec le transport réel de
//! l'application (`createAudioPlayer`) ; ce pilote lui envoie les ordres et date les gestes.
//!
//! Datation d'un geste. La page relève `performance.now()` juste avant l'appel du transport,
//! puis le moteur convertit cet instant dans sa base (QPC) : avant chaque geste, la page échange
//! `N` fois avec le moteur (`t0 = performance.now()`, lecture QPC côté Rust, `t1 = performance.now()`),
//! et l'échange de plus court aller-retour donne le décalage entre les deux horloges. L'instant QPC
//! lu est compris entre `t0` et `t1` : l'erreur est bornée par la moitié de l'aller-retour, quelle
//! que soit la dissymétrie du trajet. Le trajet IPC du geste lui-même n'entre donc pas dans la
//! mesure (il n'y a aucun aller-retour entre l'instant relevé et l'appel du transport).

use std::sync::mpsc::{Receiver, RecvTimeoutError, Sender};
use std::time::Duration;

use serde_json::{json, Value};

use super::{ProbeDriver, Stamp, TONE_AT_S};

/// Délai maximal d'une réponse de la page (décodage du fichier compris).
const REPLY_TIMEOUT: Duration = Duration::from_secs(60);

/// Échange d'encadrement : (`t0` ms, instant QPC en 100 ns, `t1` ms).
pub(crate) type SyncSample = (f64, u64, f64);

/// Décalage `QPC − performance.now()` (ms) de l'échange le plus court, et son aller-retour (ms).
pub(crate) fn best_offset(samples: &[SyncSample]) -> Option<(f64, f64)> {
    samples
        .iter()
        .filter(|(t0, _, t1)| t1 >= t0)
        .min_by(|a, b| (a.2 - a.0).total_cmp(&(b.2 - b.0)))
        .map(|&(t0, q, t1)| (q as f64 / 1e4 - (t0 + t1) / 2.0, t1 - t0))
}

/// Instant QPC (100 ns) d'un relevé `performance.now()` et incertitude (ms).
pub(crate) fn stamp_from(perf_ms: f64, samples: &[SyncSample]) -> Option<(Stamp, f64)> {
    let (offset, rtt) = best_offset(samples)?;
    let t = (perf_ms + offset) * 1e4;
    (t.is_finite() && t > 0.0).then_some((
        Stamp {
            t: t.round() as u64,
            bound_ms: rtt / 2.0,
        },
        offset,
    ))
}

fn percentile(sorted: &[f64], q: f64) -> f64 {
    if sorted.is_empty() {
        return f64::NAN;
    }
    sorted[((sorted.len() - 1) as f64 * q).round() as usize]
}

/// Côté page : reçoit le compte rendu du dernier ordre et rend le suivant.
pub(crate) struct PageEnd {
    ops: Receiver<Value>,
    reports: Sender<Value>,
}

impl PageEnd {
    pub(crate) fn next(&self, report: Value) -> Result<Value, String> {
        if !report.is_null() {
            let _ = self.reports.send(report);
        }
        match self.ops.recv_timeout(REPLY_TIMEOUT) {
            Ok(op) => Ok(op),
            Err(RecvTimeoutError::Timeout) => Err("plus d'ordre de la sonde".into()),
            Err(RecvTimeoutError::Disconnected) => Ok(json!({"op": "done"})),
        }
    }
}

pub(crate) struct WebviewDriver {
    ops: Sender<Value>,
    reports: Receiver<Value>,
    round_trips_ms: Vec<f64>,
    offsets_ms: Vec<f64>,
    page: Value,
    /// Résolution de `performance.now()` mesurée par la page (≈ 0,1 ms sous WebView2, ≈ 1 ms sous
    /// WebKitGTK) : relevés arrondis, elle s'ajoute à l'incertitude de chaque geste.
    timer_ms: f64,
}

pub(crate) fn link() -> (WebviewDriver, PageEnd) {
    let (ops_tx, ops_rx) = std::sync::mpsc::channel();
    let (reports_tx, reports_rx) = std::sync::mpsc::channel();
    (
        WebviewDriver {
            ops: ops_tx,
            reports: reports_rx,
            round_trips_ms: Vec::new(),
            offsets_ms: Vec::new(),
            page: Value::Null,
            timer_ms: 0.0,
        },
        PageEnd {
            ops: ops_rx,
            reports: reports_tx,
        },
    )
}

impl WebviewDriver {
    fn ask(&mut self, op: Value) -> Result<Value, String> {
        self.ops
            .send(op)
            .map_err(|_| "la page de sonde est fermée".to_string())?;
        let report = self
            .reports
            .recv_timeout(REPLY_TIMEOUT)
            .map_err(|_| "la page de sonde ne répond plus".to_string())?;
        if report["ok"].as_bool() == Some(true) {
            Ok(report)
        } else {
            Err(report["error"]
                .as_str()
                .unwrap_or("erreur de la page de sonde")
                .to_owned())
        }
    }

    fn stamped(&mut self, op: Value) -> Result<Stamp, String> {
        let report = self.ask(op)?;
        let perf = report["perf"].as_f64().ok_or("relevé de temps absent")?;
        let samples: Vec<SyncSample> = report["sync"]
            .as_array()
            .map(|list| {
                list.iter()
                    .filter_map(|e| Some((e[0].as_f64()?, e[1].as_u64()?, e[2].as_f64()?)))
                    .collect()
            })
            .unwrap_or_default();
        let (mut stamp, offset) =
            stamp_from(perf, &samples).ok_or("encadrement d'horloges absent")?;
        self.round_trips_ms.push(stamp.bound_ms * 2.0);
        self.offsets_ms.push(offset);
        stamp.bound_ms += self.timer_ms;
        Ok(stamp)
    }

    fn simple(&mut self, op: &str) -> Result<(), String> {
        self.ask(json!({"op": op})).map(drop)
    }
}

impl ProbeDriver for WebviewDriver {
    fn load(&mut self, amplitude: f32) -> Result<(), String> {
        let report = self.ask(json!({"op": "load", "amplitude": amplitude}))?;
        self.page = report["page"].clone();
        Ok(())
    }

    fn prime(&mut self) -> Result<(), String> {
        let report = self.ask(json!({"op": "prime"}))?;
        self.page = report["page"].clone();
        self.timer_ms = self.page["timerResolutionMs"].as_f64().unwrap_or(0.0);
        Ok(())
    }

    fn position_at_tone(&mut self) -> Result<(), String> {
        self.ask(json!({"op": "position", "seconds": TONE_AT_S}))
            .map(drop)
    }

    fn play_gesture(&mut self) -> Result<Stamp, String> {
        self.stamped(json!({"op": "play"}))
    }

    fn start_quiet(&mut self) -> Result<(), String> {
        self.ask(json!({"op": "start_quiet", "seconds": TONE_AT_S}))
            .map(drop)
    }

    fn stop_gesture(&mut self) -> Result<Stamp, String> {
        self.stamped(json!({"op": "stop"}))
    }

    fn stop_quiet(&mut self) -> Result<(), String> {
        self.simple("stop_quiet")
    }

    fn unload(&mut self) {
        let _ = self.simple("unload");
        let _ = self.ops.send(json!({"op": "done"}));
    }

    fn meta(&self) -> Value {
        let mut rtt = self.round_trips_ms.clone();
        rtt.sort_by(f64::total_cmp);
        let spread = |values: &[f64]| {
            values.iter().cloned().fold(f64::NEG_INFINITY, f64::max)
                - values.iter().cloned().fold(f64::INFINITY, f64::min)
        };
        json!({
            "kind": "webaudio",
            "page": self.page,
            "gestures": rtt.len(),
            "ipcRoundTripMs": {"p50": percentile(&rtt, 0.5), "p95": percentile(&rtt, 0.95), "max": percentile(&rtt, 1.0)},
            "timerResolutionMs": self.timer_ms,
            "maxBoundMs": percentile(&rtt, 1.0) / 2.0 + self.timer_ms,
            "clockOffsetSpreadMs": if self.offsets_ms.is_empty() { 0.0 } else { spread(&self.offsets_ms) },
        })
    }
}
