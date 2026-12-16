//! Journal de prise, finalisation FLAC, récupération et espace disque, avec du
//! PCM synthétique (aucun micro). Les tests qui encodent ont besoin du ffmpeg
//! embarqué : sans lui ils le disent et s'arrêtent (jamais « passés » en silence).
use super::*;
use crate::support::user_message::codes;
use crate::support::user_message::MessageTransportAssertions as _;
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;

use crate::services::project_files::recording::{
    finalize as take_finalize, journal as take_journal, take as take_rename,
};

const RATE: u32 = 44_100;
const PLENTY: u64 = 64 * 1024 * 1024 * 1024;

fn ffmpeg_or_skip(test: &str) -> Option<PathBuf> {
    match get_ffmpeg_path() {
        Ok(path) => Some(path),
        Err(error) => {
            eprintln!("[préparation] {test} non exécuté : FFmpeg non résolu ({error})");
            None
        }
    }
}

/// Signal reproductible : sinusoïde plus un bruit congruentiel linéaire.
fn synthetic_pcm(samples: usize, seed: u32) -> Vec<i16> {
    let mut state = seed.wrapping_mul(2_654_435_761).wrapping_add(1);
    (0..samples)
        .map(|i| {
            state = state.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
            let tone = ((i as f64 * 0.05).sin() * 12_000.0) as i32;
            let noise = ((state >> 16) as i32 % 2_000) - 1_000;
            (tone + noise).clamp(-32_768, 32_767) as i16
        })
        .collect()
}

fn recover(dirs: &[PathBuf]) -> RecoveryReport {
    recover_orphan_recordings(dirs, &mut || Box::new(Identity))
}

fn plenty() -> take_journal::FreeSpaceProbe {
    Arc::new(|_| Ok(PLENTY))
}

fn decode_flac(ffmpeg: &Path, path: &Path) -> Vec<i16> {
    let out = Command::new(ffmpeg)
        .args(["-v", "error", "-nostdin", "-i"])
        .arg(path)
        .args(["-f", "s16le", "-c:a", "pcm_s16le", "pipe:1"])
        .stdin(Stdio::null())
        .output()
        .expect("décodage ffmpeg");
    assert!(
        out.status.success() && out.stderr.is_empty(),
        "décodage propre"
    );
    out.stdout
        .chunks_exact(2)
        .map(|pair| i16::from_le_bytes([pair[0], pair[1]]))
        .collect()
}

fn probe_stream(ffmpeg: &Path, path: &Path) -> String {
    let out = Command::new(ffmpeg)
        .args(["-hide_banner", "-nostdin", "-i"])
        .arg(path)
        .stdin(Stdio::null())
        .output()
        .expect("sonde ffmpeg");
    String::from_utf8_lossy(&out.stderr).into_owned()
}

fn recordings_dir(workspace: &Path) -> PathBuf {
    workspace.join("enregistrements")
}

fn names_in(dir: &Path) -> Vec<String> {
    let mut names: Vec<String> = fs::read_dir(dir)
        .map(|entries| {
            entries
                .flatten()
                .map(|entry| entry.file_name().to_string_lossy().into_owned())
                .collect()
        })
        .unwrap_or_default();
    names.sort();
    names
}

fn open_take(
    workspace: &Path,
    name: &str,
    probe: take_journal::FreeSpaceProbe,
) -> RecordingJournal {
    RecordingJournal::open_in_destination_with(
        Some(workspace.to_str().unwrap()),
        None,
        name,
        RATE,
        probe,
    )
    .expect("open take")
}

fn append_in_chunks(take: &mut RecordingJournal, pcm: &[i16], chunk: usize) {
    for part in pcm.chunks(chunk) {
        take.append(part).expect("append");
    }
}

#[test]
fn take_round_trip_is_sample_exact_from_journal_to_flac() {
    let Some(ffmpeg) = ffmpeg_or_skip("take_round_trip") else {
        return;
    };
    let workspace = temp_project_dir("take_round_trip");
    let pcm = synthetic_pcm(3 * RATE as usize + 123, 1);
    let mut take = open_take(&workspace, "prise.flac", plenty());
    // Tailles de blocs variées, dont une supérieure à la taille d'un bloc de journal.
    append_in_chunks(&mut take, &pcm[..50_000], 441);
    append_in_chunks(&mut take, &pcm[50_000..], 100_000);
    assert_eq!(take.sample_count(), pcm.len() as u64);

    let published = take.finish(&mut Identity).expect("finish").path;
    assert_eq!(published, recordings_dir(&workspace).join("prise.flac"));
    assert_eq!(decode_flac(&ffmpeg, &published), pcm);
    let info = probe_stream(&ffmpeg, &published);
    assert!(info.contains("flac"), "{info}");
    assert!(info.contains("44100 Hz, mono, s16"), "{info}");
    assert_eq!(names_in(&recordings_dir(&workspace)), ["prise.flac"]);
    fs::remove_dir_all(workspace).unwrap();
}

