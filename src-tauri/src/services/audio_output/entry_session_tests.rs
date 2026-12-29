use super::*;
use crate::services::audio_output::transport::{StateSink, Transport};
use crate::services::audio_output::witness::WitnessBackend;
use crate::services::audio_output::{AudioOutputEvent, OutputBackend};
use crate::support::ffmpeg::get_ffmpeg_path;
use std::sync::Condvar;
use std::time::Instant;

struct Fixture {
    folder: PathBuf,
    zip: PathBuf,
    samples: Vec<i16>,
}
impl Fixture {
    fn new(frames: usize) -> Self {
        let folder =
            std::env::temp_dir().join(format!("audio-output-entry-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir(&folder).unwrap();
        let zip = folder.join("pack.zip");
        let samples: Vec<i16> = (0..frames)
            .map(|at| ((at * 97) % 30000) as i16 - 15000)
            .collect();
        let mut wav = Vec::new();
        wav.extend_from_slice(b"RIFF");
        wav.extend_from_slice(&(36 + frames as u32 * 2).to_le_bytes());
        wav.extend_from_slice(b"WAVEfmt ");
        wav.extend_from_slice(&16u32.to_le_bytes());
        wav.extend_from_slice(&1u16.to_le_bytes());
        wav.extend_from_slice(&1u16.to_le_bytes());
        wav.extend_from_slice(&44100u32.to_le_bytes());
        wav.extend_from_slice(&88200u32.to_le_bytes());
        wav.extend_from_slice(&2u16.to_le_bytes());
        wav.extend_from_slice(&16u16.to_le_bytes());
        wav.extend_from_slice(b"data");
        wav.extend_from_slice(&(frames as u32 * 2).to_le_bytes());
        for sample in &samples {
            wav.extend_from_slice(&sample.to_le_bytes());
        }
        let mut archive = zip::ZipWriter::new(File::create(&zip).unwrap());
        archive
            .start_file("assets/tone.wav", zip::write::SimpleFileOptions::default())
            .unwrap();
        archive.write_all(&wav).unwrap();
        archive.finish().unwrap();
        Self {
            folder,
            zip,
            samples,
        }
    }
    fn source(&self) -> EntrySource {
        EntrySource::zip(self.zip.clone(), "assets/tone.wav".into())
    }
    fn expected(&self, from: usize) -> Vec<f32> {
        self.samples[from..]
            .iter()
            .map(|&s| f32::from(s) / 32768.0)
            .collect()
    }
    fn append(&self, asset: &str, path: &Path) {
        let mut archive = zip::ZipWriter::new_append(
            std::fs::OpenOptions::new()
                .read(true)
                .write(true)
                .open(&self.zip)
                .unwrap(),
        )
        .unwrap();
        archive
            .start_file(asset, zip::write::SimpleFileOptions::default())
            .unwrap();
        io::copy(&mut File::open(path).unwrap(), &mut archive).unwrap();
        archive.finish().unwrap();
    }
}
impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.folder);
    }
}

/// `resolve` puis ouverture par tube, comme la commande.
fn open(
    source: EntrySource,
    ffmpeg: &Path,
    kill: KillSwitch,
    cancelled: &AtomicBool,
) -> Result<EntrySession, OutputError> {
    match source.resolve() {
        Ok(Resolved::Entry { source, label }) => {
            EntrySession::open(source, label, ffmpeg, kill, cancelled)
        }
        Ok(Resolved::File(path)) => panic!("expected an archive entry, got {path:?}"),
        Err(error) => panic!("{error:?}"),
    }
}

fn ffmpeg_encode(input: &str, args: &[&str], output: &Path) {
    let mut command = Command::new(get_ffmpeg_path().unwrap());
    command
        .args([
            "-hide_banner",
            "-loglevel",
            "error",
            "-f",
            "lavfi",
            "-i",
            input,
        ])
        .args(args)
        .arg(output);
    apply_no_window(&mut command);
    assert!(command.output().unwrap().status.success());
}

struct Sink;
impl StateSink for Sink {
    fn emit(&self, _: AudioOutputEvent) {}
}

