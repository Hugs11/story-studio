//! La pastille inscrit son lecteur annexe avant toute attente ou passe de mesure.
pub(crate) use crate::support::source_requests::SourceReader as Measurement;

#[cfg(test)]
mod tests {
    use crate::services::audio_output::recipe_session::{recipe_from_files, resolver_for};
    use crate::services::audio_output::transport::{AudioOutputEvent, StateSink, Transport};
    use crate::services::audio_output::witness::WitnessBackend;
    use crate::services::audio_output::{Direction, OutputBackend, RecipeSession};
    use crate::support::ffmpeg::get_ffmpeg_path;
    use std::collections::HashMap;
    use std::path::{Path, PathBuf};
    use std::process::Command;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::{Arc, Mutex};
    use std::time::{Duration, Instant};
    fn wait_for(what: &str, condition: impl Fn() -> bool) {
        let deadline = Instant::now() + Duration::from_secs(10);
        while !condition() {
            assert!(Instant::now() < deadline, "délai dépassé : {what}");
            std::thread::sleep(Duration::from_millis(1));
        }
    }

    fn paced() -> WitnessBackend {
        WitnessBackend::new(44_100, 1).paced(441, Duration::from_millis(5))
    }

    fn scratch() -> PathBuf {
        let dir = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("target")
            .join(format!("audio-recipe-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn generate(ffmpeg: &Path, path: &Path, seconds: u32) {
        let output = Command::new(ffmpeg)
            .args([
                "-hide_banner",
                "-loglevel",
                "error",
                "-y",
                "-f",
                "lavfi",
                "-i",
            ])
            .arg(format!(
                "sine=frequency=440:sample_rate=44100:duration={seconds}"
            ))
            .arg(path)
            .output()
            .unwrap();
        assert!(output.status.success());
    }

    #[derive(Default)]
    struct Collector(Mutex<Vec<AudioOutputEvent>>);

    impl StateSink for Collector {
        fn emit(&self, event: AudioOutputEvent) {
            self.0.lock().unwrap().push(event);
        }
    }

    fn transport_on(witness: &WitnessBackend) -> Transport {
        let backend = witness.clone();
        Transport::with_factory(
            Box::new(move || {
                (
                    Arc::new(backend.clone()) as Arc<dyn OutputBackend>,
                    Some(backend),
                )
            }),
            false,
            Arc::new(Collector::default()),
        )
    }

    #[test]
    fn recipe_shuttle_unload_reaps_the_fields_loudness_measurement() {
        use crate::support::audio_norm::analysis::AnalysisContext;
        let dir = scratch();
        let ffmpeg = get_ffmpeg_path().unwrap();
        let wav = dir.join("long-level.wav");
        generate(&ffmpeg, &wav, 1500);
        let recipe = recipe_from_files(
            std::slice::from_ref(&wav),
            false,
            &ffmpeg,
            &AtomicBool::new(false),
        )
        .unwrap();
        let sources = HashMap::from([("s0".into(), wav.to_string_lossy().into_owned())]);
        let witness = paced();
        let transport = transport_on(&witness);
        transport.claim("level");
        transport
            .install(
                "level",
                Box::new(
                    RecipeSession::direct(recipe, ffmpeg.clone(), resolver_for(sources)).unwrap(),
                ),
            )
            .unwrap();
        transport
            .shuttle("level", Direction::Forward, 1, None)
            .unwrap();
        wait_for("navette", || witness.recorded().len() > 5_000);

        let (started, ready) = std::sync::mpsc::channel();
        let reaped = Arc::new(AtomicBool::new(false));
        let finished = reaped.clone();
        let context = AnalysisContext::new(ffmpeg).with_loudness_probe(
            Arc::new(move || {
                let _ = started.send(());
            }),
            Arc::new(move || {
                finished.store(true, Ordering::Release);
            }),
        );
        let path = wav.to_string_lossy().into_owned();
        // Même commande que la pastille du champ resté monté derrière l'atelier.
        let worker = std::thread::spawn(move || {
            tauri::async_runtime::block_on(crate::commands::audio_level::measure_with_context(
                context, path,
            ))
        });
        ready.recv_timeout(Duration::from_secs(30)).unwrap();
        assert!(!reaped.load(Ordering::Acquire), "mesure longue en cours");
        transport.pause("level").unwrap();
        transport.unload("level").unwrap();
        let reaped_at_unload = reaped.load(Ordering::Acquire);
        // Nettoyage aussi lors de la preuve rouge : ne laisser aucun ffmpeg -re vivant.
        crate::support::audio_norm::level_sessions::Measurement::cancel_for_test(&wav);
        let result = worker.join().unwrap();
        // La commande revalide encore le chemin après la récolte de ffmpeg.
        // Windows refuse le renommage tant que le processus ffmpeg lit la source.
        #[cfg(windows)]
        let renamed = std::fs::rename(&wav, dir.join("moved.wav"));
        drop(transport);
        std::fs::remove_dir_all(dir).unwrap();
        assert!(
            reaped_at_unload,
            "EBU R128 encore actif ou tubes non récoltés au retour d'unload"
        );
        assert!(result.is_err(), "mesure révoquée sans annulation");
        #[cfg(windows)]
        renamed.unwrap();
    }
}
