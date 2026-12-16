//! Cache disque : relecture après redémarrage, entrée corrompue, tronquée ou
//! d'un autre format, éviction pendant une lecture, deux demandeurs dont un
//! annule, clé, purge, pastille. L'égalité froid = chaud = sans cache sur tous
//! les témoins, avis compris, est dans `community_pack_checker/audio/disk_cache_parity.rs`.

use std::sync::atomic::{AtomicBool, Ordering};
use std::time::SystemTime;

use super::super::cache::codec;
use super::super::cache::{decode_entry, entry_digest, APP_VERSION, ENTRY_EXTENSION};
use super::super::context::AnalysisKey;
use super::super::loudness_pass::LoudnessKey;
use super::super::tasks::{TaskKey, TaskValue};
use super::*;
use crate::support::audio_norm::DEVICE_DOWNMIX_FILTER;

fn disk_context(dir: &Path) -> AnalysisContext {
    AnalysisContext::new(ffmpeg()).with_disk_cache(dir.to_path_buf())
}

fn entries(dir: &Path) -> Vec<PathBuf> {
    let mut found: Vec<PathBuf> = std::fs::read_dir(dir)
        .map(|entries| {
            entries
                .flatten()
                .map(|entry| entry.path())
                .filter(|path| path.extension().is_some_and(|ext| ext == ENTRY_EXTENSION))
                .collect()
        })
        .unwrap_or_default();
    found.sort();
    found
}

fn level_of(ctx: &AnalysisContext, analysis: &SoundAnalysis, path: &Path) -> LoudnessOutcome {
    loudness(
        ctx,
        analysis,
        &request(path, MeasureSet::BASE),
        &[DEVICE_DOWNMIX_FILTER.to_string()],
        LoudnessMode::Generation,
        &never,
    )
}

fn analysis_digest(ctx: &AnalysisContext, path: &Path) -> [u8; 32] {
    let key = TaskKey::Analysis(ctx.analysis_key(sha_of(path), None, DownmixLaw::Ordinary));
    ctx.disk_cache()
        .and_then(|disk| disk.digest(&key))
        .expect("clé disque")
}

fn entry_of(dir: &Path, digest: &[u8; 32]) -> PathBuf {
    let name: String = digest.iter().map(|byte| format!("{byte:02x}")).collect();
    dir.join(format!("{name}.{ENTRY_EXTENSION}"))
}

fn set_age(path: &Path, age: Duration) {
    std::fs::OpenOptions::new()
        .write(true)
        .open(path)
        .expect("entrée")
        .set_modified(SystemTime::now() - age)
        .expect("date de l'entrée");
}

#[test]
fn analysis_and_level_are_read_back_after_a_restart_without_ffmpeg() {
    let dir = scratch("disk-restart");
    let path = witness("wav-stereo-44k");
    let first = disk_context(&dir);
    let analysis = analyze_now(&first, &path, MeasureSet::WITH_ENVELOPE);
    let level = level_of(&first, &analysis, &path);
    assert!(matches!(level, LoudnessOutcome::Measured(_)));
    assert_eq!(first.launch_count(), 2);
    assert_eq!(entries(&dir).len(), 2, "une entrée par passe");
    drop(first);

    let second = disk_context(&dir);
    let again = analyze_now(&second, &path, MeasureSet::WITH_ENVELOPE);
    assert_eq!(*again, *analysis, "relue au bit");
    assert_eq!(level_of(&second, &again, &path), level);
    assert_eq!(second.launch_count(), 0, "aucun ffmpeg à chaud");
    // Puis servie par la mémoire du nouveau contexte.
    assert!(Arc::ptr_eq(
        &again,
        &analyze_now(&second, &path, MeasureSet::BASE)
    ));
}

