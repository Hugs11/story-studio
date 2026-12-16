//! Voix de notification indépendante du transport. Synthèse à l'ouverture, mixage borné
//! sans allocation ni verrou dans le rappel. Le dernier déclenchement remplace le précédent.

use std::sync::atomic::{AtomicU64, AtomicU8, Ordering};
use std::sync::Arc;

#[derive(Clone, Copy, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum Notification {
    Done = 1,
    Error = 2,
}

#[derive(Default)]
pub(super) struct SignalControl {
    request: AtomicU8,
    pub frames: AtomicU64,
}

impl SignalControl {
    pub fn trigger(&self, notification: Notification) {
        // L'atomique porte toute la demande ; aucun autre état à publier avec elle.
        self.request.store(notification as u8, Ordering::Relaxed);
    }
}

pub(super) struct SignalVoice {
    control: Arc<SignalControl>,
    patterns: [Box<[f32]>; 2],
    active: usize,
    cursor: usize,
    channels: usize,
    ramp_frames: usize,
    ramp_cursor: usize,
    pending: Option<usize>,
    tail: f32,
}

impl SignalVoice {
    pub fn new(control: Arc<SignalControl>, rate: u32, channels: usize) -> Self {
        // Un flux rouvert ne rejoue pas une demande adressée à l'ancien flux.
        control.request.store(0, Ordering::Relaxed);
        Self {
            control,
            patterns: [
                render(Notification::Done, rate, channels),
                render(Notification::Error, rate, channels),
            ],
            active: 0,
            cursor: usize::MAX,
            channels,
            ramp_frames: (rate as usize * 5 / 1000).max(1),
            ramp_cursor: 0,
            pending: None,
            tail: 0.0,
        }
    }

    pub fn mix(&mut self, out: &mut [f32], available: bool) {
        let request = self.control.request.swap(0, Ordering::Relaxed);
        if !available {
            self.cursor = usize::MAX;
            self.pending = None;
            self.tail = 0.0;
            return;
        }
        if request != 0 {
            let next = usize::from(request - 1);
            if self.pending.is_some() {
                // Plusieurs demandes pendant la rampe : garder seulement la derniere.
                self.pending = Some(next);
            } else if self.cursor < self.patterns[self.active].len() && self.cursor > 0 {
                self.tail = self.patterns[self.active][self.cursor - 1];
                self.ramp_cursor = 0;
                self.pending = Some(next);
            } else {
                self.active = next;
                self.cursor = 0;
            }
        }
        let mut samples = 0;
        for slot in out {
            let signal = if let Some(next) = self.pending {
                let frame = self.ramp_cursor / self.channels + 1;
                let value = self.tail * (1.0 - frame as f32 / self.ramp_frames as f32);
                self.ramp_cursor += 1;
                if self.ramp_cursor == self.ramp_frames * self.channels {
                    self.pending = None;
                    self.active = next;
                    self.cursor = 0;
                }
                value
            } else if let Some(value) = self.patterns[self.active].get(self.cursor) {
                self.cursor += 1;
                *value
            } else {
                break;
            };
            *slot = (*slot + signal).clamp(-1.0, 1.0);
            samples += 1;
        }
        self.control
            .frames
            .fetch_add((samples / self.channels) as u64, Ordering::Relaxed);
    }
}

fn saw_harmonics(rate: u32, frequency: f64) -> usize {
    // Plafond à 12 kHz : coût linéaire en débit, même à l'ouverture d'un flux 192 kHz.
    ((f64::from(rate) / 2.0).min(12_000.0) / frequency).floor() as usize
}

