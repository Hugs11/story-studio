//! Témoins synthétiques, régénérés à chaque séance.
//!
//! Le PCM (WAV, FLAC) est écrit ici, donc à l'octet près d'une séance à l'autre ;
//! les formats compressés (MP3, AAC, Opus, flux multiple) sont encodés par le
//! ffmpeg de l'OS, dont l'empreinte est notée au manifeste. Aucun média privé.

use sha2::Digest;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

use super::record::sha256_file;
use crate::support::ffmpeg::apply_no_window;

/// Niveau intégré (LUFS) d'un sinus de 1 kHz d'amplitude crête `a` : environ
/// `20·log10(a) − 3,01`. L'amplitude cherchée pour un niveau visé en découle.
pub(crate) fn amplitude_for_lufs(lufs: f64) -> f64 {
    10f64.powf((lufs + 3.01) / 20.0)
}

pub(crate) struct Pcm {
    pub(crate) rate: u32,
    pub(crate) channels: u16,
    /// Échantillons entrelacés.
    pub(crate) data: Vec<i16>,
}

impl Pcm {
    fn mono(rate: u32, data: Vec<i16>) -> Pcm {
        Pcm {
            rate,
            channels: 1,
            data,
        }
    }

    fn frames(&self) -> usize {
        self.data.len() / usize::from(self.channels)
    }
}

fn sine(rate: u32, seconds: f64, frequency: f64, amplitude: f64) -> Vec<i16> {
    let count = (f64::from(rate) * seconds) as usize;
    (0..count)
        .map(|index| {
            let phase = 2.0 * std::f64::consts::PI * frequency * index as f64 / f64::from(rate);
            (phase.sin() * amplitude * f64::from(i16::MAX)).clamp(-32768.0, 32767.0) as i16
        })
        .collect()
}

fn quiet(rate: u32, seconds: f64) -> Vec<i16> {
    vec![0; (f64::from(rate) * seconds) as usize]
}

fn join(parts: &[Vec<i16>]) -> Vec<i16> {
    parts.iter().flatten().copied().collect()
}

fn interleave(channels: &[Vec<i16>]) -> Vec<i16> {
    let frames = channels.iter().map(Vec::len).min().unwrap_or(0);
    let mut out = Vec::with_capacity(frames * channels.len());
    for index in 0..frames {
        for channel in channels {
            out.push(channel[index]);
        }
    }
    out
}

/// Un son de parole simulée : ton de 1 kHz, bords de 0,4 s de silence.
fn level_tone(rate: u32, seconds: f64, lufs: f64) -> Vec<i16> {
    join(&[
        quiet(rate, 0.4),
        sine(rate, seconds, 1000.0, amplitude_for_lufs(lufs)),
        quiet(rate, 0.4),
    ])
}

pub(crate) fn wav_bytes(pcm: &Pcm) -> Vec<u8> {
    let channels = u32::from(pcm.channels);
    let data_len = (pcm.data.len() * 2) as u32;
    let extensible = pcm.channels > 2;
    let fmt_len: u32 = if extensible { 40 } else { 16 };
    let mut out = Vec::with_capacity(44 + data_len as usize + 24);
    out.extend_from_slice(b"RIFF");
    out.extend_from_slice(&(4 + 8 + fmt_len + 8 + data_len).to_le_bytes());
    out.extend_from_slice(b"WAVEfmt ");
    out.extend_from_slice(&fmt_len.to_le_bytes());
    out.extend_from_slice(&(if extensible { 0xFFFE_u16 } else { 1 }).to_le_bytes());
    out.extend_from_slice(&pcm.channels.to_le_bytes());
    out.extend_from_slice(&pcm.rate.to_le_bytes());
    out.extend_from_slice(&(pcm.rate * channels * 2).to_le_bytes());
    out.extend_from_slice(&((channels * 2) as u16).to_le_bytes());
    out.extend_from_slice(&16_u16.to_le_bytes());
    if extensible {
        out.extend_from_slice(&22_u16.to_le_bytes());
        out.extend_from_slice(&16_u16.to_le_bytes());
        // 5.1 : FL FR FC LFE BL BR.
        out.extend_from_slice(&0x3F_u32.to_le_bytes());
        // GUID KSDATAFORMAT_SUBTYPE_PCM.
        out.extend_from_slice(&[
            0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x10, 0x00, 0x80, 0x00, 0x00, 0xAA, 0x00, 0x38,
            0x9B, 0x71,
        ]);
    }
    out.extend_from_slice(b"data");
    out.extend_from_slice(&data_len.to_le_bytes());
    for sample in &pcm.data {
        out.extend_from_slice(&sample.to_le_bytes());
    }
    out
}