/// Un son refusé ou récupéré n'est jamais écrit sur disque (son refus peut
/// venir d'un échec passager de ffmpeg) : après un redémarrage, il est
/// réanalysé et rend la même décodabilité. Un son propre est relu au bit, sans
/// ffmpeg.
#[test]
fn rejected_and_recovered_sounds_are_reanalysed_after_a_restart() {
    let dir = scratch("disk-rejected");
    let first = disk_context(&dir);
    let mut kinds = Vec::new();
    for id in [
        "random-bytes",
        "truncated-header",
        "mp3-damaged-middle",
        "empty-0b",
    ] {
        let path = witness(id);
        let analysis = analyze_now(&first, &path, MeasureSet::WITH_ENVELOPE);
        let kind = std::mem::discriminant(&analysis.decodability);
        kinds.push(kind);
        let restarted = disk_context(&dir);
        let again = analyze_now(&restarted, &path, MeasureSet::WITH_ENVELOPE);
        if matches!(analysis.decodability, Decodability::Clean) {
            assert_eq!(*again, *analysis, "{id} : propre, relu au bit");
            assert_eq!(restarted.launch_count(), 0, "{id} : propre, relu");
        } else {
            assert_eq!(std::mem::discriminant(&again.decodability), kind, "{id}");
            assert!(restarted.launch_count() > 0, "{id} : réanalysé");
            assert!(
                !entry_of(&dir, &analysis_digest(&restarted, &path)).exists(),
                "{id} : jamais écrit sur disque"
            );
        }
    }
    assert!(
        kinds
            .iter()
            .any(|kind| *kind != std::mem::discriminant(&Decodability::Clean)),
        "au moins un témoin non propre"
    );
}

/// Abîme l'unique entrée, puis vérifie qu'elle est ignorée, refaite à
/// l'identique et réécrite lisible.
fn damaged_entry_is_redone(name: &str, damage: impl Fn(&Path)) {
    let dir = scratch(name);
    let path = witness("wav-mono-44k");
    let first = disk_context(&dir);
    let reference = analyze_now(&first, &path, MeasureSet::WITH_ENVELOPE);
    let [entry] = entries(&dir).try_into().expect("une seule entrée");
    damage(&entry);

    let second = disk_context(&dir);
    assert_eq!(
        *analyze_now(&second, &path, MeasureSet::WITH_ENVELOPE),
        *reference
    );
    assert_eq!(
        second.launch_count(),
        1,
        "{name} : entrée ignorée, analyse refaite"
    );

    let third = disk_context(&dir);
    assert_eq!(
        *analyze_now(&third, &path, MeasureSet::WITH_ENVELOPE),
        *reference
    );
    assert_eq!(third.launch_count(), 0, "{name} : entrée réécrite lisible");
}

fn rewrite(path: &Path, change: impl FnOnce(&mut Vec<u8>)) {
    let mut bytes = std::fs::read(path).expect("entrée");
    change(&mut bytes);
    std::fs::write(path, bytes).expect("réécriture");
}

#[test]
fn a_corrupt_entry_is_ignored_then_redone() {
    damaged_entry_is_redone("disk-corrupt", |entry| {
        rewrite(entry, |bytes| {
            let last = bytes.len() - 1;
            bytes[last] ^= 0x5a;
        });
    });
    damaged_entry_is_redone("disk-corrupt-length", |entry| {
        // Longueur annoncée fausse, somme de contrôle intacte.
        rewrite(entry, |bytes| bytes[40] ^= 1);
    });
}

#[test]
fn a_truncated_entry_is_ignored_then_redone() {
    damaged_entry_is_redone("disk-truncated", |entry| {
        rewrite(entry, |bytes| bytes.truncate(bytes.len() / 2));
    });
    damaged_entry_is_redone("disk-truncated-header", |entry| {
        rewrite(entry, |bytes| bytes.truncate(10));
    });
    damaged_entry_is_redone("disk-empty", |entry| {
        rewrite(entry, Vec::clear);
    });
}

#[test]
fn an_entry_of_another_format_is_ignored_then_redone() {
    damaged_entry_is_redone("disk-format", |entry| {
        rewrite(entry, |bytes| {
            bytes[4..8].copy_from_slice(&99_u32.to_le_bytes())
        });
    });
    damaged_entry_is_redone("disk-magic", |entry| {
        rewrite(entry, |bytes| bytes[0] = b'X');
    });
}

