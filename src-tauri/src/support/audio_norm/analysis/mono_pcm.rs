//! PCM natif de la passe A, en WAV f32 petit-boutiste sur stdout.
//! Le WAV porte fréquence et disposition sans processus de sondage. On ne
//! garde que les sommes par fenêtres de 400 ms, jamais le PCM entier.

use super::types::MonoSums;
use crate::support::audio_norm::mono_compat::WindowStats;

#[derive(Default)]
pub(super) struct Reader {
    pending: Vec<u8>,
    riff: bool,
    data: bool,
    invalid: bool,
    rate: u32,
    channels: usize,
    weights: Vec<(f64, f64)>,
    count: u64,
    sums: [f64; 5],
    total: [f64; 3],
    peaks: [f64; 3],
    windows: Vec<WindowStats>,
}

fn u16_at(bytes: &[u8], at: usize) -> u16 {
    u16::from_le_bytes(bytes[at..at + 2].try_into().unwrap())
}

fn u32_at(bytes: &[u8], at: usize) -> u32 {
    u32::from_le_bytes(bytes[at..at + 4].try_into().unwrap())
}

impl Reader {
    pub(super) fn push(&mut self, bytes: &[u8]) {
        if self.invalid {
            return;
        }
        self.pending.extend_from_slice(bytes);
        if !self.riff {
            if self.pending.len() < 12 {
                return;
            }
            if &self.pending[..4] != b"RIFF" || &self.pending[8..12] != b"WAVE" {
                self.invalid = true;
                return;
            }
            self.pending.drain(..12);
            self.riff = true;
        }
        while !self.data && self.pending.len() >= 8 {
            let size = u32_at(&self.pending, 4) as usize;
            if &self.pending[..4] == b"data" {
                self.data = self.rate > 0 && self.channels > 0;
                self.invalid = !self.data;
                self.pending.drain(..8);
                break;
            }
            // Les seuls en-têtes produits par notre ffmpeg sont fmt/fact/LIST.
            if size > 65_536 {
                self.invalid = true;
                return;
            }
            let end = 8 + size + size % 2;
            if self.pending.len() < end {
                return;
            }
            if &self.pending[..4] == b"fmt " {
                if size < 16 || u16_at(&self.pending, 22) != 32 {
                    self.invalid = true;
                    return;
                }
                self.channels = usize::from(u16_at(&self.pending, 10));
                self.rate = u32_at(&self.pending, 12);
                let format = u16_at(&self.pending, 8);
                let mask = if format == 0xfffe && size >= 40 {
                    u32_at(&self.pending, 28)
                } else {
                    match self.channels {
                        1 => 4,
                        2 => 3,
                        _ => 0,
                    }
                };
                if format != 3
                    && !(format == 0xfffe && size >= 40 && u16_at(&self.pending, 32) == 3)
                {
                    self.invalid = true;
                    return;
                }
                let Some(weights) = stereo_weights(self.channels, mask) else {
                    self.invalid = true;
                    return;
                };
                self.weights = weights;
            }
            self.pending.drain(..end);
        }
        if self.invalid || !self.data {
            return;
        }
        if self.channels == 1 {
            self.pending.clear();
            return;
        }
        let frame_size = self.channels * 4;
        let frames = self.pending.len() / frame_size;
        for index in 0..frames {
            let frame = &self.pending[index * frame_size..(index + 1) * frame_size];
            let (mut left, mut right) = (0.0, 0.0);
            for (channel, (wl, wr)) in self.weights.iter().enumerate() {
                let sample = f64::from(f32::from_le_bytes(
                    frame[channel * 4..channel * 4 + 4].try_into().unwrap(),
                ));
                if !sample.is_finite() {
                    self.invalid = true;
                    return;
                }
                left += sample * wl;
                right += sample * wr;
            }
            let mid = (left + right) * 0.5;
            let side = (left - right) * 0.5;
            self.sums[0] += left * left;
            self.sums[1] += right * right;
            self.sums[2] += left * right;
            self.sums[3] += mid * mid;
            self.sums[4] += side * side;
            for (peak, value) in self.peaks.iter_mut().zip([left, right, mid]) {
                *peak = peak.max(value.abs());
            }
            self.count += 1;
            if self.count >= u64::from(self.rate) * 2 / 5 {
                self.finish_window();
            }
        }
        self.pending.drain(..frames * frame_size);
    }

