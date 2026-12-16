//! Pilote réel : la sortie audio par défaut du système via `cpal` (WASAPI, ALSA
//! par le pont PipeWire / Pulse, CoreAudio), en mode partagé.
//!
//! Le flux vit sur un fil dédié qui le possède (certains pilotes exigent que le flux
//! reste sur le fil qui l'a créé), comme la capture micro.
//!
//! CoreAudio utilise la configuration nominale du périphérique pour laisser sa fréquence intacte.
//! Les autres hôtes peuvent ouvrir 44,1 kHz en partagé et se rabattent sur le défaut.

use std::sync::{mpsc, Arc, Mutex};
use std::time::Duration;

use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
use cpal::{FromSample, OutputCallbackInfo, SampleFormat, SizedSample};

use super::backend::{
    AudioCallback, CallbackFactory, EventSink, OpenedStream, OutputBackend, OutputFailure,
    StreamEvent, StreamFormat,
};

/// Laisser au pilote le temps de retrouver la sortie après la veille, une seule fois.
const RETRY_DELAY: Duration = Duration::from_millis(200);
const DEVICE_TIMEOUT: Duration = Duration::from_secs(15);
/// Échantillons convertis par passage dans le rappel (tampon préalloué).
const SCRATCH_SAMPLES: usize = 16_384;

pub(crate) struct CpalBackend {
    /// Sous-chaîne du nom d'un périphérique (validation par boucle acoustique seulement) ;
    /// absente, la sortie est celle du système.
    device_hint: Option<String>,
}

impl CpalBackend {
    /// La sortie par défaut du système, résolue à chaque Play : le seul mode de l'application.
    pub(crate) fn system_default() -> Self {
        Self { device_hint: None }
    }

    /// Un périphérique de sortie choisi par une sous-chaîne de son nom (bancs de validation).
    #[cfg(test)]
    pub(crate) fn named(hint: &str) -> Self {
        Self {
            device_hint: Some(hint.to_owned()),
        }
    }

    fn device(&self) -> Result<cpal::Device, OutputFailure> {
        if let Some(hint) = self.device_hint.as_deref() {
            return unique_match(
                cpal::default_host()
                    .output_devices()
                    .map_err(|error| OutputFailure::Open(error.to_string()))?,
                |device| device_name_matches(device, hint),
                hint,
                "sortie",
            )
            .map_err(OutputFailure::Open);
        }
        cpal::default_host()
            .default_output_device()
            .ok_or(OutputFailure::NoDevice)
    }
}

/// Le nom du périphérique contient `hint`, sans tenir compte de la casse.
pub(crate) fn device_name_matches(device: &cpal::Device, hint: &str) -> bool {
    device
        .description()
        .is_ok_and(|description| name_contains(description.name(), hint))
}

pub(crate) fn name_contains(name: &str, hint: &str) -> bool {
    !hint.is_empty() && name.to_lowercase().contains(&hint.to_lowercase())
}

pub(super) fn unique_match<T>(
    devices: impl Iterator<Item = T>,
    matches: impl FnMut(&T) -> bool,
    hint: &str,
    what: &str,
) -> Result<T, String> {
    let mut found = devices.filter(matches);
    let first = found
        .next()
        .ok_or_else(|| format!("aucun périphérique de {what} ne contient « {hint} »"))?;
    if found.next().is_some() {
        return Err(format!(
            "plusieurs périphériques de {what} contiennent « {hint} » : précise le nom"
        ));
    }
    Ok(first)
}

fn route_of(device: &cpal::Device) -> String {
    device
        .id()
        .map_or_else(|_| "default".into(), |id| id.to_string())
}

#[cfg(not(target_os = "macos"))]
fn preferred_config(
    device: &cpal::Device,
    preferred_rate: u32,
    default: &cpal::SupportedStreamConfig,
) -> Option<cpal::SupportedStreamConfig> {
    if default.sample_rate() == preferred_rate {
        return None;
    }
    let ranges = device.supported_output_configs().ok()?;
    let best = ranges
        .filter(|range| {
            range.min_sample_rate() <= preferred_rate && preferred_rate <= range.max_sample_rate()
        })
        .max_by_key(|range| {
            (
                range.channels() == default.channels(),
                range.sample_format() == SampleFormat::F32,
                range.channels() <= 2,
            )
        });
    best.map(|range| range.with_sample_rate(preferred_rate))
}

