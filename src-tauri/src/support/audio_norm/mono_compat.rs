//! Décision mono pure, sans processus ni effet sur les octets du pack.

use crate::support::user_message::codes;

/// Une fenêtre est active si son meilleur canal dépasse ce niveau efficace.
pub(crate) const MONO_ACTIVE_FLOOR_DBFS: f64 = -50.0;
/// Une fenêtre est annulée quand son indice Δ_w atteint ce seuil.
pub(crate) const MONO_CANCELLED_WINDOW_DB: f64 = 20.0;
/// Perte du mono du pack à partir de laquelle le son « disparaît » (avec l'écart de crêtes).
pub(crate) const MONO_VANISH_DELTA_DB: f64 = 20.0;
pub(crate) const MONO_VANISH_CREST_GAP_DB: f64 = 20.0;
/// Le repli est permis seulement s'il ne perd nulle part plus que ce seuil (Φ_w).
pub(crate) const MONO_FOLD_MAX_PHI_DB: f64 = 3.0;
pub(crate) const MONO_FOLD_MIN_CANCELLED_SHARE: f64 = 0.9;
/// Part de M qui n'est pas une copie de S, rapportée à S, au-delà de laquelle le repli efface un contenu.
pub(crate) const MONO_FOLD_MAX_RESIDUAL_DB: f64 = -40.0;
/// Plancher absolu du résidu (puissance, −70 dBFS) : le dither indépendant des passages calmes.
pub(crate) const MONO_FOLD_RESIDUAL_FLOOR: f64 = 1e-7;
pub(crate) const MONO_DROPOUT_SECONDS: f64 = 2.0;
/// Sous cette durée active totale, la part annulée remplace la durée annulée.
pub(crate) const MONO_DROPOUT_SHORT_TOTAL_SECONDS: f64 = 4.0;
pub(crate) const MONO_DROPOUT_SHORT_SHARE: f64 = 0.5;
pub(crate) const MONO_CANCELLATION_DELTA_DB: f64 = 3.0;

pub(crate) const NOTICE_MONO_VANISHES: &str = codes::AUDIO_MONO_VANISHES;
pub(crate) const NOTICE_MONO_DROPOUTS: &str = codes::AUDIO_MONO_DROPOUTS;
pub(crate) const NOTICE_MONO_CANCELLATION: &str = codes::AUDIO_MONO_CANCELLATION;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum MonoVerdict {
    /// Source mono, ou rien d'audible, ou stéréo simplement large : rien à dire.
    Unaffected,
    /// Mesure impossible ou illisible : aucun avis, loi d'aujourd'hui.
    Unknown,
    /// Même contenu en polarité opposée, que le repli (G−D)/2 sauverait sans rien effacer.
    Fold,
    /// Le mono du pack est presque muet ; aucun repli sûr.
    Vanishes,
    /// Des passages disparaissent en mono.
    Dropouts,
    /// Le mono du pack perd nettement du volume.
    Cancellation,
}

impl MonoVerdict {
    /// Code de l'avis montré après sélection de la loi du plan.
    pub(crate) fn notice_code(self) -> Option<&'static str> {
        match self {
            MonoVerdict::Fold => Some(codes::AUDIO_MONO_FOLDED),
            MonoVerdict::Vanishes => Some(NOTICE_MONO_VANISHES),
            MonoVerdict::Dropouts => Some(NOTICE_MONO_DROPOUTS),
            MonoVerdict::Cancellation => Some(NOTICE_MONO_CANCELLATION),
            MonoVerdict::Unaffected | MonoVerdict::Unknown => None,
        }
    }

    /// La cause du faible niveau est l'annulation des canaux : les avis de niveau
    /// (« silencieux », « presque muet ») du même son diraient une cause fausse.
    pub(crate) fn replaces_level_notices(self) -> bool {
        matches!(self, MonoVerdict::Vanishes)
    }
}

