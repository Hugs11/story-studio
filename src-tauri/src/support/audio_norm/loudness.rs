use crate::support::user_message;
use crate::support::user_message::codes;
use std::path::Path;
#[cfg(test)]
use std::process::{Command, Stdio};

#[cfg(test)]
use crate::support::ffmpeg::apply_no_window;
use crate::support::ffmpeg::audio_stream_specifier;

use super::types::{
    LoudnessAction, LoudnessMeasure, DEADBAND_LUFS, LIMITER_SAMPLE_PEAK_DBFS, MAX_LIMITING_DB,
    NEAR_MUTE_LUFS, TARGET_LUFS, VALIDATION_WINDOW_LUFS,
};

/// Marge sous laquelle un gain plafonné est jugé trop court : le résultat
/// resterait collé au plancher de la fenêtre de validation.
const VALIDATION_FLOOR_SAFETY_LU: f64 = 0.5;

/// Arguments de la mesure EBU R128, extraits pour la même raison que
/// `edge_envelope_args` : une seule mesure, deux orchestrations.
pub(crate) fn ebur128_args(input: &Path, pre_filters: &[String]) -> Vec<String> {
    let mut filters = pre_filters.to_vec();
    filters.push("ebur128=peak=true".to_string());
    vec![
        "-hide_banner".to_string(),
        "-nostats".to_string(),
        "-i".to_string(),
        input.to_string_lossy().to_string(),
        "-map".to_string(),
        audio_stream_specifier(None),
        "-af".to_string(),
        filters.join(","),
        "-f".to_string(),
        "null".to_string(),
        "-".to_string(),
    ]
}

/// Plancher de l'intégré d'ebur128 : sans bloc complet, ffmpeg écrit −70,0.
pub(crate) const EBUR128_FLOOR_LUFS: f64 = -70.0;
/// Un bloc EBU de 400 ms à 44,1 kHz.
pub(crate) const EBU_BLOCK_SAMPLES_44K: u64 = 17_640;

/// Seul cas de la seconde passe : plancher −70 avec une crête finie. Que le
/// signal soit plus court qu'un bloc se constate ensuite, par son nombre
/// d'échantillons (`resolve_short_signal`).
pub(crate) fn needs_short_signal_measure(first: &LoudnessMeasure) -> bool {
    first.integrated_lufs.is_finite()
        && first.integrated_lufs <= EBUR128_FLOOR_LUFS
        && first.true_peak_db.is_finite()
}

/// Mesure d'un signal plus court qu'un bloc : même chaîne de filtres que la
/// première mesure, comptage des échantillons (astats) puis bourrage de silence
/// jusqu'à un bloc, pour qu'ebur128 en rende un.
pub(crate) fn short_signal_args(input: &Path, pre_filters: &[String]) -> Vec<String> {
    let mut filters = pre_filters.to_vec();
    filters.push("aresample=44100".to_string());
    // Borne la passe : au-delà d'un bloc le comptage ne change plus la décision
    // (première mesure gardée), inutile de décoder le reste d'un long fichier.
    filters.push(format!("atrim=end_sample={EBU_BLOCK_SAMPLES_44K}"));
    filters.push(
        "astats=metadata=0:measure_perchannel=none:measure_overall=Number_of_samples".to_string(),
    );
    filters.push(format!("apad=whole_len={EBU_BLOCK_SAMPLES_44K}"));
    filters.push("ebur128=peak=true".to_string());
    vec![
        "-hide_banner".to_string(),
        "-nostats".to_string(),
        "-i".to_string(),
        input.to_string_lossy().to_string(),
        "-map".to_string(),
        audio_stream_specifier(None),
        "-af".to_string(),
        filters.join(","),
        "-f".to_string(),
        "null".to_string(),
        "-".to_string(),
    ]
}

/// Nombre d'échantillons (avant bourrage) et intégré du bloc bourré.
pub(crate) fn parse_short_signal(stderr: &str) -> Option<(u64, f64)> {
    let samples = stderr
        .lines()
        .filter_map(|line| line.split("Number of samples:").nth(1))
        .next_back()?
        .trim()
        .parse::<u64>()
        .ok()?;
    let padded = parse_summary(stderr, true)?;
    padded
        .integrated_lufs
        .is_finite()
        .then_some((samples, padded.integrated_lufs))
}