fn witness_transport(backend: WitnessBackend) -> Transport {
    Transport::with_factory(
        Box::new(move || {
            (
                Arc::new(backend.clone()) as Arc<dyn OutputBackend>,
                Some(backend.clone()),
            )
        }),
        false,
        Arc::new(Sink),
    )
}

fn wait_for(what: &str, mut ready: impl FnMut() -> bool) {
    let deadline = Instant::now() + Duration::from_secs(10);
    while !ready() {
        assert!(Instant::now() < deadline, "{what}");
        std::thread::sleep(Duration::from_millis(2));
    }
}

fn transport_entry_pipe(transport: &Transport) -> Arc<Reapable> {
    let mut found = None;
    wait_for("decoder did not start", || {
        found = transport
            .entry_kill("entry")
            .and_then(|kill| kill.pipes().pop());
        found.is_some()
    });
    found.unwrap()
}

#[test]
fn audio_output_wrapped_pack_opens_converted_entry_and_reads_samples() {
    let fixture = Fixture::new(44100);
    let mut wav = Vec::new();
    zip::ZipArchive::new(File::open(&fixture.zip).unwrap())
        .unwrap()
        .by_name("assets/tone.wav")
        .unwrap()
        .read_to_end(&mut wav)
        .unwrap();
    let wrapped = fixture.folder.join("wrapped.zip");
    let mut archive = zip::ZipWriter::new(File::create(&wrapped).unwrap());
    for (name, bytes) in [
        (
            "pack/story.json",
            br#"{"title":"Wrapped","stageNodes":[]}"#.as_slice(),
        ),
        ("pack/assets/tone.wav", wav.as_slice()),
    ] {
        archive
            .start_file(name, zip::write::SimpleFileOptions::default())
            .unwrap();
        archive.write_all(bytes).unwrap();
    }
    archive.finish().unwrap();
    let source = crate::commands::audio_output_entry::zip_entry_source(
        wrapped.to_str().unwrap(),
        "assets/tone.wav".into(),
    )
    .unwrap();
    let mut session = open(
        source,
        &get_ffmpeg_path().unwrap(),
        KillSwitch::default(),
        &AtomicBool::new(false),
    )
    .unwrap();
    let mut samples = Vec::new();
    session
        .render(0, &AtomicBool::new(false), &mut |chunk| {
            samples.extend_from_slice(chunk);
            true
        })
        .unwrap();
    assert_eq!(samples, fixture.expected(0));
}

#[test]
fn audio_output_pack_conversion_error_preserves_user_code() {
    let fixture = Fixture::new(1);
    let invalid = fixture.folder.join("pack.txt");
    std::fs::write(&invalid, b"not an archive").unwrap();
    let error = crate::commands::audio_output_entry::zip_entry_source(
        invalid.to_str().unwrap(),
        "assets/tone.wav".into(),
    )
    .err()
    .expect("invalid archive must be refused");
    assert_eq!(error.code, codes::IMPORT_ARCHIVE_EXTENSION_INVALID);
}

#[test]
fn zip_header_first_frames_exact_duration_and_reopened_seek() {
    let fixture = Fixture::new(44100);
    let mut session = open(
        fixture.source(),
        &get_ffmpeg_path().unwrap(),
        KillSwitch::default(),
        &AtomicBool::new(false),
    )
    .unwrap();
    assert_eq!(session.length(), 44100);
    assert!(!session.exact.load(Ordering::Acquire));
    assert_eq!(session.channels(), 1);
    let mut first = Vec::new();
    session
        .render(0, &AtomicBool::new(false), &mut |chunk| {
            first.extend_from_slice(chunk);
            false
        })
        .unwrap();
    assert_eq!(first, fixture.expected(0)[..first.len()]);
    let mut suffix = Vec::new();
    session
        .render(12345, &AtomicBool::new(false), &mut |chunk| {
            suffix.extend_from_slice(chunk);
            true
        })
        .unwrap();
    assert_eq!(suffix, fixture.expected(12345));
    assert_eq!(session.length(), 44100);
    assert!(session.exact.load(Ordering::Acquire));
    // The decoder ended: a backward seek reopens the entry.
    let mut reopened = Vec::new();
    session
        .render(100, &AtomicBool::new(false), &mut |chunk| {
            reopened.extend_from_slice(chunk);
            true
        })
        .unwrap();
    assert_eq!(reopened, fixture.expected(100));
    std::fs::remove_file(&fixture.zip).unwrap();
}