/// Puissances efficaces (linéaires, pleine échelle = 1) d'une fenêtre, et crêtes en dB.
#[derive(Debug, Clone, Copy, PartialEq)]
pub(crate) struct WindowStats {
    pub seconds: f64,
    pub p_g: f64,
    pub p_d: f64,
    pub p_m: f64,
    pub p_s: f64,
    pub peak_g_db: f64,
    pub peak_d_db: f64,
    pub peak_m_db: f64,
}

impl WindowStats {
    fn active(&self) -> bool {
        let best = self.p_g.max(self.p_d);
        best > 0.0 && 10.0 * best.log10() > MONO_ACTIVE_FLOOR_DBFS
    }

    /// ⟨M,S⟩ = (P_G − P_D) / 4, par l'identité M·S = (G² − D²) / 4.
    pub(crate) fn cross_ms(&self) -> f64 {
        (self.p_g - self.p_d) / 4.0
    }

    /// Part de M qui n'est pas une copie de S : ce que le repli effacerait. `None` si P_S = 0.
    pub(crate) fn central_residual(&self) -> Option<f64> {
        (self.p_s > 0.0).then(|| {
            let cross = self.cross_ms();
            (self.p_m - cross * cross / self.p_s).max(0.0)
        })
    }

    /// Δ_w : monte seulement quand le mono du pack s'annule (−3 au centre, 0 canal muet ou décorrélé).
    fn delta_db(&self) -> f64 {
        ratio_db(self.p_g + self.p_d, 4.0 * self.p_m)
    }

    /// Φ_w : le même indice pour la loi de repli.
    fn phi_db(&self) -> f64 {
        ratio_db(self.p_g + self.p_d, 4.0 * self.p_s)
    }

    /// Le résidu est-il sous S de 40 dB, ou sous le plancher absolu ?
    fn residual_acceptable(&self) -> bool {
        self.central_residual().is_some_and(|residual| {
            residual
                <= (self.p_s * db_to_power(MONO_FOLD_MAX_RESIDUAL_DB)).max(MONO_FOLD_RESIDUAL_FLOOR)
        })
    }
}

fn db_to_power(db: f64) -> f64 {
    10f64.powf(db / 10.0)
}

fn ratio_db(numerator: f64, denominator: f64) -> f64 {
    if denominator <= 0.0 {
        if numerator > 0.0 {
            f64::INFINITY
        } else {
            0.0
        }
    } else {
        10.0 * (numerator / denominator).log10()
    }
}