#[test]
fn an_eviction_during_a_read_never_serves_a_partial_entry() {
    use std::io::Read;
    let dir = scratch("disk-evict-read");
    let path = witness("wav-stereo-44k");
    let writer = disk_context(&dir);
    let reference = analyze_now(&writer, &path, MeasureSet::WITH_ENVELOPE);
    let digest = analysis_digest(&writer, &path);
    let [entry] = entries(&dir).try_into().expect("une seule entrée");

    // Un lecteur a ouvert l'entrée et en a lu le début quand la purge passe.
    let mut reader = std::fs::File::open(&entry).expect("ouverture");
    let mut bytes = vec![0_u8; 16];
    reader.read_exact(&mut bytes).expect("début de l'entrée");
    let evictor = AnalysisContext::new(ffmpeg()).with_disk_cache_limit(dir.clone(), 0);
    evictor.disk_cache().unwrap().purge();
    reader.read_to_end(&mut bytes).expect("fin de l'entrée");
    drop(reader);
    match decode_entry(&bytes, &digest) {
        Some(TaskValue::Analysis(read)) => assert_eq!(*read, *reference),
        _ => panic!("la lecture commencée rend l'entrée entière"),
    }
    // Suppression faite, ou sautée (fichier ouvert) et reprise ensuite.
    evictor.disk_cache().unwrap().purge();
    assert!(entries(&dir).is_empty(), "entrée évincée");
    let after = disk_context(&dir);
    assert_eq!(
        *analyze_now(&after, &path, MeasureSet::WITH_ENVELOPE),
        *reference
    );
    assert_eq!(after.launch_count(), 1, "évincée : analyse refaite");
}

#[test]
fn concurrent_writes_and_evictions_never_serve_a_wrong_value() {
    let dir = scratch("disk-evict-race");
    let path = witness("wav-stereo-44k");
    let writer = disk_context(&dir);
    let reference = analyze_now(&writer, &path, MeasureSet::WITH_ENVELOPE);
    let digest = analysis_digest(&writer, &path);
    let value = TaskValue::Analysis(reference.clone());
    let stop = Arc::new(AtomicBool::new(false));
    let churn = {
        let stop = stop.clone();
        let dir = dir.clone();
        let value = value.clone();
        std::thread::spawn(move || {
            let writer = disk_context(&dir);
            let evictor = AnalysisContext::new(ffmpeg()).with_disk_cache_limit(dir, 0);
            while !stop.load(Ordering::SeqCst) {
                writer.disk_cache().unwrap().store(&digest, &value);
                evictor.disk_cache().unwrap().purge();
            }
        })
    };
    let reader = disk_context(&dir);
    let (mut hits, mut misses) = (0, 0);
    for _ in 0..300 {
        match reader.disk_cache().unwrap().load(&digest) {
            Some(TaskValue::Analysis(read)) => {
                assert_eq!(*read, *reference);
                hits += 1;
            }
            Some(TaskValue::Loudness(_)) => panic!("valeur d'une autre clé"),
            None => misses += 1,
        }
    }
    stop.store(true, Ordering::SeqCst);
    churn.join().unwrap();
    assert_eq!(hits + misses, 300);
}

/// Lance une analyse lente sur un fil ; rend son drapeau d'annulation et son résultat.
fn spawn_slow(
    ctx: &AnalysisContext,
    path: &Path,
) -> (
    Arc<AtomicBool>,
    std::thread::JoinHandle<Result<Arc<SoundAnalysis>, AnalysisError>>,
) {
    let cancel = Arc::new(AtomicBool::new(false));
    let flag = cancel.clone();
    let ctx = ctx.clone();
    let path = path.to_path_buf();
    let handle = std::thread::spawn(move || {
        analyze(&ctx, &request(&path, MeasureSet::WITH_ENVELOPE), &|| {
            flag.load(Ordering::SeqCst)
        })
    });
    (cancel, handle)
}

