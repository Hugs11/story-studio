//! Capture native du banc N hors Windows (PipeWire/ALSA : moniteur de la sortie ; macOS : BlackHole).
//!
//! Remplace la capture WASAPI loopback (`loopback.cs`) : mêmes fichiers (`loopback.f32`,
//! `loopback.csv`, `loopback.ready`, `loopback.stop`), mêmes unités (instants en 100 ns), donc la
//! même analyse JavaScript. Les instants sont ceux de l'horloge continue partagée avec le banc
//! (`bench::qpc_100ns`) : le trou d'une veille y est visible.
//!
//! Variables : `SS_BENCH_OUT` (dossier), `SS_CAPTURE_SECONDS` (durée maximale), `SS_CAPTURE_DEVICE`
//! (sous-chaîne du nom du périphérique d'entrée ; à défaut, le seul moniteur PipeWire sous Linux, le
//! seul BlackHole sous macOS, l'entrée par défaut ailleurs). Lancé par `bench/audio-output-n`
//! (`#[ignore]`).

use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::mpsc::{channel, Receiver, Sender};
use std::time::{Duration, Instant};

use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
use cpal::{FromSample, Sample, SampleFormat, SizedSample};

use super::bench::{env, env_u64, qpc_100ns};
use super::cpal_backend::name_contains;

/// Un tampon capturé : instant (100 ns) du premier échantillon, échantillons entrelacés.
struct Packet {
    first: u64,
    samples: Vec<f32>,
}

fn name_of(device: &cpal::Device) -> String {
    device
        .description()
        .map(|d| d.name().to_owned())
        .unwrap_or_default()
}

/// Choix du périphérique d'entrée : décision pure sur les noms, testée sans périphérique.
pub(super) fn choose_input(names: &[String], wanted: Option<&str>) -> Result<usize, String> {
    let matches = |hint: &str| -> Vec<usize> {
        names
            .iter()
            .enumerate()
            .filter(|(_, name)| name_contains(name, hint))
            .map(|(index, _)| index)
            .collect()
    };
    let (hint, what) = match wanted {
        Some(hint) => (hint, format!("contient « {hint} »")),
        None if cfg!(target_os = "linux") => ("monitor", "est un moniteur".to_owned()),
        None if cfg!(target_os = "macos") => ("blackhole", "est BlackHole".to_owned()),
        None => return Err("aucun périphérique choisi : passe --capture-device".to_owned()),
    };
    match matches(hint).as_slice() {
        [one] => Ok(*one),
        [] => Err(format!(
            "aucun périphérique d'entrée ne {what} ; disponibles : {} ; passe --capture-device",
            names.join(" | ")
        )),
        many => Err(format!(
            "{} périphériques d'entrée {what} ({}) ; passe --capture-device pour choisir",
            many.len(),
            many.iter()
                .map(|&i| names[i].as_str())
                .collect::<Vec<_>>()
                .join(" | ")
        )),
    }
}

fn input_device(host: &cpal::Host) -> Result<cpal::Device, String> {
    let wanted = env("SS_CAPTURE_DEVICE");
    if wanted.is_none() && !cfg!(any(target_os = "linux", target_os = "macos")) {
        return host
            .default_input_device()
            .ok_or_else(|| "aucune entrée par défaut".to_owned());
    }
    let devices: Vec<cpal::Device> = host
        .input_devices()
        .map_err(|error| error.to_string())?
        .collect();
    let names: Vec<String> = devices.iter().map(name_of).collect();
    let index = choose_input(&names, wanted.as_deref())?;
    Ok(devices.into_iter().nth(index).expect("indice valide"))
}

fn build<T>(
    device: &cpal::Device,
    config: cpal::StreamConfig,
    sender: Sender<Packet>,
) -> Result<cpal::Stream, cpal::Error>
where
    T: SizedSample + Send + 'static,
    f32: FromSample<T>,
{
    let mut previous = 0_u64;
    device.build_input_stream::<T, _, _>(
        config,
        move |data: &[T], info| {
            let entered = qpc_100ns();
            let age = info
                .timestamp()
                .callback
                .duration_since(info.timestamp().capture);
            // Les instants ne reculent jamais : la gigue de l'âge annoncé n'invente pas de trou.
            let first = entered
                .saturating_sub((age.as_nanos() / 100) as u64)
                .max(previous)
                .max(1);
            previous = first;
            let _ = sender.send(Packet {
                first,
                samples: data.iter().map(|s| f32::from_sample(*s)).collect(),
            });
        },
        |error| eprintln!("capture : {error}"),
        None,
    )
}

