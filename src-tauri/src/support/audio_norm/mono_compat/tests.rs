//! Décision pure sur des fenêtres écrites à la main, lecture des sorties ffmpeg,
//! cache, puis témoins fabriqués par le vrai ffmpeg.
//!
//! Les attentes viennent des formules du plan, calculées à la main : pour un
//! même contenu D = k·G de puissance P, M a la puissance ((1+k)/2)²·P, S
//! ((1−k)/2)²·P, et Δ = 10·log10((1+k²)/(1+k)²) (k = −0,5 : 6,99 dB ; k = −0,9 :
//! 22,58 dB ; k = −1 : infini).
use super::*;

const FLOOR_EPSILON: f64 = 0.5;

fn db(value: f64) -> f64 {
    10.0 * value.log10()
}

/// Fenêtre d'un même contenu en D = k·G, de puissance `p` sur G.
fn correlated(seconds: f64, p: f64, k: f64) -> WindowStats {
    // Les crêtes suivent le niveau : −3 dBFS pour une puissance de 1, puis 10·log10(p).
    let amp = |gain: f64| 20.0 * gain.abs().log10() + db(p) - 3.0;
    WindowStats {
        seconds,
        p_g: p,
        p_d: k * k * p,
        p_m: ((1.0 + k) / 2.0).powi(2) * p,
        p_s: ((1.0 - k) / 2.0).powi(2) * p,
        peak_g_db: amp(1.0),
        peak_d_db: amp(k),
        peak_m_db: amp((1.0 + k) / 2.0),
    }
}

/// Fenêtre dont le mono perd exactement `delta_db` (G et D de puissance 1, S libre).
fn with_delta(seconds: f64, delta_db: f64, crest_gap_db: f64) -> WindowStats {
    WindowStats {
        seconds,
        p_g: 1.0,
        p_d: 1.0,
        p_m: 2.0 / (4.0 * 10f64.powf(delta_db / 10.0)),
        p_s: 1.0,
        peak_g_db: -3.0,
        peak_d_db: -3.0,
        peak_m_db: -3.0 - crest_gap_db,
    }
}

fn centered(seconds: f64, p: f64) -> WindowStats {
    correlated(seconds, p, 1.0)
}

fn one_channel(seconds: f64, p: f64) -> WindowStats {
    correlated(seconds, p, 0.0)
}

fn verdict(windows: &[WindowStats], channels: Option<u32>) -> MonoVerdict {
    decide(windows, channels).verdict
}

#[test]
fn the_formulas_of_the_plan_hold_on_hand_written_windows() {
    // k = −0,5 : le mono fidèle mais plus faible, Δ = 6,99 dB.
    let half = decide(&[correlated(10.0, 0.01, -0.5)], Some(2));
    let metrics = half.metrics.unwrap();
    assert!((metrics.delta_g_db - 6.99).abs() < 0.01, "{metrics:?}");
    assert_eq!(half.verdict, MonoVerdict::Cancellation);
    // k = −0,9 : 22,58 dB, le repli (G−D)/2 est sûr (Φ = −0,43 dB, résidu nul).
    let nine = decide(&[correlated(10.0, 0.01, -0.9)], Some(2));
    assert!((nine.metrics.unwrap().delta_g_db - 22.58).abs() < 0.01);
    assert_eq!(nine.verdict, MonoVerdict::Fold);
    // k = −1 : le mono s'annule, Δ infini.
    let opposite = decide(&[correlated(10.0, 0.01, -1.0)], Some(2));
    assert!(opposite.metrics.unwrap().delta_g_db.is_infinite());
    assert_eq!(opposite.verdict, MonoVerdict::Fold);
}

#[test]
fn cross_term_and_central_residual_follow_the_identities() {
    // G seul : M = S = x/2, ⟨M,S⟩ = 0,25 et M est une copie exacte de S : résidu nul.
    let left = one_channel(1.0, 1.0);
    assert!((left.cross_ms() - 0.25).abs() < 1e-12);
    assert!(left.central_residual().unwrap() < 1e-12);
    // D = 0,5·G : M = 0,75x, S = 0,25x, ⟨M,S⟩ = 0,1875, toujours une copie.
    let half = correlated(1.0, 1.0, 0.5);
    assert!((half.cross_ms() - 0.1875).abs() < 1e-12);
    assert!(half.central_residual().unwrap() < 1e-12);
    // Centre (S = 0) : le résidu n'est pas défini.
    assert!(centered(1.0, 1.0).central_residual().is_none());
    // M et S décorrélés : G = M + S, D = M − S, P_G = P_D, ⟨M,S⟩ = 0, résidu = P_M.
    let independent = WindowStats {
        seconds: 1.0,
        p_g: 0.0452,
        p_d: 0.0452,
        p_m: 0.0002,
        p_s: 0.09 / 2.0,
        peak_g_db: -3.0,
        peak_d_db: -3.0,
        peak_m_db: -40.0,
    };
    assert!(independent.cross_ms().abs() < 1e-12);
    assert!((independent.central_residual().unwrap() - 0.0002).abs() < 1e-12);
}