#[test]
fn missing_entry_and_corrupt_zip_reuse_unreadable_code() {
    let fixture = Fixture::new(44100);
    let missing = EntrySource::zip(fixture.zip.clone(), "assets/missing.wav".into());
    let outside = EntrySource::zip(fixture.zip.clone(), "story.json".into());
    for source in [missing, outside, {
        let corrupt = fixture.folder.join("broken.zip");
        std::fs::write(&corrupt, b"not a zip").unwrap();
        EntrySource::zip(corrupt, "assets/tone.wav".into())
    }] {
        let error = open(
            source,
            &get_ffmpeg_path().unwrap(),
            KillSwitch::default(),
            &AtomicBool::new(false),
        )
        .err()
        .unwrap();
        let message = UserMessage::from(error);
        assert_eq!(message.code, codes::AUDIO_OUTPUT_SOURCE_UNREADABLE);
        // The user reads the archive path and the entry, never an internal identifier.
        let path = format!("{:?}", message);
        assert!(path.contains(".zip/"), "{path}");
    }
}

#[test]
fn first_audio_reads_a_bounded_prefix_of_a_large_entry() {
    let fixture = Fixture::new(44100 * 60);
    let mut session = open(
        fixture.source(),
        &get_ffmpeg_path().unwrap(),
        KillSwitch::default(),
        &AtomicBool::new(false),
    )
    .unwrap();
    session.prepare(&AtomicBool::new(false)).unwrap();
    let mut heard = false;
    session
        .render(0, &AtomicBool::new(false), &mut |chunk| {
            heard = !chunk.is_empty();
            false
        })
        .unwrap();
    assert!(heard);
    let bytes = session.input_bytes.load(Ordering::Relaxed);
    // Includes the header probe and the first decoder; at most one 8 KiB
    // read can be in flight in each reader in addition to accepted writes.
    assert!(
        bytes + 16 * 1024 <= 512 * 1024,
        "{bytes} uncompressed WAV bytes accepted before first sound"
    );
}

fn publish(registry: &Registry, fixture: &Fixture, media: Media) {
    use crate::services::catalogue::open::{materialize::Prepared, target::current_token};
    registry.begin("listen").unwrap();
    registry
        .publish(
            "listen",
            (
                fixture.zip.clone(),
                current_token(&fixture.zip, Duration::from_secs(2)).unwrap(),
            ),
            &Prepared {
                kind: "pack",
                graph: serde_json::json!({}),
                media: [("opaque-id".into(), media)].into_iter().collect(),
            },
        )
        .unwrap();
}

fn consultation(registry: &Arc<Registry>) -> EntrySource {
    EntrySource::Consultation {
        registry: registry.clone(),
        consultation: "listen".into(),
        media: "opaque-id".into(),
    }
}

#[test]
fn consultation_streams_zip_entry_and_refuses_expired_media() {
    let fixture = Fixture::new(44100);
    let registry = Arc::new(Registry::new(fixture.folder.join("consultations")));
    publish(
        &registry,
        &fixture,
        Media::PackAsset {
            zip: fixture.zip.clone(),
            asset: "assets/tone.wav".into(),
            roots: None,
        },
    );
    let source = consultation(&registry);
    let mut session = open(
        source.clone(),
        &get_ffmpeg_path().unwrap(),
        KillSwitch::default(),
        &AtomicBool::new(false),
    )
    .unwrap();
    // The asset name, never "<consultation>/<opaque id>".
    assert_eq!(session.label, "tone.wav");
    assert_eq!(session.length(), 44100);
    session
        .render(12345, &AtomicBool::new(false), &mut |chunk| {
            assert_eq!(chunk[0], f32::from(fixture.samples[12345]) / 32768.0);
            false
        })
        .unwrap();
    drop(session);
    assert!(registry.close("listen").closed);
    assert_eq!(
        source.clone().resolve().err().unwrap().code,
        codes::CATALOG_CONSULTATION_EXPIRED
    );
    let error = EntrySession::open(
        source,
        "tone.wav".into(),
        &get_ffmpeg_path().unwrap(),
        KillSwitch::default(),
        &AtomicBool::new(false),
    )
    .err()
    .unwrap();
    assert_eq!(
        UserMessage::from(error).code,
        codes::AUDIO_OUTPUT_SOURCE_UNREADABLE
    );
}

