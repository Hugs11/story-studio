//! Conversion PCM en flux par le swr de ffmpeg avant le traitement.
use super::journal::JournalReader;
use crate::services::project_files::audio::pipeline::compact_ffmpeg_error;
use crate::support::ffmpeg::apply_no_window;
use std::io::{self, Read, Write};
use std::path::Path;
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};

pub(super) fn scale_ceil(count: u64, source_rate: u32, output_rate: u32) -> u64 {
    let scaled = (u128::from(count) * u128::from(output_rate)).div_ceil(u128::from(source_rate));
    u64::try_from(scaled).unwrap_or(u64::MAX)
}

pub(super) fn pcm_bytes(samples: &[i16], bytes: &mut Vec<u8>) {
    bytes.clear();
    bytes.extend(samples.iter().flat_map(|sample| sample.to_le_bytes()));
}

pub(super) fn walk_journal(
    reader: &mut JournalReader,
    mut block: Vec<i16>,
    mut consume: impl FnMut(&[i16]) -> io::Result<()>,
) -> io::Result<()> {
    loop {
        consume(&block)?;
        if !reader.next_block(&mut block)? {
            return Ok(());
        }
    }
}

pub(super) fn feed(
    ffmpeg: &Path,
    reader: &mut JournalReader,
    first_block: Vec<i16>,
    output_rate: u32,
    consume: impl FnMut(&[i16]) -> io::Result<()>,
) -> io::Result<()> {
    let source_rate = reader.header.sample_rate;
    // Même une prise plus courte que le filtre doit amorcer swr. Le silence
    // ajouté après EOF couvre le filtre dans les deux sens de conversion.
    const FILTER_SIZE: u64 = 64;
    let pad = (FILTER_SIZE * 2).max(scale_ceil(FILTER_SIZE * 2, output_rate, source_rate));
    let filter = format!(
        "apad=pad_len={pad},aresample={output_rate}:resampler=swr:filter_size={FILTER_SIZE}:phase_shift=10:cutoff=0.97"
    );
    let mut command = Command::new(ffmpeg);
    apply_no_window(&mut command);
    let mut child = command
        .args(["-hide_banner", "-loglevel", "error", "-xerror", "-nostdin"])
        .args(["-f", "s16le", "-ar"])
        .arg(source_rate.to_string())
        .args(["-ac", "1", "-i", "pipe:0", "-af"])
        .arg(filter)
        .args(["-f", "s16le", "-c:a", "pcm_s16le", "pipe:1"])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()?;
    let mut stdin = child.stdin.take().expect("stdin capturé");
    let mut stdout = child.stdout.take().expect("stdout capturé");
    let mut stderr = child.stderr.take().expect("stderr capturé");

    let limit = AtomicU64::new(u64::MAX);
    std::thread::scope(|scope| {
        let limit = &limit;
        let writer = scope.spawn(move || {
            let mut bytes = Vec::new();
            let mut count = 0;
            walk_journal(reader, first_block, |block| {
                pcm_bytes(block, &mut bytes);
                stdin.write_all(&bytes)?;
                count += block.len() as u64;
                Ok(())
            })?;
            // FFmpeg ne voit EOF et n'ajoute le silence qu'après cette écriture.
            limit.store(
                scale_ceil(count, source_rate, output_rate),
                Ordering::Release,
            );
            Ok::<_, io::Error>(())
        });
        let errors = scope.spawn(move || {
            let mut text = Vec::new();
            stderr.read_to_end(&mut text)?;
            Ok::<_, io::Error>(text)
        });

        let read = read_pcm(&mut stdout, limit, consume);
        drop(stdout);
        let status = child.wait();
        let written = writer.join().expect("fil PCM");
        let errors = errors.join().expect("fil stderr")?;
        let count = read?;
        if !status?.success() || !errors.is_empty() {
            return Err(io::Error::other(compact_ffmpeg_error(&errors)));
        }
        written?;
        if count != limit.load(Ordering::Acquire) {
            return Err(io::Error::other("swr produced an unexpected sample count"));
        }
        Ok(())
    })
}

fn read_pcm(
    input: &mut impl Read,
    limit: &AtomicU64,
    mut consume: impl FnMut(&[i16]) -> io::Result<()>,
) -> io::Result<u64> {
    let mut bytes = [0_u8; 16 * 1024];
    let mut samples = Vec::with_capacity(bytes.len() / 2);
    let mut carry = 0;
    let mut count = 0;
    loop {
        let read = match input.read(&mut bytes[carry..]) {
            Ok(0) => break,
            Ok(read) => read,
            Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
            Err(error) => return Err(error),
        };
        let total = read + carry;
        let remaining = limit.load(Ordering::Acquire).saturating_sub(count);
        samples.clear();
        samples.extend(
            bytes[..total]
                .chunks_exact(2)
                .take(usize::try_from(remaining).unwrap_or(usize::MAX))
                .map(|pair| i16::from_le_bytes([pair[0], pair[1]])),
        );
        if !samples.is_empty() {
            consume(&samples)?;
            count += samples.len() as u64;
        }
        carry = total % 2;
        bytes[0] = bytes[total - 1];
    }
    if carry != 0 {
        return Err(io::Error::other("swr returned an incomplete PCM sample"));
    }
    Ok(count)
}
