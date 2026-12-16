use super::super::{read_registry, ExecutionFailure, TaskExecutor};
use super::*;
use crate::native_pack::assets::advanced::{
    digest::sha256_bytes, plan::PlanStep, tests::*, workspace::AdvancedWorkspace,
};
use crate::support::audio_norm::analysis::DownmixLaw;
use std::time::{Duration, Instant};

const DEADLINE: Duration = Duration::from_secs(30);

fn task(bytes: &[u8], filters: &str) -> ConversionTask {
    ConversionTask::new(
        sha256_bytes(bytes),
        ConversionPlan::AudioEncode {
            mono: crate::support::audio_norm::mono_compat::MonoVerdict::Unknown,
            downmix: DownmixLaw::Ordinary,
            silent: false,
            filters: filters.into(),
            applied: vec![PlanStep::Mp3Encode],
            notice: None,
        },
    )
}

fn execute(
    root: &Path,
    cache: Option<&Path>,
    ffmpeg: &Path,
    bytes: &[u8],
    filters: &str,
) -> (Vec<u8>, u64) {
    let workspace = AdvancedWorkspace::open(root).unwrap();
    let task = task(bytes, filters);
    fs::write(workspace.snapshot_path(task.snapshot_sha256()), bytes).unwrap();
    let mut executor = TaskExecutor::new(&workspace, ffmpeg, DEADLINE);
    executor.cache = cache.map(|dir| Mp3Cache::new(dir.to_path_buf()));
    executor.run(&task).unwrap();
    let records = read_registry(&workspace, &[task]).unwrap();
    let output = fs::read(&records[0].output_path).unwrap();
    assert_eq!(records[0].output_sha256, sha256_bytes(&output));
    (output, executor.launches.count())
}

#[test]
fn warm_restart_and_disabled_are_bit_equal_and_only_changed_tasks_encode() {
    let ffmpeg = crate::support::ffmpeg::get_ffmpeg_path().expect("ffmpeg requis");
    let scratch = Scratch::new("mp3-disk-restart");
    let cache = scratch.root.join("cache");
    let a = wav_bytes(&tone(440.0, 1.0, 0.5));
    let b = wav_bytes(&tone(660.0, 1.0, 0.5));
    let run = |name: &str, bytes: &[u8], filters: &str, cache| {
        execute(&scratch.root.join(name), cache, &ffmpeg, bytes, filters)
    };
    let start = Instant::now();
    let cold = run("cold", &a, "anull", Some(cache.as_path()));
    let cold_time = start.elapsed();
    let start = Instant::now();
    let hot = run("hot", &a, "anull", Some(cache.as_path()));
    let hot_time = start.elapsed();
    assert_eq!(cold.0, hot.0);
    assert_eq!((cold.1, hot.1), (1, 0), "sans mémo : 1 à chaud");
    assert_eq!(run("disabled", &a, "anull", None), (cold.0.clone(), 1));
    assert_eq!(
        run("changed-source", &b, "anull", Some(cache.as_path())).1,
        1
    );
    assert_eq!(
        run("changed-plan", &a, "volume=0.5", Some(cache.as_path())).1,
        1
    );
    assert_eq!(run("unchanged", &a, "anull", Some(cache.as_path())).1, 0);
    eprintln!("MP3 témoin 1 s : froid {cold_time:?}, 1 encodage ; chaud {hot_time:?}, 0 encodage");
}

