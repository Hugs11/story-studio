//! Sources de capture : le micro du système (cpal) et une source synthétique.
//!
//! La source réelle ouvre le périphérique d'entrée par défaut du système, sans
//! sélecteur, à sa fréquence native. Son flux vit sur un fil dédié qui le possède
//! (certains pilotes exigent que le flux reste sur le fil qui l'a créé) : le fil
//! appelant lui envoie les ordres de démarrage et d'arrêt.
//!
//! La source synthétique sert aux tests, et au binaire E2E seul (jamais choisie dans
//! une application de production : voir `select_source`).
use super::failure::Failure;
use super::mono::push_mono;
use super::ring::SampleRing;
use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
use cpal::{FromSample, SampleFormat, SizedSample};
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::mpsc;
use std::sync::{Arc, Mutex};
use std::thread::JoinHandle;
use std::time::Duration;

/// Ce que le rappel audio et le rappel d'erreur partagent avec le fil d'écriture.
pub(crate) struct CaptureSink {
    pub ring: Arc<SampleRing>,
    pub state: Arc<StreamState>,
}

impl CaptureSink {
    fn new(sample_rate: u32) -> Self {
        // Dix secondes de son si le fil d'écriture prend du retard.
        let capacity = sample_rate as usize * 10;
        Self {
            ring: SampleRing::new(capacity),
            state: Arc::new(StreamState::default()),
        }
    }
}

/// Premier incident fatal signalé par le flux (débranchement, erreur de pilote).
#[derive(Default)]
pub(crate) struct StreamState {
    failure: Mutex<Option<Failure>>,
    failed: AtomicBool,
    /// Incidents passagers comptés dans le rappel (jamais de journal sur le fil audio).
    xruns: AtomicU32,
    reroutes: AtomicU32,
}

impl StreamState {
    pub(crate) fn report(&self, failure: Failure) {
        if let Ok(mut slot) = self.failure.lock() {
            slot.get_or_insert(failure);
        }
        self.failed.store(true, Ordering::Release);
    }

    pub(crate) fn failure(&self) -> Option<Failure> {
        if !self.failed.load(Ordering::Acquire) {
            return None;
        }
        self.failure.lock().ok().and_then(|slot| slot.clone())
    }

    /// (sous-alimentations, réacheminements) signalés par le pilote depuis le début.
    pub(crate) fn notices(&self) -> (u32, u32) {
        (
            self.xruns.load(Ordering::Relaxed),
            self.reroutes.load(Ordering::Relaxed),
        )
    }

    fn report_cpal(&self, error: cpal::Error) {
        match error.kind() {
            // Réacheminement automatique ou sous-alimentation passagère : le flux continue.
            // Le rappel peut tourner sur le fil audio : un compteur, rien d'autre.
            cpal::ErrorKind::Xrun => {
                self.xruns.fetch_add(1, Ordering::Relaxed);
            }
            cpal::ErrorKind::DeviceChanged | cpal::ErrorKind::RealtimeDenied => {
                self.reroutes.fetch_add(1, Ordering::Relaxed);
            }
            cpal::ErrorKind::DeviceNotAvailable | cpal::ErrorKind::StreamInvalidated => {
                self.report(Failure::Disconnected)
            }
            cpal::ErrorKind::PermissionDenied => self.report(Failure::PermissionDenied),
            _ => self.report(Failure::Stream(error.to_string())),
        }
    }
}

/// Capture en cours ; la fermer arrête le flux (au plus tard à l'abandon de la valeur).
pub(crate) struct RunningCapture {
    stop: Option<Box<dyn FnOnce() + Send>>,
}

impl RunningCapture {
    pub(crate) fn new(stop: impl FnOnce() + Send + 'static) -> Self {
        Self {
            stop: Some(Box::new(stop)),
        }
    }

    pub(crate) fn stop(mut self) {
        if let Some(stop) = self.stop.take() {
            stop();
        }
    }
}

