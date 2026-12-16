//! Points d'entrée lancés par le pilote `bench/sound-oracle/run.mjs` : des tests
//! `#[ignore]` que le binaire de test exécute directement (`--exact --ignored`),
//! avec leurs réglages dans l'environnement. Aucun n'est lancé par la CI.

use std::io::Write;
use std::time::Instant;

use serde_json::json;

use super::config::{all_settings, Config, Setting};
use super::inputs::{self, Input};
use super::record::canonical;
use super::routes::{self, Session, ROUTES};
use crate::support::ffmpeg::get_ffmpeg_path;

fn ffmpeg() -> std::path::PathBuf {
    get_ffmpeg_path().unwrap_or_else(|error| panic!("ffmpeg non résolu : {error}"))
}

fn say(line: &str) {
    eprintln!("[oracle] {line}");
}

#[test]
#[ignore = "lancé par bench/sound-oracle/run.mjs (étape setup)"]
fn setup() {
    let config = Config::from_env().expect("réglages");
    let ffmpeg = ffmpeg();
    let inputs = inputs::setup(&config, &ffmpeg).expect("setup");
    say(&format!(
        "{} entrées, manifeste {}",
        inputs.len(),
        config.inputs_file.display()
    ));
}

/// Les réglages à passer sur une entrée : tous sur les témoins si demandé.
fn capture_route(session: &Session, route: &str, inputs: &[Input]) -> Result<usize, String> {
    let dir = session.config.out.join("capture");
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let path = dir.join(format!("{route}.jsonl"));
    let mut file = std::fs::File::create(&path).map_err(|e| e.to_string())?;
    let mut count = 0usize;
    let selected: Vec<&Input> = inputs
        .iter()
        .filter(|input| routes::applies(route, input))
        .collect();
    for (index, input) in selected.iter().enumerate() {
        let started = Instant::now();
        for setting in routes::settings_for(&session.config, route, input) {
            for record in routes::capture(session, route, input, setting) {
                writeln!(file, "{}", record.line()).map_err(|e| e.to_string())?;
                count += 1;
            }
        }
        say(&format!(
            "{route} {}/{} {} ({} ms)",
            index + 1,
            selected.len(),
            input.id,
            started.elapsed().as_millis()
        ));
    }
    file.flush().map_err(|e| e.to_string())?;
    Ok(count)
}

#[test]
#[ignore = "lancé par bench/sound-oracle/run.mjs (étapes capture:<route>)"]
fn capture() {
    let config = Config::from_env().expect("réglages");
    let route = config.route.clone().expect("SOUND_ORACLE_ROUTE absent");
    assert!(ROUTES.contains(&route.as_str()), "route inconnue : {route}");
    let inputs = inputs::load(&config).expect("manifeste des entrées");
    let session = Session::new(config, ffmpeg()).expect("séance");
    let count = capture_route(&session, &route, &inputs).expect("capture");
    say(&format!("{route} : {count} enregistrements"));
}

