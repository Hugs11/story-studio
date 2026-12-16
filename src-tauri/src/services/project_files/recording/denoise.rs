//! Nettoyage d'une prise mono à 48 kHz, une trame RNNoise à la fois.
use super::finalize::PcmProcessor;
use nnnoiseless::{DenoiseState, FRAME_SIZE};
use std::io;

pub(super) const RATE: u32 = 48_000;

pub(crate) struct Denoise {
    state: Box<DenoiseState<'static>>,
    input: [f32; FRAME_SIZE],
    filled: usize,
    previous_len: usize,
}

impl Denoise {
    pub(crate) fn new() -> Self {
        Self {
            state: DenoiseState::new(),
            input: [0.0; FRAME_SIZE],
            filled: 0,
            previous_len: 0,
        }
    }

    fn frame(&mut self, output: &mut Vec<i16>) -> io::Result<()> {
        let mut frame = [0.0; FRAME_SIZE];
        self.state.process_frame(&mut frame, &self.input);
        if frame.iter().any(|sample| !sample.is_finite()) {
            return Err(io::Error::other("RNNoise produced a non-finite sample"));
        }
        // La synthèse par recouvrement sort la trame précédente. Le premier
        // résultat précède le premier échantillon de la prise.
        output.extend(
            frame[..self.previous_len]
                .iter()
                .map(|sample| sample.round().clamp(i16::MIN as f32, i16::MAX as f32) as i16),
        );
        self.previous_len = self.filled;
        self.filled = 0;
        Ok(())
    }
}

impl PcmProcessor for Denoise {
    fn sample_rate(&self, _source_rate: u32) -> u32 {
        RATE
    }

    fn process(&mut self, mut input: &[i16], output: &mut Vec<i16>) -> io::Result<()> {
        while !input.is_empty() {
            let count = input.len().min(FRAME_SIZE - self.filled);
            for (slot, &sample) in self.input[self.filled..self.filled + count]
                .iter_mut()
                .zip(&input[..count])
            {
                *slot = f32::from(sample);
            }
            self.filled += count;
            input = &input[count..];
            if self.filled == FRAME_SIZE {
                self.frame(output)?;
            }
        }
        Ok(())
    }

    fn finish(&mut self, output: &mut Vec<i16>) -> io::Result<()> {
        if self.filled != 0 {
            self.input[self.filled..].fill(0.0);
            self.frame(output)?;
        }
        // Le silence libère la dernière trame, bornée à son nombre de vrais
        // échantillons par previous_len, y compris pour une prise < 10 ms.
        if self.previous_len != 0 {
            self.input.fill(0.0);
            self.frame(output)?;
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::f64::consts::TAU;

    fn tone(index: usize) -> i16 {
        (12_000.0 * (index as f64 * 440.0 * TAU / f64::from(RATE)).sin()) as i16
    }

    fn white_noise() -> impl Iterator<Item = i16> {
        let mut state = 42_u32;
        std::iter::from_fn(move || {
            state = state.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
            Some(((state >> 16) as i16) / 8)
        })
    }

    fn clean(input: &[i16]) -> Vec<i16> {
        let mut processor = Denoise::new();
        let mut output = Vec::new();
        for block in input.chunks(733) {
            processor.process(block, &mut output).unwrap();
        }
        processor.finish(&mut output).unwrap();
        output
    }

    fn energy(samples: &[i16]) -> f64 {
        samples
            .iter()
            .map(|&sample| f64::from(sample).powi(2))
            .sum()
    }

    #[test]
    fn preserves_rate_and_aligns_every_sample_including_the_partial_tail() {
        assert_eq!(Denoise::new().sample_rate(RATE), RATE);
        for len in [0, 1, 317, 480, 481, 960, 1709, 49_023] {
            let input: Vec<i16> = (0..len).map(tone).collect();
            let actual = clean(&input);
            assert_eq!(actual.len(), len);

            // Oracle direct : appels complets à la crate puis découpe temporelle.
            let mut padded: Vec<f32> = input.iter().copied().map(f32::from).collect();
            padded.resize((len.div_ceil(FRAME_SIZE) + 1) * FRAME_SIZE, 0.0);
            let mut expected = vec![0.0; padded.len()];
            let mut state = DenoiseState::new();
            for (src, dst) in padded
                .chunks_exact(FRAME_SIZE)
                .zip(expected.chunks_exact_mut(FRAME_SIZE))
            {
                state.process_frame(dst, src);
            }
            let expected: Vec<i16> = expected[FRAME_SIZE..FRAME_SIZE + len]
                .iter()
                .map(|sample| sample.round() as i16)
                .collect();
            assert_eq!(actual, expected, "{len} échantillons");
        }
    }

    #[test]
    fn suppresses_white_noise_and_preserves_the_tone() {
        let len = RATE as usize * 3 + 79;
        let noise: Vec<i16> = white_noise().take(len).collect();
        let sine: Vec<i16> = (0..len).map(tone).collect();

        let noise_ratio = energy(&clean(&noise)) / energy(&noise);
        let tone_ratio = energy(&clean(&sine)) / energy(&sine);
        assert!(
            noise_ratio < 0.70,
            "énergie résiduelle du bruit : {noise_ratio:.3}"
        );
        assert!(
            tone_ratio > 0.40,
            "énergie préservée de la sinusoïde : {tone_ratio:.3}"
        );
    }

    #[test]
    #[ignore = "mesure du temps de nettoyage de 10 min de PCM"]
    fn denoise_ten_minutes() {
        let block: Vec<i16> = white_noise()
            .take(RATE as usize)
            .enumerate()
            .map(|(i, noise)| tone(i) + noise)
            .collect();
        let mut denoise = Denoise::new();
        let mut output = Vec::with_capacity(block.len());
        let start = std::time::Instant::now();
        let mut samples = 0;
        for _ in 0..600 {
            output.clear();
            denoise.process(&block, &mut output).unwrap();
            samples += output.len();
        }
        output.clear();
        denoise.finish(&mut output).unwrap();
        assert_eq!(samples + output.len(), 600 * RATE as usize);
        eprintln!(
            "RNNoise 600 s @ {RATE} Hz : {:.3} s",
            start.elapsed().as_secs_f64()
        );
    }
}