#[test]
fn one_requester_cancels_the_other_gets_the_result_and_writes_the_entry() {
    let dir = scratch("disk-shared-one");
    let path = sine_wav(&dir, "slow.wav", 3.0);
    let cache = dir.join("cache");
    let ctx = slow_context().with_disk_cache(cache.clone());
    let (cancel_a, first) = spawn_slow(&ctx, &path);
    wait_for_launch(&ctx, 1);
    let (_cancel_b, second) = spawn_slow(&ctx, &path);
    std::thread::sleep(Duration::from_millis(300));
    cancel_a.store(true, Ordering::SeqCst);
    assert_eq!(first.join().unwrap().unwrap_err(), AnalysisError::Cancelled);
    let analysis = second
        .join()
        .unwrap()
        .expect("B reçoit le résultat complet");
    assert_eq!(ctx.launch_count(), 1);
    assert_eq!(entries(&cache).len(), 1, "le résultat complet est écrit");

    let restarted = disk_context(&cache);
    assert_eq!(
        *analyze_now(&restarted, &path, MeasureSet::WITH_ENVELOPE),
        *analysis
    );
    assert_eq!(restarted.launch_count(), 0);
}

#[test]
fn when_everybody_cancels_nothing_is_written_to_disk() {
    let dir = scratch("disk-shared-all");
    let path = sine_wav(&dir, "slow.wav", 4.0);
    let cache = dir.join("cache");
    let ctx = slow_context().with_disk_cache(cache.clone());
    let (cancel_a, first) = spawn_slow(&ctx, &path);
    wait_for_launch(&ctx, 1);
    let (cancel_b, second) = spawn_slow(&ctx, &path);
    std::thread::sleep(Duration::from_millis(200));
    cancel_a.store(true, Ordering::SeqCst);
    cancel_b.store(true, Ordering::SeqCst);
    assert_eq!(first.join().unwrap().unwrap_err(), AnalysisError::Cancelled);
    assert_eq!(
        second.join().unwrap().unwrap_err(),
        AnalysisError::Cancelled
    );
    assert!(entries(&cache).is_empty(), "rien de partiel sur disque");
}

#[test]
fn the_key_changes_when_any_single_element_changes() {
    let ctx = AnalysisContext::for_tests();
    let content = [7_u8; 32];
    let ffmpeg_sha = [9_u8; 32];
    let base = ctx.analysis_key(content, None, DownmixLaw::Ordinary);
    let analysis = |key: AnalysisKey| TaskKey::Analysis(key);
    let level = |key: AnalysisKey, filters: &str, mode| {
        TaskKey::Loudness(LoudnessKey {
            analysis: key,
            filters: filters.to_string(),
            mode,
        })
    };
    let digest = |key: &TaskKey| entry_digest(key, &ffmpeg_sha, APP_VERSION);
    let reference = digest(&analysis(base.clone()));

    let mut other_content = content;
    other_content[31] ^= 1;
    let variants = [
        (
            "contenu",
            analysis(ctx.analysis_key(other_content, None, DownmixLaw::Ordinary)),
        ),
        (
            "flux",
            analysis(ctx.analysis_key(content, Some(1), DownmixLaw::Ordinary)),
        ),
        (
            "version",
            analysis(ctx.with_version(ANALYSIS_VERSION + 1).analysis_key(
                content,
                None,
                DownmixLaw::Ordinary,
            )),
        ),
        ("passe B", level(base.clone(), "", LoudnessMode::Generation)),
    ];
    for (name, key) in &variants {
        assert_ne!(digest(key), reference, "{name}");
    }
    assert_ne!(
        entry_digest(&analysis(base.clone()), &[8_u8; 32], APP_VERSION),
        reference,
        "binaire ffmpeg"
    );
    assert_ne!(
        entry_digest(&analysis(base.clone()), &ffmpeg_sha, "0.0.0-autre"),
        reference,
        "version de l'application"
    );
    // Passe B : filtres et mode.
    let measured = digest(&level(base.clone(), "a,b", LoudnessMode::Generation));
    assert_ne!(
        digest(&level(base.clone(), "a,c", LoudnessMode::Generation)),
        measured,
        "filtres"
    );
    assert_ne!(
        digest(&level(base.clone(), "a,b", LoudnessMode::Strict)),
        measured,
        "mode"
    );
    assert_ne!(
        digest(&level(base.clone(), "a,b", LoudnessMode::Level)),
        measured,
        "mode"
    );
    // L'identité de session de ffmpeg (chemin, taille, date) n'entre pas : son
    // SHA-256 la remplace sur disque. La loi de rabattement n'a qu'une valeur
    // (`DownmixLaw::Ordinary`) ; son étiquette est dans la clé.
    let other_identity = ctx.with_identity(ctx.identity.altered());
    assert_eq!(
        digest(&analysis(other_identity.analysis_key(
            content,
            None,
            DownmixLaw::Ordinary
        ))),
        reference
    );
    assert_eq!(digest(&analysis(base)), reference, "clé stable");
}