#[test]
fn processor_hook_changes_the_delivered_samples_and_flushes_its_tail() {
    let Some(ffmpeg) = ffmpeg_or_skip("processor_hook") else {
        return;
    };
    struct HalveWithTail;
    impl take_finalize::PcmProcessor for HalveWithTail {
        fn process(&mut self, input: &[i16], output: &mut Vec<i16>) -> std::io::Result<()> {
            output.extend(input.iter().map(|sample| sample / 2));
            Ok(())
        }
        fn finish(&mut self, output: &mut Vec<i16>) -> std::io::Result<()> {
            output.extend([7, 7, 7]);
            Ok(())
        }
    }
    let workspace = temp_project_dir("processor_hook");
    let pcm = synthetic_pcm(20_000, 2);
    let mut take = open_take(&workspace, "voix.flac", plenty());
    append_in_chunks(&mut take, &pcm, 3_000);
    let published = take.finish(&mut HalveWithTail).expect("finish").path;
    let mut expected: Vec<i16> = pcm.iter().map(|sample| sample / 2).collect();
    expected.extend([7, 7, 7]);
    assert_eq!(decode_flac(&ffmpeg, &published), expected);
    fs::remove_dir_all(workspace).unwrap();
}

#[test]
fn resampling_preserves_even_a_take_shorter_than_the_swr_filter() {
    let ffmpeg = get_ffmpeg_path().expect("FFmpeg de test");
    let workspace = temp_project_dir("short_resampled_take");
    for (rate, expected_samples) in [(44_100, 2), (96_000, 1)] {
        let mut journal = RecordingJournal::open_in_destination_with(
            Some(workspace.to_str().unwrap()),
            None,
            &format!("prise-{rate}.flac"),
            rate,
            plenty(),
        )
        .unwrap();
        journal.append(&[12_000]).unwrap();
        let take = journal.finish(&mut Denoise::new()).expect("prise courte");
        assert_eq!(take.sample_rate, 48_000);
        assert_eq!(take.samples, expected_samples);
        let pcm = decode_flac(&ffmpeg, &take.path);
        assert_eq!(pcm.len() as u64, expected_samples);
        assert!(pcm.iter().any(|&sample| sample != 0));
    }
    fs::remove_dir_all(workspace).unwrap();
}

#[test]
fn failed_cleanup_keeps_the_journal_and_a_retry_produces_the_cleaned_take() {
    use std::io;
    use take_finalize::PcmProcessor;

    struct FailAtFlush(Denoise);
    impl PcmProcessor for FailAtFlush {
        fn sample_rate(&self, source_rate: u32) -> u32 {
            self.0.sample_rate(source_rate)
        }
        fn process(&mut self, input: &[i16], output: &mut Vec<i16>) -> io::Result<()> {
            self.0.process(input, output)
        }
        fn finish(&mut self, _output: &mut Vec<i16>) -> io::Result<()> {
            Err(io::Error::other("injected RNNoise failure"))
        }
    }

    let ffmpeg = get_ffmpeg_path().expect("FFmpeg de test");
    let workspace = temp_project_dir("cleanup_retry");
    let dir = recordings_dir(&workspace);
    let pcm = synthetic_pcm(RATE as usize + 79, 2);
    let mut take = open_take(&workspace, "reprise.flac", plenty());
    append_in_chunks(&mut take, &pcm, 1_003);
    let journal_path = take.path().to_path_buf();
    let original = take.read_locked_bytes_for_test().unwrap();
    let error = take.finish(&mut FailAtFlush(Denoise::new())).unwrap_err();
    assert!(error.contains_any_code(&[codes::AUDIO_RECORDING_ENCODE_FAILED]));
    assert!(error.contains("injected RNNoise failure"), "{error}");
    assert_eq!(fs::read(&journal_path).unwrap(), original);
    assert_eq!(
        names_in(&dir),
        [journal_path.file_name().unwrap().to_str().unwrap()]
    );

    let report =
        recover_orphan_recordings(std::slice::from_ref(&dir), &mut || Box::new(Denoise::new()));
    assert!(report.failed.is_empty(), "{:?}", report.failed);
    assert_eq!(report.recovered, [dir.join("reprise.flac")]);
    let cleaned = decode_flac(&ffmpeg, &report.recovered[0]);
    assert_eq!(cleaned.len(), 48_086);
    assert!(probe_stream(&ffmpeg, &report.recovered[0]).contains("48000 Hz, mono, s16"));
    assert_eq!(names_in(&dir), ["reprise.flac"]);
    fs::remove_dir_all(workspace).unwrap();
}