fn write_all(
    out: &Path,
    rate: u32,
    channels: usize,
    first: Packet,
    receiver: Receiver<Packet>,
) -> std::io::Result<()> {
    let mut raw = std::io::BufWriter::new(std::fs::File::create(out.join("loopback.f32"))?);
    let mut packets = std::io::BufWriter::new(std::fs::File::create(out.join("loopback.csv"))?);
    writeln!(packets, "{rate},{channels},10000000")?;
    let mut position = 0_u64;
    for packet in std::iter::once(first).chain(receiver) {
        let frames = (packet.samples.len() / channels) as u64;
        if frames == 0 {
            continue;
        }
        for sample in &packet.samples[..frames as usize * channels] {
            raw.write_all(&sample.to_le_bytes())?;
        }
        writeln!(packets, "{position},{frames},{}", packet.first)?;
        if position == 0 {
            raw.flush()?;
            packets.flush()?;
            std::fs::write(out.join("loopback.ready"), "ready")?;
        }
        position += frames;
    }
    raw.flush()?;
    packets.flush()
}

fn first_packet(
    receiver: &Receiver<Packet>,
    channels: usize,
    timeout: Duration,
) -> Result<Packet, String> {
    let start = Instant::now();
    loop {
        let packet = receiver
            .recv_timeout(timeout.saturating_sub(start.elapsed()))
            .map_err(|error| format!("aucune trame de capture : {error}"))?;
        if packet.samples.len() >= channels {
            return Ok(packet);
        }
        if start.elapsed() >= timeout {
            return Err("aucune trame de capture complète".to_owned());
        }
    }
}

struct Capture {
    stream: cpal::Stream,
    rate: u32,
    channels: usize,
    receiver: Receiver<Packet>,
}

fn open_capture(device: &cpal::Device) -> Result<Capture, String> {
    let supported = device
        .default_input_config()
        .map_err(|error| error.to_string())?;
    let config = supported.config();
    let rate = supported.sample_rate();
    let channels = usize::from(config.channels);
    if rate == 0 || channels == 0 {
        return Err("format de capture invalide".to_owned());
    }
    let (sender, receiver) = channel();
    let stream = match supported.sample_format() {
        SampleFormat::F32 => build::<f32>(device, config, sender),
        SampleFormat::I16 => build::<i16>(device, config, sender),
        SampleFormat::I32 => build::<i32>(device, config, sender),
        SampleFormat::I24 => build::<cpal::I24>(device, config, sender),
        other => return Err(format!("format de capture non géré : {other}")),
    }
    .map_err(|error| error.to_string())?;
    stream.play().map_err(|error| error.to_string())?;
    Ok(Capture {
        stream,
        rate,
        channels,
        receiver,
    })
}

const FIRST_PACKET_TIMEOUT: Duration = Duration::from_secs(5);

#[test]
#[ignore = "banc : capture native du moniteur de sortie ; lancé par bench/audio-output-n"]
fn native_capture() {
    let out = PathBuf::from(env("SS_BENCH_OUT").expect("SS_BENCH_OUT"));
    std::fs::create_dir_all(&out).unwrap();
    for name in ["loopback.ready", "loopback.stop"] {
        let _ = std::fs::remove_file(out.join(name));
    }
    let seconds = env_u64("SS_CAPTURE_SECONDS", 60);
    let host = cpal::default_host();
    let device =
        input_device(&host).unwrap_or_else(|reason| panic!("capture impossible : {reason}"));
    let Capture {
        stream,
        rate,
        channels,
        receiver,
    } = open_capture(&device).unwrap_or_else(|error| panic!("capture impossible : {error}"));
    let first = first_packet(&receiver, channels, FIRST_PACKET_TIMEOUT)
        .unwrap_or_else(|error| panic!("capture impossible : {error}"));
    let writer = {
        let out = out.clone();
        std::thread::spawn(move || write_all(&out, rate, channels, first, receiver))
    };
    println!("CAPTURE {} {rate} Hz {channels} canaux", name_of(&device));
    let started = Instant::now();
    while started.elapsed() < Duration::from_secs(seconds) && !out.join("loopback.stop").exists() {
        std::thread::sleep(Duration::from_millis(20));
    }
    drop(stream);
    writer.join().unwrap().expect("écriture de la capture");
}