#[test]
fn another_analysis_version_recomputes_into_its_own_entry() {
    let dir = scratch("disk-version");
    let path = witness("wav-mono-44k");
    let current = disk_context(&dir);
    let reference = analyze_now(&current, &path, MeasureSet::BASE);
    let next = disk_context(&dir).with_version(ANALYSIS_VERSION + 1);
    assert_eq!(*analyze_now(&next, &path, MeasureSet::BASE), *reference);
    assert_eq!(next.launch_count(), 1, "autre version : recalcul");
    assert_eq!(entries(&dir).len(), 2);
}

#[test]
fn an_entry_written_by_another_app_version_is_not_read() {
    let dir = scratch("disk-app-version");
    let path = witness("wav-mono-44k");
    let older =
        AnalysisContext::new(ffmpeg()).with_disk_cache_app_version(dir.clone(), "0.0.0-test");
    let reference = analyze_now(&older, &path, MeasureSet::BASE);
    assert_eq!(entries(&dir).len(), 1);
    let current = disk_context(&dir);
    assert_eq!(*analyze_now(&current, &path, MeasureSet::BASE), *reference);
    assert_eq!(
        current.launch_count(),
        1,
        "autre version de l'app : recalcul"
    );
    assert_eq!(entries(&dir).len(), 2, "chaque version a sa propre entrée");
}

#[test]
fn a_wider_request_replaces_the_disk_entry_then_both_are_served() {
    let dir = scratch("disk-wider");
    let path = witness("wav-stereo-44k");
    analyze_now(&disk_context(&dir), &path, MeasureSet::BASE);
    let wider = disk_context(&dir);
    let wide = analyze_now(&wider, &path, MeasureSet::WITH_ENVELOPE);
    assert_eq!(wider.launch_count(), 1, "entrée plus étroite : recalcul");
    assert!(wide.envelope.is_some());
    assert_eq!(entries(&dir).len(), 1, "l'entrée est remplacée");
    for measures in [MeasureSet::WITH_ENVELOPE, MeasureSet::BASE] {
        let warm = disk_context(&dir);
        assert_eq!(*analyze_now(&warm, &path, measures), *wide);
        assert_eq!(warm.launch_count(), 0);
    }
}

#[test]
fn local_only_and_the_badge_never_write_to_disk_but_read_it() {
    let dir = scratch("disk-local");
    let path = witness("wav-mono-44k");
    let ctx = disk_context(&dir);
    let mut local = request(&path, MeasureSet::WITH_ENVELOPE);
    local.sharing = Sharing::LocalOnly;
    let analysis = analyze(&ctx, &local, &never).expect("analyse locale");
    loudness(
        &ctx,
        &analysis,
        &local,
        &[DEVICE_DOWNMIX_FILTER.to_string()],
        LoudnessMode::Level,
        &never,
    );
    crate::support::audio_norm::measure_audio_level(&ctx, &path, [3_u8; 32]).expect("pastille");
    assert!(
        entries(&dir).is_empty(),
        "LocalOnly n'écrit rien sur disque"
    );

    analyze_now(&ctx, &path, MeasureSet::WITH_ENVELOPE);
    assert_eq!(entries(&dir).len(), 1);
    let reader = disk_context(&dir);
    analyze(&reader, &local, &never).expect("lecture locale");
    assert_eq!(reader.launch_count(), 0, "LocalOnly lit l'entrée partagée");
    assert_eq!(entries(&dir).len(), 1);
}