fn render(notification: Notification, rate: u32, channels: usize) -> Box<[f32]> {
    let (notes, duration): (&[(f64, f64, f64)], f64) = match notification {
        Notification::Done => (
            &[(523.0, 0.0, 0.12), (659.0, 0.13, 0.12), (784.0, 0.26, 0.2)],
            0.46,
        ),
        Notification::Error => (&[(400.0, 0.0, 0.15), (280.0, 0.16, 0.25)], 0.41),
    };
    let mut samples = vec![0.0; (duration * f64::from(rate)).round() as usize * channels];
    for &(frequency, start, length) in notes {
        let first = (start * f64::from(rate)).round() as usize;
        let count = (length * f64::from(rate)).round() as usize;
        let harmonics = saw_harmonics(rate, frequency);
        for index in 0..count {
            let time = index as f64 / f64::from(rate);
            let phase = time * frequency;
            let wave = match notification {
                Notification::Done => (std::f64::consts::TAU * phase).sin(),
                // Série de Fourier bornée à min(Nyquist, 12 kHz), sans repliement spectral.
                Notification::Error => {
                    (1..=harmonics)
                        .map(|n| {
                            let sign = if n % 2 == 0 { -1.0 } else { 1.0 };
                            sign * (std::f64::consts::TAU * phase * n as f64).sin() / n as f64
                        })
                        .sum::<f64>()
                        * 2.0
                        / std::f64::consts::PI
                }
            };
            let gain = 0.18 * (0.001_f64 / 0.18).powf(time / length);
            samples[(first + index) * channels..(first + index + 1) * channels]
                .fill((wave * gain) as f32);
        }
    }
    samples.into_boxed_slice()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn replacement_ramps_to_zero_across_callbacks_before_new_pattern() {
        for rate in [44_100, 48_000] {
            for channels in [1, 2] {
                let control = Arc::new(SignalControl::default());
                let mut voice = SignalVoice::new(control.clone(), rate, channels);
                // Un plateau rend la discontinuite de remplacement independante de la phase.
                voice.patterns[0] = vec![0.18; rate as usize * channels].into_boxed_slice();
                control.trigger(Notification::Done);
                let mut first = vec![0.0; channels * 10];
                voice.mix(&mut first, true);
                control.trigger(Notification::Error);
                let mut ramp = Vec::new();
                for _ in 0..voice.ramp_frames {
                    let mut frame = vec![0.0; channels];
                    voice.mix(&mut frame, true);
                    assert!(frame.iter().all(|sample| *sample == frame[0]));
                    ramp.push(frame[0]);
                }
                assert!((ramp[0] - 0.18).abs() < 0.001);
                assert_eq!(*ramp.last().unwrap(), 0.0);
                assert!(ramp
                    .windows(2)
                    .all(|pair| (pair[1] - pair[0]).abs() < 0.001));
                let mut next = vec![0.0; channels * 32];
                voice.mix(&mut next, true);
                assert_eq!(next, voice.patterns[1][..next.len()]);
            }
        }
    }

    #[test]
    fn saw_harmonics_are_bounded_at_192_khz_and_respect_nyquist() {
        for (frequency, limit) in [(400.0, 30), (280.0, 42)] {
            assert_eq!(saw_harmonics(192_000, frequency), limit);
            assert_eq!(saw_harmonics(48_000, frequency), limit);
            assert_eq!(
                saw_harmonics(16_000, frequency),
                (8_000.0 / frequency).floor() as usize
            );
        }
    }

    #[test]
    fn patterns_preserve_notes_pitch_gaps_and_decay_at_each_stream_rate() {
        for rate in [44_100, 48_000] {
            for (notification, notes) in [
                (
                    Notification::Done,
                    vec![(0, 120, 523.0), (130, 120, 659.0), (260, 200, 784.0)],
                ),
                (
                    Notification::Error,
                    vec![(0, 150, 400.0), (160, 250, 280.0)],
                ),
            ] {
                let samples = render(notification, rate, 1);
                assert!(samples.iter().all(|s| s.abs() < 0.23));
                let mut end = 0;
                for (start_ms, duration_ms, frequency) in notes {
                    let first = rate as usize * start_ms / 1000;
                    let count = rate as usize * duration_ms / 1000;
                    assert!(samples[end..first].iter().all(|s| *s == 0.0));
                    let note = &samples[first..first + count];
                    let crossings = note
                        .windows(2)
                        .filter(|s| s[0] <= 0.0 && s[1] > 0.0)
                        .count();
                    let measured = crossings as f64 * 1000.0 / duration_ms as f64;
                    assert!(
                        (measured - frequency).abs() < 10.0,
                        "{rate}: {measured} vs {frequency}"
                    );
                    let energy = |slice: &[f32]| slice.iter().map(|s| s * s).sum::<f32>();
                    assert!(energy(&note[..count / 4]) > 100.0 * energy(&note[count * 3 / 4..]));
                    end = first + count;
                }
                assert_eq!(end, samples.len());
            }
        }
    }
}