impl Drop for RunningCapture {
    fn drop(&mut self) {
        if let Some(stop) = self.stop.take() {
            stop();
        }
    }
}

/// Flux ouvert et prêt à démarrer dès que le journal est créé.
pub(crate) struct OpenedCapture {
    pub sample_rate: u32,
    pub sink: CaptureSink,
    pub start: Box<dyn FnOnce() -> Result<RunningCapture, Failure>>,
}

pub(crate) trait CaptureSource: Send + Sync {
    /// Sonde utilisée avant le décompte, avec vérification de l'autorisation.
    fn sample_rate(&self) -> Result<u32, Failure>;
    fn open(&self) -> Result<OpenedCapture, Failure>;
    /// Vrai pour une source qui ne vient pas d'un vrai micro.
    #[cfg(test)]
    fn is_synthetic(&self) -> bool {
        false
    }
}

// ---------------------------------------------------------------------------
// Micro du système
// ---------------------------------------------------------------------------

pub(crate) struct CpalSource;

fn default_input() -> Result<(cpal::Device, cpal::SupportedStreamConfig), Failure> {
    // Garder un périphérique d'entrée. Sur macOS, passer une sortie sans entrée
    // à build_input_stream activerait le loopback CPAL, dont les symboles
    // CoreAudio importés faiblement sont nuls avant macOS 14.2.
    let device = cpal::default_host()
        .default_input_device()
        .ok_or(Failure::NotFound)?;
    let config = device.default_input_config()?;
    Ok((device, config))
}

fn build_stream<T>(
    device: &cpal::Device,
    config: cpal::StreamConfig,
    sink: &CaptureSink,
) -> Result<cpal::Stream, cpal::Error>
where
    T: SizedSample + Send + 'static,
    f32: FromSample<T>,
{
    let channels = config.channels as usize;
    let ring = sink.ring.clone();
    let state = sink.state.clone();
    // Le rappel relève les crêtes, convertit en mono et copie dans l'anneau préalloué.
    device.build_input_stream::<T, _, _>(
        config,
        move |data: &[T], _| {
            push_mono(data, channels, &ring);
        },
        move |error| state.report_cpal(error),
        None,
    )
}

fn open_stream() -> Result<(cpal::Stream, u32, CaptureSink), Failure> {
    let (device, supported) = default_input()?;
    let format = supported.sample_format();
    let config = supported.config();
    // Le journal reçoit la fréquence passée à la construction de ce flux.
    let sample_rate = config.sample_rate;
    let sink = CaptureSink::new(sample_rate);
    let stream = match format {
        SampleFormat::I8 => build_stream::<i8>(&device, config, &sink),
        SampleFormat::I16 => build_stream::<i16>(&device, config, &sink),
        SampleFormat::I24 => build_stream::<cpal::I24>(&device, config, &sink),
        SampleFormat::I32 => build_stream::<i32>(&device, config, &sink),
        SampleFormat::I64 => build_stream::<i64>(&device, config, &sink),
        SampleFormat::U8 => build_stream::<u8>(&device, config, &sink),
        SampleFormat::U16 => build_stream::<u16>(&device, config, &sink),
        SampleFormat::U32 => build_stream::<u32>(&device, config, &sink),
        SampleFormat::F32 => build_stream::<f32>(&device, config, &sink),
        SampleFormat::F64 => build_stream::<f64>(&device, config, &sink),
        other => return Err(Failure::Open(format!("unsupported sample format {other}"))),
    }?;
    Ok((stream, sample_rate, sink))
}

const DEVICE_TIMEOUT: Duration = Duration::from_secs(15);

fn device_timeout() -> Failure {
    Failure::Open("the audio device did not answer".into())
}

impl CaptureSource for CpalSource {
    fn sample_rate(&self) -> Result<u32, Failure> {
        super::permission::ensure_allowed()?;
        Ok(default_input()?.1.sample_rate())
    }