/// Les grandeurs qui fondent le verdict, exposées même quand `Fold` n'agit pas.
#[derive(Debug, Clone, Copy, PartialEq)]
pub(crate) struct MonoMetrics {
    pub delta_g_db: f64,
    pub active_seconds: f64,
    pub cancelled_seconds: f64,
    pub cancelled_share: f64,
    pub crest_gap_db: f64,
    /// Φ_w maximal sur les fenêtres actives.
    pub phi_max_db: f64,
    /// Pire résidu central (dB sous S) sur les fenêtres actives ; `+∞` si une fenêtre active a P_S = 0.
    pub residual_max_db: f64,
    /// Toutes les fenêtres actives respectent la condition de résidu du repli.
    pub residual_acceptable: bool,
    /// Δ_w maximal sur les fenêtres actives (le pire passage).
    pub delta_w_max_db: f64,
    /// ρ(M,S) sur les fenêtres actives, pondéré par la durée (0 si M ou S est nul) : M et S décorrélés
    /// veulent dire un contenu central indépendant de la différence entre les canaux.
    pub ms_correlation: f64,
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub(crate) struct MonoAssessment {
    pub verdict: MonoVerdict,
    pub metrics: Option<MonoMetrics>,
}

impl MonoAssessment {
    pub(crate) const UNAFFECTED: Self = Self {
        verdict: MonoVerdict::Unaffected,
        metrics: None,
    };
    pub(crate) const UNKNOWN: Self = Self {
        verdict: MonoVerdict::Unknown,
        metrics: None,
    };
}

/// Décision pure, fenêtre par fenêtre. `channels` est le nombre de canaux de la source (`None` : inconnu).
pub(crate) fn decide(windows: &[WindowStats], channels: Option<u32>) -> MonoAssessment {
    if channels == Some(1) {
        return MonoAssessment::UNAFFECTED;
    }
    let active: Vec<&WindowStats> = windows.iter().filter(|w| w.active()).collect();
    if active.is_empty() {
        return MonoAssessment::UNAFFECTED;
    }
    let active_seconds: f64 = active.iter().map(|w| w.seconds).sum();
    let weighted = |value: fn(&WindowStats) -> f64| -> f64 {
        active.iter().map(|w| w.seconds * value(w)).sum()
    };
    let delta_g_db = ratio_db(weighted(|w| w.p_g + w.p_d), 4.0 * weighted(|w| w.p_m));
    let cancelled_seconds: f64 = active
        .iter()
        .filter(|w| w.delta_db() >= MONO_CANCELLED_WINDOW_DB)
        .map(|w| w.seconds)
        .sum();
    let cancelled_share = cancelled_seconds / active_seconds;
    let best_peak = windows
        .iter()
        .map(|w| w.peak_g_db.max(w.peak_d_db))
        .fold(f64::NEG_INFINITY, f64::max);
    let m_peak = windows
        .iter()
        .map(|w| w.peak_m_db)
        .fold(f64::NEG_INFINITY, f64::max);
    let crest_gap_db = if m_peak == f64::NEG_INFINITY {
        f64::INFINITY
    } else {
        best_peak - m_peak
    };
    let phi_max_db = active
        .iter()
        .map(|w| w.phi_db())
        .fold(f64::NEG_INFINITY, f64::max);
    let residual_max_db = active
        .iter()
        .map(|w| match w.central_residual() {
            Some(residual) => ratio_db(residual, w.p_s),
            None => f64::INFINITY,
        })
        .fold(f64::NEG_INFINITY, f64::max);
    let residual_acceptable = active.iter().all(|w| w.residual_acceptable());
    let delta_w_max_db = active
        .iter()
        .map(|w| w.delta_db())
        .fold(f64::NEG_INFINITY, f64::max);
    let (cross, energy_m, energy_s) = (
        weighted(|w| w.cross_ms()),
        weighted(|w| w.p_m),
        weighted(|w| w.p_s),
    );
    let ms_correlation = if energy_m > 0.0 && energy_s > 0.0 {
        cross / (energy_m * energy_s).sqrt()
    } else {
        0.0
    };
    let metrics = MonoMetrics {
        delta_g_db,
        active_seconds,
        cancelled_seconds,
        cancelled_share,
        crest_gap_db,
        phi_max_db,
        residual_max_db,
        residual_acceptable,
        delta_w_max_db,
        ms_correlation,
    };

    let vanishes = delta_g_db >= MONO_VANISH_DELTA_DB && crest_gap_db >= MONO_VANISH_CREST_GAP_DB;
    let verdict = if vanishes
        && channels == Some(2)
        && cancelled_share >= MONO_FOLD_MIN_CANCELLED_SHARE
        && phi_max_db < MONO_FOLD_MAX_PHI_DB
        && residual_acceptable
    {
        MonoVerdict::Fold
    } else if vanishes {
        MonoVerdict::Vanishes
    } else if cancelled_seconds >= MONO_DROPOUT_SECONDS
        || (active_seconds < MONO_DROPOUT_SHORT_TOTAL_SECONDS
            && cancelled_share >= MONO_DROPOUT_SHORT_SHARE)
    {
        MonoVerdict::Dropouts
    } else if delta_g_db >= MONO_CANCELLATION_DELTA_DB {
        MonoVerdict::Cancellation
    } else {
        MonoVerdict::Unaffected
    };
    MonoAssessment {
        verdict,
        metrics: Some(metrics),
    }
}

#[cfg(test)]
mod tests;