/// Formule d'un bloc BS.1770 appliquée à la durée du son : l'énergie du bloc
/// bourré est rapportée aux `n` échantillons réels. Sans ce cas précis, la
/// première mesure reste telle quelle.
pub(crate) fn resolve_short_signal(
    first: LoudnessMeasure,
    short: Option<(u64, f64)>,
) -> LoudnessMeasure {
    if !needs_short_signal_measure(&first) {
        return first;
    }
    match short {
        Some((samples, padded))
            if samples > 0
                && samples < EBU_BLOCK_SAMPLES_44K
                && padded.is_finite()
                && padded > EBUR128_FLOOR_LUFS =>
        {
            LoudnessMeasure {
                integrated_lufs: padded
                    + 10.0 * (EBU_BLOCK_SAMPLES_44K as f64 / samples as f64).log10(),
                ..first
            }
        }
        _ => first,
    }
}

/// Orchestration commune des quatre exécutants : lance la seconde passe
/// seulement dans le cas visé. `run` rend `Ok(None)` pour une panne ordinaire
/// (la première mesure reste) et `Err` pour ce qui doit se propager (échéance,
/// annulation).
pub(crate) fn refine_short_signal<E>(
    first: LoudnessMeasure,
    input: &Path,
    pre_filters: &[String],
    run: impl FnOnce(&[String]) -> Result<Option<String>, E>,
) -> Result<LoudnessMeasure, E> {
    if !needs_short_signal_measure(&first) {
        return Ok(first);
    }
    let stderr = run(&short_signal_args(input, pre_filters))?;
    Ok(resolve_short_signal(
        first,
        stderr.as_deref().and_then(parse_short_signal),
    ))
}

#[cfg(test)]
pub(crate) fn measure_loudness_ebur128(
    ffmpeg: &Path,
    input: &Path,
    pre_filters: &[String],
) -> Result<LoudnessMeasure, String> {
    measure_loudness(ffmpeg, input, pre_filters, false)
}

// Mesure de référence des tests de parité : plus d'appelant de production.
#[cfg(test)]
pub(crate) fn measure_loudness_for_generation(
    ffmpeg: &Path,
    input: &Path,
    pre_filters: &[String],
) -> Result<LoudnessMeasure, String> {
    measure_loudness(ffmpeg, input, pre_filters, true)
}

#[cfg(test)]
fn measure_loudness(
    ffmpeg: &Path,
    input: &Path,
    pre_filters: &[String],
    allow_infinite: bool,
) -> Result<LoudnessMeasure, String> {
    let mut cmd = Command::new(ffmpeg);
    cmd.args(ebur128_args(input, pre_filters))
        .stdout(Stdio::null())
        .stderr(Stdio::piped());
    apply_no_window(&mut cmd);
    let out = cmd.output().map_err(|e| {
        let _msg_error = (e).to_string();
        user_message::UserMessage::new(codes::AUDIO_ASSEMBLY_FFMPEG_START_FAILED)
            .param("error", user_message::transport_param(_msg_error.clone()))
            .with_detail(format!(
                "Impossible de lancer FFmpeg : {_msg_error}",
                _msg_error = user_message::transport_detail(&_msg_error)
            ))
            .into_transport()
    })?;
    if !out.status.success() {
        return Err({
            let ffmpeg_error_message = (compact_ffmpeg_error(&out.stderr)).to_string();
            user_message::UserMessage::new(codes::FILES_EBUR128_AUDIO_MEASUREMENT_FAILED)
                .param(
                    "toolError",
                    user_message::transport_param(ffmpeg_error_message.clone()),
                )
                .with_detail(format!(
                    "Mesure audio ebur128 échouée : {ffmpeg_error_message}",
                    ffmpeg_error_message = user_message::transport_detail(&ffmpeg_error_message)
                ))
                .into_transport()
        });
    }
    let stderr = String::from_utf8_lossy(&out.stderr);
    let measure = if allow_infinite {
        parse_summary(&stderr, true)
    } else {
        parse_ebur128_summary(&stderr)
    };
    let first = measure.ok_or_else(|| {
        user_message::UserMessage::new(codes::AUDIO_EBUR128_MEASURE_INCOMPLETE)
            .with_detail("Mesure audio ebur128 incomplète.".to_string())
            .into_transport()
    })?;
    refine_short_signal(first, input, pre_filters, |args| {
        let mut cmd = Command::new(ffmpeg);
        cmd.args(args).stdout(Stdio::null()).stderr(Stdio::piped());
        apply_no_window(&mut cmd);
        Ok::<_, String>(
            cmd.output()
                .ok()
                .filter(|out| out.status.success())
                .map(|out| String::from_utf8_lossy(&out.stderr).into_owned()),
        )
    })
}

