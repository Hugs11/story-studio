//! Validation de l'horloge du pilote par boucle acoustique (banc `ara_bench`).
//!
//! Le moteur joue sur un périphérique USB choisi par une sous-chaîne de son nom et la
//! capture native (`cpal`) écoute le même périphérique : casque branché sur sa prise, posé
//! contre son micro. Pour chaque geste (Play, saut, arrêt), le banc relève l'instant de
//! présentation annoncé par le pilote et la capture relève le son réellement entendu ; la
//! concordance des deux est calculée par `bench/audio-output-n/ara.mjs`.
//!
//! Gardes : volume bas au départ (amplitude du signal, jamais le volume du système),
//! montée par paliers jusqu'à un niveau capturé suffisant, arrêt immédiat si un son
//! persiste après la fin d'un signal (larsen par l'écoute de contrôle du micro), refus d'une
//! capture trop bruitée ou saturée. Lancé par `ara.mjs` (`#[ignore]`).
//!
//! Variables : `SS_ARA_DEVICE` (sous-chaîne du nom), `SS_ARA_LIST` (`1` : lister puis sortir),
//! `SS_ARA_TRIALS` (25), `SS_BENCH_OUT`.
//!
//! Base de temps : celle du moteur (QPC sous Windows, horloge monotone du processus ailleurs).
//! Un tampon de sortie est présenté à l'instant « entrée du rappel + délai annoncé » ; le
//! premier échantillon d'un tampon de capture a été pris à « entrée du rappel − âge annoncé »
//! (`callback − capture` du pilote). Aucune hypothèse de base commune entre les deux flux.

use std::path::PathBuf;
use std::sync::atomic::AtomicBool;
use std::time::Duration;

use cpal::traits::{DeviceTrait, HostTrait};
use serde_json::json;

use super::acoustic_probe::capture::{
    device_names as names, open_capture, unique_device as unique,
};
use super::acoustic_probe::native::ToneSession;
use super::acoustic_probe::{judge_level, peak, rms, LevelDecision, ProbeCapture, LEVELS};
use super::bench::{qpc_100ns, Bench};
use super::cpal_backend::unique_match;
use super::*;

fn probe_devices(input: &str, output: &str) -> serde_json::Value {
    json!({"inputDevice": input, "outputDevice": output})
}

fn pause_ms(ms: u64) {
    std::thread::sleep(Duration::from_millis(ms));
}

fn fail(out: &std::path::Path, reason: &str, extra: serde_json::Value) {
    let _ = std::fs::write(
        out.join("ara-summary.json"),
        json!({"ok": false, "reason": reason, "detail": extra}).to_string(),
    );
    eprintln!("ARA_REFUS {reason}");
}

