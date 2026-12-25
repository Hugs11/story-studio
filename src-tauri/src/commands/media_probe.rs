use image::ImageReader;
use serde::{Deserialize, Serialize};
use std::path::Path;

use crate::support::ffmpeg::{apply_no_window, get_ffmpeg_path};

#[derive(Serialize, Deserialize, Clone)]
pub struct MediaMeta {
    pub path: String,
    pub size_bytes: u64,
    pub width: Option<u32>,
    pub height: Option<u32>,
    pub duration_secs: Option<f64>,
    pub sample_rate: Option<u32>,
    pub codec: Option<String>,
    pub modified_at: Option<u64>,
    /// Date de modification en millisecondes, relevée dans le même appel que la
    /// sonde : avec `size_bytes`, c'est l'empreinte qui valide le cache de sonde.
    pub mtime_ms: Option<u64>,
}

/// Empreinte d'un fichier (taille + date de modification), sans sonde ffmpeg.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub struct MediaStamp {
    pub path: String,
    pub size_bytes: Option<u64>,
    pub mtime_ms: Option<u64>,
}

fn stamp_of(path: &str) -> MediaStamp {
    let meta = std::fs::metadata(path).ok();
    let mtime_ms = meta
        .as_ref()
        .and_then(|m| m.modified().ok())
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as u64);
    MediaStamp {
        path: path.to_string(),
        size_bytes: meta.map(|m| m.len()),
        mtime_ms,
    }
}

fn parse_duration(stderr: &str) -> Option<f64> {
    let marker = "Duration: ";
    let start = stderr.find(marker)? + marker.len();
    let end = start + stderr[start..].find(',')?;
    let ts = stderr[start..end].trim();
    let mut parts = ts.splitn(3, ':');
    let h: f64 = parts.next()?.trim().parse().ok()?;
    let m: f64 = parts.next()?.trim().parse().ok()?;
    let s: f64 = parts.next()?.trim().parse().ok()?;
    Some(h * 3600.0 + m * 60.0 + s)
}

fn parse_audio_stream(stderr: &str) -> Option<(String, u32)> {
    let marker = "Audio: ";
    let start = stderr.find(marker)? + marker.len();
    let rest = &stderr[start..];
    let comma = rest.find(',')?;
    let codec = rest[..comma].trim().to_string();
    let after = rest[comma + 1..].trim_start();
    let hz_pos = after.find(" Hz")?;
    let sr: u32 = after[..hz_pos].trim().parse().ok()?;
    Some((codec, sr))
}

const DECODE_DURATION_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(10);

/// Dernier `time=HH:MM:SS.xx` d'une sortie de progression ffmpeg.
fn parse_last_progress_time(stderr: &str) -> Option<f64> {
    let marker = "time=";
    let start = stderr.rfind(marker)? + marker.len();
    let token = stderr[start..].split_whitespace().next()?;
    let mut parts = token.splitn(3, ':');
    let h: f64 = parts.next()?.parse().ok()?;
    let m: f64 = parts.next()?.parse().ok()?;
    let s: f64 = parts.next()?.parse().ok()?;
    Some(h * 3600.0 + m * 60.0 + s)
}

/// Une durée mesurée par décodage n'est retenue que si ffmpeg a terminé sans
/// erreur dans le délai : un décodage tué ou en échec n'a vu qu'une partie du
/// fichier, et son dernier `time=` n'est pas la durée totale.
fn decoded_duration_verdict(timed_out: bool, succeeded: bool, stderr: &str) -> Option<f64> {
    if timed_out || !succeeded {
        return None;
    }
    parse_last_progress_time(stderr).filter(|secs| *secs > 0.0)
}