fn crc8(bytes: &[u8]) -> u8 {
    let mut crc = 0u8;
    for byte in bytes {
        crc ^= byte;
        for _ in 0..8 {
            crc = if crc & 0x80 != 0 {
                (crc << 1) ^ 0x07
            } else {
                crc << 1
            };
        }
    }
    crc
}

fn crc16(bytes: &[u8]) -> u16 {
    let mut crc = 0u16;
    for byte in bytes {
        crc ^= u16::from(*byte) << 8;
        for _ in 0..8 {
            crc = if crc & 0x8000 != 0 {
                (crc << 1) ^ 0x8005
            } else {
                crc << 1
            };
        }
    }
    crc
}

/// FLAC valide à sous-trames « verbatim » : aucune compression, donc aucun
/// encodeur à embarquer, et des octets entièrement déterminés par le PCM.
pub(crate) fn flac_bytes(pcm: &Pcm) -> Vec<u8> {
    const BLOCK: usize = 4096;
    let channels = usize::from(pcm.channels);
    let frames = pcm.frames();
    let mut out = b"fLaC".to_vec();
    out.extend_from_slice(&[0x80, 0, 0, 34]);
    out.extend_from_slice(&(BLOCK as u16).to_be_bytes());
    out.extend_from_slice(&(BLOCK as u16).to_be_bytes());
    out.extend_from_slice(&[0; 6]);
    let packed = (u64::from(pcm.rate) << 44)
        | (((channels - 1) as u64) << 41)
        | (15u64 << 36)
        | frames as u64;
    out.extend_from_slice(&packed.to_be_bytes());
    out.extend_from_slice(&[0; 16]);
    let rate_code = match pcm.rate {
        44_100 => 0b1001,
        48_000 => 0b1010,
        _ => 0b0000,
    };
    let mut start = 0usize;
    let mut number = 0u32;
    while start < frames {
        let count = BLOCK.min(frames - start);
        let mut frame = vec![0xFF, 0xF8];
        let block_code: u8 = if count == BLOCK {
            0b1100
        } else if count - 1 < 256 {
            0b0110
        } else {
            0b0111
        };
        frame.push((block_code << 4) | rate_code);
        frame.push((((channels - 1) as u8) << 4) | (0b100 << 1));
        assert!(
            number < 128,
            "témoin FLAC trop long pour le numéro de trame"
        );
        frame.push(number as u8);
        match block_code {
            0b0110 => frame.push((count - 1) as u8),
            0b0111 => frame.extend_from_slice(&((count - 1) as u16).to_be_bytes()),
            _ => {}
        }
        if rate_code == 0 {
            // Fréquence hors table : le témoin n'en utilise pas.
            panic!("fréquence FLAC non prévue");
        }
        frame.push(crc8(&frame));
        for channel in 0..channels {
            frame.push(0x02);
            for index in start..start + count {
                frame.extend_from_slice(&pcm.data[index * channels + channel].to_be_bytes());
            }
        }
        let crc = crc16(&frame);
        frame.extend_from_slice(&crc.to_be_bytes());
        out.extend_from_slice(&frame);
        start += count;
        number += 1;
    }
    out
}

/// Suite déterministe d'octets, pour les témoins « aléatoires ».
fn pseudo_random(seed: u64, count: usize) -> Vec<u8> {
    let mut state = seed | 1;
    (0..count)
        .map(|_| {
            state ^= state << 13;
            state ^= state >> 7;
            state ^= state << 17;
            (state >> 24) as u8
        })
        .collect()
}

pub(crate) struct Ctx<'a> {
    pub(crate) ffmpeg: &'a Path,
    pub(crate) scratch: &'a Path,
}

pub(crate) struct Spec {
    pub(crate) id: &'static str,
    pub(crate) file: &'static str,
    pub(crate) build: fn(&Ctx, &Path) -> Result<(), String>,
}

fn write_file(dest: &Path, bytes: &[u8]) -> Result<(), String> {
    std::fs::write(dest, bytes).map_err(|e| format!("{} : {e}", dest.display()))
}

fn write_wav(dest: &Path, pcm: &Pcm) -> Result<(), String> {
    write_file(dest, &wav_bytes(pcm))
}

/// Options de sortie rendant un encodage reproductible au bit : sans elles, le muxer Ogg tire un
/// numéro de série au hasard et les muxers écrivent la version de l'outil.
const BITEXACT: [&str; 4] = ["-fflags", "+bitexact", "-flags:a", "+bitexact"];