    fn finish_window(&mut self) {
        let count = self.count as f64;
        self.windows.push(WindowStats {
            seconds: count / f64::from(self.rate),
            p_g: self.sums[0] / count,
            p_d: self.sums[1] / count,
            p_m: self.sums[3] / count,
            p_s: self.sums[4] / count,
            peak_g_db: 20.0 * self.peaks[0].log10(),
            peak_d_db: 20.0 * self.peaks[1].log10(),
            peak_m_db: 20.0 * self.peaks[2].log10(),
        });
        for (total, sum) in self.total.iter_mut().zip(self.sums) {
            *total += sum;
        }
        self.count = 0;
        self.sums = [0.0; 5];
        self.peaks = [0.0; 3];
    }

    pub(super) fn finish(mut self) -> Option<MonoSums> {
        if self.invalid || !self.data || !self.pending.is_empty() || self.channels == 1 {
            return None;
        }
        if self.count > 0 {
            self.finish_window();
        }
        (!self.windows.is_empty()).then_some(MonoSums {
            channels: self.channels as u32,
            sample_rate: self.rate,
            left_squared: self.total[0],
            right_squared: self.total[1],
            left_right: self.total[2],
            windows: self.windows,
        })
    }
}

/// Projection normalisée de swr : identité stéréo, centre et surrounds à
/// sqrt(1/2), LFE exclu. Les dispositions inconnues donnent Unknown, sans avis.
fn stereo_weights(channels: usize, mask: u32) -> Option<Vec<(f64, f64)>> {
    if mask.count_ones() as usize != channels || mask & !0x7ff != 0 {
        return None;
    }
    let half = std::f64::consts::FRAC_1_SQRT_2;
    let mut weights = Vec::new();
    for bit in 0..11 {
        if mask & (1 << bit) == 0 {
            continue;
        }
        weights.push(match bit {
            0 | 6 => (1.0, 0.0),
            1 | 7 => (0.0, 1.0),
            2 => (half, half),
            3 => (0.0, 0.0),
            4 | 9 => (half, 0.0),
            5 | 10 => (0.0, half),
            8 => (0.5, 0.5),
            _ => return None,
        });
    }
    let norm = weights
        .iter()
        .map(|w| w.0)
        .sum::<f64>()
        .max(weights.iter().map(|w| w.1).sum::<f64>())
        .max(1.0);
    for (left, right) in &mut weights {
        *left /= norm;
        *right /= norm;
    }
    Some(weights)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn wave(channels: u16, samples: &[f32]) -> Vec<u8> {
        let mut bytes = b"RIFF\xff\xff\xff\xffWAVEfmt \x10\0\0\0".to_vec();
        bytes.extend(3_u16.to_le_bytes());
        bytes.extend(channels.to_le_bytes());
        bytes.extend(44100_u32.to_le_bytes());
        bytes.extend((44100_u32 * u32::from(channels) * 4).to_le_bytes());
        bytes.extend((channels * 4).to_le_bytes());
        bytes.extend(32_u16.to_le_bytes());
        bytes.extend(b"data\xff\xff\xff\xff");
        for sample in samples {
            bytes.extend(sample.to_le_bytes());
        }
        bytes
    }

    #[test]
    fn arbitrary_byte_boundaries_preserve_the_sums_and_partial_window() {
        let samples = [0.25, -0.25, 0.5, -0.5, -0.25, 0.25];
        let bytes = wave(2, &samples);
        let mut expected = Reader::default();
        expected.push(&bytes);
        let expected = expected.finish().unwrap();
        assert_eq!(expected.left_squared, 0.375);
        assert_eq!(expected.right_squared, 0.375);
        assert_eq!(expected.left_right, -0.375);
        assert_eq!(expected.windows[0].p_m, 0.0);
        assert_eq!(expected.windows[0].seconds, 3.0 / 44100.0);
        for width in [1, 3, 7, 31, 64] {
            let mut reader = Reader::default();
            for block in bytes.chunks(width) {
                reader.push(block);
            }
            assert_eq!(reader.finish(), Some(expected.clone()));
        }
    }

    #[test]
    fn mono_or_unreadable_pcm_produces_no_sums() {
        for bytes in [
            wave(1, &[0.2]),
            wave(2, &[f32::NAN, 0.0]),
            wave(2, &[0.2]),
            b"not a wave".to_vec(),
        ] {
            let mut reader = Reader::default();
            reader.push(&bytes);
            assert!(reader.finish().is_none());
        }
    }
}