#[test]
fn without_a_readable_ffmpeg_nothing_touches_the_disk() {
    let dir = scratch("disk-no-ffmpeg");
    let cache = dir.join("cache");
    let ctx = AnalysisContext::new(PathBuf::from("/missing/ffmpeg")).with_disk_cache(cache.clone());
    let path = witness("wav-mono-44k");
    assert_eq!(
        analyze(&ctx, &request(&path, MeasureSet::BASE), &never).unwrap_err(),
        AnalysisError::NotLaunched
    );
    assert!(!cache.exists());
}

#[test]
fn the_purge_drops_old_entries_leftovers_and_the_least_recent_beyond_the_size() {
    let dir = scratch("disk-purge");
    let ctx = disk_context(&dir);
    let ids = ["wav-mono-44k", "wav-stereo-44k", "wav-stereo-48k"];
    let mut written = Vec::new();
    for id in ids {
        let path = witness(id);
        analyze_now(&ctx, &path, MeasureSet::BASE);
        let digest = analysis_digest(&ctx, &path);
        let entry = entries(&dir)
            .into_iter()
            .find(|entry| {
                entry.file_stem().is_some_and(|stem| {
                    stem.to_string_lossy()
                        .starts_with(&format!("{:02x}", digest[0]))
                })
            })
            .expect("entrée écrite");
        written.push(entry);
    }
    assert_eq!(entries(&dir).len(), 3);
    for (index, entry) in written.iter().enumerate() {
        set_age(entry, Duration::from_secs(3600 * (3 - index as u64)));
    }
    let size = |path: &Path| std::fs::metadata(path).unwrap().len();
    let limit = size(&written[1]) + size(&written[2]);
    AnalysisContext::new(ffmpeg())
        .with_disk_cache_limit(dir.clone(), limit)
        .disk_cache()
        .unwrap()
        .purge();
    assert_eq!(entries(&dir), {
        let mut kept = vec![written[1].clone(), written[2].clone()];
        kept.sort();
        kept
    });

    // Par âge : une entrée inutilisée depuis plus de 30 jours, un temporaire
    // abandonné depuis plus d'une heure.
    set_age(&written[1], Duration::from_secs(31 * 24 * 3600));
    let leftover = dir.join("abandoned.tmp1-0");
    std::fs::write(&leftover, b"x").unwrap();
    set_age(&leftover, Duration::from_secs(2 * 3600));
    let recent = dir.join("writing.tmp1-1");
    std::fs::write(&recent, b"x").unwrap();
    ctx.disk_cache().unwrap().purge();
    assert_eq!(entries(&dir), vec![written[2].clone()]);
    assert!(!leftover.exists());
    assert!(recent.exists(), "une écriture en cours est gardée");
}

