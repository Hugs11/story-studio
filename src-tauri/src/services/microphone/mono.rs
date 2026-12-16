//! Réduction d'une trame de capture à un échantillon mono 16 bits.
//!
//! Aucun traitement du son : la valeur d'une trame est la moyenne de ses canaux, et
//! rien d'autre. L'indicateur de crête est relevé avant cette moyenne et le bornage.
//! Le rappel audio n'alloue pas et travaille par blocs sur la pile.
use super::ring::{CapturedFrame, SampleRing};
use cpal::{FromSample, SampleFormat, SizedSample};

const BLOCK_FRAMES: usize = 512;
// Pleine échelle (0 dBFS), avec une marge de 0,009 dB pour les formats
// entiers dont le maximum positif se convertit juste sous +1.
const CLIP_LEVEL: f32 = 0.999;

/// Moyenne des canaux d'une trame, ramenée à l'échelle 16 bits.
fn to_i16(mean: f32) -> i16 {
    (mean * 32768.0).round().clamp(-32768.0, 32767.0) as i16
}

/// Convertit des échantillons entrelacés (`channels` par trame) en mono 16 bits et les
/// pousse dans `ring`. Renvoie faux si le tampon a débordé. Une fin de tampon qui ne
/// forme pas une trame entière est ignorée.
pub(crate) fn push_mono<T>(data: &[T], channels: usize, ring: &SampleRing) -> bool
where
    T: SizedSample,
    f32: FromSample<T>,
{
    let channels = channels.max(1);
    // En 8 bits, le dernier code positif vaut seulement 127/128.
    let positive_clip_level = match T::FORMAT {
        SampleFormat::I8 | SampleFormat::U8 => 127.0 / 128.0,
        _ => CLIP_LEVEL,
    };
    let mut block = [CapturedFrame::default(); BLOCK_FRAMES];
    let mut filled = 0;
    for frame in data.chunks_exact(channels) {
        let mut clipped = false;
        let sum: f32 = frame
            .iter()
            .map(|sample| {
                let raw = sample.to_sample::<f32>();
                clipped |= raw >= positive_clip_level || raw <= -CLIP_LEVEL;
                raw
            })
            .sum();
        block[filled] = CapturedFrame {
            pcm: to_i16(sum / channels as f32),
            clipped,
        };
        filled += 1;
        if filled == BLOCK_FRAMES {
            if !ring.push_captured(block.iter().copied()) {
                return false;
            }
            filled = 0;
        }
    }
    filled == 0 || ring.push_captured(block[..filled].iter().copied())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn drain(ring: &SampleRing) -> Vec<i16> {
        let mut out = vec![0_i16; 4096];
        let count = ring.pop_into(&mut out);
        out.truncate(count);
        out
    }

    #[test]
    fn stereo_is_the_mean_of_its_channels() {
        let ring = SampleRing::new(64);
        let data: [i16; 6] = [1000, 3000, -2000, 2000, 32767, 32767];
        assert!(push_mono(&data, 2, &ring));
        assert_eq!(drain(&ring), vec![2000, 0, 32767]);
    }

    #[test]
    fn mono_passes_through_unchanged() {
        let ring = SampleRing::new(64);
        let data: [i16; 4] = [-32768, -1, 0, 12345];
        assert!(push_mono(&data, 1, &ring));
        assert_eq!(drain(&ring), data.to_vec());
    }

    #[test]
    fn float_samples_are_scaled_and_clamped() {
        let ring = SampleRing::new(64);
        let data: [f32; 6] = [0.5, 0.5, 1.5, 1.5, -1.0, -1.0];
        assert!(push_mono(&data, 2, &ring));
        assert_eq!(drain(&ring), vec![16384, 32767, -32768]);
    }

    #[test]
    fn clipping_is_measured_on_each_channel_before_downmix_and_clamping() {
        let ring = SampleRing::new(64);
        let data: [f32; 8] = [1.1, -1.1, 0.9989, 0.9989, 0.999, 0.0, -0.999, 0.0];
        assert!(push_mono(&data, 2, &ring));
        let mut pcm = [0; 4];
        let mut clipped = Vec::new();
        assert_eq!(ring.pop_captured(&mut pcm, |flag| clipped.push(flag)), 4);
        assert_eq!(pcm[0], 0);
        assert_eq!(clipped, [true, false, true, true]);
    }

    #[test]
    fn the_positive_eight_bit_limit_is_full_scale() {
        let ring = SampleRing::new(4);
        assert!(push_mono(&[i8::MIN, 126, i8::MAX], 1, &ring));
        let mut pcm = [0; 3];
        let mut clipped = Vec::new();
        assert_eq!(ring.pop_captured(&mut pcm, |flag| clipped.push(flag)), 3);
        assert_eq!(clipped, [true, false, true]);
    }

    #[test]
    fn unsigned_samples_are_centred() {
        let ring = SampleRing::new(64);
        let data: [u16; 3] = [32768, 0, 65535];
        assert!(push_mono(&data, 1, &ring));
        assert_eq!(drain(&ring), vec![0, -32768, 32767]);
    }

    #[test]
    fn signed_24_and_64_bit_samples_are_scaled_to_i16() {
        let ring = SampleRing::new(16);
        let i24 = [
            cpal::I24::new(-(1 << 23)).unwrap(),
            cpal::I24::new(0).unwrap(),
            cpal::I24::new(1 << 22).unwrap(),
            cpal::I24::new((1 << 23) - 1).unwrap(),
        ];
        let i64 = [i64::MIN, 0, 1 << 62, i64::MAX];
        assert!(push_mono(&i24, 1, &ring));
        assert!(push_mono(&i64, 1, &ring));
        assert_eq!(
            drain(&ring),
            [-32768, 0, 16384, 32767, -32768, 0, 16384, 32767]
        );
    }

    #[test]
    fn an_incomplete_trailing_frame_is_ignored() {
        let ring = SampleRing::new(64);
        let data: [i16; 5] = [10, 20, 30, 40, 99];
        assert!(push_mono(&data, 2, &ring));
        assert_eq!(drain(&ring), vec![15, 35]);
    }

    #[test]
    fn long_callbacks_span_several_blocks() {
        let ring = SampleRing::new(4096);
        let data: Vec<i16> = (0..1500).map(|v| v as i16).collect();
        assert!(push_mono(&data, 1, &ring));
        assert_eq!(drain(&ring), data);
    }

    #[test]
    fn a_full_ring_reports_the_overflow() {
        let ring = SampleRing::new(10);
        let data = vec![1_i16; 20];
        assert!(!push_mono(&data, 1, &ring));
        assert!(ring.overflowed());
    }
}