#[test]
fn thresholds_are_tested_on_both_sides() {
    let gap = 30.0;
    // Δ_G : 3 dB sépare « rien » de « Cancellation », 20 dB « Cancellation » de « Vanishes ».
    assert_eq!(
        verdict(&[with_delta(10.0, 3.0 - FLOOR_EPSILON, gap)], Some(6)),
        MonoVerdict::Unaffected
    );
    assert_eq!(
        verdict(&[with_delta(10.0, 3.0 + FLOOR_EPSILON, gap)], Some(6)),
        MonoVerdict::Cancellation
    );
    assert_eq!(
        verdict(&[with_delta(10.0, 20.0 - FLOOR_EPSILON, gap)], Some(6)),
        MonoVerdict::Cancellation
    );
    assert_eq!(
        verdict(&[with_delta(10.0, 20.0 + FLOOR_EPSILON, gap)], Some(6)),
        MonoVerdict::Vanishes
    );
    // Écart de crêtes : 20 dB. Sous le seuil, les fenêtres annulées font un Dropouts (10 s ≥ 2 s).
    assert_eq!(
        verdict(&[with_delta(10.0, 30.0, 20.0 - FLOOR_EPSILON)], Some(6)),
        MonoVerdict::Dropouts
    );
    assert_eq!(
        verdict(&[with_delta(10.0, 30.0, 20.0 + FLOOR_EPSILON)], Some(6)),
        MonoVerdict::Vanishes
    );
    // Plancher d'activité : −50 dBFS efficaces. Sous lui, rien n'est audible.
    let at = |dbfs: f64| correlated(10.0, 10f64.powf(dbfs / 10.0), -1.0);
    assert_eq!(
        verdict(&[at(-50.0 - FLOOR_EPSILON)], Some(2)),
        MonoVerdict::Unaffected
    );
    assert_eq!(
        verdict(&[at(-50.0 + FLOOR_EPSILON)], Some(2)),
        MonoVerdict::Fold
    );
}

#[test]
fn fold_needs_two_channels_phi_under_three_and_a_cancelled_share_of_nine_tenths() {
    let opposite = [correlated(10.0, 0.01, -1.0)];
    assert_eq!(verdict(&opposite, Some(2)), MonoVerdict::Fold);
    // Une 5.1 ou un nombre de canaux inconnu : jamais de repli, l'avis seul.
    assert_eq!(verdict(&opposite, Some(6)), MonoVerdict::Vanishes);
    assert_eq!(verdict(&opposite, None), MonoVerdict::Vanishes);
    // Φ_w : le repli ne doit perdre nulle part plus que 3 dB (S libre, P_G = P_D = 1 donc Φ = −10·log10(2·p_s)).
    let phi = |value: f64| {
        let mut window = with_delta(10.0, 60.0, 40.0);
        window.p_s = 2.0 / (4.0 * 10f64.powf(value / 10.0));
        window.p_m = 0.0;
        window
    };
    assert_eq!(
        verdict(&[phi(3.0 - FLOOR_EPSILON)], Some(2)),
        MonoVerdict::Fold
    );
    assert_eq!(
        verdict(&[phi(3.0 + FLOOR_EPSILON)], Some(2)),
        MonoVerdict::Vanishes
    );
    // Part annulée : 0,9. Les autres fenêtres jouent sur G seul, faiblement (Δ_w = 0, Φ_w = 0, résidu nul).
    let share =
        |cancelled: f64, other: f64| [correlated(cancelled, 1.0, -1.0), one_channel(other, 0.01)];
    assert_eq!(verdict(&share(9.5, 0.5), Some(2)), MonoVerdict::Fold);
    let lower = decide(&share(8.5, 1.5), Some(2));
    assert!(lower.metrics.unwrap().delta_g_db >= MONO_VANISH_DELTA_DB);
    assert_eq!(lower.verdict, MonoVerdict::Vanishes);
}

#[test]
fn central_content_under_opposed_noise_is_never_folded() {
    // Contre-exemple de la relecture : tonalité centrale 440 Hz à 0,02 et 1 kHz opposée à 0,3
    // (M et S décorrélés). Δ_G = 10·log10(0,0904 / 0,0008) = 20,53 dB, résidu = 10·log10(0,0004 / 0,09)
    // = −23,52 dB sous S : le repli effacerait la tonalité, donc seul l'avis reste.
    let window = |seconds: f64| WindowStats {
        seconds,
        p_g: 0.0452,
        p_d: 0.0452,
        p_m: 0.0002,
        p_s: 0.045,
        peak_g_db: -3.0,
        peak_d_db: -3.0,
        peak_m_db: -34.0,
    };
    for seconds in [0.3, 5.0] {
        let assessment = decide(&[window(seconds)], Some(2));
        let metrics = assessment.metrics.unwrap();
        assert!((metrics.delta_g_db - 20.53).abs() < 0.02, "{metrics:?}");
        assert!(
            (metrics.residual_max_db + 23.52).abs() < 0.02,
            "{metrics:?}"
        );
        assert!(!metrics.residual_acceptable);
        assert_eq!(assessment.verdict, MonoVerdict::Vanishes);
    }
}

