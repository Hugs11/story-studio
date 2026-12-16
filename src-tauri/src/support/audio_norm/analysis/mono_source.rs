//! Preuve mono en lecture seule sur l'instantané immuable fourni par l'appelant.
//! WAV : en-tête structuré, sans lire les échantillons ; MP3 : trames en flux.
//! Une source vivante conserve la branche PCM native, sans preuve préalable.

use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::path::Path;

pub(super) fn can_skip_native(source: &Path, rank: Option<u32>, immutable: bool) -> bool {
    immutable && rank.unwrap_or(0) == 0 && proven_mono(source)
}

pub(super) fn proven_mono(path: &Path) -> bool {
    wav_pcm_mono(path).unwrap_or(false)
        || crate::native_pack::mpeg_audio_span(path)
            .ok()
            .flatten()
            .is_some()
}

fn wav_pcm_mono(path: &Path) -> std::io::Result<bool> {
    let mut file = File::open(path)?;
    let len = file.metadata()?.len();
    let mut head = [0; 12];
    file.read_exact(&mut head)?;
    if &head[..4] != b"RIFF" || &head[8..] != b"WAVE" {
        return Ok(false);
    }
    let end = 8 + u64::from(u32::from_le_bytes(head[4..8].try_into().unwrap()));
    // Ne pas interpréter des morceaux hors RIFF ou des formats concurrents.
    if end != len {
        return Ok(false);
    }
    let mut position = 12;
    let mut mono = false;
    let mut data = false;
    while position + 8 <= end {
        let mut chunk = [0; 8];
        file.read_exact(&mut chunk)?;
        let size = u64::from(u32::from_le_bytes(chunk[4..].try_into().unwrap()));
        let next = position + 8 + size + size % 2;
        if next > end {
            return Ok(false);
        }
        if &chunk[..4] == b"fmt " {
            if mono || data || size < 16 {
                return Ok(false);
            }
            let mut fmt = [0; 16];
            file.read_exact(&mut fmt)?;
            let word = |at| u16::from_le_bytes([fmt[at], fmt[at + 1]]);
            let rate = u32::from_le_bytes(fmt[4..8].try_into().unwrap());
            let bytes_per_second = u32::from_le_bytes(fmt[8..12].try_into().unwrap());
            let bits = word(14);
            mono = word(0) == 1
                && word(2) == 1
                && matches!(bits, 8 | 16 | 24 | 32)
                && word(12) == bits / 8
                && rate > 0
                && rate.checked_mul(u32::from(word(12))) == Some(bytes_per_second);
            if !mono {
                return Ok(false);
            }
        } else if &chunk[..4] == b"data" {
            if !mono || data {
                return Ok(false);
            }
            data = true;
        }
        file.seek(SeekFrom::Start(next))?;
        position = next;
    }
    Ok(position == end && mono && data)
}