/// Encode un PCM par ffmpeg : le WAV intermédiaire est écrit ici, à l'octet près.
fn encode(ctx: &Ctx, pcm: &Pcm, args: &[&str], dest: &Path) -> Result<(), String> {
    let source = ctx.scratch.join(format!(
        "encode-{}.wav",
        dest.file_name().and_then(|n| n.to_str()).unwrap_or("x")
    ));
    write_wav(&source, pcm)?;
    let mut command = Command::new(ctx.ffmpeg);
    apply_no_window(&mut command);
    command
        .args(["-hide_banner", "-nostats", "-v", "error", "-y", "-i"])
        .arg(&source)
        .args(BITEXACT)
        .args(args)
        .arg(dest)
        .stdout(Stdio::null())
        .stderr(Stdio::piped());
    let output = command.output().map_err(|e| e.to_string())?;
    let _ = std::fs::remove_file(&source);
    if output.status.success() {
        Ok(())
    } else {
        Err(String::from_utf8_lossy(&output.stderr)
            .trim()
            .chars()
            .take(300)
            .collect())
    }
}

const MP3_MONO: [&str; 12] = [
    "-ac",
    "1",
    "-ar",
    "44100",
    "-c:a",
    "libmp3lame",
    "-b:a",
    "64k",
    "-map_metadata",
    "-1",
    "-id3v2_version",
    "0",
];

fn conforming_mp3(ctx: &Ctx, dest: &Path) -> Result<(), String> {
    let pcm = Pcm::mono(44_100, level_tone(44_100, 3.0, -14.0));
    let mut args = MP3_MONO.to_vec();
    args.extend(["-write_xing", "0"]);
    encode(ctx, &pcm, &args, dest)
}

/// Son de remplissage, conforme et copiable : le même à chaque appel.
pub(crate) fn filler_mp3(ffmpeg: &Path, scratch: &Path, dest: &Path) -> Result<(), String> {
    conforming_mp3(&Ctx { ffmpeg, scratch }, dest)
}

/// Longueur d'une trame MPEG-1 couche III à 44,1 kHz, ou `None`.
fn frame_len(header: &[u8]) -> Option<usize> {
    const KBPS: [usize; 16] = [
        0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 0,
    ];
    if header.len() < 4 || header[0] != 0xFF || header[1] & 0xFE != 0xFA {
        return None;
    }
    let kbps = KBPS[usize::from(header[2] >> 4)];
    if kbps == 0 || (header[2] >> 2) & 3 != 0 {
        return None;
    }
    Some(144 * kbps * 1000 / 44_100 + usize::from((header[2] >> 1) & 1))
}

/// MP3 mono 44,1 kHz aux en-têtes valides dont une trame du milieu est abîmée :
/// l'en-tête et la longueur de chaque trame restent cohérents, seule la charge
/// utile de la trame touchée est remplacée.
fn damaged_middle_mp3(ctx: &Ctx, dest: &Path) -> Result<(), String> {
    conforming_mp3(ctx, dest)?;
    let mut bytes = std::fs::read(dest).map_err(|e| e.to_string())?;
    let mut offsets = Vec::new();
    let mut at = 0usize;
    while let Some(length) = bytes.get(at..at + 4).and_then(frame_len) {
        offsets.push((at, length));
        at += length;
    }
    if offsets.len() < 8 {
        return Err("trop peu de trames pour en abîmer une".into());
    }
    let (start, length) = offsets[offsets.len() / 2];
    let noise = pseudo_random(7, length);
    let end = (start + length).min(bytes.len());
    bytes[start + 4..end].copy_from_slice(&noise[4..end - start]);
    write_file(dest, &bytes)
}

/// Parole simulée de plusieurs minutes, écrite en flux (jamais en mémoire) :
/// porteuse modulée à 0,5 Hz, bords silencieux de 0,4 s.
fn long_speech(dest: &Path, rate: u32, channels: u16, minutes: u32) -> Result<(), String> {
    let seconds = minutes * 60;
    let data_len = u64::from(rate) * u64::from(seconds) * u64::from(channels) * 2;
    let file = std::fs::File::create(dest).map_err(|e| e.to_string())?;
    let mut writer = std::io::BufWriter::new(file);
    let header = wav_bytes(&Pcm {
        rate,
        channels,
        data: Vec::new(),
    });
    let mut header = header[..44].to_vec();
    header[4..8].copy_from_slice(&((36 + data_len) as u32).to_le_bytes());
    header[40..44].copy_from_slice(&(data_len as u32).to_le_bytes());
    writer.write_all(&header).map_err(|e| e.to_string())?;
    let tau = 2.0 * std::f64::consts::PI;
    let end = f64::from(seconds) - 0.4;
    let mut chunk = Vec::with_capacity(rate as usize * usize::from(channels) * 2);
    for second in 0..seconds {
        chunk.clear();
        for index in 0..rate {
            let time = f64::from(second) + f64::from(index) / f64::from(rate);
            let envelope = if !(0.4..end).contains(&time) {
                0.0
            } else {
                0.09 * (0.6 + 0.4 * (tau * 0.5 * time).sin())
            };
            for channel in 0..channels {
                let frequency = 220.0 + 57.0 * f64::from(channel);
                let value = (tau * frequency * time).sin() * envelope;
                chunk.extend_from_slice(&((value * 32767.0) as i16).to_le_bytes());
            }
        }
        writer.write_all(&chunk).map_err(|e| e.to_string())?;
    }
    writer.flush().map_err(|e| e.to_string())
}