#[test]
fn consultation_file_media_is_read_directly_even_with_tail_moov() {
    use crate::services::catalogue::open::materialize::MediaRoots;
    let fixture = Fixture::new(44100);
    let m4a = fixture.folder.join("phone.m4a");
    // `moov` at the end (no +faststart): refused on a pipe, readable as a file.
    ffmpeg_encode("sine=d=12:r=44100", &["-c:a", "aac", "-b:a", "128k"], &m4a);
    let registry = Arc::new(Registry::new(fixture.folder.join("consultations")));
    publish(
        &registry,
        &fixture,
        Media::File {
            path: m4a.clone(),
            roots: MediaRoots::for_project(
                &fixture.folder.join("project.mbah"),
                &[],
                &serde_json::json!({}),
            ),
        },
    );
    let resolved = consultation(&registry).resolve().unwrap();
    let Resolved::File(path) = &resolved else {
        panic!("a consultation file must not go through the pipe");
    };
    assert_eq!(path, &std::fs::canonicalize(&m4a).unwrap());
    let transport =
        witness_transport(WitnessBackend::new(44100, 1).paced(441, Duration::from_millis(1)));
    transport.claim("entry");
    let opened = transport
        .open_entry("entry", resolved, &get_ffmpeg_path().unwrap())
        .unwrap();
    assert!(!opened.superseded);
    assert!(
        (11 * 44100..=13 * 44100).contains(&opened.duration_frames),
        "{}",
        opened.duration_frames
    );
    transport.seek("entry", 6 * 44100).unwrap();
    transport.play("entry", None).unwrap();
    wait_for("seek into the file did not play", || {
        let state = transport.state("entry").unwrap().state;
        assert_ne!(state.status, super::super::Status::Ended, "{state:?}");
        state.position_frames > 6 * 44100 + 4410
    });
    assert!(transport.witness_summary(false).unwrap().non_zero_frames > 0);
    transport.unload("entry").unwrap();
    // A file media is never owned by the consultation: closing it stops nothing.
    assert!(registry.close("listen").closed);
    assert!(m4a.exists());
}

#[test]
fn closing_consultation_stops_a_blocked_stream_before_removing_owned_zip() {
    use crate::services::catalogue::open::{materialize::Prepared, target::current_token};
    let fixture = Fixture::new(44100 * 30);
    let registry = Arc::new(Registry::new(fixture.folder.join("consultations")));
    let (folder, _) = registry.begin("listen").unwrap();
    let owned_zip = folder.join("owned.zip");
    std::fs::copy(&fixture.zip, &owned_zip).unwrap();
    registry
        .publish(
            "listen",
            (
                fixture.zip.clone(),
                current_token(&fixture.zip, Duration::from_secs(2)).unwrap(),
            ),
            &Prepared {
                kind: "pack",
                graph: serde_json::json!({}),
                media: [(
                    "opaque".into(),
                    Media::PackAsset {
                        zip: owned_zip,
                        asset: "assets/tone.wav".into(),
                        roots: None,
                    },
                )]
                .into_iter()
                .collect(),
            },
        )
        .unwrap();
    let source = EntrySource::Consultation {
        registry: registry.clone(),
        consultation: "listen".into(),
        media: "opaque".into(),
    };
    let session = open(
        source,
        &get_ffmpeg_path().unwrap(),
        KillSwitch::default(),
        &AtomicBool::new(false),
    )
    .unwrap();
    // Nobody reads stdout: the reader ends up blocked writing to ffmpeg.
    let (mut decoder, stdout) = session.decoder(false, &AtomicBool::new(false)).unwrap();
    wait_for("reader did not enter consultation", || {
        !lock(&decoder.prefix).is_empty()
    });
    let closed = registry.close("listen");
    assert!(closed.closed && !closed.cleanup_failed);
    assert!(!folder.exists());
    // Close stopped the stream without reaping it: its owner does.
    assert!(decoder.pipe.killed());
    drop(stdout);
    let started = Instant::now();
    decoder.reap();
    assert!(started.elapsed() < Duration::from_secs(2));
    assert!(decoder.pipe.try_wait().unwrap().is_some());
}

