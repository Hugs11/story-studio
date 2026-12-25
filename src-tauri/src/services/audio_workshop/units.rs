//! Unités de la ligne de temps : trames entières à `TIMELINE_RATE`, intervalles
//! `[début, fin)`.

use std::fmt;

/// Fréquence de la ligne de temps, inscrite dans chaque recette. Constante unique.
pub(crate) const TIMELINE_RATE: u32 = 44_100;

/// Plus grand entier exact en JavaScript (2^53 - 1). Toute valeur de la recette
/// au-delà serait corrompue au passage JSON vers l'interface.
pub(crate) const MAX_JS_SAFE_INTEGER: u64 = 9_007_199_254_740_991;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum UnitsError {
    /// Fréquence native nulle.
    ZeroRate,
    /// Résultat au-delà de `MAX_JS_SAFE_INTEGER` (ou de `u64`).
    Overflow,
}

impl fmt::Display for UnitsError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::ZeroRate => f.write_str("native sample rate is zero"),
            Self::Overflow => f.write_str("frame count exceeds the exact integer limit"),
        }
    }
}

impl std::error::Error for UnitsError {}

/// Position absolue : indice natif `n` à `native_rate` Hz vers la ligne de temps.
/// Arrondi au plus proche, demi vers le haut, de `n × TIMELINE_RATE / native_rate`
/// (intermédiaire `u128`).
pub(crate) fn native_to_timeline(n: u64, native_rate: u32) -> Result<u64, UnitsError> {
    if native_rate == 0 {
        return Err(UnitsError::ZeroRate);
    }
    let rate = u128::from(native_rate);
    // floor((2·n·R + Fs) / (2·Fs)) = round-half-up(n·R / Fs)
    let numerator = 2 * u128::from(n) * u128::from(TIMELINE_RATE) + rate;
    let frames = numerator / (2 * rate);
    match u64::try_from(frames) {
        Ok(v) if v <= MAX_JS_SAFE_INTEGER => Ok(v),
        _ => Err(UnitsError::Overflow),
    }
}