fn dynamic_near_ceiling() -> Pcm {
    let rate = 44_100;
    let mut parts = vec![quiet(rate, 0.4)];
    for _ in 0..4 {
        parts.push(sine(rate, 0.3, 440.0, 0.97));
        parts.push(sine(rate, 1.2, 330.0, 0.12));
    }
    parts.push(quiet(rate, 0.4));
    Pcm::mono(rate, join(&parts))
}

/// Intégré très bas, crête à pleine échelle : le vérificateur ne peut pas
/// l'amener dans la fenêtre sans écrêter.
fn best_effort() -> Pcm {
    let rate = 44_100;
    let mut parts = vec![quiet(rate, 0.4)];
    for _ in 0..3 {
        parts.push(sine(rate, 0.04, 800.0, 1.0));
        parts.push(sine(rate, 2.0, 300.0, 0.01));
    }
    parts.push(quiet(rate, 0.4));
    Pcm::mono(rate, join(&parts))
}

fn level_spec(lufs: f64) -> Pcm {
    Pcm::mono(44_100, level_tone(44_100, 3.0, lufs))
}

/// Témoin de borne : un sinus nu, sans silence de bord. Un bord de silence
/// abaisserait le niveau intégré de quelques centièmes de LU et ferait tomber le
/// témoin du mauvais côté de la borne qu'il doit éprouver.
fn bound_spec(lufs: f64) -> Pcm {
    Pcm::mono(44_100, sine(44_100, 3.0, 1000.0, amplitude_for_lufs(lufs)))
}