#[test]
fn frozen_header_is_cancelled_reaped_and_cannot_install_after_unload() {
    let fixture = Fixture::new(44100 * 30);
    #[cfg(windows)]
    let frozen = {
        let path = fixture.folder.join("frozen.bat");
        std::fs::write(&path, "@echo off\r\n:wait\r\ngoto wait\r\n").unwrap();
        path
    };
    #[cfg(unix)]
    let frozen = {
        use std::os::unix::fs::PermissionsExt;
        let path = fixture.folder.join("frozen");
        std::fs::write(&path, "#!/bin/sh\nexec sleep 20\n").unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
        path
    };
    let transport = Arc::new(witness_transport(WitnessBackend::new(44100, 1)));
    transport.claim("entry");
    let resolved = fixture.source().resolve().unwrap();
    let worker = {
        let transport = transport.clone();
        std::thread::spawn(move || transport.open_entry("entry", resolved, &frozen))
    };
    let pipe = transport_entry_pipe(&transport);
    let started = Instant::now();
    assert!(transport.unload("entry").unwrap().applied);
    assert!(worker.join().unwrap().unwrap().superseded);
    assert!(started.elapsed() < Duration::from_secs(2));
    // Its owner (the producer's prepare) reaped it before answering the open.
    assert!(pipe.is_reaped());
    assert!(pipe.try_wait().unwrap().is_some());
    std::fs::remove_file(&fixture.zip).unwrap();
}

#[test]
fn m4a_with_tail_moov_needing_seek_is_refused() {
    let fixture = Fixture::new(44100);
    let ffmpeg = get_ffmpeg_path().unwrap();
    let m4a = fixture.folder.join("tail.m4a");
    ffmpeg_encode(
        "anoisesrc=d=12:r=44100",
        &["-c:a", "aac", "-b:a", "256k"],
        &m4a,
    );
    fixture.append("assets/tail.m4a", &m4a);
    let source = EntrySource::zip(fixture.zip.clone(), "assets/tail.m4a".into());
    let error = open(
        source,
        &ffmpeg,
        KillSwitch::default(),
        &AtomicBool::new(false),
    )
    .err()
    .expect("tail moov requires seeking back on pipe:0");
    assert_eq!(
        UserMessage::from(error).code,
        codes::AUDIO_OUTPUT_SOURCE_UNREADABLE
    );
    std::fs::remove_file(&fixture.zip).unwrap();
}

#[test]
fn mp3_and_flac_headers_then_exact_decoded_duration() {
    let fixture = Fixture::new(44100);
    let ffmpeg = get_ffmpeg_path().unwrap();
    for extension in ["mp3", "flac"] {
        let path = fixture.folder.join(format!("tone.{extension}"));
        ffmpeg_encode("sine=d=1:r=44100", &[], &path);
        let asset = format!("assets/tone.{extension}");
        fixture.append(&asset, &path);
        let mut session = open(
            EntrySource::zip(fixture.zip.clone(), asset),
            &ffmpeg,
            KillSwitch::default(),
            &AtomicBool::new(false),
        )
        .unwrap();
        assert!(session.length() >= 44100, "{extension}: header duration");
        assert!(!session.exact.load(Ordering::Acquire));
        let mut frames = 0;
        let channels = session.channels as u64;
        session
            .render(0, &AtomicBool::new(false), &mut |chunk| {
                frames += chunk.len() as u64 / channels;
                true
            })
            .unwrap();
        assert_eq!(frames, 44100, "{extension}: decoded duration");
        assert_eq!(session.length(), frames);
        assert!(session.exact.load(Ordering::Acquire));
    }
}

