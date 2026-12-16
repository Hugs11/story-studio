//! Source d'écoute : ce qu'il faut savoir d'un fichier pour le lire en décodage
//! direct, sans empreinte, sans mesure intégrale et sans cache. L'en-tête donne la
//! fréquence, les canaux, le décodeur et une durée **indicative** ; la longueur
//! réelle n'est connue qu'à la fin du décodage (le lecteur la corrige alors).

use std::io;
use std::path::Path;
use std::process::{Command, Stdio};
use std::sync::atomic::AtomicBool;

use super::profile::RENDER_PROFILE_V1;
use super::recipe::Source;
use super::render::{Process, RenderError, RenderStage};
use super::source::{DecodeProvenance, FfmpegIdentity, QuickKey, SourceIdentity};
use super::units::TIMELINE_RATE;

/// Longueur donnée au décodeur : aucune borne, le flux dit où il s'arrête.
pub(crate) const UNBOUNDED_FRAMES: u64 = 1 << 40;

#[cfg(test)]
pub(crate) type ProbeHook = Box<dyn FnOnce(&Path)>;

#[cfg(test)]
thread_local! {
    // Crochet propre au fil d'ouverture : aucune autre sonde de la suite n'est ralentie.
    pub(crate) static BEFORE_PROBE_SPAWN: std::cell::RefCell<Option<ProbeHook>> =
        const { std::cell::RefCell::new(None) };
}

/// Fichier prêt à être lu en direct.
pub(crate) struct ListenSource {
    /// Source du décodeur direct (identité factice : jamais enregistrée ni comparée).
    pub source: Source,
    /// Durée annoncée par l'en-tête, en trames à 44,1 kHz (absente si le format n'en donne pas).
    pub header_frames: Option<u64>,
}

fn invalid() -> RenderError {
    RenderError::Io {
        stage: RenderStage::Decode,
        error: io::Error::new(io::ErrorKind::InvalidData, "unreadable audio header"),
    }
}

/// `HH:MM:SS.cc` en trames à 44,1 kHz.
fn parse_duration(text: &str) -> Option<u64> {
    let mut parts = text.trim().split(':');
    let hours: f64 = parts.next()?.parse().ok()?;
    let minutes: f64 = parts.next()?.parse().ok()?;
    let seconds: f64 = parts.next()?.parse().ok()?;
    let total = hours * 3600.0 + minutes * 60.0 + seconds;
    (total.is_finite() && total >= 0.0).then(|| (total * f64::from(TIMELINE_RATE)).round() as u64)
}

struct Header {
    native_rate: u32,
    channels: u16,
    decoder: String,
    header_frames: Option<u64>,
}

fn parse_header(stderr: &str) -> Result<Header, RenderError> {
    let header_frames = stderr
        .lines()
        .find_map(|line| line.trim().strip_prefix("Duration: "))
        .and_then(|rest| parse_duration(rest.split(',').next()?));
    let stream_line = stderr
        .lines()
        .take_while(|line| !line.starts_with("Stream mapping:"))
        .find(|line| line.trim_start().starts_with("Stream #0:") && line.contains(" Audio: "))
        .ok_or_else(invalid)?;
    let details = stream_line.split_once(" Audio: ").ok_or_else(invalid)?.1;
    let mut fields = details.split(", ");
    fields.next();
    let native_rate = fields
        .next()
        .and_then(|field| field.strip_suffix(" Hz"))
        .and_then(|rate| rate.trim().parse::<u32>().ok())
        .filter(|rate| *rate > 0)
        .ok_or_else(invalid)?;
    let channels = match fields.next().ok_or_else(invalid)? {
        "mono" => 1,
        _ => 2,
    };
    let decoder = stderr
        .lines()
        .skip_while(|line| !line.starts_with("Stream mapping:"))
        .nth(1)
        .and_then(|line| line.split_once(" ("))
        .and_then(|(_, mapping)| mapping.split_once(" -> "))
        .map(|(decoder, _)| {
            decoder
                .split_once(" (")
                .map_or(decoder, |(codec, implementation)| {
                    let implementation = implementation.trim_end_matches(')');
                    if implementation == "native" {
                        codec
                    } else {
                        implementation
                    }
                })
        })
        .ok_or_else(invalid)?;
    Ok(Header {
        native_rate,
        channels,
        decoder: decoder.to_owned(),
        header_frames,
    })
}