/// Mesure la durée en décodant le fichier vers un puits nul. Bornée dans le
/// temps : au-delà, on renonce plutôt que de bloquer la sonde.
fn measure_duration_by_decoding(ffmpeg: &Path, path: &str) -> Option<f64> {
    let mut cmd = std::process::Command::new(ffmpeg);
    cmd.args([
        "-hide_banner",
        "-nostdin",
        "-i",
        path,
        "-vn",
        "-f",
        "null",
        "-",
    ]);
    cmd.stdout(std::process::Stdio::null());
    cmd.stderr(std::process::Stdio::piped());
    apply_no_window(&mut cmd);
    let mut child = cmd.spawn().ok()?;
    let mut stderr_pipe = child.stderr.take()?;
    let reader = std::thread::spawn(move || {
        let mut bytes = Vec::new();
        let _ = std::io::Read::read_to_end(&mut stderr_pipe, &mut bytes);
        bytes
    });
    let started = std::time::Instant::now();
    let mut timed_out = false;
    let mut succeeded = false;
    loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                succeeded = status.success();
                break;
            }
            Ok(None) if started.elapsed() < DECODE_DURATION_TIMEOUT => {
                std::thread::sleep(std::time::Duration::from_millis(10));
            }
            _ => {
                timed_out = true;
                let _ = child.kill();
                let _ = child.wait();
                break;
            }
        }
    }
    let bytes = reader.join().ok()?;
    decoded_duration_verdict(
        timed_out,
        succeeded,
        &String::from_utf8_lossy(&bytes).replace('\r', "\n"),
    )
}

fn probe_one(path: &str) -> MediaMeta {
    let stamp = stamp_of(path);
    let fs_meta = std::fs::metadata(path).ok();
    let size_bytes = fs_meta.as_ref().map(|m| m.len()).unwrap_or(0);
    let modified_at = fs_meta
        .and_then(|m| m.created().or_else(|_| m.modified()).ok())
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_secs());

    let ext = Path::new(path)
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_lowercase();

    let is_image = matches!(
        ext.as_str(),
        "png" | "jpg" | "jpeg" | "webp" | "bmp" | "gif"
    );
    let is_audio = crate::support::media_formats::is_audio_extension(&ext);

    let mut width = None;
    let mut height = None;
    let mut duration_secs = None;
    let mut sample_rate = None;
    let mut codec = None;

    if is_image {
        if let Ok(reader) = ImageReader::open(path) {
            if let Ok(reader) = reader.with_guessed_format() {
                if let Ok((w, h)) = reader.into_dimensions() {
                    width = Some(w);
                    height = Some(h);
                }
            }
        }
    }

    if is_audio {
        if let Ok(ffmpeg) = get_ffmpeg_path() {
            let mut cmd = std::process::Command::new(&ffmpeg);
            cmd.args(["-i", path]);
            cmd.stderr(std::process::Stdio::piped());
            cmd.stdout(std::process::Stdio::null());
            apply_no_window(&mut cmd);
            if let Ok(output) = cmd.output() {
                let stderr = String::from_utf8_lossy(&output.stderr);
                duration_secs = parse_duration(&stderr);
                if let Some((c, sr)) = parse_audio_stream(&stderr) {
                    codec = Some(c);
                    sample_rate = Some(sr);
                    // En-tête sans durée (`Duration: N/A`, typique d'un WebM
                    // enregistré en flux) : on la mesure en décodant, seulement
                    // dans ce cas, pour ne rien coûter aux fichiers ordinaires.
                    if duration_secs.is_none() {
                        duration_secs = measure_duration_by_decoding(&ffmpeg, path);
                    }
                }
            }
        }
    }

    MediaMeta {
        path: path.to_string(),
        size_bytes,
        width,
        height,
        duration_secs,
        sample_rate,
        codec,
        modified_at,
        mtime_ms: stamp.mtime_ms,
    }
}

#[tauri::command]
pub async fn probe_media_files(paths: Vec<String>) -> Vec<MediaMeta> {
    let count = paths.len();
    let started = std::time::Instant::now();
    log::info!(target: "media_probe", "probe_media_files: probing {} files", count);
    let result = tauri::async_runtime::spawn_blocking(move || -> Vec<MediaMeta> {
        paths.iter().map(|p| probe_one(p)).collect()
    })
    .await
    .unwrap_or_default();
    log::info!(target: "media_probe",
        "probe_media_files done in {} ms: {} probed", started.elapsed().as_millis(), count);
    result
}