#[test]
fn mp3_without_xing_or_behind_a_large_cover_announces_an_estimated_duration() {
    let fixture = Fixture::new(44100);
    let ffmpeg = get_ffmpeg_path().unwrap();
    let plain = fixture.folder.join("cbr.mp3");
    ffmpeg_encode(
        "sine=d=5:r=44100",
        &["-b:a", "128k", "-write_xing", "0", "-id3v2_version", "0"],
        &plain,
    );
    // A 40 KiB ID3v2 tag (padding stands for a cover) in front of the same stream.
    let covered = fixture.folder.join("cover.mp3");
    let tag = 40 * 1024usize;
    let mut bytes = b"ID3\x03\x00\x00".to_vec();
    bytes.extend(
        (0..4)
            .rev()
            .map(|shift| ((tag >> (7 * shift)) & 0x7f) as u8),
    );
    bytes.resize(10 + tag, 0);
    bytes.extend(std::fs::read(&plain).unwrap());
    std::fs::write(&covered, bytes).unwrap();
    for (asset, path) in [("assets/cbr.mp3", &plain), ("assets/cover.mp3", &covered)] {
        fixture.append(asset, path);
        let mut session = open(
            EntrySource::zip(fixture.zip.clone(), asset.into()),
            &ffmpeg,
            KillSwitch::default(),
            &AtomicBool::new(false),
        )
        .unwrap();
        let announced = session.length();
        assert!(
            (5 * 44100 * 97 / 100..=5 * 44100 * 103 / 100).contains(&announced),
            "{asset}: announced {announced}"
        );
        assert!(!session.exact.load(Ordering::Acquire));
        let mut frames = 0u64;
        let channels = session.channels as u64;
        session
            .render(0, &AtomicBool::new(false), &mut |chunk| {
                frames += chunk.len() as u64 / channels;
                true
            })
            .unwrap();
        assert!(session.exact.load(Ordering::Acquire), "{asset}");
        assert_eq!(session.length(), frames, "{asset}");
    }
}

#[test]
fn mp3_first_sound_reads_about_128_kib_including_header_probe() {
    let fixture = Fixture::new(44100);
    let ffmpeg = get_ffmpeg_path().unwrap();
    let path = fixture.folder.join("long.mp3");
    ffmpeg_encode("sine=d=60:r=44100", &["-b:a", "192k"], &path);
    fixture.append("assets/long.mp3", &path);
    let mut session = open(
        EntrySource::zip(fixture.zip.clone(), "assets/long.mp3".into()),
        &ffmpeg,
        KillSwitch::default(),
        &AtomicBool::new(false),
    )
    .unwrap();
    let mut first = false;
    session
        .render(0, &AtomicBool::new(false), &mut |chunk| {
            first = !chunk.is_empty();
            false
        })
        .unwrap();
    assert!(first);
    let bytes = session.input_bytes.load(Ordering::Relaxed);
    assert!(
        bytes + 16 * 1024 <= 144 * 1024,
        "{bytes} MP3 bytes accepted before first sound"
    );
    eprintln!("MP3 first sound: {bytes} accepted bytes, plus at most 16 KiB in reader buffers");
}

/// Sous Windows, `remove_file` réussit même sur un fichier ouvert (FILE_SHARE_DELETE) :
/// seule une ouverture exclusive prouve que plus personne ne le tient.
fn assert_released(zip: &Path) {
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        std::fs::OpenOptions::new()
            .read(true)
            .share_mode(0)
            .open(zip)
            .expect("ZIP still open after reaping");
    }
    std::fs::remove_file(zip).expect("ZIP released");
}