    fn open(&self) -> Result<OpenedCapture, Failure> {
        super::permission::ensure_allowed()?;
        let (ready_tx, ready_rx) = mpsc::channel();
        let (start_tx, start_rx) = mpsc::channel::<()>();
        let (playing_tx, playing_rx) = mpsc::channel();
        let (stop_tx, stop_rx) = mpsc::channel::<()>();
        let thread = std::thread::Builder::new()
            .name("microphone-capture".into())
            .spawn(move || {
                let (stream, sample_rate, sink) = match open_stream() {
                    Ok(opened) => opened,
                    Err(failure) => {
                        let _ = ready_tx.send(Err(failure));
                        return;
                    }
                };
                // L'abandon de la commande de démarrage ferme aussi le flux.
                if ready_tx.send(Ok((sample_rate, sink))).is_ok() && start_rx.recv().is_ok() {
                    let result = stream.play().map_err(Failure::from);
                    let playing = result.is_ok();
                    if playing_tx.send(result).is_ok() && playing {
                        let _ = stop_rx.recv();
                    }
                }
                drop(stream);
            })
            .map_err(|error| Failure::Open(error.to_string()))?;
        let (sample_rate, sink) = ready_rx
            .recv_timeout(DEVICE_TIMEOUT)
            .map_err(|_| device_timeout())??;
        Ok(OpenedCapture {
            sample_rate,
            sink,
            start: Box::new(move || {
                start_tx.send(()).map_err(|_| device_timeout())?;
                playing_rx
                    .recv_timeout(DEVICE_TIMEOUT)
                    .map_err(|_| device_timeout())??;
                Ok(thread_stopper(stop_tx, thread))
            }),
        })
    }
}

fn thread_stopper(stop: mpsc::Sender<()>, thread: JoinHandle<()>) -> RunningCapture {
    RunningCapture::new(move || {
        let _ = stop.send(());
        let _ = thread.join();
    })
}

// ---------------------------------------------------------------------------
// Source synthétique (tests, binaire E2E)
// ---------------------------------------------------------------------------

/// Échantillon `index` de la sinusoïde de 440 Hz (déterministe : les tests recalculent
/// le son attendu).
pub(crate) fn tone_sample(index: u64, sample_rate: u32) -> i16 {
    let phase = index as f64 * 440.0 * std::f64::consts::TAU / sample_rate as f64;
    (phase.sin() * 12_000.0) as i16
}

/// Sinusoïde de 440 Hz livrée à cadence réelle (ou accélérée pour les tests), avec
/// éventuellement une panne après un nombre d'échantillons.
pub(crate) struct SyntheticSource {
    sample_rate: u32,
    /// Délai entre deux blocs de 10 ms de son ; nul = aussi vite que possible.
    pacing: Duration,
    /// Facteur appliqué à la sinusoïde de test avec saturation en i16.
    gain: i16,
    /// Panne signalée après ce nombre d'échantillons.
    fail_after: Option<(u64, Failure)>,
    /// Arrêt de la livraison (sans erreur) après ce nombre d'échantillons.
    stall_after: Option<u64>,
    /// Refus à l'ouverture.
    refuse: Option<Failure>,
}

impl SyntheticSource {
    pub(crate) fn tone(sample_rate: u32) -> Self {
        Self {
            sample_rate,
            pacing: Duration::from_millis(10),
            gain: 1,
            fail_after: None,
            stall_after: None,
            refuse: None,
        }
    }

    pub(crate) fn refused(failure: Failure) -> Self {
        Self {
            refuse: Some(failure),
            ..Self::tone(48_000)
        }
    }

    #[cfg(test)]
    pub(crate) fn fast(mut self) -> Self {
        self.pacing = Duration::ZERO;
        self
    }

    #[cfg(test)]
    pub(crate) fn silent(mut self) -> Self {
        self.gain = 0;
        self
    }

    pub(crate) fn clipping(mut self) -> Self {
        self.gain = 4;
        self
    }