#[test]
fn residual_threshold_is_minus_forty_db_or_the_absolute_floor() {
    // D = −G, plus un contenu central de puissance p_m ; S = 1, P_G = P_D = 1 + p_m, Δ_G élevé.
    let window = |ratio_db: f64| {
        let p_m = 10f64.powf(ratio_db / 10.0);
        WindowStats {
            seconds: 10.0,
            p_g: 1.0 + p_m,
            p_d: 1.0 + p_m,
            p_m,
            p_s: 1.0,
            peak_g_db: -3.0,
            peak_d_db: -3.0,
            peak_m_db: -50.0,
        }
    };
    assert_eq!(
        verdict(
            &[window(MONO_FOLD_MAX_RESIDUAL_DB - FLOOR_EPSILON)],
            Some(2)
        ),
        MonoVerdict::Fold
    );
    assert_eq!(
        verdict(
            &[window(MONO_FOLD_MAX_RESIDUAL_DB + FLOOR_EPSILON)],
            Some(2)
        ),
        MonoVerdict::Vanishes
    );
    // Dither indépendant d'un passage calme (−47 dBFS) : rapporté à S il vaut −26 dB, mais il reste sous
    // le plancher absolu de −70 dBFS (1e-7), donc le repli est accepté.
    let dither = WindowStats {
        seconds: 5.0,
        p_g: 2.0e-5,
        p_d: 2.0e-5,
        p_m: 5.0e-8,
        p_s: 2.0e-5,
        peak_g_db: -30.0,
        peak_d_db: -30.0,
        peak_m_db: -60.0,
    };
    let metrics = decide(&[dither], Some(2)).metrics.unwrap();
    assert!(metrics.residual_max_db > MONO_FOLD_MAX_RESIDUAL_DB);
    assert!(metrics.residual_acceptable);
    assert_eq!(verdict(&[dither], Some(2)), MonoVerdict::Fold);
}

#[test]
fn dropouts_by_duration_or_by_share_on_short_sounds() {
    // Un long son centré avec c secondes opposées : Δ_G reste très sous 3 dB.
    let with_opposed = |seconds: f64| [centered(20.0, 0.01), correlated(seconds, 0.01, -1.0)];
    assert_eq!(
        verdict(&with_opposed(2.0 - FLOOR_EPSILON), Some(2)),
        MonoVerdict::Unaffected
    );
    assert_eq!(
        verdict(&with_opposed(2.0 + FLOOR_EPSILON), Some(2)),
        MonoVerdict::Dropouts
    );
    // Sous 4 s actives, c'est la part annulée (0,5) qui décide.
    let short = |opposed: f64| {
        [
            centered(3.0 - opposed, 0.01),
            correlated(opposed, 0.01, -1.0),
        ]
    };
    assert_eq!(verdict(&short(1.5 - 0.1), Some(2)), MonoVerdict::Unaffected);
    assert_eq!(verdict(&short(1.5 + 0.1), Some(2)), MonoVerdict::Dropouts);
}

#[test]
fn mono_sources_and_silent_sounds_are_unaffected() {
    assert_eq!(
        verdict(&[correlated(10.0, 0.01, -1.0)], Some(1)),
        MonoVerdict::Unaffected
    );
    assert_eq!(verdict(&[], Some(2)), MonoVerdict::Unaffected);
    assert_eq!(
        verdict(&[correlated(10.0, 0.0, -1.0)], Some(2)),
        MonoVerdict::Unaffected
    );
    assert_eq!(MonoVerdict::Unknown.notice_code(), None);
    assert_eq!(MonoVerdict::Unaffected.notice_code(), None);
    assert_eq!(MonoVerdict::Fold.notice_code(), Some("AUDIO_MONO_FOLDED"));
    assert_eq!(
        MonoVerdict::Vanishes.notice_code(),
        Some("AUDIO_MONO_VANISHES")
    );
    assert_eq!(
        MonoVerdict::Dropouts.notice_code(),
        Some("AUDIO_MONO_DROPOUTS")
    );
    assert_eq!(
        MonoVerdict::Cancellation.notice_code(),
        Some("AUDIO_MONO_CANCELLATION")
    );
    assert!(!MonoVerdict::Fold.replaces_level_notices());
    assert!(MonoVerdict::Vanishes.replaces_level_notices());
    assert!(!MonoVerdict::Dropouts.replaces_level_notices());
}