#[test]
fn eviction_unload_and_close_reap_pipe_and_release_zip() {
    for action in ["evict", "unload", "close"] {
        let fixture = Fixture::new(44100 * 30);
        let transport =
            witness_transport(WitnessBackend::new(44100, 1).paced(441, Duration::from_millis(10)));
        transport.claim("entry");
        let resolved = fixture.source().resolve().unwrap();
        transport
            .open_entry("entry", resolved, &get_ffmpeg_path().unwrap())
            .unwrap();
        transport.play("entry", None).unwrap();
        // Retain the actual resources to inspect reaping after the gesture.
        let pipe = transport_entry_pipe(&transport);
        let kill = transport.entry_kill("entry").unwrap();
        let started = Instant::now();
        match action {
            "evict" => {
                transport.claim("next");
            }
            "unload" => {
                transport.unload("entry").unwrap();
            }
            _ => {
                drop(transport);
            }
        }
        // The gesture only kills; the producer reaps right after, outside the engine lock.
        assert!(pipe.killed(), "{action}");
        assert!(kill.wait_reaped(Duration::from_secs(5)), "{action}");
        assert!(started.elapsed() < Duration::from_secs(5));
        assert!(pipe.try_wait().unwrap().is_some(), "{action}");
        assert_released(&fixture.zip);
    }
}

#[test]
fn first_play_keeps_the_prepared_decoder_and_reaches_the_exact_end() {
    let fixture = Fixture::new(44100);
    let transport =
        witness_transport(WitnessBackend::new(44100, 1).paced(441, Duration::from_millis(1)));
    transport.claim("entry");
    let resolved = fixture.source().resolve().unwrap();
    let opened = transport
        .open_entry("entry", resolved, &get_ffmpeg_path().unwrap())
        .unwrap();
    assert_eq!(opened.duration_frames, 44100);
    assert!(!opened.duration_exact);
    let pipe = transport_entry_pipe(&transport);
    let pid = pipe.id();
    assert!(!pipe.killed());
    transport.play("entry", None).unwrap();
    wait_for("first Play did not reach the end", || {
        let state = transport.state("entry").unwrap().state;
        assert_ne!(
            state.status,
            super::super::Status::Interrupted,
            "prepared decoder was killed before Play"
        );
        if state.status == super::super::Status::Ended {
            assert_eq!(state.duration_frames, 44100);
            assert!(state.duration_exact);
            return true;
        }
        false
    });
    assert_eq!(pipe.id(), pid);
    assert!(pipe.try_wait().unwrap().is_some());
    assert!(transport.witness_summary(false).unwrap().non_zero_frames > 20000);
}

#[test]
fn a_blocked_archive_reader_does_not_freeze_engine_commands() {
    let fixture = Fixture::new(44100 * 30);
    let gate = Arc::new((Mutex::new(false), Condvar::new()));
    // The first 64 KiB flow, then the reader hangs like a read on a silent network share.
    let blocked = Arc::new(AtomicBool::new(false));
    let source = EntrySource::Gated {
        inner: Box::new(fixture.source()),
        after: 64 * 1024,
        gate: gate.clone(),
        blocked: blocked.clone(),
    };
    let transport = Arc::new(witness_transport(
        WitnessBackend::new(44100, 1).paced(441, Duration::from_millis(10)),
    ));
    transport.claim("entry");
    let resolved = source.resolve().unwrap();
    transport
        .open_entry("entry", resolved, &get_ffmpeg_path().unwrap())
        .unwrap();
    let kill = transport.entry_kill("entry").unwrap();
    transport.play("entry", None).unwrap();
    let pipe = transport_entry_pipe(&transport);
    wait_for("expected a blocked reader and an active decoder", || {
        blocked.load(Ordering::Acquire) && !pipe.prepared()
    });
    let (done, finished) = std::sync::mpsc::channel();
    {
        let transport = transport.clone();
        std::thread::spawn(move || {
            let started = Instant::now();
            transport.pause("entry").unwrap();
            let pause = started.elapsed();
            let started = Instant::now();
            transport.state("entry").unwrap();
            let _ = done.send((pause, started.elapsed()));
        });
    }
    let answer = finished.recv_timeout(Duration::from_secs(2));
    // Release the reader whatever happened, so that nothing stays blocked after the test.
    let open_gate = || {
        *lock(&gate.0) = true;
        gate.1.notify_all();
    };
    let Ok((pause, state)) = answer else {
        open_gate();
        panic!("pause froze behind the blocked archive reader");
    };
    assert!(pause < Duration::from_millis(100), "pause took {pause:?}");
    assert!(state < Duration::from_millis(100), "state took {state:?}");
    // Killed under the lock, but not reaped there: its reader is still blocked.
    assert!(pipe.killed());
    assert!(!pipe.is_reaped());
    open_gate();
    // Once awake, the reader is joined by the producer.
    assert!(kill.wait_reaped(Duration::from_secs(5)));
    assert!(pipe.try_wait().unwrap().is_some());
    transport.unload("entry").unwrap();
}