#[test]
fn journal_cut_in_the_middle_of_a_block_recovers_the_exact_prefix() {
    let Some(ffmpeg) = ffmpeg_or_skip("journal_cut") else {
        return;
    };
    let workspace = temp_project_dir("journal_cut");
    let pcm = synthetic_pcm(10_000, 3);
    let mut take = open_take(&workspace, "coupee.flac", plenty());
    append_in_chunks(&mut take, &pcm, 1_000);
    let journal_path = take.path().to_path_buf();
    // Plantage simulé : l'objet disparaît sans `finish` ni `cancel`.
    drop(take);
    let length = fs::metadata(&journal_path).unwrap().len();
    let file = fs::OpenOptions::new()
        .write(true)
        .open(&journal_path)
        .unwrap();
    // Coupe 7 octets dans la charge du dernier bloc : seul ce bloc est perdu.
    file.set_len(length - 7).unwrap();
    drop(file);

    let report = recover(&[recordings_dir(&workspace)]);
    assert!(report.failed.is_empty(), "{:?}", report.failed);
    assert_eq!(report.recovered.len(), 1);
    assert_eq!(decode_flac(&ffmpeg, &report.recovered[0]), pcm[..9_000]);
    assert_eq!(names_in(&recordings_dir(&workspace)), ["coupee.flac"]);
    fs::remove_dir_all(workspace).unwrap();
}

#[test]
fn journal_with_a_zero_filled_or_corrupt_tail_keeps_only_valid_blocks() {
    let Some(ffmpeg) = ffmpeg_or_skip("journal_zero_tail") else {
        return;
    };
    let workspace = temp_project_dir("journal_zero_tail");
    let pcm = synthetic_pcm(6_000, 4);
    let mut take = open_take(&workspace, "queue.flac", plenty());
    append_in_chunks(&mut take, &pcm, 1_500);
    let journal_path = take.path().to_path_buf();
    drop(take);
    // Un système de fichiers peut rallonger le fichier de zéros après un plantage.
    let mut file = fs::OpenOptions::new()
        .append(true)
        .open(&journal_path)
        .unwrap();
    std::io::Write::write_all(&mut file, &[0_u8; 4096]).unwrap();
    drop(file);

    let report = recover(&[recordings_dir(&workspace)]);
    assert_eq!(decode_flac(&ffmpeg, &report.recovered[0]), pcm);
    fs::remove_dir_all(workspace).unwrap();
}

#[test]
fn repeated_recovery_publishes_each_take_once() {
    let Some(ffmpeg) = ffmpeg_or_skip("repeated_recovery") else {
        return;
    };
    let workspace = temp_project_dir("repeated_recovery");
    let pcm = synthetic_pcm(5_000, 5);
    let mut take = open_take(&workspace, "unique.flac", plenty());
    append_in_chunks(&mut take, &pcm, 500);
    drop(take);

    let dirs = [recordings_dir(&workspace)];
    let first = recover(&dirs);
    let second = recover(&dirs);
    let third = recover(&dirs);
    assert_eq!(first.recovered.len(), 1);
    assert!(second.recovered.is_empty() && second.failed.is_empty());
    assert!(third.recovered.is_empty() && third.failed.is_empty());
    assert_eq!(names_in(&dirs[0]), ["unique.flac"]);
    assert_eq!(decode_flac(&ffmpeg, &first.recovered[0]), pcm);
    fs::remove_dir_all(workspace).unwrap();
}

#[test]
fn recovery_leaves_a_live_take_alone() {
    let workspace = temp_project_dir("recovery_live");
    let mut take = open_take(&workspace, "vivante.flac", plenty());
    take.append(&synthetic_pcm(2_000, 6)).unwrap();
    let report = recover(&[recordings_dir(&workspace)]);
    assert!(report.recovered.is_empty() && report.failed.is_empty());
    assert!(take.path().is_file());
    take.cancel();
    fs::remove_dir_all(workspace).unwrap();
}

#[test]
fn existing_recording_is_never_overwritten_on_name_collision() {
    let Some(ffmpeg) = ffmpeg_or_skip("name_collision") else {
        return;
    };
    let workspace = temp_project_dir("name_collision");
    fs::create_dir_all(recordings_dir(&workspace)).unwrap();
    let rival = recordings_dir(&workspace).join("prise.flac");
    fs::write(&rival, b"prise precedente").unwrap();
    let pcm = synthetic_pcm(4_000, 7);
    let mut take = open_take(&workspace, "prise.flac", plenty());
    append_in_chunks(&mut take, &pcm, 800);
    let published = take.finish(&mut Identity).expect("finish").path;
    assert_ne!(published, rival);
    assert_eq!(fs::read(&rival).unwrap(), b"prise precedente");
    assert_eq!(decode_flac(&ffmpeg, &published), pcm);
    fs::remove_dir_all(workspace).unwrap();
}

#[test]
fn publication_primitive_fails_when_the_target_appears_at_the_last_moment() {
    // La primitive de publication échoue si la cible existe : un fichier apparu
    // entre le choix du nom et la publication n'est jamais écrasé.
    let dir = temp_project_dir("publish_race");
    fs::create_dir_all(&dir).unwrap();
    let part = dir.join("a.part");
    let target = dir.join("cible.flac");
    fs::write(&part, b"nouveau").unwrap();
    fs::write(&target, b"existant").unwrap();
    let error = crate::services::catalogue::files::publish::no_replace(&part, &target)
        .expect_err("collision");
    assert_eq!(error.code, codes::CATALOG_FILE_NAME_CONFLICT);
    assert_eq!(fs::read(&target).unwrap(), b"existant");
    fs::remove_dir_all(dir).unwrap();
}

