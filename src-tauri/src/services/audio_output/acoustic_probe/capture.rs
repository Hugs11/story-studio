//! Capture native mono (cpal) d'un périphérique d'entrée, datée à l'horloge du moteur.
//!
//! Le premier échantillon d'un tampon est daté « entrée du rappel − âge annoncé par le pilote »
//! (`callback − capture`), sans hypothèse de base commune entre capture et sortie.

use std::path::Path;
use std::sync::{Arc, Mutex};

use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
use cpal::{FromSample, Sample, SampleFormat, SizedSample};

use super::super::cpal_backend::name_contains;
use super::super::probe_clock::qpc_100ns;
use super::ProbeCapture;

/// Capture mono (moyenne des canaux) et, pour chaque tampon, l'instant de son premier échantillon.
pub(crate) struct CaptureLog {
    pub(crate) samples: Vec<f32>,
    /// (instant du premier échantillon en 100 ns, rang du premier échantillon, trames).
    pub(crate) chunks: Vec<(u64, u64, u32)>,
}

pub(crate) struct Capture {
    pub(crate) log: Arc<Mutex<CaptureLog>>,
    pub(crate) rate: u32,
    _stream: cpal::Stream,
}

impl ProbeCapture for Capture {
    fn now_index(&self) -> usize {
        self.log.lock().unwrap().samples.len()
    }

    fn since(&self, index: usize) -> Vec<f32> {
        self.log.lock().unwrap().samples[index..].to_vec()
    }

    fn rate(&self) -> u32 {
        self.rate
    }

    fn dump(&self, out: &Path, started: usize) {
        let log = self.log.lock().unwrap();
        dump_log(&log, out, started);
    }
}

/// `capture.f32` (échantillons depuis `started`) et `capture.csv` (`instant,rang,trames`, rang relatif).
pub(crate) fn dump_log(log: &CaptureLog, out: &Path, started: usize) {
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
}

fn build_input<T>(
    device: &cpal::Device,
    config: cpal::StreamConfig,
    log: Arc<Mutex<CaptureLog>>,
) -> Result<cpal::Stream, cpal::Error>
where
    T: SizedSample + Send + 'static,
    f32: FromSample<T>,
{
    let channels = usize::from(config.channels).max(1);
    device.build_input_stream::<T, _, _>(
        config,
        move |data: &[T], info| {
            let entered = qpc_100ns();
            let age = info
                .timestamp()
                .callback
                .duration_since(info.timestamp().capture);
            let first = entered.saturating_sub((age.as_nanos() / 100) as u64);
            let mut log = log.lock().unwrap();
            let index = log.samples.len() as u64;
            let frames = (data.len() / channels) as u32;
            log.chunks.push((first, index, frames));
            log.samples.extend(data.chunks_exact(channels).map(|frame| {
                frame.iter().map(|s| f32::from_sample(*s)).sum::<f32>() / channels as f32
            }));
        },
        |error| eprintln!("capture : {error}"),
        None,
    )
}

pub(crate) fn open_capture(device: &cpal::Device) -> Result<Capture, String> {
    let supported = device
        .default_input_config()
        .map_err(|error| error.to_string())?;
    let config = supported.config();
    let log = Arc::new(Mutex::new(CaptureLog {
        samples: Vec::with_capacity(48_000 * 600),
        chunks: Vec::with_capacity(200_000),
    }));
    let stream = match supported.sample_format() {
        SampleFormat::F32 => build_input::<f32>(device, config, log.clone()),
        SampleFormat::I16 => build_input::<i16>(device, config, log.clone()),
        SampleFormat::I32 => build_input::<i32>(device, config, log.clone()),
        SampleFormat::I24 => build_input::<cpal::I24>(device, config, log.clone()),
        other => return Err(format!("format de capture non géré : {other}")),
    }
    .map_err(|error| error.to_string())?;
    stream.play().map_err(|error| error.to_string())?;
    Ok(Capture {
        log,
        rate: supported.sample_rate(),
        _stream: stream,
    })
}

