use super::download::unique_stem;
use super::process::run_command_with_timeout;
use super::YoutubeError;
use crate::support::ffmpeg::{apply_no_window, get_ffmpeg_path};
use crate::support::media_formats::is_audio_path;
use crate::support::paths::path_for_frontend;
use crate::support::user_message::{codes, UserMessage};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::path::Path;
use std::process::Command;
use std::time::Duration;
use std::{fs, io};

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct YoutubeChapter {
    title: String,
    start_sec: f64,
    end_sec: f64,
}

fn valid(chapters: &[YoutubeChapter], duration: f64) -> bool {
    let mut previous = 0.0;
    !chapters.is_empty()
        && chapters.iter().all(|chapter| {
            let start = chapter.start_sec;
            let end = chapter.end_sec;
            let ok = start >= previous && end > start && end <= duration;
            previous = end;
            ok
        })
}

pub(super) fn parse(video: &Value) -> Vec<YoutubeChapter> {
    parse_list(video).unwrap_or_default()
}

fn parse_list(video: &Value) -> Option<Vec<YoutubeChapter>> {
    let duration = video.get("duration")?.as_f64()?;
    let entries = video.get("chapters")?.as_array()?;
    if entries.len() < 2 {
        return None;
    }
    let mut chapters = Vec::new();
    for entry in entries {
        let title = entry.get("title")?.as_str()?.trim();
        if title.is_empty() {
            return None;
        }
        let unnamed = title
            .strip_prefix("<Untitled Chapter ")
            .and_then(|s| s.strip_suffix('>'))
            .is_some_and(|n| !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit()));
        chapters.push(YoutubeChapter {
            title: if unnamed { String::new() } else { title.into() },
            start_sec: entry.get("start_time")?.as_f64()?,
            end_sec: entry.get("end_time")?.as_f64()?,
        });
    }
    if !valid(&chapters, duration) {
        return None;
    }
    let first = chapters[0].start_sec;
    if first > 15.0 {
        chapters.insert(
            0,
            YoutubeChapter {
                title: String::new(),
                start_sec: 0.0,
                end_sec: first,
            },
        );
    }
    Some(chapters)
}