#[test]
fn low_disk_space_refuses_the_start() {
    let workspace = temp_project_dir("no_space_start");
    let probe: take_journal::FreeSpaceProbe = Arc::new(|_| Ok(1024));
    let error = RecordingJournal::open_in_destination_with(
        Some(workspace.to_str().unwrap()),
        None,
        "x.flac",
        RATE,
        probe,
    )
    .map(|_| ())
    .unwrap_err();
    assert!(error.contains_any_code(&[codes::AUDIO_RECORDING_START_NO_SPACE]));
    assert!(names_in(&recordings_dir(&workspace)).is_empty());
    fs::remove_dir_all(workspace).unwrap();
}

#[test]
fn disk_filling_during_the_take_stops_it_and_the_prefix_stays_finalizable() {
    let Some(ffmpeg) = ffmpeg_or_skip("disk_full_mid_take") else {
        return;
    };
    let workspace = temp_project_dir("disk_full_mid_take");
    let free = Arc::new(AtomicU64::new(PLENTY));
    let probe: take_journal::FreeSpaceProbe = {
        let free = free.clone();
        Arc::new(move |_| Ok(free.load(Ordering::SeqCst)))
    };
    let pcm = synthetic_pcm(3 * RATE as usize, 8);
    let mut take = open_take(&workspace, "pleine.flac", probe);
    // Une seconde de son passe, le contrôle d'espace suivant échoue.
    take.append(&pcm[..RATE as usize]).unwrap();
    free.store(1024, Ordering::SeqCst);
    let error = take
        .append(&pcm[RATE as usize..RATE as usize + 100])
        .unwrap_err();
    assert!(error.contains_any_code(&[codes::AUDIO_RECORDING_STOPPED_NO_SPACE]));
    assert!(take.stopped().is_some());
    // Une prise arrêtée refuse la suite sans rien écrire.
    assert!(take.append(&pcm[..10]).is_err());
    assert_eq!(take.sample_count(), RATE as u64);

    // Le FLAC refuse d'abord de s'écrire sans place, journal intact...
    let journal_path = take.path().to_path_buf();
    let error = take.finish(&mut Identity).unwrap_err();
    assert!(error.contains_any_code(&[codes::AUDIO_RECORDING_FINISH_NO_SPACE]));
    assert!(journal_path.is_file());
    // ...puis la récupération, une fois de la place revenue, livre le préfixe exact.
    let report = recover(&[recordings_dir(&workspace)]);
    assert_eq!(
        decode_flac(&ffmpeg, &report.recovered[0]),
        pcm[..RATE as usize]
    );
    fs::remove_dir_all(workspace).unwrap();
}

#[test]
fn cancel_removes_the_journal_and_publishes_nothing() {
    let workspace = temp_project_dir("cancel");
    let mut take = open_take(&workspace, "annulee.flac", plenty());
    take.append(&synthetic_pcm(8_000, 9)).unwrap();
    assert_eq!(names_in(&recordings_dir(&workspace)).len(), 1);
    take.cancel();
    assert!(names_in(&recordings_dir(&workspace)).is_empty());
    let report = recover(&[recordings_dir(&workspace)]);
    assert!(report.recovered.is_empty() && report.failed.is_empty());
    fs::remove_dir_all(workspace).unwrap();
}

#[test]
fn empty_take_is_refused_and_its_journal_removed() {
    let workspace = temp_project_dir("empty_take");
    let take = open_take(&workspace, "vide.flac", plenty());
    let error = take.finish(&mut Identity).unwrap_err();
    assert!(error.contains_any_code(&[codes::FILES_EMPTY_RECORDING]));
    assert!(names_in(&recordings_dir(&workspace)).is_empty());

    // Journal réduit à son en-tête après un plantage : rien à récupérer.
    let take = open_take(&workspace, "vide2.flac", plenty());
    drop(take);
    let report = recover(&[recordings_dir(&workspace)]);
    assert!(report.recovered.is_empty() && report.failed.is_empty());
    assert!(names_in(&recordings_dir(&workspace)).is_empty());
    fs::remove_dir_all(workspace).unwrap();
}

#[test]
fn unrecognized_journal_file_is_reported_and_left_untouched() {
    let workspace = temp_project_dir("foreign_journal");
    let dir = recordings_dir(&workspace);
    fs::create_dir_all(&dir).unwrap();
    let foreign = dir.join(".prise-etranger.ssrec");
    fs::write(&foreign, b"ceci n'est pas un journal de prise").unwrap();
    let report = recover(&[dir]);
    assert!(report.recovered.is_empty());
    assert_eq!(report.failed.len(), 1);
    assert_eq!(
        fs::read(&foreign).unwrap(),
        b"ceci n'est pas un journal de prise"
    );
    fs::remove_dir_all(workspace).unwrap();
}