#[cfg(test)]
pub(crate) fn parse_ebur128_summary(stderr: &str) -> Option<LoudnessMeasure> {
    parse_summary(stderr, false)
}

pub(crate) fn parse_summary(stderr: &str, allow_infinite: bool) -> Option<LoudnessMeasure> {
    let summary = stderr.rsplit("Summary:").next().unwrap_or(stderr);
    let mut section = "";
    let mut integrated_lufs = None;
    let mut true_peak_db = None;
    let mut loudness_range_lu = None;

    for line in summary.lines().map(str::trim) {
        match line {
            "Integrated loudness:" => section = "integrated",
            "Loudness range:" => section = "range",
            "True peak:" => section = "peak",
            _ => {
                if section == "integrated" && line.starts_with("I:") {
                    integrated_lufs = parse_measure_value(line, allow_infinite);
                } else if section == "range" && line.starts_with("LRA:") {
                    loudness_range_lu = parse_measure_value(line, allow_infinite);
                } else if section == "peak" && line.starts_with("Peak:") {
                    true_peak_db = parse_measure_value(line, allow_infinite);
                }
            }
        }
    }

    Some(LoudnessMeasure {
        integrated_lufs: integrated_lufs?,
        true_peak_db: true_peak_db?,
        loudness_range_lu: loudness_range_lu?,
    })
}

pub(crate) fn plan_loudness_fix(integrated_lufs: f64, true_peak_db: f64) -> LoudnessAction {
    if !integrated_lufs.is_finite() || !true_peak_db.is_finite() {
        return LoudnessAction::Uncorrectable {
            reason: user_message::UserMessage::new(codes::FILES_INVALID_LEVEL_MEASUREMENT)
                .with_detail("mesure de niveau invalide")
                .into_transport(),
        };
    }
    // 1) Gain (niveau) — découplé du contrôle de crête. Dans la bande morte on ne
    //    touche pas au volume ; sinon on vise -14 LUFS avec un gain statique.
    //
    //    Un gain montant est d'abord **plafonné** pour ne pas limiter plus de
    //    MAX_LIMITING_DB de signal amplifié : une narration dynamique s'arrête un
    //    peu sous la cible, sans avertissement, comme jusqu'en 0.9.6.
    //
    //    Quand ce plafond laisserait la source sous la fenêtre de validation —
    //    le cas que 0.9.6 refusait —, l'harmonisation demandée est forcée
    //    jusqu'à la cible : le limiteur absorbe la différence et le générateur
    //    signale la forte limitation. Plus aucune source mesurable ne bloque.
    let mut capped_at_budget = false;
    let gain_db = if in_range(integrated_lufs, DEADBAND_LUFS) {
        0.0
    } else {
        let ideal_gain = TARGET_LUFS - integrated_lufs;
        let max_boost = (LIMITER_SAMPLE_PEAK_DBFS + MAX_LIMITING_DB - true_peak_db).max(0.0);
        if ideal_gain <= max_boost {
            ideal_gain
        } else if integrated_lufs + max_boost
            >= VALIDATION_WINDOW_LUFS.0 + VALIDATION_FLOOR_SAFETY_LU
        {
            capped_at_budget = max_boost > 0.0;
            max_boost
        } else {
            ideal_gain
        }
    };

    // 2) Plafond de crête — **toujours** enforcé quand la crête (après gain) dépasse
    //    le plafond. `alimiter` est un brickwall : il ne rabote que les crêtes
    //    au-dessus du plafond, donc il ne touche pas un fichier propre et mate
    //    n'importe quelle source chaude/écrêtée, quelle que soit l'ampleur (pas de
    //    budget maximal de limitation : une source à +10 dBFS exige >12 dB et doit
    //    quand même être ramenée sous le plafond, sinon elle écrête sur la boîte).
    let projected_peak = true_peak_db + gain_db;
    if projected_peak <= LIMITER_SAMPLE_PEAK_DBFS {
        return if in_range(integrated_lufs, DEADBAND_LUFS) {
            LoudnessAction::None
        } else {
            LoudnessAction::Gain { gain_db }
        };
    }
    LoudnessAction::GainLimit {
        gain_db,
        // Au plafond, la limitation vaut exactement le budget : l'arithmétique
        // flottante ne doit pas la faire passer au-dessus et déclencher un
        // avertissement.
        expected_limiting_db: if capped_at_budget {
            MAX_LIMITING_DB
        } else {
            projected_peak - LIMITER_SAMPLE_PEAK_DBFS
        },
    }
}