pub(crate) fn specs() -> Vec<Spec> {
    vec![
        Spec {
            id: "short-350ms-edges",
            file: "short-350ms-edges.wav",
            build: |_, dest| {
                let rate = 44_100;
                let data = join(&[
                    quiet(rate, 0.1),
                    sine(rate, 0.15, 1000.0, amplitude_for_lufs(-14.0)),
                    quiet(rate, 0.1),
                ]);
                write_wav(dest, &Pcm::mono(rate, data))
            },
        },
        Spec {
            id: "short-350ms-bare",
            file: "short-350ms-bare.wav",
            build: |_, dest| {
                let data = sine(44_100, 0.35, 1000.0, amplitude_for_lufs(-14.0));
                write_wav(dest, &Pcm::mono(44_100, data))
            },
        },
        Spec {
            id: "long-4min-mono-44k",
            file: "long-4min-mono-44k.wav",
            build: |_, dest| long_speech(dest, 44_100, 1, 4),
        },
        Spec {
            id: "long-15min-stereo-44k",
            file: "long-15min-stereo-44k.wav",
            build: |_, dest| long_speech(dest, 44_100, 2, 15),
        },
        Spec {
            id: "long-25min-stereo-48k",
            file: "long-25min-stereo-48k.wav",
            build: |_, dest| long_speech(dest, 48_000, 2, 25),
        },
        Spec {
            id: "window-partial",
            file: "window-partial.wav",
            build: |_, dest| {
                let data = sine(44_100, (1024.0 * 40.0 + 300.0) / 44_100.0, 1000.0, 0.3);
                write_wav(dest, &Pcm::mono(44_100, data))
            },
        },
        Spec {
            id: "window-single",
            file: "window-single.wav",
            build: |_, dest| {
                let data = sine(44_100, 700.0 / 44_100.0, 1000.0, 0.3);
                write_wav(dest, &Pcm::mono(44_100, data))
            },
        },
        Spec {
            id: "silence-total",
            file: "silence-total.wav",
            build: |_, dest| write_wav(dest, &Pcm::mono(44_100, quiet(44_100, 2.0))),
        },
        Spec {
            id: "near-silent",
            file: "near-silent.wav",
            build: |_, dest| {
                let rate = 44_100;
                let mut blip = sine(rate, 0.05, 1000.0, 3.0 / 32767.0);
                if blip.iter().all(|sample| *sample == 0) {
                    blip.iter_mut().step_by(2).for_each(|sample| *sample = 3);
                }
                let data = join(&[quiet(rate, 1.5), blip, quiet(rate, 1.5)]);
                write_wav(dest, &Pcm::mono(rate, data))
            },
        },
        Spec {
            id: "edges-missing",
            file: "edges-missing.wav",
            build: |_, dest| {
                let data = sine(44_100, 2.0, 1000.0, amplitude_for_lufs(-14.0));
                write_wav(dest, &Pcm::mono(44_100, data))
            },
        },
        Spec {
            id: "wav-mono-44k",
            file: "wav-mono-44k.wav",
            build: |_, dest| write_wav(dest, &Pcm::mono(44_100, level_tone(44_100, 2.0, -14.0))),
        },
        Spec {
            id: "wav-stereo-44k",
            file: "wav-stereo-44k.wav",
            build: |_, dest| {
                let left = level_tone(44_100, 2.0, -14.0);
                let right = join(&[
                    quiet(44_100, 0.4),
                    sine(44_100, 2.0, 1500.0, amplitude_for_lufs(-17.0)),
                    quiet(44_100, 0.4),
                ]);
                write_wav(
                    dest,
                    &Pcm {
                        rate: 44_100,
                        channels: 2,
                        data: interleave(&[left, right]),
                    },
                )
            },
        },
        Spec {
            id: "wav-stereo-48k",
            file: "wav-stereo-48k.wav",
            build: |_, dest| {
                let left = level_tone(48_000, 2.0, -14.0);
                let right = join(&[
                    quiet(48_000, 0.4),
                    sine(48_000, 2.0, 1500.0, amplitude_for_lufs(-17.0)),
                    quiet(48_000, 0.4),
                ]);
                write_wav(
                    dest,
                    &Pcm {
                        rate: 48_000,
                        channels: 2,
                        data: interleave(&[left, right]),
                    },
                )
            },
        },
        Spec {
            id: "wav-51-48k",
            file: "wav-51-48k.wav",
            build: |_, dest| {
                let channels: Vec<Vec<i16>> = [220.0, 330.0, 440.0, 55.0, 550.0, 660.0]
                    .iter()
                    .map(|frequency| {
                        join(&[
                            quiet(48_000, 0.4),
                            sine(48_000, 2.0, *frequency, amplitude_for_lufs(-22.0)),
                            quiet(48_000, 0.4),
                        ])
                    })
                    .collect();
                write_wav(
                    dest,
                    &Pcm {
                        rate: 48_000,
                        channels: 6,
                        data: interleave(&channels),
                    },
                )
            },
        },
        Spec {
            id: "aac-stereo-44k",
            file: "aac-stereo-44k.m4a",
            build: |ctx, dest| {
                let left = level_tone(44_100, 2.0, -16.0);
                let right = left.clone();
                let pcm = Pcm {
                    rate: 44_100,
                    channels: 2,
                    data: interleave(&[left, right]),
                };
                encode(ctx, &pcm, &["-c:a", "aac", "-b:a", "128k"], dest)
            },
        },
        Spec {
            id: "opus-48k",
            file: "opus-48k.ogg",
            build: |ctx, dest| {
                let pcm = Pcm::mono(48_000, level_tone(48_000, 2.0, -16.0));
                encode(ctx, &pcm, &["-c:a", "libopus", "-b:a", "48k"], dest)
            },
        },
        Spec {
            id: "multi-stream",
            file: "multi-stream.m4a",
            build: |ctx, dest| {
                let pcm = Pcm::mono(44_100, level_tone(44_100, 2.0, -16.0));
                let second = ctx.scratch.join("multi-second.wav");
                write_wav(&second, &Pcm::mono(44_100, level_tone(44_100, 1.0, -30.0)))?;
                let first = ctx.scratch.join("multi-first.wav");
                write_wav(&first, &pcm)?;
                let mut command = Command::new(ctx.ffmpeg);
                apply_no_window(&mut command);
                command
                    .args(["-hide_banner", "-nostats", "-v", "error", "-y", "-i"])
                    .arg(&first)
                    .arg("-i")
                    .arg(&second)
                    .args(BITEXACT)
                    .args(["-map", "0:a", "-map", "1:a", "-c:a", "aac", "-b:a", "96k"])
                    .arg(dest)
                    .stdout(Stdio::null())
                    .stderr(Stdio::piped());
                let output = command.output().map_err(|e| e.to_string())?;
                let _ = std::fs::remove_file(&first);
                let _ = std::fs::remove_file(&second);
                if output.status.success() {
                    Ok(())
                } else {
                    Err(String::from_utf8_lossy(&output.stderr)
                        .trim()
                        .chars()
                        .take(300)
                        .collect())
                }
            },
        },
        Spec {
            id: "mp3-mono-44k-conforming",
            file: "mp3-mono-44k-conforming.mp3",
            build: |ctx, dest| conforming_mp3(ctx, dest),
        },
        Spec {
            id: "empty-0b",
            file: "empty-0b.mp3",
            build: |_, dest| write_file(dest, &[]),
        },
        Spec {
            id: "random-bytes",
            file: "random-bytes.mp3",
            build: |_, dest| write_file(dest, &pseudo_random(42, 4096)),
        },
        Spec {
            id: "truncated-header",
            file: "truncated-header.mp3",
            build: |_, dest| write_file(dest, &[0xFF, 0xFB, 0x50]),
        },
        Spec {
            id: "mp3-damaged-middle",
            file: "mp3-damaged-middle.mp3",
            build: |ctx, dest| damaged_middle_mp3(ctx, dest),
        },
        Spec {
            id: "loud-clipped",
            file: "loud-clipped.wav",
            build: |_, dest| {
                let rate = 44_100;
                let data = join(&[
                    quiet(rate, 0.4),
                    sine(rate, 2.0, 600.0, 1.7),
                    quiet(rate, 0.4),
                ]);
                write_wav(dest, &Pcm::mono(rate, data))
            },
        },
        Spec {
            id: "quiet-45",
            file: "quiet-45.wav",
            build: |_, dest| write_wav(dest, &level_spec(-45.0)),
        },
        Spec {
            id: "dynamic-near-ceiling",
            file: "dynamic-near-ceiling.wav",
            build: |_, dest| write_wav(dest, &dynamic_near_ceiling()),
        },
        Spec {
            id: "best-effort",
            file: "best-effort.wav",
            build: |_, dest| write_wav(dest, &best_effort()),
        },
        Spec {
            id: "lufs-m20.0",
            file: "lufs-m20-0.wav",
            build: |_, dest| write_wav(dest, &bound_spec(-20.0)),
        },
        Spec {
            id: "lufs-m20.5",
            file: "lufs-m20-5.wav",
            build: |_, dest| write_wav(dest, &bound_spec(-20.5)),
        },
        Spec {
            id: "lufs-m19.5",
            file: "lufs-m19-5.wav",
            build: |_, dest| write_wav(dest, &bound_spec(-19.5)),
        },
        Spec {
            id: "lufs-m10.0",
            file: "lufs-m10-0.wav",
            build: |_, dest| write_wav(dest, &bound_spec(-10.0)),
        },
        Spec {
            id: "lufs-m10.5",
            file: "lufs-m10-5.wav",
            build: |_, dest| write_wav(dest, &bound_spec(-10.5)),
        },
        Spec {
            id: "lufs-m9.5",
            file: "lufs-m9-5.wav",
            build: |_, dest| write_wav(dest, &bound_spec(-9.5)),
        },
        Spec {
            id: "flac-stereo-44k",
            file: "flac-stereo-44k.flac",
            build: |_, dest| {
                let left = level_tone(44_100, 2.0, -14.0);
                let right = join(&[
                    quiet(44_100, 0.4),
                    sine(44_100, 2.0, 700.0, amplitude_for_lufs(-16.0)),
                    quiet(44_100, 0.4),
                ]);
                let pcm = Pcm {
                    rate: 44_100,
                    channels: 2,
                    data: interleave(&[left, right]),
                };
                write_file(dest, &flac_bytes(&pcm))
            },
        },
    ]
}