#[test]
fn every_kind_of_value_round_trips_and_strict_reading_refuses_the_rest() {
    let issue = RawIssue {
        outcome: crate::support::tool_run::ToolOutcome::Failed,
        produced_data: false,
        detail: "Invalid data — é".to_string(),
    };
    let wide = CompactEnvelope::from_pairs(&[(0.123_456_789_012, -12.5), (0.5, f64::NAN)]);
    assert!(!wide.is_compact());
    let analysis = SoundAnalysis {
        decodability: Decodability::Rejected { permissive: issue },
        stream: Some(StreamInfo {
            codec: None,
            sample_rate: Some(48_000),
            channel_name: Some("5.1(side)".to_string()),
            channel_count: None,
            duration_secs: Some(f64::NEG_INFINITY),
        }),
        clip: Some(ClipStats {
            peak_db: -0.0,
            peak_count: None,
            samples: 7,
        }),
        envelope: Some(wide),
        mono: None,
        measures: MeasureSet::WITH_ENVELOPE,
        downmix: DownmixLaw::Ordinary,
    };
    let values = [
        TaskValue::Analysis(Arc::new(analysis.clone())),
        TaskValue::Analysis(Arc::new(SoundAnalysis {
            decodability: Decodability::Clean,
            stream: None,
            clip: None,
            envelope: Some(CompactEnvelope::from_pairs(&[
                (0.0, f64::NEG_INFINITY),
                (0.023_22, -3.0),
            ])),
            measures: MeasureSet::WITH_ENVELOPE,
            ..analysis.clone()
        })),
        TaskValue::Loudness(LoudnessOutcome::Measured(LoudnessMeasure {
            integrated_lufs: -14.25,
            true_peak_db: -0.5,
            loudness_range_lu: 3.0,
        })),
        TaskValue::Loudness(LoudnessOutcome::Silent(LoudnessMeasure {
            integrated_lufs: -70.0,
            true_peak_db: f64::NEG_INFINITY,
            loudness_range_lu: 0.0,
        })),
        TaskValue::Loudness(LoudnessOutcome::SummaryMissing),
    ];
    for value in &values {
        let bytes = codec::encode(value).expect("valeur gardée");
        let read = codec::decode(&bytes).expect("relue");
        // Égalité au bit, NaN compris : par l'écriture relue.
        assert_eq!(codec::encode(&read).unwrap(), bytes);
        let mut longer = bytes.clone();
        longer.push(0);
        assert!(codec::decode(&longer).is_none(), "octet de trop");
        assert!(
            codec::decode(&bytes[..bytes.len() - 1]).is_none(),
            "octet de moins"
        );
    }
    match codec::decode(&codec::encode(&values[2]).unwrap()) {
        Some(TaskValue::Loudness(outcome)) => assert_eq!(
            outcome,
            LoudnessOutcome::Measured(LoudnessMeasure {
                integrated_lufs: -14.25,
                true_peak_db: -0.5,
                loudness_range_lu: 3.0,
            })
        ),
        _ => panic!("passe B relue"),
    }
    for incomplete in [
        LoudnessOutcome::ToolFailed { tail: "x".into() },
        LoudnessOutcome::Cancelled,
        LoudnessOutcome::ShortRetryFailed,
    ] {
        assert!(codec::encode(&TaskValue::Loudness(incomplete)).is_none());
    }
    let with_mono = SoundAnalysis {
        mono: Some(MonoSums {
            channels: 2,
            sample_rate: 44100,
            left_squared: 1.0,
            right_squared: 1.0,
            left_right: -1.0,
            windows: Vec::new(),
        }),
        ..analysis
    };
    let encoded = codec::encode(&TaskValue::Analysis(Arc::new(with_mono.clone()))).unwrap();
    let TaskValue::Analysis(decoded) = codec::decode(&encoded).unwrap() else {
        panic!("analyse");
    };
    assert_eq!(decoded.mono, with_mono.mono);
    // L'enveloppe de ce témoin contient NaN : vérifier aussi ses bits, sans
    // comparer les flottants par PartialEq (NaN != NaN).
    assert_eq!(
        codec::encode(&TaskValue::Analysis(decoded)).unwrap(),
        encoded
    );
}

#[test]
fn the_session_context_uses_the_disk_cache_only_once_its_folder_is_known() {
    let tool = ffmpeg();
    let state = SoundAnalysisState::with_resolver(move || Ok(tool.clone()));
    assert!(
        state.context().unwrap().disk_cache().is_none(),
        "pas de dossier : pas de disque"
    );
    let dir = scratch("disk-session");
    state.use_disk_cache(dir.clone());
    let ctx = state.context().unwrap();
    assert!(ctx.disk_cache().is_some(), "contexte refait avec le disque");
    analyze_now(&ctx, &witness("wav-mono-44k"), MeasureSet::BASE);
    assert_eq!(entries(&dir).len(), 1);
    assert!(state.context().unwrap().disk_cache().is_some());
}