#[test]
fn damaged_entries_are_removed_and_reencoded_without_failure() {
    let ffmpeg = crate::support::ffmpeg::get_ffmpeg_path().expect("ffmpeg requis");
    let scratch = Scratch::new("mp3-disk-corrupt");
    let cache = Mp3Cache::new(scratch.root.join("cache"));
    let bytes = wav_bytes(&tone(440.0, 0.5, 0.5));
    let key = cache.key(&task(&bytes, "anull"), &ffmpeg).unwrap();
    let expected = execute(
        &scratch.root.join("cold"),
        Some(&cache.root),
        &ffmpeg,
        &bytes,
        "anull",
    )
    .0;
    let original = fs::read(cache.path(&key)).unwrap();
    let mut variants = vec![
        vec![],
        original[..4].to_vec(),
        original[..original.len() / 2].to_vec(),
    ];
    for at in [0, 4, 8, 40, 48, HEADER + 5] {
        let mut damaged = original.clone();
        damaged[at] ^= 1;
        variants.push(damaged);
    }
    for (i, damaged) in variants.into_iter().enumerate() {
        fs::write(cache.path(&key), &damaged).unwrap();
        assert!(cache.load(&key).is_none());
        assert!(!cache.path(&key).exists(), "entrée retirée");
        fs::write(cache.path(&key), damaged).unwrap();
        let actual = execute(
            &scratch.root.join(format!("retry-{i}")),
            Some(&cache.root),
            &ffmpeg,
            &bytes,
            "anull",
        );
        assert_eq!(actual, (expected.clone(), 1));
    }
}

#[test]
fn keys_cover_tool_app_arguments_source_and_plan_without_paths_or_dates() {
    let scratch = Scratch::new("mp3-disk-keys");
    let tool = scratch.write_source("tool", "ffmpeg", b"binary-a");
    let cache = Mp3Cache::new(scratch.root.join("cache"));
    let task_a = task(b"source-a", "anull");
    let a = cache.key(&task_a, &tool).unwrap();
    let mut folded_plan = task_a.plan().clone();
    if let ConversionPlan::AudioEncode { downmix, .. } = &mut folded_plan {
        *downmix = DownmixLaw::PolarityFold;
    }
    let folded = ConversionTask::new(task_a.snapshot_sha256().to_string(), folded_plan);
    assert_ne!(task_a.task_key(), folded.task_key());
    assert_ne!(a, cache.key(&folded, &tool).unwrap());
    let moved = scratch.write_source("elsewhere", "ffmpeg", b"binary-a");
    assert_eq!(a, cache.key(&task_a, &moved).unwrap());
    fs::write(&tool, b"binary-b-changed").unwrap();
    assert_ne!(a, cache.key(&task_a, &tool).unwrap());
    assert_ne!(a, cache.key(&task(b"source-b", "anull"), &moved).unwrap());
    assert_ne!(
        a,
        cache.key(&task(b"source-a", "volume=0.5"), &moved).unwrap()
    );
    let sha = super::super::sha256_file(&moved).unwrap().0;
    assert_ne!(a, key(&task_a, &sha, "another-app", "anull"));
    assert_ne!(
        a,
        key(&task_a, &sha, env!("CARGO_PKG_VERSION"), "another-argument")
    );
    assert!(cache.key(&task_a, &scratch.root.join("missing")).is_none());
}

#[test]
fn eviction_during_read_keeps_owned_bytes_and_never_serves_a_partial_output() {
    use std::io::Read;
    let ffmpeg = crate::support::ffmpeg::get_ffmpeg_path().expect("ffmpeg requis");
    let scratch = Scratch::new("mp3-disk-eviction");
    let cache = Mp3Cache::new(scratch.root.join("cache"));
    let bytes = wav_bytes(&tone(440.0, 0.5, 0.5));
    let task = task(&bytes, "anull");
    let key = cache.key(&task, &ffmpeg).unwrap();
    let cold = execute(
        &scratch.root.join("cold"),
        Some(&cache.root),
        &ffmpeg,
        &bytes,
        "anull",
    )
    .0;
    let mut file = fs::File::open(cache.path(&key)).unwrap();
    let mut prefix = [0; 8];
    file.read_exact(&mut prefix).unwrap();
    disk_cache::purge(&cache.root, "mp3cache", 0);
    let mut rest = Vec::new();
    file.read_to_end(&mut rest).unwrap();
    drop(file);
    assert_eq!(&rest[HEADER - 8..], cold);
    assert_eq!(
        execute(
            &scratch.root.join("evicted"),
            Some(&cache.root),
            &ffmpeg,
            &bytes,
            "anull"
        ),
        (cold.clone(), 1)
    );
    let owned = cache.load(&key).unwrap();
    disk_cache::purge(&cache.root, "mp3cache", 0);
    assert_eq!(owned, cold);
    assert!(!cache.path(&key).exists());
}

