//! Pics de forme d'onde : un min/max par fenêtre de 20 ms, calculés par ffmpeg
//! hors de la WebView. Le décodage se fait en PCM 16 bits à 22 050 Hz, deux
//! canaux ; l'enveloppe garde le plus bas et le plus haut des deux canaux (un
//! mélange mono annulerait un signal en opposition de phase). 22 050 Hz donne
//! exactement 441 échantillons par fenêtre de 20 ms.
mod cache;
mod compute;

pub(crate) use cache::{PeaksCache, SourceStamp};
pub(crate) use compute::compute_peaks;
#[cfg(test)]
pub(crate) use compute::BEFORE_READ;

/// Fréquence de décodage des pics.
pub(crate) const PEAK_SAMPLE_RATE: u32 = 22_050;
/// Échantillons par fenêtre (20 ms à `PEAK_SAMPLE_RATE`).
pub(crate) const WINDOW_SAMPLES: u32 = 441;

const MAGIC: &[u8; 4] = b"SSPK";
const VERSION: u32 = 1;
/// En-tête : magie, version, fréquence, taille de fenêtre, échantillons, fenêtres.
pub(crate) const HEADER_LEN: usize = 28;

/// Pics d'un fichier. `windows` alterne min et max (échantillons 16 bits bruts).
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct Peaks {
    pub sample_rate: u32,
    pub window_samples: u32,
    /// Nombre exact d'échantillons décodés par canal : la durée vaut
    /// `total_samples / sample_rate`.
    pub total_samples: u64,
    pub windows: Vec<i16>,
}

impl Peaks {
    /// Octets little-endian transmis à la WebView et conservés en cache :
    /// l'en-tête de `HEADER_LEN` octets puis un couple (min, max) i16 par fenêtre.
    pub(crate) fn encode(&self) -> Vec<u8> {
        let mut bytes = Vec::with_capacity(HEADER_LEN + self.windows.len() * 2);
        bytes.extend_from_slice(MAGIC);
        bytes.extend_from_slice(&VERSION.to_le_bytes());
        bytes.extend_from_slice(&self.sample_rate.to_le_bytes());
        bytes.extend_from_slice(&self.window_samples.to_le_bytes());
        bytes.extend_from_slice(&self.total_samples.to_le_bytes());
        bytes.extend_from_slice(&((self.windows.len() / 2) as u32).to_le_bytes());
        for value in &self.windows {
            bytes.extend_from_slice(&value.to_le_bytes());
        }
        bytes
    }

    /// Vrai si les octets ont la forme produite par `encode` (sans les décoder).
    pub(crate) fn is_valid(bytes: &[u8]) -> bool {
        if bytes.len() < HEADER_LEN || &bytes[0..4] != MAGIC {
            return false;
        }
        let u32_at = |at: usize| u32::from_le_bytes(bytes[at..at + 4].try_into().unwrap());
        u32_at(4) == VERSION && bytes.len() == HEADER_LEN + u32_at(24) as usize * 4
    }

    #[cfg(test)]
    /// Relit des octets produits par `encode` ; `None` si le contenu est
    /// tronqué, d'une autre version ou incohérent.
    pub(crate) fn decode(bytes: &[u8]) -> Option<Self> {
        if !Self::is_valid(bytes) {
            return None;
        }
        let u32_at = |at: usize| u32::from_le_bytes(bytes[at..at + 4].try_into().unwrap());
        let total_samples = u64::from_le_bytes(bytes[16..24].try_into().unwrap());
        let windows = bytes[HEADER_LEN..]
            .chunks_exact(2)
            .map(|pair| i16::from_le_bytes([pair[0], pair[1]]))
            .collect();
        Some(Self {
            sample_rate: u32_at(8),
            window_samples: u32_at(12),
            total_samples,
            windows,
        })
    }
}

/// Accumulateur de flux PCM s16le stéréo entrelacé : un min/max par fenêtre,
/// la dernière fenêtre pouvant être partielle.
pub(crate) struct PeakAccumulator {
    window_samples: u32,
    in_window: u32,
    min: i16,
    max: i16,
    total_samples: u64,
    windows: Vec<i16>,
    carry: Vec<u8>,
}

impl PeakAccumulator {
    pub(crate) fn new(window_samples: u32) -> Self {
        Self {
            window_samples,
            in_window: 0,
            min: i16::MAX,
            max: i16::MIN,
            total_samples: 0,
            windows: Vec::new(),
            carry: Vec::new(),
        }
    }

    pub(crate) fn push(&mut self, chunk: &[u8]) {
        let owned;
        let bytes = if self.carry.is_empty() {
            chunk
        } else {
            let mut joined = std::mem::take(&mut self.carry);
            joined.extend_from_slice(chunk);
            owned = joined;
            &owned[..]
        };
        let usable = bytes.len() - bytes.len() % 4;
        for frame in bytes[..usable].chunks_exact(4) {
            let left = i16::from_le_bytes([frame[0], frame[1]]);
            let right = i16::from_le_bytes([frame[2], frame[3]]);
            self.min = self.min.min(left).min(right);
            self.max = self.max.max(left).max(right);
            self.in_window += 1;
            self.total_samples += 1;
            if self.in_window == self.window_samples {
                self.close_window();
            }
        }
        self.carry = bytes[usable..].to_vec();
    }

    fn close_window(&mut self) {
        self.windows.push(self.min);
        self.windows.push(self.max);
        self.in_window = 0;
        self.min = i16::MAX;
        self.max = i16::MIN;
    }

    pub(crate) fn finish(mut self, sample_rate: u32) -> Peaks {
        if self.in_window > 0 {
            self.close_window();
        }
        Peaks {
            sample_rate,
            window_samples: self.window_samples,
            total_samples: self.total_samples,
            windows: self.windows,
        }
    }
}

#[cfg(test)]
mod tests;
