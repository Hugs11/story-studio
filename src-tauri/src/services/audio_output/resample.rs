//! Convertisseur de fréquence **continu** : son état traverse les fenêtres, donc
//! aucun raccord n'est créé entre deux fenêtres (une conversion fenêtre par fenêtre
//! laissait −28 dBFS d'erreur aux bancs, contre −85 dBFS en continu).
//!
//! Interpolation cubique à la montée, filtre passe-bas sinc fenêtré à la descente.
//! Le transport contourne le convertisseur à 44,1 kHz pour garder les bits du mixage.

const FILTER_RADIUS: usize = 96;
const PHASES: usize = 128;

pub(super) struct Resampler {
    channels: usize,
    /// Fréquences d'entrée et de sortie : la position est exacte (entière), jamais
    /// accumulée en virgule flottante, donc indépendante de la découpe de l'entrée.
    input_rate: u64,
    output_rate: u64,
    /// Trames en attente, dont une d'avance (premier point du noyau à quatre points).
    buffer: Vec<f32>,
    /// Position de la prochaine sortie, en trames de `buffer` multipliées par `output_rate`.
    position: u64,
    down_filter: Option<Vec<f32>>,
}

impl Resampler {
    pub(super) fn new(input_rate: u32, output_rate: u32, channels: usize) -> Self {
        let channels = channels.max(1);
        let down_filter = (output_rate < input_rate).then(|| {
            let cutoff = 0.42 * f64::from(output_rate) / f64::from(input_rate);
            let taps = 2 * FILTER_RADIUS + 1;
            let mut table = Vec::<f32>::with_capacity((PHASES + 1) * taps);
            for phase in 0..=PHASES {
                let fraction = phase as f64 / PHASES as f64;
                let coeffs: Vec<_> = (0..taps)
                    .map(|tap| {
                        let x = tap as f64 - FILTER_RADIUS as f64 - fraction;
                        let phase = std::f64::consts::PI * x / (FILTER_RADIUS + 1) as f64;
                        let window = 0.42 + 0.5 * phase.cos() + 0.08 * (2.0 * phase).cos();
                        let since = 2.0 * std::f64::consts::PI * cutoff * x;
                        let sinc = if since == 0.0 {
                            1.0
                        } else {
                            since.sin() / since
                        };
                        sinc * window
                    })
                    .collect();
                let sum: f64 = coeffs.iter().sum();
                table.extend(coeffs.iter().map(|coefficient| (coefficient / sum) as f32));
            }
            table
        });
        let left = if down_filter.is_some() {
            FILTER_RADIUS
        } else {
            1
        };
        Self {
            channels,
            input_rate: u64::from(input_rate),
            output_rate: u64::from(output_rate),
            buffer: vec![0.0; left * channels],
            position: left as u64 * u64::from(output_rate),
            down_filter,
        }
    }

    /// Ajoute `input` et appende à `output` toutes les trames désormais calculables.
    pub(super) fn process(&mut self, input: &[f32], output: &mut Vec<f32>) {
        self.buffer.extend_from_slice(input);
        self.drain(output);
    }

    /// Vide la queue en prolongeant par du silence (fin de flux).
    pub(super) fn finish(&mut self, output: &mut Vec<f32>) {
        let right = if self.down_filter.is_some() {
            FILTER_RADIUS
        } else {
            2
        };
        self.buffer
            .extend(std::iter::repeat_n(0.0, right * self.channels));
        self.drain(output);
    }

