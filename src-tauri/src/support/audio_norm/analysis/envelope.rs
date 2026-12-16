//! Enveloppe RMS gardée en 8 octets par fenêtre.
//!
//! Le temps est celui **tel qu'imprimé** par `ametadata` : `%.6g`, six chiffres
//! significatifs, donc jusqu'à sept décimales avant 0,1 s (`0.0464399`) et un
//! entier en microsecondes n'y suffit pas. Il est gardé en nanosecondes entières
//! (base `i64` puis écarts `i32`, jusqu'à 2,1 s entre deux fenêtres) ; le RMS est
//! en micro-dB entiers, `i32::MIN` pour −∞. Dès qu'une fenêtre ne s'y réduit pas
//! **au bit près** (jeton qui n'est pas un nombre, plus de neuf décimales, écart
//! qui déborde, `-0`, `+inf`), toute l'enveloppe est gardée en `f64`.

use crate::support::audio_norm::parse_rms_envelope;

use super::cache::codec::{Reader, Writer};

/// Enveloppe `(temps, RMS dB)` relue de `ametadata=print`.
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct CompactEnvelope {
    repr: Repr,
}

#[derive(Debug, Clone, PartialEq)]
enum Repr {
    /// Temps en nanosecondes (base puis écarts) et RMS en micro-dB.
    Compact {
        base_ns: i64,
        windows: Vec<(i32, i32)>,
    },
    /// Repli exact : les paires telles que le lecteur d'aujourd'hui les rend.
    Wide(Vec<(f64, f64)>),
}

/// Sentinelle du RMS −∞ (silence numérique, `nan` lu comme −∞).
const MINUS_INFINITY: i32 = i32::MIN;

impl CompactEnvelope {
    /// Relit le `stderr` de la passe A comme `parse_rms_envelope`, puis réduit.
    pub(crate) fn parse(stderr: &str) -> Self {
        Self::from_pairs(&parse_rms_envelope(stderr))
    }

    pub(crate) fn from_pairs(pairs: &[(f64, f64)]) -> Self {
        let repr = match compact(pairs) {
            Some((base_ns, windows)) => Repr::Compact { base_ns, windows },
            None => Repr::Wide(pairs.to_vec()),
        };
        Self { repr }
    }

    /// Les paires, égales au bit à ce que rend `parse_rms_envelope`.
    pub(crate) fn pairs(&self) -> Vec<(f64, f64)> {
        match &self.repr {
            Repr::Wide(pairs) => pairs.clone(),
            Repr::Compact { base_ns, windows } => {
                let mut time_ns = *base_ns;
                windows
                    .iter()
                    .map(|(step, db)| {
                        time_ns += i64::from(*step);
                        let rms = if *db == MINUS_INFINITY {
                            f64::NEG_INFINITY
                        } else {
                            f64::from(*db) / 1e6
                        };
                        (time_ns as f64 / 1e9, rms)
                    })
                    .collect()
            }
        }
    }

    #[cfg(test)]
    pub(crate) fn is_compact(&self) -> bool {
        matches!(self.repr, Repr::Compact { .. })
    }

    #[cfg(test)]
    pub(crate) fn len(&self) -> usize {
        match &self.repr {
            Repr::Compact { windows, .. } => windows.len(),
            Repr::Wide(pairs) => pairs.len(),
        }
    }

    /// Écriture disque : la représentation telle quelle (compacte ou large),
    /// pour qu'une relecture soit égale à l'enveloppe gardée.
    pub(super) fn encode(&self, out: &mut Writer) -> Option<()> {
        match &self.repr {
            Repr::Compact { base_ns, windows } => {
                out.u8(0);
                out.i64(*base_ns);
                out.len(windows.len())?;
                for (step, db) in windows {
                    out.i32(*step);
                    out.i32(*db);
                }
            }
            Repr::Wide(pairs) => {
                out.u8(1);
                out.len(pairs.len())?;
                for (time, rms) in pairs {
                    out.f64(*time);
                    out.f64(*rms);
                }
            }
        }
        Some(())
    }

    pub(super) fn decode(input: &mut Reader<'_>) -> Option<Self> {
        let repr = match input.u8()? {
            0 => {
                let base_ns = input.i64()?;
                let count = input.len(8)?;
                let mut windows = Vec::with_capacity(count);
                for _ in 0..count {
                    windows.push((input.i32()?, input.i32()?));
                }
                Repr::Compact { base_ns, windows }
            }
            1 => {
                let count = input.len(16)?;
                let mut pairs = Vec::with_capacity(count);
                for _ in 0..count {
                    pairs.push((input.f64()?, input.f64()?));
                }
                Repr::Wide(pairs)
            }
            _ => return None,
        };
        Some(Self { repr })
    }

    /// Encombrement estimé, pour la borne du cache.
    pub(crate) fn weight(&self) -> usize {
        std::mem::size_of::<Self>()
            + match &self.repr {
                Repr::Compact { windows, .. } => windows.len() * std::mem::size_of::<(i32, i32)>(),
                Repr::Wide(pairs) => pairs.len() * std::mem::size_of::<(f64, f64)>(),
            }
    }
}

/// `None` dès qu'une fenêtre ne se réduit pas exactement.
fn compact(pairs: &[(f64, f64)]) -> Option<(i64, Vec<(i32, i32)>)> {
    let mut windows = Vec::with_capacity(pairs.len());
    let mut base_ns = 0_i64;
    let mut previous_ns = 0_i64;
    for (index, (time, rms)) in pairs.iter().enumerate() {
        let time_ns = nanos_of(*time)?;
        let db = micro_db_of(*rms)?;
        if index == 0 {
            base_ns = time_ns;
            previous_ns = time_ns;
        }
        let step = i32::try_from(time_ns - previous_ns).ok()?;
        windows.push((step, db));
        previous_ns = time_ns;
    }
    Some((base_ns, windows))
}

/// Le temps en nanosecondes entières, si `(ns as f64) / 1e9` rend exactement
/// ce `f64` : c'est l'arrondi correct du décimal imprimé, donc ce que donne
/// `token.parse::<f64>()`.
fn nanos_of(time: f64) -> Option<i64> {
    if !time.is_finite() {
        return None;
    }
    let nanos = (time * 1e9).round();
    if nanos.abs() >= 9.0e15 {
        return None;
    }
    let nanos = nanos as i64;
    ((nanos as f64 / 1e9).to_bits() == time.to_bits()).then_some(nanos)
}

fn micro_db_of(rms: f64) -> Option<i32> {
    if rms == f64::NEG_INFINITY {
        return Some(MINUS_INFINITY);
    }
    if !rms.is_finite() {
        return None;
    }
    let micro_db = (rms * 1e6).round();
    if micro_db.abs() >= f64::from(i32::MAX) {
        return None;
    }
    let micro_db = micro_db as i32;
    ((f64::from(micro_db) / 1e6).to_bits() == rms.to_bits()).then_some(micro_db)
}