/// Ce qu'une harmonisation a coûté et qui mérite d'être dit à l'auteur.
///
/// Une seule décision pour les deux chaînes de génération : le même son reçoit
/// le même avertissement, qu'il parte de l'éditeur par menus ou du graphe.
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct HarmonizationNotice {
    pub(crate) code: &'static str,
    pub(crate) initial_integrated_lufs: f64,
    pub(crate) gain_db: f64,
    pub(crate) expected_limiting_db: f64,
}

pub(crate) const NOTICE_NEAR_MUTE_BOOST: &str = "AUDIO_NEAR_MUTE_BOOST";
pub(crate) const NOTICE_STRONG_LIMITING: &str = "AUDIO_STRONG_LIMITING";

pub(crate) fn harmonization_notice(
    integrated_lufs: f64,
    action: &LoudnessAction,
) -> Option<HarmonizationNotice> {
    let (gain_db, expected_limiting_db) = match action {
        LoudnessAction::Gain { gain_db } => (*gain_db, 0.0),
        LoudnessAction::GainLimit {
            gain_db,
            expected_limiting_db,
        } => (*gain_db, *expected_limiting_db),
        LoudnessAction::None | LoudnessAction::Uncorrectable { .. } => (0.0, 0.0),
    };
    let code = if integrated_lufs < NEAR_MUTE_LUFS {
        NOTICE_NEAR_MUTE_BOOST
    } else if gain_db > 0.0 && expected_limiting_db > MAX_LIMITING_DB {
        // Seul un gain peut faire de l'harmonisation la cause d'une forte
        // limitation. Sans gain, le limiteur ne fait que ramener une source déjà
        // chaude sous le plafond, comme il l'a toujours fait : rien à signaler.
        NOTICE_STRONG_LIMITING
    } else {
        return None;
    };
    Some(HarmonizationNotice {
        code,
        initial_integrated_lufs: integrated_lufs,
        gain_db,
        expected_limiting_db,
    })
}

pub(crate) fn loudness_in_validation_window(integrated_lufs: f64) -> bool {
    in_range(integrated_lufs, VALIDATION_WINDOW_LUFS)
}

fn in_range(value: f64, (min, max): (f64, f64)) -> bool {
    (min..=max).contains(&value)
}

fn parse_measure_value(line: &str, allow_infinite: bool) -> Option<f64> {
    let value = line.split(':').nth(1)?.split_whitespace().next()?;
    let parsed = value.parse::<f64>().ok()?;
    (parsed.is_finite() || (allow_infinite && parsed.is_infinite())).then_some(parsed)
}