pub(crate) fn device_name(device: &cpal::Device) -> String {
    device
        .description()
        .map(|d| d.name().to_owned())
        .unwrap_or_default()
}

/// Libellés des périphériques : le nom, suivi de l'identifiant du pilote entre crochets quand
/// plusieurs entrées portent le même nom. ALSA expose une même carte sous plusieurs PCM de même
/// nom (`sysdefault:CARD=…`, `hw:CARD=…`, `plughw:CARD=…`) ; Windows et macOS n'en ont aucun.
pub(crate) fn labels(entries: &[(String, Option<String>)]) -> Vec<String> {
    entries
        .iter()
        .map(
            |(name, driver)| match (driver, entries.iter().filter(|e| &e.0 == name).count()) {
                (Some(driver), 2..) => format!("{name} [{driver}]"),
                _ => name.clone(),
            },
        )
        .collect()
}

fn device_labels(devices: &[cpal::Device]) -> Vec<String> {
    let entries: Vec<(String, Option<String>)> = devices
        .iter()
        .map(|device| match device.description() {
            Ok(d) => (d.name().to_owned(), d.driver().map(str::to_owned)),
            Err(_) => (String::new(), None),
        })
        .collect();
    labels(&entries)
}

pub(crate) fn device_names(devices: impl Iterator<Item = cpal::Device>) -> Vec<String> {
    device_labels(&devices.collect::<Vec<_>>())
}

/// Rang du seul libellé qui contient `hint`. Si plusieurs PCM ALSA d'une même carte conviennent,
/// le seul `sysdefault:` puis le seul `plughw:` sont préférés (conversions de format et de
/// fréquence faites par ALSA) ; sinon refus qui les liste : préciser l'identifiant entre crochets.
pub(crate) fn pick_label(labels: &[String], hint: &str, what: &str) -> Result<usize, String> {
    let found: Vec<usize> = (0..labels.len())
        .filter(|&i| name_contains(&labels[i], hint))
        .collect();
    match found.as_slice() {
        [one] => Ok(*one),
        [] => Err(format!("aucun périphérique de {what} ne contient « {hint} »")),
        many => ["[sysdefault:", "[plughw:"]
            .iter()
            .find_map(|prefix| {
                let mut preferred = many.iter().filter(|&&i| labels[i].contains(prefix));
                match (preferred.next(), preferred.next()) {
                    (Some(&one), None) => Some(one),
                    _ => None,
                }
            })
            .ok_or_else(|| {
                format!(
                    "plusieurs périphériques de {what} contiennent « {hint} » ({}) : précise le nom",
                    many.iter()
                        .map(|&i| labels[i].as_str())
                        .collect::<Vec<_>>()
                        .join(" | ")
                )
            }),
    }
}

/// Le seul périphérique dont le libellé contient `hint`.
pub(crate) fn unique_device<'a>(
    devices: impl Iterator<Item = cpal::Device> + 'a,
    hint: &str,
    what: &str,
) -> Result<cpal::Device, String> {
    let mut devices: Vec<cpal::Device> = devices.collect();
    let index = pick_label(&device_labels(&devices), hint, what)?;
    Ok(devices.swap_remove(index))
}

/// La sortie n'est pas désignée par un nom : le moteur et WebAudio suivent la sortie par défaut du
/// système. Sous ALSA (Linux), cpal n'expose pour elle que le PCM virtuel « default » (nom « Default
/// Audio Device ») : aucune sortie nommée n'y désigne le casque, la sortie voulue se vérifie sur le
/// serveur de son (`default_output_name`).
pub(crate) fn follows_system_default(hint: &str) -> bool {
    hint.is_empty() || cfg!(target_os = "linux")
}