    fn drain(&mut self, output: &mut Vec<f32>) {
        let channels = self.channels;
        let frames = self.buffer.len() / channels;
        let (left, right) = if self.down_filter.is_some() {
            (FILTER_RADIUS, FILTER_RADIUS)
        } else {
            (1, 2)
        };
        while (self.position / self.output_rate) as usize + right < frames {
            let index = (self.position / self.output_rate) as usize;
            let t = ((self.position % self.output_rate) as f64 / self.output_rate as f64) as f32;
            if let Some(table) = &self.down_filter {
                let phase = (t * PHASES as f32).round() as usize;
                let taps = 2 * FILTER_RADIUS + 1;
                let coefficients = &table[phase * taps..(phase + 1) * taps];
                for channel in 0..channels {
                    let first = (index - left) * channels + channel;
                    let sample = coefficients
                        .iter()
                        .enumerate()
                        .map(|(offset, coeff)| self.buffer[first + offset * channels] * coeff)
                        .sum();
                    output.push(sample);
                }
                self.position += self.input_rate;
                continue;
            }
            for channel in 0..channels {
                let at = |offset: usize| self.buffer[(index + offset - 1) * channels + channel];
                let (p0, p1, p2, p3) = (at(0), at(1), at(2), at(3));
                output.push(
                    p1 + 0.5
                        * t
                        * (p2 - p0
                            + t * (2.0 * p0 - 5.0 * p1 + 4.0 * p2 - p3
                                + t * (3.0 * (p1 - p2) + p3 - p0))),
                );
            }
            self.position += self.input_rate;
        }
        // La prochaine sortie peut commencer après les entrées déjà reçues.
        let drop = ((self.position / self.output_rate) as usize)
            .saturating_sub(left)
            .min(frames);
        if drop > 0 {
            self.buffer.drain(..drop * channels);
            self.position -= drop as u64 * self.output_rate;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sine(frames: usize, rate: u32, hz: f64) -> Vec<f32> {
        (0..frames)
            .map(|n| (n as f64 * hz * std::f64::consts::TAU / f64::from(rate)).sin() as f32 * 0.5)
            .collect()
    }

    fn convert(input: &[f32], chunks: usize, from: u32, to: u32) -> Vec<f32> {
        let mut resampler = Resampler::new(from, to, 1);
        let mut out = Vec::new();
        for piece in input.chunks(chunks) {
            resampler.process(piece, &mut out);
        }
        resampler.finish(&mut out);
        out
    }

    #[test]
    fn the_output_does_not_depend_on_how_the_input_is_cut() {
        let input = sine(44_100, 44_100, 1_000.0);
        let whole = convert(&input, input.len(), 44_100, 48_000);
        for chunks in [1, 7, 441, 2_205, 10_000] {
            let cut = convert(&input, chunks, 44_100, 48_000);
            assert_eq!(whole, cut, "chunks of {chunks}");
        }
    }

    #[test]
    fn downsampling_is_chunk_independent_and_rejects_aliases() {
        for (rate, stop_hz) in [(8_000, 6_000.0), (16_000, 11_000.0), (32_000, 19_000.0)] {
            let pass = sine(4_410, 44_100, 1_000.0);
            let continuous = convert(&pass, pass.len(), 44_100, rate);
            assert_eq!(continuous.len(), rate as usize / 10);
            for chunk in [1, 3, 7, 43] {
                assert_eq!(convert(&pass, chunk, 44_100, rate), continuous);
            }
            let reference = sine(continuous.len(), rate, 1_000.0);
            for (actual, expected) in continuous[100..continuous.len() - 100]
                .iter()
                .zip(&reference[100..])
            {
                assert!((actual - expected).abs() < 0.001);
            }
            let stop = sine(4_410, 44_100, stop_hz);
            let output = convert(&stop, 3, 44_100, rate);
            assert!(output[100..output.len() - 100]
                .iter()
                .all(|value| value.abs() < 0.0003));
        }
    }

    #[test]
    fn a_continuous_sine_stays_below_minus_70_dbfs_of_error_at_48_khz() {
        let input = sine(44_100, 44_100, 1_000.0);
        let out = convert(&input, 441, 44_100, 48_000);
        // Longueur : une seconde, à une trame près.
        assert!((out.len() as i64 - 48_000).abs() <= 2, "{}", out.len());
        let reference = sine(out.len(), 48_000, 1_000.0);
        // La première trame vient de la trame nulle de départ : ignorer les bords.
        let worst = out[8..out.len() - 8]
            .iter()
            .zip(&reference[8..])
            .map(|(a, b)| (a - b).abs())
            .fold(0.0_f32, f32::max);
        let db = 20.0 * f64::from(worst).max(1e-12).log10();
        assert!(db < -70.0, "{db} dBFS");
    }

    #[test]
    fn the_same_rate_is_the_identity_apart_from_the_start_delay() {
        let input = sine(1_000, 44_100, 440.0);
        let out = convert(&input, 100, 44_100, 44_100);
        assert_eq!(&out[..1_000], &input[..]);
    }
}
