//! Tests silencieux (sans périphérique ni micro) : déroulé, refus, datation des gestes WebView.

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

use serde_json::{json, Value};

use super::capture::{follows_system_default, labels, parse_default_sink, pick_label};
use super::webview::{best_offset, link, stamp_from};
use super::*;

struct Fake {
    playing: Arc<AtomicBool>,
    index: std::cell::Cell<usize>,
}

impl ProbeCapture for Fake {
    fn now_index(&self) -> usize {
        self.index.set(self.index.get() + 100);
        self.index.get()
    }
    fn since(&self, _: usize) -> Vec<f32> {
        let level = if self.playing.load(Ordering::SeqCst) {
            0.1
        } else {
            0.0
        };
        (0..100).map(|i| level * (i as f32 * 0.5).sin()).collect()
    }
    fn rate(&self) -> u32 {
        48_000
    }
    fn dump(&self, out: &Path, _: usize) {
        std::fs::write(out.join("capture.f32"), []).unwrap();
        std::fs::write(out.join("capture.csv"), "").unwrap();
    }
}

struct FakeDriver {
    playing: Arc<AtomicBool>,
    audible: bool,
    calls: Vec<&'static str>,
}

impl ProbeDriver for FakeDriver {
    fn load(&mut self, _: f32) -> Result<(), String> {
        self.calls.push("load");
        Ok(())
    }
    fn prime(&mut self) -> Result<(), String> {
        Ok(())
    }
    fn position_at_tone(&mut self) -> Result<(), String> {
        self.playing.store(false, Ordering::SeqCst);
        Ok(())
    }
    fn play_gesture(&mut self) -> Result<Stamp, String> {
        self.calls.push("play");
        self.playing.store(self.audible, Ordering::SeqCst);
        Ok(Stamp {
            t: 1_000_000,
            bound_ms: 0.4,
        })
    }
    fn start_quiet(&mut self) -> Result<(), String> {
        self.playing.store(self.audible, Ordering::SeqCst);
        Ok(())
    }
    fn stop_gesture(&mut self) -> Result<Stamp, String> {
        self.calls.push("stop");
        self.playing.store(false, Ordering::SeqCst);
        Ok(Stamp {
            t: 2_000_000,
            bound_ms: 0.4,
        })
    }
    fn stop_quiet(&mut self) -> Result<(), String> {
        self.playing.store(false, Ordering::SeqCst);
        Ok(())
    }
    fn unload(&mut self) {}
    fn meta(&self) -> Value {
        json!({"kind": "fake"})
    }
}

fn config(trials: u64) -> ProbeConfig {
    ProbeConfig {
        mode: "fake",
        trials,
        levels: vec![0.01, 0.02],
        pause_scale: 0.0,
    }
}