/// Résultat de la génération d'un témoin.
pub(crate) struct Generated {
    pub(crate) id: String,
    pub(crate) path: PathBuf,
    /// `None` : généré ; `Some(raison)` : non reproduit.
    pub(crate) failure: Option<String>,
    pub(crate) sha256: Option<String>,
}

/// Écart toléré entre la cible d'un témoin de borne et son niveau mesuré (LU).
const BOUND_TOLERANCE_LU: f64 = 0.05;

/// Mesure, avec le mesureur de production, chaque témoin de borne généré : il doit
/// tomber à moins de `BOUND_TOLERANCE_LU` de sa cible, sinon la borne n'est pas
/// éprouvée et la séance s'arrête. Le résultat est écrit au manifeste.
pub(crate) fn check_level_bounds(
    ffmpeg: &Path,
    generated: &[Generated],
) -> Result<serde_json::Value, String> {
    let mut rows = Vec::new();
    for item in generated.iter().filter(|g| g.failure.is_none()) {
        let Some(target) = item
            .id
            .strip_prefix("lufs-m")
            .and_then(|text| text.parse::<f64>().ok())
            .map(|value| -value)
        else {
            continue;
        };
        let report = crate::support::audio_norm::measure_audio_level(
            &crate::support::audio_norm::analysis::AnalysisContext::new(ffmpeg.to_path_buf()),
            &item.path,
            sha2::Sha256::digest(item.path.to_string_lossy().as_bytes()).into(),
        )?;
        let measured = report
            .integrated_lufs
            .ok_or_else(|| format!("{} : niveau non mesurable", item.id))?;
        if (measured - target).abs() > BOUND_TOLERANCE_LU {
            return Err(format!(
                "témoin de borne {} : mesuré {measured:.3} LUFS pour une cible de {target}                  (tolérance {BOUND_TOLERANCE_LU} LU)",
                item.id
            ));
        }
        rows.push(serde_json::json!({"id": item.id, "target": target, "measured": measured}));
    }
    Ok(serde_json::Value::Array(rows))
}

