//! Informations de flux lues dans le bloc `Input #0` du `stderr` de ffmpeg,
//! jamais dans le bloc `Output` (qui décrit la sortie `null`).

use super::types::StreamInfo;

/// Durée déclarée par l'en-tête `Duration: hh:mm:ss.cc`, en secondes.
pub(crate) fn parse_duration(stderr: &str) -> Option<f64> {
    let duration = stderr
        .lines()
        .find_map(|line| line.trim().strip_prefix("Duration: "))?;
    let ts = duration.split(',').next()?.trim();
    let mut parts = ts.splitn(3, ':');
    let h: f64 = parts.next()?.trim().parse().ok()?;
    let m: f64 = parts.next()?.trim().parse().ok()?;
    let s: f64 = parts.next()?.trim().parse().ok()?;
    Some(h * 3600.0 + m * 60.0 + s)
}

pub(crate) fn parse_audio_stream(stderr: &str) -> (Option<String>, Option<u32>, Option<String>) {
    let Some(line) = stderr
        .lines()
        .map(str::trim)
        .filter(|line| line.starts_with("Stream #"))
        .find_map(|line| line.split_once(": Audio: ").map(|(_, audio)| audio))
    else {
        return (None, None, None);
    };
    let parts: Vec<&str> = line.split(',').map(str::trim).collect();
    let codec = parts
        .first()
        .and_then(|value| value.split_whitespace().next())
        .filter(|value| !value.is_empty())
        .map(str::to_string);
    let sample_rate = parts.iter().find_map(|part| {
        let hz_pos = part.find(" Hz")?;
        part[..hz_pos].trim().parse::<u32>().ok()
    });
    let channels = parts.iter().find_map(|part| {
        let lower = part.to_ascii_lowercase();
        if lower == "mono" || lower.contains(" mono") {
            Some("mono".to_string())
        } else if lower.contains("stereo") {
            Some("stereo".to_string())
        } else if lower.contains("dual") {
            Some("dual channel".to_string())
        } else {
            None
        }
    });
    (codec, sample_rate, channels)
}

/// Le bloc `Input #0` : la ligne d'ouverture et les lignes indentées qui la
/// suivent. Vide si ffmpeg n'a pas ouvert l'entrée.
pub(crate) fn input_block(stderr: &str) -> String {
    let mut block = Vec::new();
    let mut inside = false;
    for line in stderr.lines() {
        if !inside {
            inside = line.starts_with("Input #0,");
            if inside {
                block.push(line);
            }
        } else if line.starts_with(char::is_whitespace) {
            block.push(line);
        } else {
            break;
        }
    }
    block.join("\n")
}

/// Informations du flux audio de rang `rank` (parmi les seuls flux audio) du
/// bloc `Input #0`.
pub(crate) fn read_stream_info(stderr: &str, rank: u32) -> Option<StreamInfo> {
    let block = input_block(stderr);
    if block.is_empty() {
        return None;
    }
    let audio_line = block
        .lines()
        .map(str::trim)
        .filter(|line| line.starts_with("Stream #") && line.contains(": Audio: "))
        .nth(rank as usize);
    let (codec, sample_rate, channel_name) = match audio_line {
        Some(line) => parse_audio_stream(line),
        None => (None, None, None),
    };
    let channel_count = audio_line.and_then(channel_count_of);
    Some(StreamInfo {
        codec,
        sample_rate,
        channel_name,
        channel_count,
        duration_secs: parse_duration(&block),
    })
}

/// Nombre de canaux d'après la disposition que ffmpeg imprime après la
/// fréquence (`mono`, `stereo`, `5.1(side)`, `6 channels`…).
fn channel_count_of(stream_line: &str) -> Option<u32> {
    let (_, audio) = stream_line.split_once(": Audio: ")?;
    let parts: Vec<&str> = audio.split(',').map(str::trim).collect();
    let after_rate = parts.iter().position(|part| part.contains(" Hz"))? + 1;
    channel_count_of_layout(parts.get(after_rate)?)
}

fn channel_count_of_layout(layout: &str) -> Option<u32> {
    let name = layout.split('(').next()?.trim();
    match name {
        "mono" => return Some(1),
        "stereo" | "downmix" => return Some(2),
        "quad" => return Some(4),
        "hexagonal" => return Some(6),
        "octagonal" => return Some(8),
        _ => {}
    }
    if let Some(count) = name.strip_suffix(" channels") {
        return count.trim().parse().ok();
    }
    let (front, lfe) = name.split_once('.')?;
    Some(front.parse::<u32>().ok()? + lfe.parse::<u32>().ok()?)
}