pub(super) fn compact_ffmpeg_error(stderr: &[u8]) -> String {
    let text = String::from_utf8_lossy(stderr);
    let lines: Vec<&str> = text
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .collect();
    if lines.is_empty() {
        return user_message::UserMessage::new(codes::FILES_UNKNOWN_ERROR)
            .with_detail("erreur inconnue".to_string())
            .into_transport();
    }
    let start = lines.len().saturating_sub(5);
    lines[start..].join("\n")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_ebur128_summary() {
        let stderr = "\
[Parsed_ebur128_0 @ 000] Summary:

  Integrated loudness:
    I:         -14.3 LUFS
    Threshold: -24.9 LUFS

  Loudness range:
    LRA:         2.1 LU
    Threshold: -34.9 LUFS
    LRA low:   -15.1 LUFS
    LRA high:  -13.0 LUFS

  True peak:
    Peak:       -0.4 dBFS
";
        assert_eq!(
            parse_ebur128_summary(stderr),
            Some(LoudnessMeasure {
                integrated_lufs: -14.3,
                true_peak_db: -0.4,
                loudness_range_lu: 2.1,
            })
        );
    }

    fn measure(integrated_lufs: f64, true_peak_db: f64) -> LoudnessMeasure {
        LoudnessMeasure {
            integrated_lufs,
            true_peak_db,
            loudness_range_lu: 0.0,
        }
    }

    /// Valeurs écrites à la main : 10·log10(17640 / 13230) = 1,249 dB, donc
    /// −10,3 + 1,25 = −9,05 (sinus de 0,3 s d'amplitude 0,5, attendu −9,03).
    #[test]
    fn short_signal_is_rescaled_by_its_own_duration() {
        let first = measure(-70.0, -6.0);
        let resolved = resolve_short_signal(first, Some((13_230, -10.3)));
        assert!((resolved.integrated_lufs - (-9.05)).abs() < 0.01);
        assert_eq!(resolved.true_peak_db, -6.0);
        assert_eq!(resolved.loudness_range_lu, 0.0);
        // 0,05 s : 2 205 échantillons, −18,0 + 9,03 = −8,97.
        let tiny = resolve_short_signal(first, Some((2_205, -18.0)));
        assert!((tiny.integrated_lufs - (-8.97)).abs() < 0.01);
    }

    #[test]
    fn short_signal_keeps_the_first_measure_outside_its_exact_case() {
        let first = measure(-70.0, -6.0);
        for short in [
            Some((17_640, -10.3)),
            Some((20_000, -10.3)),
            Some((0, -10.3)),
            Some((13_230, -70.0)),
            Some((13_230, -80.0)),
            Some((13_230, f64::NEG_INFINITY)),
            None,
        ] {
            assert_eq!(resolve_short_signal(first, short), first, "{short:?}");
        }
        let silent_peak = measure(-70.0, f64::NEG_INFINITY);
        assert_eq!(
            resolve_short_signal(silent_peak, Some((13_230, -10.3))),
            silent_peak
        );
        let above_floor = measure(-69.9, -6.0);
        assert!(!needs_short_signal_measure(&above_floor));
        assert_eq!(
            resolve_short_signal(above_floor, Some((13_230, -10.3))),
            above_floor
        );
        // Un son long mais presque muet : aucune seconde passe.
        let mut runs = 0;
        let kept = refine_short_signal(above_floor, Path::new("x.wav"), &[], |_| {
            runs += 1;
            Ok::<_, String>(None)
        })
        .unwrap();
        assert_eq!((kept, runs), (above_floor, 0));
    }

    #[test]
    fn short_signal_second_pass_failure_keeps_the_first_measure() {
        let first = measure(-70.0, -6.0);
        let kept =
            refine_short_signal(first, Path::new("x.wav"), &[], |_| Ok::<_, String>(None)).unwrap();
        assert_eq!(kept, first);
        let error = refine_short_signal(first, Path::new("x.wav"), &[], |_| {
            Err::<Option<String>, _>("échéance".to_string())
        });
        assert_eq!(error, Err("échéance".to_string()));
    }

    #[test]
    fn parses_short_signal_pass() {
        let stderr = "[Parsed_ebur128_4 @ 000] Summary:

  Integrated loudness:
    I:         -10.3 LUFS
    Threshold: -20.3 LUFS

  Loudness range:
    LRA:         0.0 LU
    Threshold:   0.0 LUFS
    LRA low:     0.0 LUFS
    LRA high:    0.0 LUFS

  True peak:
    Peak:       -6.0 dBFS
[Parsed_astats_2 @ 000] Overall
[Parsed_astats_2 @ 000] Number of samples: 13230
";
        assert_eq!(parse_short_signal(stderr), Some((13_230, -10.3)));
        assert_eq!(parse_short_signal("rien"), None);
    }

    #[test]
    fn short_signal_args_pad_after_counting_and_keep_the_pre_filters() {
        let args = short_signal_args(
            Path::new("x.wav"),
            &[
                "atrim=start=0.02".to_string(),
                "aresample=ochl=mono".to_string(),
            ],
        );
        let chain = &args[args.iter().position(|a| a == "-af").unwrap() + 1];
        assert!(chain.starts_with(
            "atrim=start=0.02,aresample=ochl=mono,aresample=44100,atrim=end_sample=17640,astats="
        ));
        assert!(chain.ends_with(",apad=whole_len=17640,ebur128=peak=true"));
    }

    #[test]
    fn plans_noop_inside_deadband() {
        assert_eq!(plan_loudness_fix(-14.2, -3.0), LoudnessAction::None);
    }

    #[test]
    fn plans_limiter_inside_deadband_when_peak_is_hot() {
        assert_eq!(
            plan_loudness_fix(-13.5, 0.5),
            LoudnessAction::GainLimit {
                gain_db: 0.0,
                expected_limiting_db: 2.5,
            }
        );
    }

    #[test]
    fn limits_hot_clipped_source_inside_deadband() {
        // Niveau déjà dans la bande morte mais source écrêtée (crête +10 dBFS) :
        // on enforce le plafond, peu importe l'ampleur du rabotage requis.
        assert_eq!(
            plan_loudness_fix(-14.0, 10.0),
            LoudnessAction::GainLimit {
                gain_db: 0.0,
                expected_limiting_db: 12.0,
            }
        );
    }

    #[test]
    fn enforces_ceiling_on_extremely_hot_peak() {
        // Aucun budget maximal : une crête absurde est quand même ramenée au plafond.
        assert_eq!(
            plan_loudness_fix(-13.5, 14.0),
            LoudnessAction::GainLimit {
                gain_db: 0.0,
                expected_limiting_db: 16.0,
            }
        );
    }

    #[test]
    fn plans_gain_when_peak_has_headroom() {
        assert_eq!(
            plan_loudness_fix(-18.0, -8.0),
            LoudnessAction::Gain { gain_db: 4.0 }
        );
    }

    #[test]
    fn plans_gain_limiter_when_target_needs_peak_control() {
        assert_eq!(
            plan_loudness_fix(-18.0, -4.0),
            LoudnessAction::GainLimit {
                gain_db: 4.0,
                expected_limiting_db: 2.0,
            }
        );
    }

    #[test]
    fn caps_gain_at_limiting_budget_when_the_window_stays_reachable() {
        assert_eq!(
            plan_loudness_fix(-22.0, 0.0),
            LoudnessAction::GainLimit {
                gain_db: 4.0,
                expected_limiting_db: 6.0,
            }
        );
    }

    /// Une narration Toudou, mesurée après passage en mono : l'harmonisation
    /// s'arrête au budget de limitation, sans avertissement, comme en 0.9.6.
    #[test]
    fn dynamic_narration_stops_at_budget_without_strong_limiting() {
        let LoudnessAction::GainLimit {
            gain_db,
            expected_limiting_db,
        } = plan_loudness_fix(-16.5, 2.4)
        else {
            panic!("gain et limiteur attendus");
        };
        assert!((gain_db - 1.6).abs() < 1e-9);
        assert_eq!(expected_limiting_db, MAX_LIMITING_DB);
    }

    #[test]
    fn limits_valid_but_clipped_audio_without_changing_level() {
        // Niveau valide hors bande morte (-16) mais source écrêtée (+8 dBFS) : le
        // plafond ne laisse aucun gain, et le limiteur ramène la crête sous le
        // plafond de sortie.
        assert_eq!(
            plan_loudness_fix(-16.0, 8.0),
            LoudnessAction::GainLimit {
                gain_db: 0.0,
                expected_limiting_db: 10.0,
            }
        );
    }

    #[test]
    /// Le cas que 0.9.6 refusait : le plafond laisserait la source sous la
    /// fenêtre. L'harmonisation est forcée jusqu'à la cible, avec avertissement.
    fn reaches_target_for_very_dynamic_weak_audio() {
        assert_eq!(
            plan_loudness_fix(-32.0, 0.0),
            LoudnessAction::GainLimit {
                gain_db: 18.0,
                expected_limiting_db: 20.0,
            }
        );
    }

    #[test]
    fn reaches_target_for_near_mute_but_measurable_audio() {
        assert_eq!(
            plan_loudness_fix(-50.0, -55.0),
            LoudnessAction::Gain { gain_db: 36.0 }
        );
    }

    #[test]
    fn rejects_only_invalid_measurements() {
        assert!(matches!(
            plan_loudness_fix(f64::NAN, -3.0),
            LoudnessAction::Uncorrectable { .. }
        ));
    }
}