#[cfg(target_os = "macos")]
fn preferred_config(
    _: &cpal::Device,
    _: u32,
    _: &cpal::SupportedStreamConfig,
) -> Option<cpal::SupportedStreamConfig> {
    // Construire un flux dans une autre configuration peut changer la fréquence physique.
    None
}

fn with_default_fallback<C, T>(
    preferred: Option<C>,
    default: C,
    mut open: impl FnMut(C) -> Result<T, AttemptError>,
) -> Result<T, AttemptError> {
    if let Some(config) = preferred {
        // Changer de fréquence ne rétablit pas un appareil invalidé.
        match open(config) {
            Err(error) if !error.invalidated() => {}
            result => return result,
        }
    }
    open(default)
}

#[derive(Debug, PartialEq)]
struct AttemptError {
    failure: OutputFailure,
    kind: cpal::ErrorKind,
    stage: &'static str,
}

impl AttemptError {
    fn open(error: cpal::Error) -> Self {
        Self::new(error.kind(), OutputFailure::Open(error.to_string()))
    }

    fn new(kind: cpal::ErrorKind, failure: OutputFailure) -> Self {
        let stage = match failure {
            OutputFailure::Play(_) => "play",
            OutputFailure::Open(_) => "build",
            OutputFailure::NoDevice => "device",
        };
        Self {
            failure,
            kind,
            stage,
        }
    }

    /// Appareil réellement invalidé : une autre fréquence ne le rétablit pas.
    fn invalidated(&self) -> bool {
        matches!(
            self.kind,
            cpal::ErrorKind::DeviceNotAvailable
                | cpal::ErrorKind::DeviceChanged
                | cpal::ErrorKind::StreamInvalidated
        )
    }

    fn retryable(&self) -> bool {
        matches!(
            self.kind,
            cpal::ErrorKind::DeviceNotAvailable
                | cpal::ErrorKind::DeviceChanged
                | cpal::ErrorKind::StreamInvalidated
                | cpal::ErrorKind::HostUnavailable
                | cpal::ErrorKind::BackendError
        )
    }
}

/// Seuls les incidents du flux retenu atteignent le transport. Le rappel de
/// données ne prend jamais ce verrou, réservé aux incidents du pilote.
fn try_stream<T>(
    events: &EventSink,
    open: impl FnOnce(EventSink) -> Result<T, AttemptError>,
) -> Result<T, AttemptError> {
    let pending = Arc::new(Mutex::new(Some(Vec::new())));
    let buffer = pending.clone();
    let forward = events.clone();
    let stream = open(Arc::new(move |event| {
        let mut state = buffer.lock().unwrap();
        if let Some(queue) = state.as_mut() {
            queue.push(event);
        } else {
            forward(event);
        }
    }))?;
    let mut state = pending.lock().unwrap();
    for event in state.take().unwrap() {
        events(event);
    }
    Ok(stream)
}

fn open_output<D, T>(
    events: EventSink,
    mut device: impl FnMut() -> Result<D, OutputFailure>,
    mut open: impl FnMut(D, EventSink) -> Result<T, AttemptError>,
) -> Result<T, OutputFailure> {
    let mut attempt = |number| {
        let device = device().map_err(|failure| {
            let kind = if matches!(failure, OutputFailure::NoDevice) { "NoDevice" } else { "Open" };
            log::warn!(target: "audio_output", "attempt={number} stage=device kind={kind} retry=false error={failure}");
            (failure, false)
        })?;
        try_stream(&events, |sink| open(device, sink)).map_err(|error| {
            let retry = number == 1 && error.retryable();
            log::warn!(target: "audio_output", "attempt={number} stage={} kind={:?} retry={retry} error={}", error.stage, error.kind, error.failure);
            (error.failure, retry)
        })
    };
    match attempt(1) {
        Err((_, true)) => {
            std::thread::sleep(RETRY_DELAY);
            attempt(2).map_err(|(failure, _)| failure)
        }
        result => result.map_err(|(failure, _)| failure),
    }
}