    #[cfg(test)]
    pub(crate) fn failing_after(mut self, samples: u64, failure: Failure) -> Self {
        self.fail_after = Some((samples, failure));
        self
    }

    #[cfg(test)]
    pub(crate) fn stalling_after(mut self, samples: u64) -> Self {
        self.stall_after = Some(samples);
        self
    }
}

impl CaptureSource for SyntheticSource {
    #[cfg(test)]
    fn is_synthetic(&self) -> bool {
        true
    }

    fn sample_rate(&self) -> Result<u32, Failure> {
        match &self.refuse {
            Some(failure) => Err(failure.clone()),
            None => Ok(self.sample_rate),
        }
    }

    fn open(&self) -> Result<OpenedCapture, Failure> {
        if let Some(failure) = &self.refuse {
            return Err(failure.clone());
        }
        let rate = self.sample_rate;
        let pacing = self.pacing;
        let gain = self.gain;
        let fail_after = self.fail_after.clone();
        let stall_after = self.stall_after;
        let sink = CaptureSink::new(rate);
        let ring = sink.ring.clone();
        let state = sink.state.clone();
        Ok(OpenedCapture {
            sample_rate: rate,
            sink,
            start: Box::new(move || {
                let stop = Arc::new(AtomicBool::new(false));
                let flag = stop.clone();
                let thread = std::thread::spawn(move || {
                    let block = (rate / 100).max(1) as usize;
                    let mut produced = 0_u64;
                    let mut buffer = vec![0_i16; block];
                    while !flag.load(Ordering::Acquire) {
                        if stall_after.is_some_and(|limit| produced >= limit) {
                            std::thread::sleep(Duration::from_millis(5));
                            continue;
                        }
                        for slot in buffer.iter_mut() {
                            *slot = tone_sample(produced, rate).saturating_mul(gain);
                            produced += 1;
                        }
                        push_mono(&buffer, 1, &ring);
                        if let Some((limit, failure)) = &fail_after {
                            if produced >= *limit {
                                state.report(failure.clone());
                                return;
                            }
                        }
                        if !pacing.is_zero() {
                            std::thread::sleep(pacing);
                        }
                    }
                });
                Ok(RunningCapture::new(move || {
                    stop.store(true, Ordering::Release);
                    let _ = thread.join();
                }))
            }),
        })
    }
}

/// Choisit la source : le micro du système, sauf dans le binaire E2E (identifiant
/// `….e2e`, posé par `tauri.e2e.conf.json` et absent de tout paquet livré), où une
/// source synthétique remplace le micro. `SS_E2E_MICROPHONE` peut simuler un refus
/// (`denied`) ou un signal saturé (`clipping`).
pub(crate) fn select_source(identifier: &str, e2e_mode: Option<&str>) -> Arc<dyn CaptureSource> {
    if identifier.ends_with(".e2e") {
        return match e2e_mode {
            Some("denied") => Arc::new(SyntheticSource::refused(Failure::PermissionDenied)),
            Some("clipping") => Arc::new(SyntheticSource::tone(48_000).clipping()),
            _ => Arc::new(SyntheticSource::tone(48_000)),
        };
    }
    Arc::new(CpalSource)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn production_identifiers_never_select_the_synthetic_source() {
        for identifier in [
            "com.hugs11.story-studio",
            "com.hugs11.story-studio.e2e.bak",
            "e2e",
        ] {
            for mode in [None, Some("denied"), Some("tone")] {
                assert!(
                    !select_source(identifier, mode).is_synthetic(),
                    "{identifier}"
                );
            }
        }
    }

    #[test]
    fn the_e2e_identifier_selects_a_synthetic_source_and_its_refusal() {
        let tone = select_source("com.hugs11.story-studio.e2e", None);
        assert_eq!(tone.sample_rate(), Ok(48_000));
        let refused = select_source("com.hugs11.story-studio.e2e", Some("denied"));
        assert_eq!(refused.sample_rate(), Err(Failure::PermissionDenied));
    }
}