/// Banc : une charge (route × entrée) passée `SOUND_ORACLE_BENCH_PASSES` fois dans le
/// même processus. Le premier passage est « à froid » (processus et dossier
/// neufs), le second « à chaud ». Seul l'appel de production est chronométré
/// (`routes::timed`) : son de remplissage, image, pack dérivé et empreintes des
/// membres restent hors du temps rendu. La ligne `ORACLE-BENCH` est lue par le pilote.
#[test]
#[ignore = "lancé par bench/sound-oracle/run.mjs (étapes noise, memory)"]
fn bench() {
    let config = Config::from_env().expect("réglages");
    let route = config.route.clone().expect("SOUND_ORACLE_ROUTE absent");
    let wanted =
        std::env::var("SOUND_ORACLE_BENCH_INPUT").expect("SOUND_ORACLE_BENCH_INPUT absent");
    let passes: usize = std::env::var("SOUND_ORACLE_BENCH_PASSES")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(1);
    let mut all = inputs::load(&config).expect("manifeste");
    all.retain(|input| input.id == wanted);
    let input = all.first().cloned().expect("entrée de banc inconnue");
    let session = Session::new(config, ffmpeg()).expect("séance");
    let mut session = session;
    if let Ok(value) = std::env::var("SOUND_ORACLE_MONO_ENABLED") {
        session.analysis.mono_enabled = value.parse::<bool>().expect("mono_enabled booléen");
    }
    if let Some(path) = std::env::var_os("SOUND_ORACLE_SOURCE_INVENTORY") {
        let (project, found, total) = super::routes::projects::from_mbah(
            &input.path,
            &session.config.remap,
            Setting::DEFAULT,
        )
        .expect("projet");
        assert_eq!(found, total, "références audio manquantes");
        let mut paths = std::collections::BTreeSet::new();
        fn collect(value: &serde_json::Value, paths: &mut std::collections::BTreeSet<String>) {
            match value {
                serde_json::Value::String(s) if std::path::Path::new(s).is_file() => {
                    paths.insert(
                        std::fs::canonicalize(s)
                            .expect("source")
                            .to_string_lossy()
                            .into_owned(),
                    );
                }
                serde_json::Value::Object(map) => map.values().for_each(|v| collect(v, paths)),
                serde_json::Value::Array(list) => list.iter().for_each(|v| collect(v, paths)),
                _ => {}
            }
        }
        for key in ["rootAudio", "nightModeAudio", "rootEntries"] {
            collect(&project[key], &mut paths);
        }
        use sha2::Digest;
        let rows: Vec<_> = paths.into_iter().filter_map(|p| {
            if !inventory_audio_path(std::path::Path::new(&p)) { return None; }
            let bytes = std::fs::read(&p).expect("source lisible");
            Some(json!({"sha256": format!("{:x}", sha2::Sha256::digest(&bytes)), "bytes": bytes.len()}))
        }).collect();
        std::fs::write(path, serde_json::to_vec(&rows).unwrap()).expect("inventaire");
    }
    let mut timings = Vec::new();
    let mut facts = Vec::new();
    let mut members = Vec::new();
    for _ in 0..passes {
        routes::take_production_time();
        let records = routes::capture(&session, &route, &input, Setting::DEFAULT);
        timings.push(routes::take_production_time().as_secs_f64() * 1000.0);
        facts.push(
            records
                .iter()
                .map(|r| r.measures.clone())
                .collect::<Vec<_>>(),
        );
        members.push(
            records
                .iter()
                .flat_map(|r| {
                    r.members
                        .iter()
                        .map(|m| json!({"path": m.path, "sha256": m.sha256, "size": m.size}))
                })
                .collect::<Vec<_>>(),
        );
        assert!(!records.is_empty(), "charge sans enregistrement");
        let refused = records.iter().filter(|r| r.refusal.is_some()).count();
        assert_eq!(refused, 0, "la charge de banc ne doit pas être refusée");
    }
    println!(
        "ORACLE-BENCH {}",
        json!({"route": route, "input": wanted, "passesMs": timings, "facts": facts, "members": members})
    );
}