#[test]
fn failure_deadline_and_cancellation_never_write_an_entry() {
    let ffmpeg = crate::support::ffmpeg::get_ffmpeg_path().expect("ffmpeg requis");
    let scratch = Scratch::new("mp3-disk-failures");
    let cache_dir = scratch.root.join("cache");
    for (name, bytes, filters, deadline, cancelled) in [
        (
            "failed",
            b"invalid audio".to_vec(),
            "anull",
            DEADLINE,
            false,
        ),
        (
            "deadline",
            wav_bytes(&tone(440.0, 2.0, 0.5)),
            "arealtime",
            Duration::from_millis(50),
            false,
        ),
        (
            "cancelled",
            wav_bytes(&tone(440.0, 2.0, 0.5)),
            "anull",
            DEADLINE,
            true,
        ),
        (
            "cancel-encoding",
            wav_bytes(&tone(440.0, 2.0, 0.5)),
            "arealtime",
            DEADLINE,
            false,
        ),
    ] {
        let workspace = AdvancedWorkspace::open(&scratch.root.join(name)).unwrap();
        let task = task(&bytes, filters);
        fs::write(workspace.snapshot_path(task.snapshot_sha256()), bytes).unwrap();
        let mut executor = TaskExecutor::new(&workspace, &ffmpeg, deadline);
        executor.cache = Some(Mp3Cache::new(cache_dir.clone()));
        let launches = executor.launches.clone();
        let cancel = || cancelled || (name == "cancel-encoding" && launches.count() > 0);
        executor = executor.with_cancel(Some(&cancel));
        let result = executor.run(&task);
        assert!(result.is_err(), "{name}");
        if cancelled || name == "cancel-encoding" {
            assert_eq!(result, Err(ExecutionFailure::Cancelled));
        }
        if name == "cancel-encoding" {
            assert_eq!(launches.count(), 1, "annulation pendant le processus lancé");
        }
        assert!(!workspace.output_path(&task.task_key()).exists());
        assert!(!cache_dir.exists());
    }
}

struct CacheScope;
impl Drop for CacheScope {
    fn drop(&mut self) {
        TEST_ROOT.with(|root| *root.borrow_mut() = None);
        TEST_LAUNCHES.with(|counter| *counter.borrow_mut() = None);
    }
}

fn normalize(value: &mut serde_json::Value, stage: &str, canonical: &str) {
    match value {
        serde_json::Value::String(s) => *s = s.replace(canonical, "STAGE").replace(stage, "STAGE"),
        serde_json::Value::Object(map) => map
            .values_mut()
            .for_each(|v| normalize(v, stage, canonical)),
        serde_json::Value::Array(items) => items
            .iter_mut()
            .for_each(|v| normalize(v, stage, canonical)),
        _ => {}
    }
}

#[test]
fn normalize_short_and_canonical_windows_stage_paths() {
    let short = r"C:\Users\RUNNER~1\AppData\Local\Temp\stage";
    let canonical = r"\\?\C:\Users\runneradmin\AppData\Local\Temp\stage";
    let mut report = serde_json::json!([{
        "staged_asset_path": format!(r"{short}\assets\sound"),
        "source_path": format!(r"{canonical}\_analysis\outputs\key"),
    }]);
    normalize(&mut report, short, canonical);
    assert_eq!(report[0]["staged_asset_path"], r"STAGE\assets\sound");
    assert_eq!(report[0]["source_path"], r"STAGE\_analysis\outputs\key");
}