fn latency(info: &OutputCallbackInfo) -> Option<Duration> {
    let stamp = info.timestamp();
    let delay = stamp.playback.saturating_duration_since(stamp.callback);
    (!delay.is_zero()).then_some(delay)
}

fn build_f32(
    device: &cpal::Device,
    config: cpal::StreamConfig,
    mut callback: AudioCallback,
    events: EventSink,
) -> Result<cpal::Stream, cpal::Error> {
    device.build_output_stream::<f32, _, _>(
        config,
        move |data: &mut [f32], info| callback(data, latency(info)),
        move |error| events(classify(&error)),
        None,
    )
}

fn sub_block_latency(base: Option<Duration>, frames: usize, rate: u32) -> Option<Duration> {
    if frames == 0 {
        base
    } else {
        Some(base.unwrap_or_default() + Duration::from_secs_f64(frames as f64 / f64::from(rate)))
    }
}

fn build_converted<T>(
    device: &cpal::Device,
    config: cpal::StreamConfig,
    mut callback: AudioCallback,
    events: EventSink,
) -> Result<cpal::Stream, cpal::Error>
where
    T: SizedSample + FromSample<f32> + Send + 'static,
{
    let channels = usize::from(config.channels).max(1);
    let mut scratch = vec![0.0_f32; SCRATCH_SAMPLES - SCRATCH_SAMPLES % channels];
    let rate = config.sample_rate;
    device.build_output_stream::<T, _, _>(
        config,
        move |data: &mut [T], info| {
            let delay = latency(info);
            let frames_per_block = scratch.len() / channels;
            for (i, part) in data.chunks_mut(scratch.len()).enumerate() {
                let block = &mut scratch[..part.len()];
                callback(block, sub_block_latency(delay, i * frames_per_block, rate));
                for (out, sample) in part.iter_mut().zip(block.iter()) {
                    *out = T::from_sample(*sample);
                }
            }
        },
        move |error| events(classify(&error)),
        None,
    )
}

fn classify(error: &cpal::Error) -> StreamEvent {
    match error.kind() {
        cpal::ErrorKind::Xrun => StreamEvent::Xrun,
        // Tout autre incident (périphérique disparu, changé, flux invalidé, erreur de
        // pilote) rend la route douteuse : le transport invalide et relâche le flux.
        _ => StreamEvent::Lost(error.to_string()),
    }
}

fn build(
    device: &cpal::Device,
    supported: &cpal::SupportedStreamConfig,
    callback: AudioCallback,
    events: EventSink,
) -> Result<cpal::Stream, AttemptError> {
    let config = supported.config();
    match supported.sample_format() {
        SampleFormat::F32 => build_f32(device, config, callback, events),
        SampleFormat::I16 => build_converted::<i16>(device, config, callback, events),
        SampleFormat::I32 => build_converted::<i32>(device, config, callback, events),
        SampleFormat::U16 => build_converted::<u16>(device, config, callback, events),
        SampleFormat::I8 => build_converted::<i8>(device, config, callback, events),
        SampleFormat::U8 => build_converted::<u8>(device, config, callback, events),
        SampleFormat::I24 => build_converted::<cpal::I24>(device, config, callback, events),
        SampleFormat::F64 => build_converted::<f64>(device, config, callback, events),
        other => {
            return Err(AttemptError {
                failure: OutputFailure::Open(format!("unsupported sample format {other}")),
                kind: cpal::ErrorKind::UnsupportedConfig,
                stage: "build",
            })
        }
    }
    .map_err(AttemptError::open)
}

/// Ferme le flux (et son fil) à l'abandon.
struct StreamThread {
    stop: Option<mpsc::Sender<()>>,
    thread: Option<std::thread::JoinHandle<()>>,
}

impl Drop for StreamThread {
    fn drop(&mut self) {
        if let Some(stop) = self.stop.take() {
            let _ = stop.send(());
        }
        if let Some(thread) = self.thread.take() {
            let _ = thread.join();
        }
    }
}