/// Latence d'annulation : le harnais signale un enfant ffmpeg observé par
/// `SOUND_ORACLE_CANCEL_FILE`. Sans ce protocole (route analyse / anciens
/// pilotes), le délai suit le premier message de progression. Le pilote date
/// la disparition du dernier ffmpeg (ligne
/// `ORACLE-CANCEL-AT` : horloge murale de t0) ; ici on attend que les
/// temporaires du moteur soient effacés (le dossier temporaire est propre au
/// processus) et on date cet effacement.
#[test]
#[ignore = "lancé par bench/sound-oracle/run.mjs (étape cancel)"]
fn cancel() {
    let config = Config::from_env().expect("réglages");
    let route = config.route.clone().expect("SOUND_ORACLE_ROUTE absent");
    let wanted =
        std::env::var("SOUND_ORACLE_BENCH_INPUT").expect("SOUND_ORACLE_BENCH_INPUT absent");
    let delay: u64 = std::env::var("SOUND_ORACLE_CANCEL_DELAY_MS")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(1500);
    let mut all = inputs::load(&config).expect("manifeste");
    all.retain(|input| input.id == wanted);
    let input = all.first().cloned().expect("entrée inconnue");
    let session = Session::new(config, ffmpeg()).expect("séance");
    let temp_entries = || -> usize {
        std::fs::read_dir(std::env::temp_dir())
            .map(|dir| dir.flatten().count())
            .unwrap_or(0)
    };
    let before = temp_entries();
    routes::cancellation::reset();
    let signal_file = std::env::var_os("SOUND_ORACLE_CANCEL_FILE").map(std::path::PathBuf::from);
    let child_trigger = signal_file.is_some();
    let finished = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
    let watcher_finished = finished.clone();
    let watcher = std::thread::spawn(move || {
        let waiting = Instant::now();
        while signal_file.as_ref().map_or_else(
            || !routes::cancellation::progress_seen(),
            |path| !path.is_file(),
        ) {
            if watcher_finished.load(std::sync::atomic::Ordering::SeqCst) {
                return None;
            }
            assert!(
                waiting.elapsed().as_secs() < 30,
                "aucun ffmpeg enfant observé sous 30 s"
            );
            std::thread::sleep(std::time::Duration::from_millis(5));
        }
        if signal_file.is_none() {
            std::thread::sleep(std::time::Duration::from_millis(delay));
        }
        routes::cancellation::request();
        let at = Instant::now();
        let epoch = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis())
            .unwrap_or(0);
        println!("ORACLE-CANCEL-AT {epoch}");
        Some(at)
    });
    routes::take_production_time();
    let records = routes::capture(&session, &route, &input, Setting::DEFAULT);
    let returned = Instant::now();
    // Une charge terminée avant le signal libère et rejoint son veilleur.
    finished.store(true, std::sync::atomic::Ordering::SeqCst);
    routes::cancellation::release();
    let t0 = watcher.join().expect("veilleur");
    // Les temporaires du moteur : jusqu'à 5 s pour qu'ils disparaissent.
    let mut cleaned_ms = None;
    for _ in 0..100 {
        if temp_entries() <= before {
            cleaned_ms = Some(returned.elapsed().as_secs_f64() * 1000.0);
            break;
        }
        std::thread::sleep(std::time::Duration::from_millis(50));
    }
    let refusal = records
        .first()
        .and_then(|record| record.refusal.as_ref())
        .and_then(|value| value["code"].as_str())
        .map(str::to_string);
    println!(
        "ORACLE-CANCEL {}",
        json!({
            "route": route, "input": wanted, "delayMs": delay,
            "cancelled": t0.is_some() && cancel_refusal_is_expected(&route, refusal.as_deref()),
            "latencyMs": t0.map(|t0| returned.saturating_duration_since(t0).as_secs_f64() * 1000.0),
            "productionMs": routes::take_production_time().as_secs_f64() * 1000.0,
            "refusal": refusal,
            "childTrigger": child_trigger,
            "tempCleanedAfterReturnMs": cleaned_ms,
            "tempEntriesLeft": temp_entries().saturating_sub(before),
        })
    );
}

/// Un essai n'est « annulé » que si le refus est celui d'une annulation : pour
/// l'analyse, son code propre ; un autre refus (échec d'analyse) n'en est pas une.
fn cancel_refusal_is_expected(route: &str, refusal: Option<&str>) -> bool {
    match route {
        "analyse" => refusal == Some("ORACLE_ANALYSIS_CANCELLED"),
        _ => refusal.is_some(),
    }
}

#[test]
#[ignore = "lancé par bench/sound-oracle/run.mjs (étape probes)"]
fn probes() {
    let config = Config::from_env().expect("réglages");
    let inputs = inputs::load(&config).expect("manifeste");
    let session = Session::new(config, ffmpeg()).expect("séance");
    super::constats::probes(&session, &inputs).expect("sondes");
}

#[test]
#[ignore = "lancé par bench/sound-oracle/run.mjs (étape checker-constat)"]
fn checker_constat() {
    let config = Config::from_env().expect("réglages");
    let inputs = inputs::load(&config).expect("manifeste");
    let session = Session::new(config, ffmpeg()).expect("séance");
    let pass: usize = std::env::var("SOUND_ORACLE_CONSTAT_PASS")
        .ok()
        .and_then(|v| v.parse().ok())
        .expect("SOUND_ORACLE_CONSTAT_PASS absent");
    super::constats::checker(&session, &inputs, pass).expect("constat");
}

#[test]
fn settings_are_the_six_combinations() {
    let names: std::collections::BTreeSet<String> =
        all_settings().into_iter().map(Setting::name).collect();
    assert_eq!(names.len(), 6);
    assert_eq!(canonical(&json!({"b": 1, "a": 2})), r#"{"a":2,"b":1}"#);
}

fn inventory_audio_path(path: &std::path::Path) -> bool {
    crate::support::media_formats::is_audio_path(path)
}

#[test]
fn source_inventory_accepts_aac_and_opus() {
    for name in ["a.aac", "b.opus", "c.MP3"] {
        assert!(inventory_audio_path(std::path::Path::new(name)));
    }
    assert!(!inventory_audio_path(std::path::Path::new("cover.png")));
}