#[test]
fn complete_pack_zip_warnings_summary_and_trust_are_equal_cold_hot_and_disabled() {
    use crate::domain::project::Project;
    use crate::native_pack::generate_native_pack_v1_with_cancel;
    use serde_json::json;
    let scratch = Scratch::new("mp3-disk-pack");
    let cache_dir = scratch.root.join("cache");
    let _scope = CacheScope;
    let image = scratch.write_source("src", "cover.png", &png_bytes(320, 240, 7));
    let a = scratch.write_source("src", "a.wav", &wav_bytes(&tone(440.0, 1.0, 0.001)));
    let b = scratch.write_source("src", "b.wav", &wav_bytes(&silence(1.0)));
    for kind in ["pack", "simple"] {
        let project: Project = serde_json::from_value(json!({
            "name": "Cache", "projectType": kind, "packUuid": ENTRY, "packVersion": 1,
            "rootAudio": a, "rootImage": image, "thumbnailImage": image,
            "rootEntries": [{"id": "story", "type": "story", "name": "Histoire", "audio": b, "image": image}],
            "globalOptions": {"silenceMode": "off", "harmonizeLoudness": true, "autoNext": false, "nightMode": false}
        })).unwrap();
        let mut results = Vec::new();
        fn sounds(zip: &[u8]) -> std::collections::BTreeMap<String, Vec<u8>> {
            use std::io::Read;
            let mut archive = zip::ZipArchive::new(std::io::Cursor::new(zip)).unwrap();
            let mut sounds = std::collections::BTreeMap::new();
            for index in 0..archive.len() {
                let mut file = archive.by_index(index).unwrap();
                if file.name().ends_with(".mp3") {
                    let mut bytes = Vec::new();
                    file.read_to_end(&mut bytes).unwrap();
                    sounds.insert(file.name().to_string(), bytes);
                }
            }
            sounds
        }
        for (name, enabled) in [("cold", true), ("hot", true), ("disabled", false)] {
            TEST_ROOT.with(|root| *root.borrow_mut() = Some(enabled.then(|| cache_dir.join(kind))));
            let out = scratch.root.join(format!("{kind}-{name}"));
            fs::create_dir_all(&out).unwrap();
            let start = Instant::now();
            let launches = crate::support::tool_run::LaunchCounter::new();
            TEST_LAUNCHES.with(|counter| *counter.borrow_mut() = Some(launches.clone()));
            let result = generate_native_pack_v1_with_cancel(
                &project,
                out.to_str().unwrap(),
                &|_| {},
                &|| false,
            )
            .unwrap();
            eprintln!(
                "Projet témoin {kind} {name} : {:?}, {} encodages",
                start.elapsed(),
                launches.count()
            );
            assert_eq!(launches.count(), if name == "hot" { 0 } else { 2 });
            assert!(!result.warnings.is_empty(), "avis réellement exercés");
            results.push((
                sounds(&fs::read(result.zip_path).unwrap()),
                serde_json::to_value(result.warnings).unwrap(),
                serde_json::to_value(result.gate_observations).unwrap(),
                result.outputs,
            ));
        }
        assert_eq!(results[0], results[1], "{kind} froid = chaud");
        assert_eq!(results[0], results[2], "{kind} sans cache");

        // Le bilan complet est comparé aussi ; seuls ses chemins temporaires
        // de génération sont ramenés à une même racine.
        let mut reports = Vec::new();
        let mut archives = Vec::new();
        let mut document = None;
        for (name, enabled) in [
            ("cold-report", true),
            ("hot-report", true),
            ("off-report", false),
        ] {
            TEST_ROOT.with(|root| {
                *root.borrow_mut() = Some(enabled.then(|| cache_dir.join(format!("{kind}-report"))))
            });
            TEST_LAUNCHES.with(|counter| *counter.borrow_mut() = None);
            let context = crate::support::audio_norm::analysis::AnalysisContext::for_tests();
            let report = crate::native_pack::assets::pipeline::prepare_native_pack_assets_report_with_cancel(
                &project, &|_| {}, &|| false, &context,
            ).unwrap_or_else(|error| panic!("{name}: {error}"));
            // Les menus allouent des UUID aléatoires à chaque construction.
            // On garde le même document en entrée du vrai writer pour isoler
            // la parité au bit de la préparation et de l'archive complète.
            let document = document
                .get_or_insert_with(|| crate::native_pack::build_story_document(&report).unwrap());
            let identity =
                crate::native_pack::output_identity::for_project(&project, None).unwrap();
            let written = crate::native_pack::writer::write_native_pack_archive_with_recipe(
                &report,
                document,
                &scratch.root.join(format!("{kind}-{name}-zip")),
                &identity,
                None,
            )
            .unwrap();
            let bytes = fs::read(written.zip_path).unwrap();
            let mut zip = zip::ZipArchive::new(std::io::Cursor::new(&bytes)).unwrap();
            assert_eq!(
                zip.by_index(0).unwrap().last_modified().unwrap().year(),
                1980
            );
            drop(zip);
            archives.push(bytes);
            let mut value = serde_json::to_value(&report).unwrap();
            let canonical = fs::canonicalize(&report.stage_dir).unwrap();
            normalize(&mut value, &report.stage_dir, &canonical.to_string_lossy());
            fs::remove_dir_all(report.stage_dir).unwrap();
            reports.push(value);
        }
        assert_eq!(reports[0], reports[1], "bilan {kind} froid = chaud");
        assert_eq!(reports[0], reports[2], "bilan {kind} sans cache");
        assert!(
            archives[0] == archives[1],
            "ZIP complet {kind} froid = chaud"
        );
        assert!(archives[0] == archives[2], "ZIP complet {kind} sans cache");

        TEST_ROOT.with(|root| *root.borrow_mut() = Some(Some(cache_dir.join(kind))));
        let launches = crate::support::tool_run::LaunchCounter::new();
        TEST_LAUNCHES.with(|counter| *counter.borrow_mut() = Some(launches.clone()));
        fs::write(
            &a,
            wav_bytes(&tone(
                if kind == "pack" { 660.0 } else { 880.0 },
                1.0,
                0.001,
            )),
        )
        .unwrap();
        let out = scratch.root.join(format!("{kind}-edited"));
        fs::create_dir_all(&out).unwrap();
        generate_native_pack_v1_with_cancel(&project, out.to_str().unwrap(), &|_| {}, &|| false)
            .unwrap();
        assert_eq!(
            launches.count(),
            1,
            "petite retouche : un seul son réencodé"
        );
    }
}

#[test]
fn entries_from_another_app_or_ffmpeg_are_reencoded() {
    let ffmpeg = crate::support::ffmpeg::get_ffmpeg_path().expect("ffmpeg requis");
    let scratch = Scratch::new("mp3-disk-foreign");
    let bytes = wav_bytes(&tone(440.0, 0.5, 0.5));
    let task = task(&bytes, "anull");
    let (expected, _) = execute(&scratch.root.join("off"), None, &ffmpeg, &bytes, "anull");
    let output = scratch.write_source("output", "valid.mp3", &expected);
    let tool_sha = super::super::sha256_file(&ffmpeg).unwrap().0;
    for (name, sha, version) in [
        ("old-app", tool_sha.as_str(), "old-app"),
        ("old-tool", "old-tool-sha", env!("CARGO_PKG_VERSION")),
    ] {
        let cache = Mp3Cache::new(scratch.root.join(name));
        cache.store(&key(&task, sha, version, "anull"), &output);
        assert_eq!(
            execute(
                &scratch.root.join(format!("run-{name}")),
                Some(&cache.root),
                &ffmpeg,
                &bytes,
                "anull"
            ),
            (expected.clone(), 1)
        );
    }
}