pub fn split_audio(
    dir: &Path,
    path: &Path,
    chapters: &[YoutubeChapter],
) -> Result<Vec<String>, YoutubeError> {
    let mut outputs = Vec::new();
    let result = (|| -> Result<(), String> {
        let dir = dir.canonicalize().map_err(|e| e.to_string())?;
        let source = path.canonicalize().map_err(|e| e.to_string())?;
        if source.parent() != Some(&dir)
            || !source.is_file()
            || !is_audio_path(&source)
            || !valid(chapters, f64::MAX)
        {
            return Err(io::Error::from(io::ErrorKind::InvalidInput).to_string());
        }
        let extension = source.extension().unwrap_or_default();
        let ffmpeg = get_ffmpeg_path()?;
        for (index, chapter) in chapters.iter().enumerate() {
            // Le préfixe évite aussi les noms réservés sous Windows (CON, AUX…).
            let stem = unique_stem(&dir, &format!("{:02} {}", index + 1, chapter.title));
            let dest = dir.join(stem).with_extension(extension);
            fs::File::create_new(&dest).map_err(|e| e.to_string())?;
            outputs.push(dest.clone());
            let mut cmd = Command::new(&ffmpeg);
            apply_no_window(&mut cmd);
            // Recherche côté sortie : en Ogg, la recherche côté entrée peut
            // repartir de la page précédente, bien avant le chapitre.
            cmd.args([
                "-nostdin",
                "-v",
                "error",
                "-y",
                "-xerror",
                "-abort_on",
                "empty_output",
                "-protocol_whitelist",
                "file",
            ])
            .arg("-i")
            .arg(&source)
            .arg("-ss")
            .arg(chapter.start_sec.to_string())
            .arg("-t")
            .arg((chapter.end_sec - chapter.start_sec).to_string())
            .args(["-map", "0:a:0", "-map_chapters", "-1", "-c:a", "copy"])
            .arg(dest);
            let output = run_command_with_timeout(cmd, Duration::from_secs(90), "FFmpeg")?;
            if !output.status.success() {
                return Err(String::from_utf8_lossy(&output.stderr).into_owned());
            }
        }
        Ok(())
    })();
    if let Err(detail) = result {
        for file in outputs {
            let _ = fs::remove_file(file);
        }
        return Err(UserMessage::new(codes::YOUTUBE_CHAPTER_SPLIT_FAILED)
            .with_detail(detail)
            .into_transport()
            .into());
    }
    Ok(outputs.iter().map(path_for_frontend).collect())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn video() -> Value {
        json!({"duration":60,"chapters":[
            {"title":" A ","start_time":16,"end_time":30},
            {"title":"B","start_time":30,"end_time":60}
        ]})
    }

    #[test]
    fn both_analyses_keep_intro_and_wire_format() {
        let mut v = video();
        v["id"] = json!("abc");
        v["webpage_url"] = json!("https://www.youtube.com/watch?v=abc");
        let list = super::super::metadata::parse_list_json(v.clone(), 1, 400);
        let lines = super::super::metadata::parse_audio_language_lines(v.to_string().as_bytes());
        for chapters in [&list.videos[0].chapters, &lines[0].chapters] {
            assert_eq!(chapters.len(), 3);
            assert_eq!(chapters[1].title, "A");
            assert_eq!(
                json!(chapters[0]),
                json!({"title":"","startSec":0.0,"endSec":16.0})
            );
        }
        v["chapters"][0]["start_time"] = json!(15);
        v["chapters"][0]["title"] = json!("<Untitled Chapter 1>");
        assert_eq!(parse(&v).len(), 2);
        assert!(parse(&v)[0].title.is_empty());
    }

    #[test]
    fn ignores_whole_invalid_lists() {
        for (field, value) in [
            ("title", json!("  ")),
            ("title", Value::Null),
            ("end_time", Value::Null),
            ("start_time", json!(-1)),
            ("end_time", json!(31)),
            ("end_time", json!(16)),
        ] {
            let mut v = video();
            v["chapters"][0][field] = value;
            assert!(parse(&v).is_empty());
        }
        let mut v = video();
        v["duration"] = json!(59);
        assert!(parse(&v).is_empty());
        v["chapters"].as_array_mut().unwrap().pop();
        assert!(parse(&v).is_empty());
        assert!(parse(&Value::Null).is_empty());
        assert!(!valid(&parse(&video()), f64::NAN));
        let mut chapters = parse(&video());
        chapters[1].end_sec = f64::INFINITY;
        assert!(!valid(&chapters, f64::MAX));
    }

    fn ffmpeg(args: &[&str]) -> Vec<u8> {
        let mut cmd = Command::new(get_ffmpeg_path().unwrap());
        apply_no_window(&mut cmd);
        cmd.args(["-nostdin", "-v", "error"]).args(args);
        let result = run_command_with_timeout(cmd, Duration::from_secs(30), "FFmpeg").unwrap();
        assert!(
            result.status.success(),
            "{}",
            String::from_utf8_lossy(&result.stderr)
        );
        result.stdout
    }

    #[test]
    fn copies_aac_and_opus_at_the_requested_times_and_cleans_up() {
        let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        fs::create_dir(&dir).unwrap();
        for (name, codec) in [("source.m4a", "aac"), ("source.opus", "libopus")] {
            let source = dir.join(name);
            ffmpeg(&[
                "-f",
                "lavfi",
                "-i",
                "sine=f=440:d=1.4",
                "-f",
                "lavfi",
                "-i",
                "sine=f=880:d=2.3",
                "-filter_complex",
                "concat=n=2:v=0:a=1",
                "-c:a",
                codec,
                source.to_str().unwrap(),
            ]);
            let mut chapters = parse(&json!({"duration":3.7,"chapters":[
                {"title":"../A","start_time":0,"end_time":1.4},
                {"title":"../A","start_time":1.4,"end_time":3.7}
            ]}));
            assert!(split_audio(dir.parent().unwrap(), &source, &chapters).is_err());
            let paths = split_audio(&dir, &source, &chapters).unwrap();
            assert_eq!(paths.len(), 2);
            assert_ne!(paths[0], paths[1]);
            for (i, path) in paths.iter().enumerate() {
                assert_eq!(Path::new(path).extension(), source.extension());
                let raw = ffmpeg(&["-i", path, "-ar", "8000", "-ac", "1", "-f", "s16le", "-"]);
                let seconds = raw.len() as f64 / 16000.0;
                assert!((seconds - [1.4, 2.3][i]).abs() <= 0.2, "{path}: {seconds}");
                let samples: Vec<_> = raw
                    .chunks_exact(2)
                    .map(|pair| i16::from_le_bytes([pair[0], pair[1]]))
                    .collect();
                let hz = samples[400..2000]
                    .windows(2)
                    .filter(|p| p[0] <= 0 && p[1] > 0)
                    .count()
                    * 5;
                assert!(hz.abs_diff([440, 880][i]) < 25, "{path}: {hz}");
                fs::remove_file(path).unwrap();
            }
            chapters[1].start_sec = 10.0;
            chapters[1].end_sec = 11.0;
            assert!(split_audio(&dir, &source, &chapters).is_err());
            assert_eq!(fs::read_dir(&dir).unwrap().count(), 1);
            fs::remove_file(source).unwrap();
        }
        fs::remove_dir(dir).unwrap();
    }
}