impl ListenSource {
    /// Lit l'en-tête (un processus ffmpeg qui n'encode rien). Les processus lancés
    /// sont enregistrés par le `KillSwitch` installé sur le fil appelant ; `cancelled`
    /// interrompt l'attente.
    pub(crate) fn probe(
        path: &Path,
        ffmpeg: &Path,
        cancelled: &AtomicBool,
    ) -> Result<Self, RenderError> {
        let path = std::path::absolute(path).map_err(|error| RenderError::Io {
            stage: RenderStage::Decode,
            error,
        })?;
        #[cfg(test)]
        BEFORE_PROBE_SPAWN.with_borrow_mut(|hook| {
            if let Some(hook) = hook.take() {
                hook(&path);
            }
        });
        let mut process = Process::spawn(
            Command::new(ffmpeg)
                .args(["-hide_banner", "-loglevel", "info", "-nostats", "-nostdin"])
                .arg("-i")
                .arg(&path)
                .args(["-map", "0:a:0", "-c:a", "pcm_f32le", "-f", "null"])
                .args(["-frames:a", "0", "-"])
                .stdin(Stdio::null())
                .stdout(Stdio::null()),
            RenderStage::Decode,
        )?;
        let stderr = process.finish(cancelled)?;
        let header = parse_header(&String::from_utf8_lossy(&stderr))?;
        let placeholder = "0".repeat(64);
        Ok(Self {
            source: Source {
                id: "listen".into(),
                path: path.to_string_lossy().into(),
                stream: 0,
                native_rate: header.native_rate,
                channels: header.channels,
                native_length: UNBOUNDED_FRAMES,
                length: UNBOUNDED_FRAMES,
                identity: SourceIdentity {
                    sha256: placeholder.clone(),
                    quick_key: QuickKey {
                        size: 0,
                        modified_ms: None,
                        created_ms: None,
                        edges_sha256: placeholder.clone(),
                    },
                },
                decode: DecodeProvenance {
                    ffmpeg: FfmpegIdentity {
                        version: String::new(),
                        sha256: placeholder,
                    },
                    decoder: header.decoder,
                    profile: RENDER_PROFILE_V1.into(),
                    position_markers: [None; super::source::POSITION_REGIONS],
                },
            },
            header_frames: header.header_frames,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_what_ffmpeg_prints_for_an_mp3_without_xing() {
        let text = "Input #0, mp3, from 'x.mp3':\n  Duration: 00:00:02.04, start: 0.000000, bitrate: 96 kb/s\n  Stream #0:0: Audio: mp3 (mp3float), 44100 Hz, mono, fltp, 96 kb/s\nStream mapping:\n  Stream #0:0 -> #0:0 (mp3 (mp3float) -> pcm_f32le (native))\n";
        let header = parse_header(text).unwrap();
        assert_eq!(
            (header.native_rate, header.channels, header.decoder.as_str()),
            (44_100, 1, "mp3float")
        );
        assert_eq!(header.header_frames, Some(89_964));
    }

    #[test]
    fn a_missing_duration_is_not_an_error() {
        let text = "  Duration: N/A, bitrate: N/A\n  Stream #0:0: Audio: pcm_s16le, 48000 Hz, stereo, s16, 1536 kb/s\nStream mapping:\n  Stream #0:0 -> #0:0 (pcm_s16le (native) -> pcm_f32le (native))\n";
        let header = parse_header(text).unwrap();
        assert_eq!(header.header_frames, None);
        assert_eq!((header.native_rate, header.channels), (48_000, 2));
        assert_eq!(header.decoder, "pcm_s16le");
    }

    #[test]
    fn no_audio_stream_is_unreadable() {
        assert!(parse_header("Error opening input").is_err());
    }
}