fn temp(name: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("ss-probe-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    dir
}

fn read(dir: &Path, file: &str) -> Value {
    serde_json::from_str(&std::fs::read_to_string(dir.join(file)).unwrap()).unwrap()
}

fn fixtures(audible: bool) -> (FakeDriver, Fake) {
    let playing = Arc::new(AtomicBool::new(false));
    (
        FakeDriver {
            playing: playing.clone(),
            audible,
            calls: Vec::new(),
        },
        Fake {
            playing,
            index: std::cell::Cell::new(0),
        },
    )
}

#[test]
fn a_run_records_one_play_and_one_stop_per_trial_in_the_shared_files() {
    let dir = temp("ok");
    let (mut driver, capture) = fixtures(true);
    run(
        &mut driver,
        &capture,
        &config(3),
        &dir,
        json!({"outputDevice": "Casque"}),
    )
    .unwrap();
    let gestures = read(&dir, "probe-gestures.json");
    let kinds: Vec<&str> = gestures
        .as_array()
        .unwrap()
        .iter()
        .map(|g| g["kind"].as_str().unwrap())
        .collect();
    assert_eq!(kinds, ["play", "stop", "play", "stop", "play", "stop"]);
    assert_eq!(gestures[0]["t"], 1_000_000);
    assert_eq!(gestures[0]["boundMs"], 0.4);
    let summary = read(&dir, "probe-summary.json");
    assert_eq!(summary["ok"], true);
    assert_eq!(summary["mode"], "fake");
    assert_eq!(summary["amplitude"].as_f64().unwrap() as f32, 0.01);
    assert_eq!(summary["devices"]["outputDevice"], "Casque");
    assert!(dir.join("capture.f32").exists() && dir.join("capture.csv").exists());
    assert_eq!(driver.calls.iter().filter(|c| **c == "play").count(), 3);
}

#[test]
fn an_inaudible_output_is_refused_without_measuring() {
    let dir = temp("silent");
    let (mut driver, capture) = fixtures(false);
    let reason = run(&mut driver, &capture, &config(3), &dir, json!({})).unwrap_err();
    assert!(reason.contains("niveau capturé insuffisant"), "{reason}");
    let summary = read(&dir, "probe-summary.json");
    assert_eq!(summary["ok"], false);
    assert_eq!(summary["detail"]["levels"].as_array().unwrap().len(), 2);
    assert!(!dir.join("probe-gestures.json").exists());
    assert!(!driver.calls.contains(&"play"));
}

#[test]
fn a_fixed_amplitude_replaces_the_staircase() {
    let env = |name: &str| (name == "SS_ARA_AMP").then(|| "0.32".to_string());
    assert_eq!(ProbeConfig::from_env("native", env).levels, vec![0.32]);
    assert_eq!(
        ProbeConfig::from_env("native", |_| None).levels,
        LEVELS.to_vec()
    );
    assert_eq!(ProbeConfig::from_env("native", |_| None).trials, 25);
}

#[test]
fn the_shortest_exchange_gives_the_clock_offset_and_its_bound() {
    // QPC lu à 5 000,5 ms (échange 1, aller-retour 2 ms) ou 5 000,6 ms (échange 2, 0,4 ms).
    let samples = [(100.0, 50_005_000, 102.0), (200.0, 50_006_000, 200.4)];
    let (offset, rtt) = best_offset(&samples).unwrap();
    assert!((offset - (5_000.6 - 200.2)).abs() < 1e-9 && (rtt - 0.4).abs() < 1e-9);
    let (stamp, _) = stamp_from(300.0, &samples).unwrap();
    assert_eq!(stamp.t, ((300.0 + offset) * 1e4).round() as u64);
    assert!((stamp.bound_ms - 0.2).abs() < 1e-9);
    assert!(best_offset(&[]).is_none());
    assert!(stamp_from(300.0, &[(5.0, 1, 4.0)]).is_none());
}

#[test]
fn the_webview_driver_dates_a_gesture_from_the_page_report_and_summarizes_round_trips() {
    let (mut driver, page) = link();
    let handle = std::thread::spawn(move || {
        let mut report = Value::Null;
        let mut seen = Vec::new();
        loop {
            let op = page.next(report).unwrap();
            let name = op["op"].as_str().unwrap().to_owned();
            seen.push(name.clone());
            report = match name.as_str() {
                "done" => return seen,
                "play" | "stop" => json!({"ok": true, "perf": 1_000.0,
                    "sync": [[999.0, 20_000_000_u64, 1_001.0], [999.9, 20_000_500_u64, 1_000.1]]}),
                "boom" => json!({"ok": false}),
                _ => json!({"ok": true, "page": {"state": "running"}}),
            };
        }
    });
    driver.load(0.1).unwrap();
    let stamp = driver.play_gesture().unwrap();
    // décalage = 2 000,05 ms − 1 000,0 ms : l'instant QPC du relevé est 2 000,05 ms + (1 000 − 1 000) .
    assert_eq!(stamp.t, 20_000_500);
    assert!((stamp.bound_ms - 0.1).abs() < 1e-9);
    driver.stop_gesture().unwrap();
    let meta = driver.meta();
    assert_eq!(meta["gestures"], 2);
    assert!((meta["ipcRoundTripMs"]["p95"].as_f64().unwrap() - 0.2).abs() < 1e-9);
    assert_eq!(meta["page"]["state"], "running");
    driver.unload();
    assert_eq!(
        handle.join().unwrap(),
        ["load", "play", "stop", "unload", "done"]
    );
}

#[test]
fn a_page_that_reports_an_error_stops_the_run_with_its_reason() {
    let (mut driver, page) = link();
    std::thread::spawn(move || {
        let _ = page.next(Value::Null);
        let _ = page.next(json!({"ok": false, "error": "contexte audio suspendu"}));
    });
    assert_eq!(driver.load(0.1).unwrap_err(), "contexte audio suspendu");
}

fn entry(name: &str, driver: &str) -> (String, Option<String>) {
    (name.to_owned(), Some(driver.to_owned()))
}

#[test]
fn only_devices_sharing_a_name_get_their_driver_id_in_the_label() {
    // Windows : noms uniques, libellés inchangés. ALSA : une carte sous plusieurs PCM de même nom.
    let wasapi = labels(&[
        entry("Casque (Realtek(R) Audio)", "{0.0.0}"),
        entry("Haut-parleurs", "{0.0.1}"),
    ]);
    assert_eq!(wasapi, ["Casque (Realtek(R) Audio)", "Haut-parleurs"]);
    let alsa = labels(&[
        entry("Default Audio Device", "default"),
        entry("AKG Ara, USB Audio", "sysdefault:CARD=Ara"),
        entry("AKG Ara, USB Audio", "hw:CARD=Ara,DEV=0"),
    ]);
    assert_eq!(
        alsa,
        [
            "Default Audio Device",
            "AKG Ara, USB Audio [sysdefault:CARD=Ara]",
            "AKG Ara, USB Audio [hw:CARD=Ara,DEV=0]"
        ]
    );
}

#[test]
fn a_hint_picks_one_pcm_and_prefers_sysdefault_then_plughw_among_a_cards_pcms() {
    let names = |list: &[&str]| list.iter().map(|s| s.to_string()).collect::<Vec<_>>();
    let card = names(&[
        "Default Audio Device",
        "AKG Ara, USB Audio [hw:CARD=Ara,DEV=0]",
        "AKG Ara, USB Audio [plughw:CARD=Ara,DEV=0]",
        "AKG Ara, USB Audio [sysdefault:CARD=Ara]",
    ]);
    assert_eq!(pick_label(&card, "akg ara", "entrée"), Ok(3));
    assert_eq!(pick_label(&card, "plughw:CARD=Ara", "entrée"), Ok(2));
    assert_eq!(pick_label(&card, "Default Audio", "entrée"), Ok(0));
    let without_default = names(&[
        "AKG Ara [hw:CARD=Ara,DEV=0]",
        "AKG Ara [plughw:CARD=Ara,DEV=0]",
    ]);
    assert_eq!(pick_label(&without_default, "AKG Ara", "entrée"), Ok(1));
    let ambiguous = names(&[
        "AKG Ara [hw:CARD=Ara,DEV=0]",
        "AKG Ara [dsnoop:CARD=Ara,DEV=0]",
    ]);
    let refusal = pick_label(&ambiguous, "AKG Ara", "entrée").unwrap_err();
    assert!(
        refusal.contains("plusieurs périphériques") && refusal.contains("dsnoop"),
        "{refusal}"
    );
    assert!(pick_label(&card, "Realtek", "entrée")
        .unwrap_err()
        .contains("aucun périphérique"));
    // Windows : deux noms voisins restent ambigus, jamais devinés.
    let two = names(&[
        "Microphone (AKG Ara USB Microphone)",
        "Microphone (AKG Ara Backup)",
    ]);
    assert!(pick_label(&two, "AKG Ara", "entrée").is_err());
}

#[test]
fn the_default_sink_is_read_from_the_sound_server_listing_with_its_active_port() {
    let listing = "Sink #52\n\tState: SUSPENDED\n\tName: alsa_output.pci-0000_00_08.1.hdmi-stereo\n\tDescription: HDMI / DisplayPort\n\tActive Port: hdmi-output-0\n\nSink #53\n\tState: RUNNING\n\tName: alsa_output.pci-0000_00_1f.3.analog-stereo\n\tDescription: Built-in Audio Analog Stereo\n\tProperties:\n\t\tdevice.description = \"Built-in Audio Analog Stereo\"\n\tActive Port: analog-output-headphones\n";
    assert_eq!(
        parse_default_sink(listing, "alsa_output.pci-0000_00_1f.3.analog-stereo").as_deref(),
        Some("Built-in Audio Analog Stereo (port : analog-output-headphones)")
    );
    assert_eq!(
        parse_default_sink(listing, "alsa_output.pci-0000_00_08.1.hdmi-stereo").as_deref(),
        Some("HDMI / DisplayPort (port : hdmi-output-0)")
    );
    assert_eq!(parse_default_sink(listing, "absent"), None);
    assert_eq!(parse_default_sink("", "x"), None);
}

#[test]
fn without_a_named_output_both_columns_follow_the_system_default_and_only_record_it() {
    assert!(follows_system_default(""));
    // Sous Linux, même nommée, la sortie reste celle du système (cpal n'expose que « default »).
    assert_eq!(
        follows_system_default("Casque (Realtek"),
        cfg!(target_os = "linux")
    );
}

#[test]
fn the_page_timer_resolution_widens_the_uncertainty_of_every_gesture() {
    let (mut driver, page) = link();
    let handle = std::thread::spawn(move || {
        let mut report = Value::Null;
        loop {
            let op = page.next(report).unwrap();
            report = match op["op"].as_str().unwrap() {
                "done" => return,
                "prime" => {
                    json!({"ok": true, "page": {"state": "running", "timerResolutionMs": 1.0}})
                }
                "play" => {
                    json!({"ok": true, "perf": 1_000.0, "sync": [[999.9, 20_000_500_u64, 1_000.1]]})
                }
                _ => json!({"ok": true}),
            };
        }
    });
    driver.prime().unwrap();
    let stamp = driver.play_gesture().unwrap();
    assert!((stamp.bound_ms - 1.1).abs() < 1e-9, "{}", stamp.bound_ms);
    let meta = driver.meta();
    assert_eq!(meta["timerResolutionMs"], 1.0);
    assert!((meta["ipcRoundTripMs"]["p50"].as_f64().unwrap() - 0.2).abs() < 1e-9);
    assert!((meta["maxBoundMs"].as_f64().unwrap() - 1.1).abs() < 1e-9);
    driver.unload();
    handle.join().unwrap();
}