/// Relève la sortie par défaut et le périphérique de capture qui sera utilisé : une ligne au format de
/// `device.ps1` (le banc y lit `rate=` et `channels=`), plus la liste des entrées.
#[test]
#[ignore = "banc : lit les périphériques ; lancé par bench/audio-output-n/run.mjs"]
fn native_probe() {
    let out = PathBuf::from(env("SS_BENCH_OUT").expect("SS_BENCH_OUT"));
    std::fs::create_dir_all(&out).unwrap();
    let host = cpal::default_host();
    let output = host
        .default_output_device()
        .expect("aucune sortie par défaut");
    let config = output.default_output_config().expect("format de sortie");
    let inputs: Vec<String> = host
        .input_devices()
        .map(|devices| devices.map(|d| name_of(&d)).collect())
        .unwrap_or_default();
    println!("INPUTS {}", inputs.join(" | "));
    let device = input_device(&host).unwrap_or_else(|error| panic!("capture impossible : {error}"));
    let capture =
        open_capture(&device).unwrap_or_else(|error| panic!("capture impossible : {error}"));
    first_packet(&capture.receiver, capture.channels, FIRST_PACKET_TIMEOUT)
        .unwrap_or_else(|error| panic!("capture impossible : {error}"));
    let line = format!(
        "{}\t{}\trate={}\tchannels={}\tcapture={}\tcaptureRate={}",
        qpc_100ns(),
        name_of(&output),
        config.sample_rate(),
        config.channels(),
        name_of(&device),
        capture.rate
    );
    std::fs::write(out.join("device.txt"), &line).unwrap();
    println!("DEVICE {line}");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_input_without_frames_cannot_arm() {
        let (send, receive) = channel();
        send.send(Packet {
            first: 1,
            samples: vec![],
        })
        .unwrap();
        assert!(first_packet(&receive, 2, Duration::ZERO).is_err());
        send.send(Packet {
            first: 2,
            samples: vec![0.0; 2],
        })
        .unwrap();
        assert_eq!(first_packet(&receive, 2, Duration::ZERO).unwrap().first, 2);
    }

    fn names(list: &[&str]) -> Vec<String> {
        list.iter().map(|s| (*s).to_owned()).collect()
    }

    #[test]
    fn a_named_device_must_be_unique() {
        let all = names(&["Built-in", "Monitor of Speakers", "Monitor of Headphones"]);
        assert_eq!(choose_input(&all, Some("headphones")), Ok(2));
        assert!(choose_input(&all, Some("monitor"))
            .unwrap_err()
            .contains("2 périphériques"));
        assert!(choose_input(&all, Some("usb"))
            .unwrap_err()
            .contains("aucun périphérique"));
    }

    #[test]
    fn the_default_choice_is_the_only_platform_loopback_or_an_explicit_error() {
        let one = names(&["Built-in", "BlackHole 2ch", "Monitor of Speakers"]);
        let two = names(&["Monitor of A", "Monitor of B"]);
        if cfg!(target_os = "linux") {
            assert!(choose_input(&one, None).is_ok());
            assert!(choose_input(&two, None)
                .unwrap_err()
                .contains("--capture-device"));
        } else if cfg!(target_os = "macos") {
            assert_eq!(choose_input(&one, None), Ok(1));
            assert!(choose_input(&two, None)
                .unwrap_err()
                .contains("--capture-device"));
        } else {
            assert!(choose_input(&one, None).is_err());
        }
    }
}