/// Empreintes d'un lot de fichiers, sans ffmpeg : sert à valider le cache de
/// sonde à l'affichage sans élargir les capacités du plugin fs.
#[tauri::command]
pub async fn media_file_stamps(paths: Vec<String>) -> Vec<MediaStamp> {
    tauri::async_runtime::spawn_blocking(move || paths.iter().map(|p| stamp_of(p)).collect())
        .await
        .unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn last_progress_time_is_parsed() {
        let out = "size=N/A time=00:00:01.00 bitrate=N/A\nsize=N/A time=00:01:05.25 bitrate=N/A speed=900x\n";
        assert_eq!(parse_last_progress_time(out), Some(65.25));
        assert_eq!(parse_last_progress_time("rien"), None);
    }

    #[test]
    fn decoded_duration_is_kept_only_for_a_complete_decode() {
        let out = "size=N/A time=00:00:03.00 bitrate=N/A\n";
        assert_eq!(decoded_duration_verdict(false, true, out), Some(3.0));
        assert_eq!(decoded_duration_verdict(true, false, out), None);
        assert_eq!(decoded_duration_verdict(true, true, out), None);
        assert_eq!(decoded_duration_verdict(false, false, out), None);
        assert_eq!(decoded_duration_verdict(false, true, "rien"), None);
    }

    #[test]
    fn stamp_reports_size_and_mtime_and_missing_files() {
        let dir = std::env::temp_dir().join(format!("ss-stamp-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("a.bin");
        std::fs::write(&file, b"12345").unwrap();
        let stamp = stamp_of(file.to_str().unwrap());
        assert_eq!(stamp.size_bytes, Some(5));
        assert!(stamp.mtime_ms.is_some());
        let missing = stamp_of(dir.join("absent.bin").to_str().unwrap());
        assert_eq!(missing.size_bytes, None);
        assert_eq!(missing.mtime_ms, None);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn webm_without_header_duration_gets_a_measured_duration() {
        let Ok(ffmpeg) = get_ffmpeg_path() else {
            return;
        };
        let dir = std::env::temp_dir().join(format!("ss-webm-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("flux.webm");
        // Écrit en flux (pipe) : le conteneur n'a alors pas de durée d'en-tête.
        let out = std::process::Command::new(&ffmpeg)
            .args([
                "-v",
                "error",
                "-f",
                "lavfi",
                "-i",
                "sine=frequency=440:duration=3",
                "-c:a",
                "libopus",
                "-f",
                "webm",
                "pipe:1",
            ])
            .output();
        let Ok(out) = out else { return };
        if !out.status.success() || out.stdout.is_empty() {
            return; // ffmpeg sans libopus : rien à vérifier ici
        }
        std::fs::write(&file, &out.stdout).unwrap();
        let meta = probe_one(file.to_str().unwrap());
        let secs = meta.duration_secs.expect("durée mesurée");
        assert!((secs - 3.0).abs() < 0.2, "durée {secs}");
        assert!(meta.mtime_ms.is_some());
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// La sonde de médiathèque lit durée et codec de chaque format commun.
    #[test]
    fn probe_reads_duration_of_every_common_audio_format() {
        if get_ffmpeg_path().is_err() {
            return;
        }
        let dir = std::env::temp_dir().join(format!("ss_probe_formats_{}", std::process::id()));
        let mut verified = 0;
        for ext in crate::support::media_formats::AUDIO_EXTENSIONS {
            let sub = dir.join(ext);
            std::fs::create_dir_all(&sub).unwrap();
            let Some(file) = crate::support::media_formats::tests::make_real_audio(&sub, ext, 0.5)
            else {
                eprintln!("format {ext} : encodeur indisponible, saute");
                continue;
            };
            let meta = probe_one(file.to_str().unwrap());
            let duration = meta
                .duration_secs
                .unwrap_or_else(|| panic!("durée absente pour {ext}"));
            assert!((0.3..1.0).contains(&duration), "{ext} : {duration}");
            assert!(meta.codec.is_some(), "codec absent pour {ext}");
            assert!(meta.sample_rate.is_some(), "fréquence absente pour {ext}");
            verified += 1;
        }
        let _ = std::fs::remove_dir_all(&dir);
        assert!(
            verified >= crate::support::media_formats::tests::PRODUCED_FORMATS_MIN,
            "trop peu de formats vérifiés : {verified}"
        );
    }

    /// Une vidéo sans son est sondée sans plantage : ni codec ni fréquence.
    #[test]
    fn probe_of_a_video_without_sound_reports_no_codec() {
        if get_ffmpeg_path().is_err() {
            return;
        }
        let dir = std::env::temp_dir().join(format!("ss_probe_mute_{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let file = crate::support::media_formats::tests::make_silent_video(&dir);
        let meta = probe_one(file.to_str().unwrap());
        assert_eq!((meta.codec, meta.sample_rate), (None, None));
        let _ = std::fs::remove_dir_all(&dir);
    }
}