#[test]
fn stale_partial_flac_without_a_journal_is_cleaned_up() {
    let workspace = temp_project_dir("stale_part");
    let dir = recordings_dir(&workspace);
    fs::create_dir_all(&dir).unwrap();
    fs::write(dir.join(".prise-reste.flac.part"), b"partiel").unwrap();
    fs::write(dir.join("ma-prise.flac"), b"autre").unwrap();
    recover(std::slice::from_ref(&dir));
    assert_eq!(names_in(&dir), ["ma-prise.flac"]);
    fs::remove_dir_all(workspace).unwrap();
}

#[test]
fn take_in_a_temporary_session_is_recovered_where_it_was_headed() {
    let Some(ffmpeg) = ffmpeg_or_skip("session_take") else {
        return;
    };
    let root = temp_project_dir("session_take");
    let session = crate::support::temp::create_session_workspace(&root).expect("session");
    let session = PathBuf::from(session);
    let pcm = synthetic_pcm(7_000, 10);
    let mut take = open_take(&session, "session.flac", plenty());
    append_in_chunks(&mut take, &pcm, 700);
    assert_eq!(
        take.path().parent(),
        Some(recordings_dir(&session).as_path())
    );
    drop(take);

    // La récupération part de la racine des sessions, comme au lancement.
    let dirs: Vec<PathBuf> = fs::read_dir(&root)
        .unwrap()
        .flatten()
        .flat_map(|entry| recording_dirs_under(&entry.path()))
        .collect();
    let report = recover(&dirs);
    assert_eq!(
        report.recovered,
        [recordings_dir(&session).join("session.flac")]
    );
    assert_eq!(decode_flac(&ffmpeg, &report.recovered[0]), pcm);
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn take_for_a_saved_project_stays_in_its_project_folder() {
    let Some(ffmpeg) = ffmpeg_or_skip("project_take") else {
        return;
    };
    let workspace = temp_project_dir("project_take");
    fs::create_dir_all(&workspace).unwrap();
    let id = uuid::Uuid::new_v4().to_string();
    let folder = resolve_project_folder(workspace.to_str().unwrap(), "Azuro", &id, true).unwrap();
    let destination = ProjectMediaDestination {
        folder,
        work_id: id,
    };
    let pcm = synthetic_pcm(5_000, 11);
    let mut take = RecordingJournal::open_in_destination_with(
        Some(workspace.to_str().unwrap()),
        Some(&destination),
        "projet.flac",
        RATE,
        plenty(),
    )
    .expect("open");
    append_in_chunks(&mut take, &pcm, 1_000);
    let journal_dir = take.path().parent().unwrap().to_path_buf();
    assert!(journal_dir.ends_with("enregistrements/Azuro"));
    drop(take);

    let report = recover(&recording_dirs_under(&workspace));
    assert_eq!(report.recovered, [journal_dir.join("projet.flac")]);
    assert_eq!(decode_flac(&ffmpeg, &report.recovered[0]), pcm);
    fs::remove_dir_all(workspace).unwrap();
}

/// Emplacement de travail derrière un lien symbolique (macOS : /var → /private/var ;
/// Fedora Atomic : /home → /var/home) : le journal d'une prise de projet est rangé sous
/// la forme canonique, la récupération doit rendre ce même chemin.
#[cfg(unix)]
#[test]
fn take_under_a_symlinked_workspace_is_recovered_at_its_journal_path() {
    let Some(ffmpeg) = ffmpeg_or_skip("symlinked_take") else {
        return;
    };
    let base = crate::support::paths::canonical_temp_dir().join(format!(
        "luniipack_project_files_test_symlinked_take_{}_{}",
        std::process::id(),
        now_millis()
    ));
    let real = base.join("reel");
    fs::create_dir_all(&real).unwrap();
    let workspace = base.join("lien");
    std::os::unix::fs::symlink(&real, &workspace).unwrap();
    let id = uuid::Uuid::new_v4().to_string();
    let folder = resolve_project_folder(workspace.to_str().unwrap(), "Azuro", &id, true).unwrap();
    let destination = ProjectMediaDestination {
        folder,
        work_id: id,
    };
    let pcm = synthetic_pcm(4_000, 12);
    let mut take = RecordingJournal::open_in_destination_with(
        Some(workspace.to_str().unwrap()),
        Some(&destination),
        "lien.flac",
        RATE,
        plenty(),
    )
    .expect("open");
    append_in_chunks(&mut take, &pcm, 1_000);
    let journal_dir = take.path().parent().unwrap().to_path_buf();
    drop(take);

    let report = recover(&recording_dirs_under(&workspace));
    assert_eq!(report.recovered, [journal_dir.join("lien.flac")]);
    assert_eq!(decode_flac(&ffmpeg, &report.recovered[0]), pcm);
    fs::remove_dir_all(base).unwrap();
}

#[test]
fn accents_and_apostrophes_in_paths_and_names_are_preserved() {
    let Some(ffmpeg) = ffmpeg_or_skip("accents") else {
        return;
    };
    let base = temp_project_dir("accents");
    let workspace = base.join("Léa d'été ŒÇ");
    fs::create_dir_all(&workspace).unwrap();
    let pcm = synthetic_pcm(4_000, 12);
    let name = "prise café d'été.flac";
    let mut take = open_take(&workspace, name, plenty());
    append_in_chunks(&mut take, &pcm, 900);
    let published = take.finish(&mut Identity).expect("finish").path;
    assert_eq!(published, recordings_dir(&workspace).join(name));
    assert_eq!(decode_flac(&ffmpeg, &published), pcm);

    // Le nom de livraison traverse aussi un plantage (il est dans le journal).
    let mut take = open_take(&workspace, "l'écho été.flac", plenty());
    append_in_chunks(&mut take, &pcm, 900);
    drop(take);
    let report = recover(&[recordings_dir(&workspace)]);
    assert_eq!(
        report.recovered,
        [recordings_dir(&workspace).join("l'écho été.flac")]
    );
    fs::remove_dir_all(base).unwrap();
}

#[test]
fn take_names_must_be_flac_and_safe() {
    let workspace = temp_project_dir("take_names");
    for name in ["prise.webm", "../prise.flac", "a?.flac", "prise.wav"] {
        let error = RecordingJournal::open_in_destination_with(
            Some(workspace.to_str().unwrap()),
            None,
            name,
            RATE,
            plenty(),
        )
        .map(|_| ())
        .unwrap_err();
        assert!(
            error.contains_any_code(&[
                codes::FILES_INVALID_RECORDING_NAME,
                codes::AUDIO_RECORDING_NAME_CHARS_INVALID,
                codes::FILES_RECORDING_EXTENSION_NOT_SUPPORTED,
            ]),
            "{name}"
        );
    }
    // Aucun dossier ni fichier créé pour un nom refusé.
    assert!(!workspace.exists());
}

#[test]
fn truncated_flac_is_detected_even_though_ffmpeg_exits_cleanly() {
    let Some(ffmpeg) = ffmpeg_or_skip("truncated_flac") else {
        return;
    };
    let dir = temp_project_dir("truncated_flac");
    fs::create_dir_all(&dir).unwrap();
    let pcm = synthetic_pcm(96_000, 13);
    let raw: Vec<u8> = pcm.iter().flat_map(|sample| sample.to_le_bytes()).collect();
    let flac = dir.join("complet.flac");
    let mut child = Command::new(&ffmpeg)
        .args([
            "-v", "error", "-n", "-f", "s16le", "-ar", "44100", "-ac", "1", "-i", "pipe:0",
        ])
        .args(["-c:a", "flac", "-sample_fmt", "s16", "-f", "flac"])
        .arg(&flac)
        .stdin(Stdio::piped())
        .spawn()
        .unwrap();
    std::io::Write::write_all(&mut child.stdin.take().unwrap(), &raw).unwrap();
    assert!(child.wait().unwrap().success());

    let fed = take_finalize::fed_for_test(&pcm, RATE);
    take_finalize::verify(&ffmpeg, &flac, &fed).expect("fichier complet");
    let wrong_rate = take_finalize::fed_for_test(&pcm, 48_000);
    assert!(take_finalize::verify(&ffmpeg, &flac, &wrong_rate).is_err());
    let bytes = fs::read(&flac).unwrap();
    let cut = dir.join("coupe.flac");
    fs::write(&cut, &bytes[..bytes.len() - 17]).unwrap();
    assert!(take_finalize::verify(&ffmpeg, &cut, &fed).is_err());
    fs::remove_dir_all(dir).unwrap();
}

#[test]
fn stop_between_publication_and_journal_removal_never_duplicates_the_recording() {
    let Some(ffmpeg) = ffmpeg_or_skip("no_duplicate") else {
        return;
    };
    let workspace = temp_project_dir("no_duplicate");
    let pcm = synthetic_pcm(6_000, 14);
    let mut take = open_take(&workspace, "unique.flac", plenty());
    append_in_chunks(&mut take, &pcm, 1_000);
    // Arrêt simulé : le FLAC est publié mais le journal n'est pas supprimé.
    take_finalize::KEEP_JOURNAL.with(|keep| keep.set(true));
    let published = take.finish(&mut Identity).expect("finish").path;
    take_finalize::KEEP_JOURNAL.with(|keep| keep.set(false));
    let dir = recordings_dir(&workspace);
    assert_eq!(names_in(&dir).len(), 2, "FLAC et journal restés");

    let report = recover(std::slice::from_ref(&dir));
    assert!(report.failed.is_empty(), "{:?}", report.failed);
    assert_eq!(report.recovered, vec![published.clone()]);
    assert_eq!(names_in(&dir), ["unique.flac"]);
    assert_eq!(decode_flac(&ffmpeg, &published), pcm);
    // Un fichier de même nom mais d'empreinte différente n'est pas pris pour la prise.
    fs::remove_dir_all(workspace).unwrap();
}

#[test]
fn volume_without_exclusive_rename_or_hard_link_falls_back_to_an_exclusive_copy() {
    let Some(ffmpeg) = ffmpeg_or_skip("copy_fallback") else {
        return;
    };
    use crate::support::user_message::UserMessage;
    let workspace = temp_project_dir("copy_fallback");
    let pcm = synthetic_pcm(5_000, 15);
    let mut take = open_take(&workspace, "exfat.flac", plenty());
    append_in_chunks(&mut take, &pcm, 1_000);
    let unavailable = |_: &Path, _: &Path| -> Result<(), UserMessage> {
        Err(UserMessage::new(
            codes::CATALOG_FILE_PUBLICATION_UNAVAILABLE,
        ))
    };
    let published = take
        .finish_with_publisher_for_test(&mut Identity, &unavailable)
        .expect("finish")
        .path;
    assert_eq!(published, recordings_dir(&workspace).join("exfat.flac"));
    assert_eq!(decode_flac(&ffmpeg, &published), pcm);
    assert_eq!(names_in(&recordings_dir(&workspace)), ["exfat.flac"]);
    fs::remove_dir_all(workspace).unwrap();
}

#[test]
fn concurrent_recoveries_finalize_a_journal_exactly_once() {
    let Some(_ffmpeg) = ffmpeg_or_skip("concurrent_recovery") else {
        return;
    };
    let workspace = temp_project_dir("concurrent_recovery");
    let mut take = open_take(&workspace, "course.flac", plenty());
    append_in_chunks(&mut take, &synthetic_pcm(200_000, 16), 5_000);
    drop(take);
    let dirs = [recordings_dir(&workspace)];
    let barrier = std::sync::Barrier::new(4);
    let recovered: usize = std::thread::scope(|scope| {
        let handles: Vec<_> = (0..4)
            .map(|_| {
                scope.spawn(|| {
                    barrier.wait();
                    recover(&dirs).recovered.len()
                })
            })
            .collect();
        handles.into_iter().map(|h| h.join().unwrap()).sum()
    });
    assert_eq!(recovered, 1);
    assert_eq!(names_in(&dirs[0]), ["course.flac"]);
    fs::remove_dir_all(workspace).unwrap();
}

#[test]
fn recovery_leaves_a_journal_whose_lock_is_held_by_a_live_take_even_via_another_path() {
    let workspace = temp_project_dir("lock_other_path");
    let mut take = open_take(&workspace, "vivante.flac", plenty());
    take.append(&synthetic_pcm(3_000, 17)).unwrap();
    // Le même dossier écrit autrement (`.` intercalé) : le verrou ne dépend pas du texte du chemin.
    let other = recordings_dir(&workspace)
        .join(".")
        .join("../enregistrements");
    let report = recover(&[other]);
    assert!(report.recovered.is_empty() && report.failed.is_empty());
    assert!(take.path().is_file());
    take.append(&synthetic_pcm(10, 18))
        .expect("la prise continue");
    take.cancel();
    fs::remove_dir_all(workspace).unwrap();
}

// Linux seulement : `/dev/full` répond ENOSPC à toute écriture, ce qui exerce le
// vrai chemin d'échec (retour au dernier bloc, arrêt) que la sonde injectée ne touche pas.
#[cfg(target_os = "linux")]
#[test]
fn a_real_enospc_stops_the_recording_and_the_written_prefix_stays_recoverable() {
    let Some(ffmpeg) = ffmpeg_or_skip("dev_full") else {
        return;
    };
    let workspace = temp_project_dir("dev_full");
    let pcm = synthetic_pcm(4_000, 19);
    let mut take = open_take(&workspace, "pleine.flac", plenty());
    append_in_chunks(&mut take, &pcm, 1_000);
    take.swap_file_for_test(
        fs::OpenOptions::new()
            .write(true)
            .open("/dev/full")
            .expect("/dev/full"),
    );
    let error = take.append(&synthetic_pcm(500, 20)).unwrap_err();
    assert!(error.contains_any_code(&[codes::AUDIO_RECORDING_STOPPED_NO_SPACE]));
    assert!(take.stopped().is_some());
    assert_eq!(take.sample_count(), pcm.len() as u64);
    drop(take);
    let report = recover(&[recordings_dir(&workspace)]);
    assert_eq!(decode_flac(&ffmpeg, &report.recovered[0]), pcm);
    fs::remove_dir_all(workspace).unwrap();
}

// --- Sort d'une prise publiée : nom définitif, déplacement, abandon ---

fn user_message(code: &str) -> crate::support::user_message::UserMessage {
    crate::support::user_message::UserMessage::new(code)
}

#[test]
fn renaming_a_take_never_overwrites_and_keeps_the_other_file_intact() {
    let dir = temp_project_dir("rename_take");
    fs::create_dir_all(&dir).unwrap();
    let take = dir.join("rec_1.flac");
    fs::write(&take, b"prise").unwrap();
    fs::write(dir.join("histoire.flac"), b"autre").unwrap();

    let renamed = take_rename::rename_take(&take, "histoire.flac").unwrap();
    assert_ne!(renamed, dir.join("histoire.flac"));
    assert_eq!(renamed.parent(), Some(dir.as_path()));
    assert_eq!(fs::read(dir.join("histoire.flac")).unwrap(), b"autre");
    assert_eq!(fs::read(&renamed).unwrap(), b"prise");
    assert!(!take.exists());

    // Nom libre : tel quel. Même nom : rien à faire.
    let free = take_rename::rename_take(&renamed, "libre.flac").unwrap();
    assert_eq!(free, dir.join("libre.flac"));
    assert_eq!(take_rename::rename_take(&free, "libre.flac").unwrap(), free);
    fs::remove_dir_all(dir).unwrap();
}

#[test]
fn renaming_a_take_refuses_unsafe_or_non_flac_names() {
    let dir = temp_project_dir("rename_take_names");
    fs::create_dir_all(&dir).unwrap();
    let take = dir.join("rec_1.flac");
    fs::write(&take, b"prise").unwrap();
    for name in ["../evade.flac", "x.webm", "a:b.flac", ""] {
        assert!(take_rename::rename_take(&take, name).is_err(), "{name:?}");
    }
    let long = format!("{}.flac", "a".repeat(300));
    assert!(take_rename::rename_take(&take, &long)
        .unwrap_err()
        .contains_any_code(&[codes::AUDIO_RECORDING_NAME_LENGTH_LIMIT]));
    assert!(take.is_file(), "une prise refusée reste intacte");
    fs::remove_dir_all(dir).unwrap();
}

#[test]
fn renaming_falls_back_to_an_exclusive_copy_without_exclusive_rename() {
    let dir = temp_project_dir("rename_take_copy");
    fs::create_dir_all(&dir).unwrap();
    let take = dir.join("rec_1.flac");
    fs::write(&take, b"prise").unwrap();
    let unavailable =
        |_: &Path, _: &Path| Err(user_message(codes::CATALOG_FILE_PUBLICATION_UNAVAILABLE));
    let renamed = take_rename::rename_take_with(&take, "nom.flac", &unavailable).unwrap();
    assert_eq!(renamed, dir.join("nom.flac"));
    assert_eq!(fs::read(&renamed).unwrap(), b"prise");
    assert!(!take.exists());
    fs::remove_dir_all(dir).unwrap();
}

#[test]
fn moving_a_take_keeps_every_existing_file_in_the_destination() {
    let from = temp_project_dir("move_take_from");
    let to = temp_project_dir("move_take_to");
    fs::create_dir_all(&from).unwrap();
    fs::create_dir_all(&to).unwrap();
    let take = from.join("perdu.flac");
    fs::write(&take, b"prise").unwrap();
    fs::write(to.join("perdu.flac"), b"deja la").unwrap();
    let moved = take_rename::move_take(&take, &to).unwrap();
    assert_ne!(moved, to.join("perdu.flac"));
    assert_eq!(fs::read(to.join("perdu.flac")).unwrap(), b"deja la");
    assert_eq!(fs::read(&moved).unwrap(), b"prise");
    assert!(!take.exists());
    // Le dossier de destination est créé au besoin.
    let other = to.join("sous").join("dossier");
    let again = take_rename::move_take(&moved, &other).unwrap();
    assert_eq!(again, other.join(moved.file_name().unwrap()));
    fs::remove_dir_all(from).unwrap();
    fs::remove_dir_all(to).unwrap();
}

#[test]
fn discarding_a_take_that_is_already_gone_is_harmless() {
    let dir = temp_project_dir("discard_take");
    fs::create_dir_all(&dir).unwrap();
    let take = dir.join("rec_1.flac");
    fs::write(&take, b"prise").unwrap();
    take_rename::discard_take(&take);
    assert!(!take.exists());
    take_rename::discard_take(&take);
    fs::remove_dir_all(dir).unwrap();
}

#[test]
fn preview_names_are_hidden_recognisable_and_never_media() {
    let name = crate::services::project_files::preview_take_name();
    assert!(
        name.starts_with(".prise-") && name.ends_with(".apercu.flac"),
        "{name}"
    );
    assert!(crate::services::project_files::is_preview_take_name(&name));
    assert!(crate::services::project_files::is_take_work_name(&name));
    // Un nom choisi par l'utilisateur n'en est jamais un, même s'il lui ressemble.
    assert!(!crate::services::project_files::is_preview_take_name(
        "conte.apercu.flac"
    ));
    assert!(!crate::services::project_files::is_take_work_name(
        "rec_1.flac"
    ));
    // Les deux noms de travail déjà connus en font partie.
    assert!(crate::services::project_files::is_take_work_name(
        ".prise-a.ssrec"
    ));
    assert!(crate::services::project_files::is_take_work_name(
        ".prise-a.flac.part"
    ));
    // Et le nom provisoire est un nom de prise valable pour le journal.
    assert!(validate_take_filename(&name).is_ok());
}