/// Génère tous les témoins (ou ceux dont l'identifiant est dans `only`).
pub(crate) fn generate_all(
    dir: &Path,
    ffmpeg: &Path,
    only: Option<&[&str]>,
) -> Result<Vec<Generated>, String> {
    std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    let scratch = dir.join(".scratch");
    std::fs::create_dir_all(&scratch).map_err(|e| e.to_string())?;
    let ctx = Ctx {
        ffmpeg,
        scratch: &scratch,
    };
    let mut out = Vec::new();
    for spec in specs() {
        if only.is_some_and(|ids| !ids.contains(&spec.id)) {
            continue;
        }
        let path = dir.join(spec.file);
        let failure = (spec.build)(&ctx, &path).err();
        let sha256 = if failure.is_none() {
            sha256_file(&path).ok()
        } else {
            let _ = std::fs::remove_file(&path);
            None
        };
        out.push(Generated {
            id: spec.id.into(),
            path,
            failure,
            sha256,
        });
    }
    let _ = std::fs::remove_dir_all(&scratch);
    Ok(out)
}

/// Les témoins courts (sans les `long-*`), générés une fois par machine et par
/// version du générateur : les tests de parité de l'analyse des sons les
/// partagent au lieu de les régénérer. Le dossier est construit à côté puis
/// renommé d'un coup, donc jamais lu à moitié, même entre deux processus.
pub(crate) fn shared_set() -> &'static [Generated] {
    use std::hash::{Hash, Hasher};
    static SET: std::sync::OnceLock<Vec<Generated>> = std::sync::OnceLock::new();
    SET.get_or_init(|| {
        let ffmpeg =
            crate::support::ffmpeg::get_ffmpeg_path().expect("FFmpeg requis pour les témoins");
        let mut hasher = std::collections::hash_map::DefaultHasher::new();
        include_str!("witnesses.rs").hash(&mut hasher);
        crate::support::audio_norm::analysis::FfmpegIdentity::of(&ffmpeg).hash(&mut hasher);
        let final_dir = std::env::temp_dir().join(format!(
            "ss_oracle_shared_witnesses_{:016x}",
            hasher.finish()
        ));
        let wanted: Vec<&'static str> = specs()
            .iter()
            .map(|spec| spec.id)
            .filter(|id| !id.starts_with("long-"))
            .collect();
        if !final_dir.exists() {
            let building = final_dir.with_extension(format!("building-{}", std::process::id()));
            let _ = std::fs::remove_dir_all(&building);
            generate_all(&building, &ffmpeg, Some(&wanted)).expect("témoins partagés");
            if std::fs::rename(&building, &final_dir).is_err() {
                // Un autre processus a fini avant nous : son dossier est complet.
                let _ = std::fs::remove_dir_all(&building);
            }
        }
        specs()
            .into_iter()
            .filter(|spec| wanted.contains(&spec.id))
            .map(|spec| {
                let path = final_dir.join(spec.file);
                let present = path.exists();
                Generated {
                    id: spec.id.into(),
                    sha256: sha256_file(&path).ok(),
                    failure: (!present).then(|| "non reproduit".to_string()),
                    path,
                }
            })
            .collect()
    })
}

/// Les trois témoins longs de l'oracle, lus dans le dossier des témoins de
/// l'environnement (`SOUND_ORACLE_WITNESSES`) : pour les tests ignorés que lance
/// la personne qui lance la campagne sur une machine au repos.
pub(crate) fn long_witnesses() -> Vec<(String, PathBuf)> {
    let dir = std::env::var_os("SOUND_ORACLE_WITNESSES")
        .map(PathBuf::from)
        .expect("SOUND_ORACLE_WITNESSES absent : dossier des témoins de la référence");
    [
        "long-4min-mono-44k",
        "long-15min-stereo-44k",
        "long-25min-stereo-48k",
    ]
    .iter()
    .map(|id| {
        let path = dir.join(format!("{id}.wav"));
        assert!(path.exists(), "témoin long absent : {}", path.display());
        (id.to_string(), path)
    })
    .collect()
}

