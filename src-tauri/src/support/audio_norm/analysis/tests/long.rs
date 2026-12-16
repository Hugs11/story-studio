//! Tests ignorés, lancés à la main sur une machine au repos : les
//! sons longs de la référence. `SOUND_ORACLE_WITNESSES` est le dossier de leurs
//! témoins ; la borne stricte de 500 ms n'est pas dans un test permanent (elle
//! rendrait la CI instable sous charge).

use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Instant;

use super::*;
use crate::sound_oracle::witnesses::long_witnesses;
use crate::support::audio_norm::{measure_loudness_for_generation, DEVICE_DOWNMIX_FILTER};

const TRIALS: usize = 10;
const STRICT_BOUND: Duration = Duration::from_millis(500);

/// Annulation 100 ms après « décodage commencé », sur le 25 minutes : retour
/// (enfant récupéré, lecteurs terminés ; aucun temporaire en passe A) sous 500 ms,
/// aucune entrée de cache.
#[test]
#[ignore = "son de 25 min : SOUND_ORACLE_WITNESSES, lancé à la main"]
fn cancelling_the_25_minute_analysis_returns_under_500_ms() {
    let (_, path) = long_witnesses()
        .into_iter()
        .find(|(id, _)| id == "long-25min-stereo-48k")
        .expect("témoin de 25 min");
    let sha = sha_of(&path);
    let mut worst = Duration::ZERO;
    for trial in 0..TRIALS {
        let started = Arc::new(AtomicBool::new(false));
        let flag = started.clone();
        let ctx = AnalysisContext::new(ffmpeg())
            .with_decode_started(Arc::new(move || flag.store(true, Ordering::SeqCst)));
        let cancel = Arc::new(AtomicBool::new(false));
        let canceller = {
            let (started, cancel) = (started.clone(), cancel.clone());
            std::thread::spawn(move || {
                while !started.load(Ordering::SeqCst) {
                    std::thread::sleep(Duration::from_millis(1));
                }
                std::thread::sleep(Duration::from_millis(100));
                cancel.store(true, Ordering::SeqCst);
                Instant::now()
            })
        };
        let mut wanted = request(&path, MeasureSet::WITH_ENVELOPE);
        wanted.content_sha256 = sha;
        let result = analyze(&ctx, &wanted, &|| cancel.load(Ordering::SeqCst));
        let returned = Instant::now();
        let requested = canceller.join().unwrap();
        assert_eq!(
            result.unwrap_err(),
            AnalysisError::Cancelled,
            "essai {trial}"
        );
        let latency = returned.saturating_duration_since(requested);
        worst = worst.max(latency);
        assert_eq!(ctx.cached_entries(), 0, "essai {trial} : aucune entrée");
        assert!(latency < STRICT_BOUND, "essai {trial} : {latency:?}");
    }
    eprintln!("[analyse] annulation du 25 min : pire de {TRIALS} essais {worst:?}");
}

/// Passe B sur les sons longs : mêmes `f64` au bit que la génération d'aujourd'hui.
#[test]
#[ignore = "sons longs : SOUND_ORACLE_WITNESSES, lancé à la main"]
fn long_witnesses_have_the_same_loudness_bits_as_generation() {
    let ffmpeg = ffmpeg();
    let filters = vec![DEVICE_DOWNMIX_FILTER.to_string()];
    for (id, path) in long_witnesses() {
        let today = measure_loudness_for_generation(&ffmpeg, &path, &filters)
            .unwrap_or_else(|error| panic!("{id} : {error}"));
        let ctx = AnalysisContext::new(ffmpeg.clone());
        let wanted = request(&path, MeasureSet::WITH_ENVELOPE);
        let analysis = analyze(&ctx, &wanted, &never).expect("analyse");
        match loudness(
            &ctx,
            &analysis,
            &wanted,
            &filters,
            LoudnessMode::Generation,
            &never,
        ) {
            LoudnessOutcome::Measured(measure) => assert_eq!(
                [
                    today.integrated_lufs.to_bits(),
                    today.true_peak_db.to_bits(),
                    today.loudness_range_lu.to_bits()
                ],
                [
                    measure.integrated_lufs.to_bits(),
                    measure.true_peak_db.to_bits(),
                    measure.loudness_range_lu.to_bits()
                ],
                "{id}"
            ),
            other => panic!("{id} : {other:?}"),
        }
    }
}