/// I-a : le producteur, unique pour tout le moteur, lâche la session dont le lecteur est
/// bloqué (partage réseau muet) sans le joindre ; le son suivant d'une autre source part.
#[test]
fn a_blocked_archive_reader_delays_neither_the_next_load_nor_another_source() {
    let fixture = Fixture::new(44100 * 30);
    let next = Fixture::new(44100 * 5);
    let gate = Arc::new((Mutex::new(false), Condvar::new()));
    let blocked = Arc::new(AtomicBool::new(false));
    let source = EntrySource::Gated {
        inner: Box::new(fixture.source()),
        after: 64 * 1024,
        gate: gate.clone(),
        blocked: blocked.clone(),
    };
    let transport = Arc::new(witness_transport(
        WitnessBackend::new(44100, 1).paced(441, Duration::from_millis(10)),
    ));
    let ffmpeg = get_ffmpeg_path().unwrap();
    transport.claim("entry");
    transport
        .open_entry("entry", source.resolve().unwrap(), &ffmpeg)
        .unwrap();
    let kill = transport.entry_kill("entry").unwrap();
    transport.play("entry", None).unwrap();
    let pipe = transport_entry_pipe(&transport);
    wait_for("reader did not reach the gate after 64 KiB", || {
        blocked.load(Ordering::Acquire)
    });
    let (done, finished) = std::sync::mpsc::channel();
    {
        let transport = transport.clone();
        let resolved = next.source().resolve().unwrap();
        std::thread::spawn(move || {
            let started = Instant::now();
            transport.claim("next");
            let opened = transport.open_entry("next", resolved, &ffmpeg);
            let played = transport.play("next", None);
            let _ = done.send((started.elapsed(), opened.is_ok() && played.is_ok()));
        });
    }
    let answer = finished.recv_timeout(Duration::from_secs(3));
    let reaped_while_blocked = pipe.is_reaped();
    let open_gate = || {
        *lock(&gate.0) = true;
        gate.1.notify_all();
    };
    open_gate();
    let (elapsed, ok) = answer.expect("the next load waited for the blocked reader");
    assert!(ok);
    assert!(
        elapsed < Duration::from_secs(1),
        "next sound took {elapsed:?}"
    );
    // Killed, then handed to the detached reaper: still unreaped while its reader was blocked.
    assert!(pipe.killed());
    assert!(!reaped_while_blocked);
    // Once awake, the detached reaper joins it and signals.
    assert!(kill.wait_reaped(Duration::from_secs(5)));
    transport.unload("next").unwrap();
}

#[test]
fn a_rewritten_archive_is_reported_as_changed_when_the_entry_reopens() {
    let fixture = Fixture::new(44100);
    let mut session = open(
        fixture.source(),
        &get_ffmpeg_path().unwrap(),
        KillSwitch::default(),
        &AtomicBool::new(false),
    )
    .unwrap();
    session
        .render(0, &AtomicBool::new(false), &mut |_| true)
        .unwrap();
    // Re-export at the same path: another entry changes the size.
    let other = fixture.folder.join("other.wav");
    std::fs::write(&other, b"RIFF").unwrap();
    fixture.append("assets/other.wav", &other);
    let error = session
        .render(100, &AtomicBool::new(false), &mut |_| true)
        .expect_err("a different archive must not play silently");
    assert!(
        matches!(error, OutputError::SourceChanged { .. }),
        "{error:?}"
    );
    assert_eq!(
        UserMessage::from(error).code,
        codes::AUDIO_OUTPUT_SOURCE_CHANGED
    );
}