/// Sonde de réglage : un ton de 2 s à amplitude fixe, capture continue
/// enregistrée en WAV, enveloppe par 10 ms et latences estimées depuis le contenu capté.
/// `SS_ARA_DEVICE`, `SS_ARA_AMP` (0,1), `SS_BENCH_OUT`.
#[test]
#[ignore = "sonde : joue un ton sur un périphérique USB ; lancée à la main"]
fn ara_probe() {
    let out = PathBuf::from(super::bench::env("SS_BENCH_OUT").expect("SS_BENCH_OUT"));
    std::fs::create_dir_all(&out).unwrap();
    let hint = super::bench::env("SS_ARA_DEVICE").expect("SS_ARA_DEVICE");
    let amplitude: f32 = super::bench::env("SS_ARA_AMP")
        .and_then(|v| v.parse().ok())
        .unwrap_or(0.1);
    let host = cpal::default_host();
    let input_device = unique(host.input_devices().unwrap(), &hint, "entrée").unwrap();
    // `SS_ARA_OUTPUT` : sortie distincte du micro (ex. « Realtek ») ; geste et capture restent
    // datés dans la même base (QPC), la mesure acoustique vaut donc entre deux périphériques.
    let output_hint = super::bench::env("SS_ARA_OUTPUT").unwrap_or_else(|| hint.clone());
    let output_device = unique(host.output_devices().unwrap(), &output_hint, "sortie").unwrap();
    let devices = probe_devices(
        input_device.description().unwrap().name(),
        output_device.description().unwrap().name(),
    );
    std::fs::write(out.join("ara-probe-devices.json"), devices.to_string()).unwrap();
    println!("ARA_PROBE_DEVICES {devices}");
    let capture = open_capture(&input_device).unwrap();
    let bench = Bench::with_backend(
        &out,
        1,
        super::cpal_backend::CpalBackend::named(&output_hint),
    );
    bench
        .output
        .load(Box::new(ToneSession { amplitude }))
        .unwrap();
    bench.output.warm().unwrap();
    pause_ms(1_500);
    let start = capture.now_index();
    pause_ms(1_000);
    let play_at = qpc_100ns();
    bench.output.play(Some(12 * 44_100)).unwrap();
    pause_ms(2_000);
    let stop_at = qpc_100ns();
    bench.output.stop();
    pause_ms(2_500);
    let samples = capture.since(start);
    let rate = capture.rate as usize;
    let chunks = capture.log.lock().unwrap().chunks.clone();
    let time_of = |index: usize| -> Option<f64> {
        let abs = (start + index) as u64;
        chunks
            .iter()
            .rev()
            .find(|(_, first, _)| *first <= abs)
            .map(|(t, first, _)| *t as f64 / 1e4 + (abs - first) as f64 * 1_000.0 / rate as f64)
    };
    let block = rate / 100;
    let env: Vec<f32> = samples.chunks(block).map(rms).collect();
    let db = |x: f32| 20.0 * x.max(1e-9).log10();
    let noise = rms(&samples[..(rate * 8 / 10).min(samples.len())]);
    let mut sorted = env.clone();
    sorted.sort_by(|a, b| b.partial_cmp(a).unwrap());
    let tone = sorted.get(sorted.len() / 10).copied().unwrap_or(0.0);
    let threshold = (tone * 0.5).max(noise * 4.0);
    let onset = env.iter().position(|v| *v > threshold);
    let last = env.iter().rposition(|v| *v > threshold);
    let onset_ms = onset
        .and_then(|b| time_of(b * block))
        .map(|t| t - play_at as f64 / 1e4);
    let stop_ms = last
        .and_then(|b| time_of((b + 1) * block))
        .map(|t| t - stop_at as f64 / 1e4);
    let tail_after = last.map(|b| rms(&samples[((b + 30) * block).min(samples.len())..]));
    write_wav(&out.join("ara-probe.wav"), &samples, capture.rate);
    let envelope: Vec<String> = env.iter().map(|v| format!("{:.1}", db(*v))).collect();
    std::fs::write(out.join("ara-probe-envelope.txt"), envelope.join("\n")).unwrap();
    println!(
        "ARA_PROBE {}",
        json!({"amplitude": amplitude, "captureRate": rate, "noiseDb": db(noise), "toneDb": db(tone),
            "snrDb": db(tone) - db(noise), "peakDb": db(peak(&samples)),
            "onsetLatencyMs": onset_ms, "stopLatencyMs": stop_ms,
            "tailAfterStopDb": tail_after.map(db), "capturedMs": samples.len() * 1_000 / rate})
    );
}

fn write_wav(path: &std::path::Path, samples: &[f32], rate: u32) {
    let data_len = (samples.len() * 4) as u32;
    let mut bytes = Vec::with_capacity(44 + data_len as usize);
    bytes.extend_from_slice(b"RIFF");
    bytes.extend_from_slice(&(36 + data_len).to_le_bytes());
    bytes.extend_from_slice(b"WAVEfmt ");
    bytes.extend_from_slice(&16u32.to_le_bytes());
    bytes.extend_from_slice(&3u16.to_le_bytes());
    bytes.extend_from_slice(&1u16.to_le_bytes());
    bytes.extend_from_slice(&rate.to_le_bytes());
    bytes.extend_from_slice(&(rate * 4).to_le_bytes());
    bytes.extend_from_slice(&4u16.to_le_bytes());
    bytes.extend_from_slice(&32u16.to_le_bytes());
    bytes.extend_from_slice(b"data");
    bytes.extend_from_slice(&data_len.to_le_bytes());
    for s in samples {
        bytes.extend_from_slice(&s.to_le_bytes());
    }
    std::fs::write(path, bytes).unwrap();
}