/// Le son du corpus qui échoue en strict et passe en permissif (cas 7a), donné
/// par `SOUND_ORACLE_CASE_7A`.
pub(crate) fn corpus_case_7a() -> PathBuf {
    let path = std::env::var_os("SOUND_ORACLE_CASE_7A")
        .map(PathBuf::from)
        .expect("SOUND_ORACLE_CASE_7A absent : chemin du MP3 du cas 7a");
    assert!(path.exists(), "son du cas 7a absent : {}", path.display());
    path
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "ss_oracle_{name}_{}_{}",
            std::process::id(),
            crate::support::ffmpeg::now_millis()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn pcm_specs_without_tool() -> Vec<Spec> {
        let pure = [
            "short-350ms-edges",
            "short-350ms-bare",
            "window-partial",
            "window-single",
            "silence-total",
            "near-silent",
            "edges-missing",
            "wav-mono-44k",
            "wav-stereo-44k",
            "wav-stereo-48k",
            "wav-51-48k",
            "empty-0b",
            "random-bytes",
            "truncated-header",
            "loud-clipped",
            "quiet-45",
            "dynamic-near-ceiling",
            "best-effort",
            "lufs-m20.0",
            "lufs-m10.0",
            "flac-stereo-44k",
        ];
        specs()
            .into_iter()
            .filter(|spec| pure.contains(&spec.id))
            .collect()
    }

    #[test]
    fn two_generations_give_the_same_bytes_for_pcm_witnesses() {
        let first = temp("a");
        let second = temp("b");
        let tool = Path::new("ffmpeg-absent");
        for dir in [&first, &second] {
            let ctx = Ctx {
                ffmpeg: tool,
                scratch: dir,
            };
            for spec in pcm_specs_without_tool() {
                (spec.build)(&ctx, &dir.join(spec.file))
                    .unwrap_or_else(|e| panic!("{}: {e}", spec.id));
            }
        }
        for spec in pcm_specs_without_tool() {
            let one = std::fs::read(first.join(spec.file)).unwrap();
            let two = std::fs::read(second.join(spec.file)).unwrap();
            assert!(one == two, "{} diffère d'une génération à l'autre", spec.id);
        }
        let _ = std::fs::remove_dir_all(first);
        let _ = std::fs::remove_dir_all(second);
    }

    /// Tous les témoins, ffmpeg compris, deux fois dans deux dossiers : mêmes empreintes.
    #[test]
    fn two_generations_give_the_same_fingerprints_for_every_witness() {
        let Ok(ffmpeg) = crate::support::ffmpeg::get_ffmpeg_path() else {
            eprintln!("ffmpeg non résolu : test sauté");
            return;
        };
        let first = temp("full_a");
        let second = temp("full_b");
        let one = generate_all(&first, &ffmpeg, None).unwrap();
        let two = generate_all(&second, &ffmpeg, None).unwrap();
        assert_eq!(one.len(), two.len());
        let mut differing = Vec::new();
        for (a, b) in one.iter().zip(&two) {
            assert_eq!(a.id, b.id);
            assert!(a.failure.is_none(), "{} : {:?}", a.id, a.failure);
            if a.sha256 != b.sha256 {
                differing.push(a.id.clone());
            }
        }
        let _ = std::fs::remove_dir_all(first);
        let _ = std::fs::remove_dir_all(second);
        assert!(
            differing.is_empty(),
            "témoins non reproductibles : {differing:?}"
        );
    }

    #[test]
    fn flac_witness_is_a_well_formed_stream() {
        let pcm = Pcm {
            rate: 44_100,
            channels: 2,
            data: (0..2 * 9000).map(|i| (i % 300) as i16 - 150).collect(),
        };
        let bytes = flac_bytes(&pcm);
        assert_eq!(&bytes[..4], b"fLaC");
        assert_eq!(bytes[4], 0x80);
        // Le premier en-tête de trame suit le bloc STREAMINFO (4 + 4 + 34).
        assert_eq!(&bytes[42..44], &[0xFF, 0xF8]);
    }

    #[test]
    fn five_one_wav_declares_six_channels_in_an_extensible_header() {
        let pcm = Pcm {
            rate: 48_000,
            channels: 6,
            data: vec![0; 6 * 10],
        };
        let bytes = wav_bytes(&pcm);
        assert_eq!(&bytes[20..22], &0xFFFE_u16.to_le_bytes());
        assert_eq!(&bytes[22..24], &6_u16.to_le_bytes());
    }

    #[test]
    fn level_amplitudes_follow_the_chosen_targets() {
        assert!(amplitude_for_lufs(-14.0) > amplitude_for_lufs(-20.0));
        assert!((amplitude_for_lufs(-14.0) - 0.2814).abs() < 0.001);
    }
}