/// Description de la sortie par défaut du serveur de son (PipeWire ou PulseAudio, par `pactl`), avec
/// son port actif (casque ou haut-parleur) : ce que l'utilisateur voit dans les réglages.
#[cfg(any(target_os = "linux", test))]
pub(crate) fn parse_default_sink(listing: &str, default_name: &str) -> Option<String> {
    listing
        .split("Sink #")
        .find(|block| {
            block
                .lines()
                .any(|l| l.trim().strip_prefix("Name:").map(str::trim) == Some(default_name))
        })
        .and_then(|block| {
            let field = |key: &str| {
                block
                    .lines()
                    .find_map(|l| l.trim().strip_prefix(key))
                    .map(|v| v.trim().to_owned())
            };
            let description = field("Description:")?;
            Some(match field("Active Port:") {
                Some(port) => format!("{description} (port : {port})"),
                None => description,
            })
        })
}

#[cfg(target_os = "linux")]
fn system_default_sink() -> Option<String> {
    // `LC_ALL=C` : les libellés de `pactl list` sont traduits selon la langue de la session.
    let run = |args: &[&str]| {
        let output = std::process::Command::new("pactl")
            .args(args)
            .env("LC_ALL", "C")
            .output()
            .ok()?;
        output
            .status
            .success()
            .then(|| String::from_utf8_lossy(&output.stdout).into_owned())
    };
    let name = run(&["get-default-sink"])?;
    parse_default_sink(&run(&["list", "sinks"])?, name.trim())
}

#[cfg(not(target_os = "linux"))]
fn system_default_sink() -> Option<String> {
    None
}

/// Nom de la sortie par défaut du système (celle que WebAudio et le moteur natif suivent).
pub(crate) fn default_output_name() -> Option<String> {
    system_default_sink().or_else(|| {
        cpal::default_host()
            .default_output_device()
            .map(|device| device_name(&device))
    })
}

/// Les deux colonnes doivent partir du même point : la sortie voulue est aussi la sortie par défaut.
/// Sans sortie désignée (`hint` vide), la sortie par défaut est suivie et seulement consignée.
pub(crate) fn require_default_output(hint: &str) -> Result<String, String> {
    let name = default_output_name().ok_or("aucune sortie par défaut du système")?;
    (hint.is_empty() || name_contains(&name, hint))
        .then_some(name.clone())
        .ok_or_else(|| {
            format!(
                "la sortie par défaut du système est « {name} », pas « {hint} » : la mettre en sortie par défaut (Paramètres > Son) puis relancer"
            )
        })
}

/// Nom de la sortie voulue : la sortie par défaut du système (voir `follows_system_default`), sinon
/// le seul périphérique de sortie qui contient `hint`.
pub(crate) fn wanted_output_name(hint: &str) -> Result<String, String> {
    if follows_system_default(hint) {
        return default_output_name()
            .ok_or_else(|| "aucune sortie par défaut du système".to_owned());
    }
    let outputs = cpal::default_host()
        .output_devices()
        .map_err(|e| e.to_string())?;
    unique_device(outputs, hint, "sortie").map(|device| device_name(&device))
}

/// Les périphériques d'une mesure : la capture (jamais la carte de sortie) et les noms des sorties.
pub(crate) struct Devices {
    pub(crate) input: cpal::Device,
    pub(crate) report: serde_json::Value,
}

/// Résout et vérifie les périphériques ; l'erreur est le motif du refus.
pub(crate) fn resolve(input_hint: &str, output_hint: &str) -> Result<Devices, String> {
    let input = input_device(input_hint)?;
    let output = wanted_output_name(output_hint)?;
    let default = require_default_output(output_hint)?;
    let report = serde_json::json!({
        "inputDevice": device_name(&input), "outputDevice": output, "defaultOutput": default,
    });
    Ok(Devices { input, report })
}

/// Le seul périphérique d'entrée voulu (jamais la carte de sortie).
pub(crate) fn input_device(hint: &str) -> Result<cpal::Device, String> {
    unique_device(
        cpal::default_host()
            .input_devices()
            .map_err(|e| e.to_string())?,
        hint,
        "entrée",
    )
}