#[test]
#[ignore = "banc : joue des tons sur un périphérique USB ; lancé par bench/audio-output-n/ara.mjs"]
fn ara_validation() {
    let out = PathBuf::from(super::bench::env("SS_BENCH_OUT").expect("SS_BENCH_OUT"));
    std::fs::create_dir_all(&out).unwrap();
    let host = cpal::default_host();
    let outputs = names(host.output_devices().unwrap());
    let inputs = names(host.input_devices().unwrap());
    std::fs::write(
        out.join("devices.json"),
        json!({"outputs": outputs, "inputs": inputs}).to_string(),
    )
    .unwrap();
    let hint = super::bench::env("SS_ARA_DEVICE").unwrap_or_default();
    if hint.is_empty() || super::bench::env("SS_ARA_LIST").is_some() {
        println!(
            "ARA_DEVICES {}",
            json!({"outputs": outputs, "inputs": inputs})
        );
        return;
    }
    let _output_device = match unique(host.output_devices().unwrap(), &hint, "sortie") {
        Ok(device) => device,
        Err(reason) => return fail(&out, &reason, json!({"outputs": outputs})),
    };
    let input_device = match unique(host.input_devices().unwrap(), &hint, "entrée") {
        Ok(device) => device,
        Err(reason) => return fail(&out, &reason, json!({"inputs": inputs})),
    };
    let capture = match open_capture(&input_device) {
        Ok(capture) => capture,
        Err(reason) => return fail(&out, &format!("capture impossible : {reason}"), json!({})),
    };
    let mut bench = Bench::with_backend(&out, 1, super::cpal_backend::CpalBackend::named(&hint));
    let trials = super::bench::env_u64("SS_ARA_TRIALS", 25);
    let at = |seconds: u64| seconds * 44_100;
    pause_ms(1_000);

    // -- niveau : montée par paliers depuis le plus bas ---------------------------------
    let mut chosen = None;
    let mut tried = Vec::new();
    for amplitude in LEVELS {
        bench
            .output
            .load(Box::new(ToneSession { amplitude }))
            .unwrap();
        bench.output.warm().unwrap();
        let before = capture.now_index();
        pause_ms(400);
        let noise = capture.since(before);
        bench.output.play(Some(at(12))).unwrap();
        // Marges larges : une capture USB peut livrer ses tampons en retard (mesure
        // relevée : le ton tombait dans la fenêtre « après » avec 600 ms).
        pause_ms(1_200);
        let mark = capture.now_index();
        pause_ms(300);
        let signal = capture.since(mark);
        bench.output.stop();
        pause_ms(1_500);
        let mark = capture.now_index();
        pause_ms(400);
        let after = capture.since(mark);
        let decision = judge_level(rms(&noise), rms(&signal), peak(&signal), rms(&after));
        tried.push(json!({"amplitude": amplitude, "noiseRms": rms(&noise), "signalRms": rms(&signal),
            "signalPeak": peak(&signal), "afterRms": rms(&after), "decision": format!("{decision:?}")}));
        match decision {
            LevelDecision::Accept => {
                chosen = Some((amplitude, rms(&noise), peak(&signal)));
                break;
            }
            LevelDecision::Raise => continue,
            refusal => {
                bench.output.unload();
                let reason = match refusal {
                    LevelDecision::TooNoisy => "capture trop bruitée",
                    LevelDecision::Saturated => "capture saturée",
                    _ => "larsen suspecté : un son persiste après la fin du signal",
                };
                return fail(&out, reason, json!({"levels": tried}));
            }
        }
    }
    let Some((amplitude, noise_rms, plateau_peak)) = chosen else {
        bench.output.unload();
        return fail(
            &out,
            "niveau capturé insuffisant au palier maximal (casque mal posé contre le micro ?)",
            json!({"levels": tried}),
        );
    };

    // -- essais : Play, saut, arrêt -----------------------------------------------------
    let started = capture.now_index();
    for trial in 0..trials {
        bench.output.stop();
        bench.output.seek(at(12)).unwrap();
        pause_ms(400);
        bench.gesture("ara", trial, "play", |o| o.play(None).unwrap());
        pause_ms(600);
        bench.annotate_driver();
        bench.output.stop();
        pause_ms(400);

        bench.output.play(Some(at(5))).unwrap();
        pause_ms(500);
        bench.gesture("ara", trial, "seek", |o| o.seek(at(15)).unwrap());
        pause_ms(600);
        bench.annotate_driver();
        bench.output.stop();
        pause_ms(400);

        bench.output.play(Some(at(12))).unwrap();
        pause_ms(600);
        bench.gesture("ara", trial, "stop", |o| o.stop());
        pause_ms(600);
        bench.annotate_driver();
        // Garde de larsen entre les essais : le silence doit être revenu.
        let mark = capture.now_index();
        pause_ms(300);
        let quiet = capture.since(mark);
        if rms(&quiet) > (noise_rms * 3.0).max(0.002) {
            bench.output.unload();
            return fail(
                &out,
                "larsen suspecté en cours d'essai",
                json!({"trial": trial}),
            );
        }
    }
    bench.output.unload();

    // -- preuves ------------------------------------------------------------------------
    let log = capture.log.lock().unwrap();
    let bytes: Vec<u8> = log.samples[started.min(log.samples.len())..]
        .iter()
        .flat_map(|s| s.to_le_bytes())
        .collect();
    std::fs::write(out.join("capture.f32"), bytes).unwrap();
    let chunks: String = log
        .chunks
        .iter()
        .filter(|(_, index, frames)| *index + u64::from(*frames) > started as u64)
        .map(|(t, index, frames)| {
            format!("{t},{},{frames}\n", index.saturating_sub(started as u64))
        })
        .collect();
    std::fs::write(out.join("capture.csv"), chunks).unwrap();
    let rate = capture.rate;
    drop(log);
    bench.finish(json!({
        "step": "ara", "ok": true, "trials": trials, "device": hint,
        "captureRate": rate, "amplitude": amplitude, "noiseRms": noise_rms,
        "plateauPeak": plateau_peak, "levels": tried,
        "outputDeviceRate": bench.output.state().device_rate,
    }));
    println!("ARA_DONE");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_probe_refuses_an_ambiguous_output_and_records_resolved_devices() {
        let outputs = || ["Casque (Realtek)", "Haut-parleurs (Realtek)"].into_iter();
        assert!(unique_match(outputs(), |s| s.contains("Realtek"), "Realtek", "sortie").is_err());
        let output = unique_match(outputs(), |s| s.contains("Casque"), "Casque", "sortie").unwrap();
        assert_eq!(
            probe_devices("Micro AKG Ara", output),
            json!({"inputDevice": "Micro AKG Ara", "outputDevice": "Casque (Realtek)"})
        );
    }

    #[test]
    fn the_noise_floor_accepts_a_clear_tone_after_digital_silence() {
        assert_eq!(judge_level(0.0, 2.1e-4, 3e-4, 0.0), LevelDecision::Accept);
        assert_eq!(judge_level(1e-4, 2.1e-4, 3e-4, 1e-4), LevelDecision::Raise);
    }

    #[test]
    fn a_quiet_clean_loud_enough_capture_is_accepted() {
        assert_eq!(judge_level(0.001, 0.05, 0.08, 0.001), LevelDecision::Accept);
    }

    #[test]
    fn a_weak_capture_raises_the_level_one_step() {
        assert_eq!(judge_level(0.002, 0.01, 0.015, 0.002), LevelDecision::Raise);
    }

    #[test]
    fn a_noisy_room_is_refused_before_anything_else() {
        assert_eq!(judge_level(0.05, 0.5, 0.9, 0.05), LevelDecision::TooNoisy);
    }

    #[test]
    fn a_saturated_capture_is_refused() {
        assert_eq!(
            judge_level(0.001, 0.4, 0.99, 0.001),
            LevelDecision::Saturated
        );
    }

    #[test]
    fn a_sound_that_outlives_the_signal_is_feedback() {
        assert_eq!(
            judge_level(0.001, 0.05, 0.08, 0.03),
            LevelDecision::Feedback
        );
    }

    #[test]
    fn the_tone_session_is_silent_before_ten_seconds_and_a_pure_tone_after() {
        let mut session = ToneSession { amplitude: 0.25 };
        let mut all = Vec::new();
        session
            .render(9 * 44_100 + 44_000, &AtomicBool::new(false), &mut |chunk| {
                all.extend_from_slice(chunk);
                all.len() < 2_000
            })
            .unwrap();
        assert!(all[..100].iter().all(|s| *s == 0.0));
        assert!(all[100].abs() < 1e-3);
        assert!(peak(&all[101..300]) <= 0.25 && peak(&all[101..300]) > 0.2);
    }
}