impl OutputBackend for CpalBackend {
    fn default_route(&self) -> Result<String, OutputFailure> {
        Ok(route_of(&self.device()?))
    }

    fn open(
        &self,
        preferred_rate: u32,
        callback: CallbackFactory,
        events: EventSink,
    ) -> Result<OpenedStream, OutputFailure> {
        let (ready_tx, ready_rx) = mpsc::channel();
        let (stop_tx, stop_rx) = mpsc::channel::<()>();
        let backend = Self {
            device_hint: self.device_hint.clone(),
        };
        let thread = std::thread::Builder::new()
            .name("audio-output-stream".into())
            .spawn(move || {
                let opened = open_output(
                    events,
                    || backend.device(),
                    |device, events| {
                        let route = route_of(&device);
                        let default =
                            device
                                .default_output_config()
                                .map_err(|error| AttemptError {
                                    stage: "default_output_config",
                                    ..AttemptError::open(error)
                                })?;
                        let preferred = preferred_config(&device, preferred_rate, &default);
                        let (stream, format) =
                            with_default_fallback(preferred, default, |supported| {
                                let format = StreamFormat {
                                    sample_rate: supported.sample_rate(),
                                    channels: usize::from(supported.channels()),
                                };
                                let stream = try_stream(&events, |sink| {
                                    build(&device, &supported, callback(format), sink)
                                })?;
                                Ok((stream, format))
                            })?;
                        stream.play().map_err(|error| {
                            AttemptError::new(error.kind(), OutputFailure::Play(error.to_string()))
                        })?;
                        Ok((stream, format, route))
                    },
                );
                match opened {
                    Ok((stream, format, route)) => {
                        let _ = ready_tx.send(Ok((format, route)));
                        let _ = stop_rx.recv();
                        drop(stream);
                    }
                    Err(failure) => {
                        let _ = ready_tx.send(Err(failure));
                    }
                }
            })
            .map_err(|error| OutputFailure::Open(error.to_string()))?;
        let guard = StreamThread {
            stop: Some(stop_tx),
            thread: Some(thread),
        };
        let (format, route) = ready_rx
            .recv_timeout(DEVICE_TIMEOUT)
            .map_err(|_| OutputFailure::Open("the audio device did not answer".into()))??;
        Ok(OpenedStream {
            format,
            route,
            guard: Box::new(guard),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn retained_events_are_flushed_then_forwarded() {
        let (tx, rx) = mpsc::channel();
        let events: EventSink = Arc::new(move |event| tx.send(event).unwrap());
        let sink = try_stream(&events, |sink| {
            sink(StreamEvent::Xrun);
            assert!(rx.try_recv().is_err());
            Ok(sink)
        })
        .unwrap();
        assert_eq!(rx.try_recv().unwrap(), StreamEvent::Xrun);
        sink(StreamEvent::Lost("later".into()));
        assert_eq!(rx.try_recv().unwrap(), StreamEvent::Lost("later".into()));
    }

    #[test]
    fn opening_categories() {
        use cpal::ErrorKind::*;
        for kind in [DeviceNotAvailable, HostUnavailable, BackendError] {
            assert!(
                AttemptError::open(cpal::Error::from(kind)).retryable(),
                "{kind:?}"
            );
        }
        for kind in [
            DeviceBusy,
            UnsupportedConfig,
            UnsupportedOperation,
            InvalidInput,
        ] {
            assert!(!AttemptError::open(cpal::Error::from(kind)).retryable());
        }
    }

    #[test]
    fn missing_second_device_wins() {
        let mut devices = [Ok(()), Err(OutputFailure::NoDevice)].into_iter();
        let result = open_output(
            Arc::new(|_| {}),
            || devices.next().unwrap(),
            |(), _| {
                Err::<(), _>(AttemptError::open(
                    cpal::ErrorKind::DeviceNotAvailable.into(),
                ))
            },
        );
        assert_eq!(result, Err(OutputFailure::NoDevice));
    }

    #[test]
    fn lost_from_failed_attempt_does_not_remove_replacement() {
        struct Retry;
        impl OutputBackend for Retry {
            fn default_route(&self) -> Result<String, OutputFailure> {
                Ok("test".into())
            }
            fn open(
                &self,
                _: u32,
                callback: CallbackFactory,
                events: EventSink,
            ) -> Result<OpenedStream, OutputFailure> {
                let mut devices = [1, 2].into_iter();
                open_output(
                    events,
                    || Ok(devices.next().unwrap()),
                    |device, sink| {
                        let format = StreamFormat {
                            sample_rate: 48000,
                            channels: 2,
                        };
                        let guard = callback(format);
                        if device == 1 {
                            sink(StreamEvent::Lost("first".into()));
                            return Err(AttemptError::new(
                                cpal::ErrorKind::StreamInvalidated,
                                OutputFailure::Play("first".into()),
                            ));
                        }
                        Ok(OpenedStream {
                            format,
                            route: "test".into(),
                            guard: Box::new(guard),
                        })
                    },
                )
            }
        }
        let output = super::super::AudioOutput::with_guard(Arc::new(Retry), false);
        output.warm().unwrap();
        assert!(output.lock().stream.is_some());
    }

    #[test]
    fn an_invalidated_output_is_resolved_again_on_the_same_play() {
        let mut devices = [1, 2].into_iter();
        let result = open_output(
            Arc::new(|_| {}),
            || Ok(devices.next().unwrap()),
            |device, _| {
                with_default_fallback(Some(44_100), 48_000, |rate| {
                    assert_eq!(rate, 44_100);
                    match device {
                        1 => Err(AttemptError::new(
                            cpal::ErrorKind::DeviceNotAvailable,
                            OutputFailure::Open("invalidated".into()),
                        )),
                        _ => Ok(device),
                    }
                })
            },
        );
        assert_eq!(result, Ok(2));
    }

    #[test]
    fn a_backend_error_on_the_preferred_rate_still_falls_back_to_the_default() {
        let result = with_default_fallback(Some(44_100), 48_000, |rate| match rate {
            44_100 => Err(AttemptError::new(
                cpal::ErrorKind::BackendError,
                OutputFailure::Open("unlisted".into()),
            )),
            _ => Ok(rate),
        });
        assert_eq!(result, Ok(48_000));
    }

    #[test]
    fn only_invalidation_retries_once_and_returns_the_last_failure() {
        for (kind, expected) in [
            (cpal::ErrorKind::StreamInvalidated, 2),
            (cpal::ErrorKind::DeviceChanged, 2),
            (cpal::ErrorKind::DeviceBusy, 1),
        ] {
            let mut attempts = 0;
            let result = open_output(
                Arc::new(|_| {}),
                || Ok(()),
                |(), _| {
                    attempts += 1;
                    Err::<(), _>(AttemptError::new(
                        kind,
                        OutputFailure::Play(attempts.to_string()),
                    ))
                },
            );
            assert_eq!(attempts, expected);
            assert_eq!(result, Err(OutputFailure::Play(expected.to_string())));
        }
    }

    #[test]
    fn a_device_is_chosen_by_a_case_insensitive_name_fragment() {
        assert!(name_contains("Haut-parleurs (AKG Ara)", "akg ara"));
        assert!(!name_contains("Casque (Realtek(R) Audio)", "ara"));
        assert!(!name_contains("anything", ""));
    }

    #[test]
    fn an_advertised_rate_that_fails_to_open_uses_the_default() {
        let mut tried = Vec::new();
        let result = with_default_fallback(Some(44_100), 48_000, |rate| {
            tried.push(rate);
            if rate == 44_100 {
                Err(AttemptError {
                    failure: OutputFailure::Open("unsupported rate".into()),
                    kind: cpal::ErrorKind::UnsupportedConfig,
                    stage: "build",
                })
            } else {
                Ok(rate)
            }
        });
        assert_eq!(tried, [44_100, 48_000]);
        assert_eq!(result, Ok(48_000));
    }

    #[test]
    fn a_sub_block_has_its_own_presentation_time() {
        assert_eq!(
            sub_block_latency(Some(Duration::from_millis(4)), 480, 48_000),
            Some(Duration::from_millis(14))
        );
        assert_eq!(
            sub_block_latency(None, 480, 48_000),
            Some(Duration::from_millis(10))
        );
    }
}
