//! Décodage direct borné : ffmpeg démarre à un instant précis, ne décode qu'une
//! fenêtre et est tué dès que le fournisseur l'abandonne (`Process` l'attend à
//! la destruction : jamais d'ffmpeg orphelin).
//!
//! Égalité avec la copie (décodage v1 depuis l'origine) : le décodeur et swr
//! sont sans mémoire au-delà de quelques centaines de trames, mais la phase du
//! rééchantillonneur dépend de la position de départ. Le démarrage est donc
//! calé sur une trame de sortie multiple de la période de phase
//! (`44100 / pgcd(44100, fréquence native)`), qui correspond alors à un nombre
//! entier de trames natives, et précédé d'une préparation (`PREROLL_FRAMES`)
//! écartée avant de servir.

use std::collections::VecDeque;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{ChildStdout, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};

use super::super::profile::{v1_channels, v1_decoder_command_window};
use super::super::recipe::Source;
use super::super::render::mix::FrameProvider;
use super::super::render::{Process, RenderStage};
use super::{ProviderError, PCM_BYTES, RATE};
use crate::support::media_formats::is_video_container_path;

/// Trames décodées et écartées avant la position demandée (réservoir MP3,
/// recouvrement MDCT, mémoire du filtre swr).
pub(super) const PREROLL_FRAMES: u64 = 22_050;
/// Durée maximale décodée par un processus (30 s) : au-delà, il s'arrête et le
/// suivant repart de la position demandée.
pub(super) const WINDOW_FRAMES: u64 = 30 * RATE;
/// Processus simultanés au plus par fournisseur ; le moins récent est tué.
const MAX_STREAMS: usize = 4;
const SKIP_CHUNK_FRAMES: u64 = 8192;

fn gcd(mut a: u64, mut b: u64) -> u64 {
    while b != 0 {
        (a, b) = (b, a % b);
    }
    a
}

/// Trame de sortie et trame native de départ, alignées sur la période de phase.
pub(super) fn aligned_start(first: u64, native_rate: u32) -> (u64, u64) {
    let rate = u64::from(native_rate);
    let divisor = gcd(RATE, rate);
    let (out_period, native_period) = (RATE / divisor, rate / divisor);
    let periods = first.saturating_sub(PREROLL_FRAMES) / out_period;
    (periods * out_period, periods * native_period)
}

/// Décodeurs dont le `-ss` rend exactement les échantillons d'un décodage depuis
/// l'origine (mesuré par les tests). AAC et Opus ne le garantissent pas : l'état
/// du décodeur ne converge pas bit à bit après une recherche.
pub(super) fn seek_is_exact(decoder: &str) -> bool {
    matches!(
        decoder,
        "mp3" | "mp3float" | "flac" | "vorbis" | "libvorbis"
    ) || decoder.starts_with("pcm_")
}

struct Stream {
    process: Process,
    stdout: ChildStdout,
    /// Prochaine trame servie.
    next: u64,
    /// Borne (exclue) de ce que ce processus produit.
    end: u64,
    /// Première trame du flux (la source n'a pas été décodée avant).
    origin: u64,
    /// Le flux s'est terminé (normalement) pendant la préparation du saut.
    eof: bool,
}

impl Stream {
    fn open(
        ffmpeg: &Path,
        path: &Path,
        source: &Source,
        first: u64,
        frames: u64,
        partial: bool,
        cancelled: &AtomicBool,
    ) -> Result<Self, ProviderError> {
        let path = std::path::absolute(path)?;
        let channels = v1_channels(source.channels);
        // Seuls les décodeurs dont la recherche est prouvée exacte démarrent en
        // cours de route ; les autres décodent depuis l'origine (exact, plus lent). Dans une
        // vidéo, le son peut commencer après l'image : `-ss` compterait ce retard en trop.
        // De même, une fenêtre bornée par `-t` s'arrêterait trop tôt : une vidéo se lit d'un trait.
        let video = is_video_container_path(&path);
        let (start, start_native) = if seek_is_exact(&source.decode.decoder) && !video {
            aligned_start(first, source.native_rate)
        } else {
            (0, 0)
        };
        // Écoute (`partial`) : un seul processus lit jusqu'à la fin du fichier, sans fenêtre
        // de 30 s (un décodeur sans recherche exacte repartirait de l'origine à chaque fenêtre).
        let end = if partial || video {
            source.length
        } else {
            source.length.min(first + frames.max(WINDOW_FRAMES))
        };
        let limit = (end < source.length).then_some(end - start);
        let mut process = Process::spawn(
            v1_decoder_command_window(
                ffmpeg,
                &path,
                source.stream,
                source.native_rate,
                channels,
                Some(start_native),
                limit,
            )
            .stdin(Stdio::null())
            .stdout(Stdio::piped()),
            RenderStage::Decode,
        )?;
        let stdout = process.take_stdout();
        let mut stream = Self {
            process,
            stdout,
            next: start,
            end,
            origin: start,
            eof: false,
        };
        let frame_bytes = channels * PCM_BYTES;
        let mut skipped = vec![0; SKIP_CHUNK_FRAMES as usize * frame_bytes];
        while stream.next < first {
            let count = (first - stream.next).min(SKIP_CHUNK_FRAMES) as usize;
            let bytes = &mut skipped[..count * frame_bytes];
            if partial {
                // Une fin de flux avant la cible est la fin réelle du son, pas une erreur.
                let got = stream.read_partial(bytes, cancelled)? / frame_bytes;
                stream.next += got as u64;
                if got < count {
                    stream.eof = true;
                    break;
                }
            } else {
                stream.read(bytes, cancelled)?;
                stream.next += count as u64;
            }
        }
        Ok(stream)
    }

    /// La position où le flux s'est arrêté est la fin du son si le flux a été décodé sans
    /// saut aveugle : depuis l'origine, ou après avoir produit au moins une trame.
    fn ends_exactly(&self) -> bool {
        self.origin == 0 || self.next > self.origin
    }

    fn read(&mut self, bytes: &mut [u8], cancelled: &AtomicBool) -> Result<(), ProviderError> {
        if cancelled.load(Ordering::Relaxed) {
            return Err(ProviderError::Cancelled);
        }
        if let Err(error) = self.stdout.read_exact(bytes) {
            if cancelled.load(Ordering::Relaxed) {
                return Err(ProviderError::Cancelled);
            }
            // Un décodage en échec a laissé son diagnostic : le remonter.
            self.process.finish(cancelled)?;
            return Err(error.into());
        }
        Ok(())
    }
}

impl Stream {
    /// Lit jusqu'à `bytes.len()` octets. Une fin de flux avant cela est normale si
    /// ffmpeg s'est terminé avec succès (le nombre d'octets lus est alors rendu) ; un
    /// échec de ffmpeg, ou un flux tué par l'annulation, est une erreur.
    fn read_partial(
        &mut self,
        bytes: &mut [u8],
        cancelled: &AtomicBool,
    ) -> Result<usize, ProviderError> {
        let mut filled = 0;
        while filled < bytes.len() {
            if cancelled.load(Ordering::Relaxed) {
                return Err(ProviderError::Cancelled);
            }
            match self.stdout.read(&mut bytes[filled..]) {
                Ok(0) => {
                    if cancelled.load(Ordering::Relaxed) {
                        return Err(ProviderError::Cancelled);
                    }
                    self.process.finish(cancelled)?;
                    break;
                }
                Ok(count) => filled += count,
                Err(error) if error.kind() == std::io::ErrorKind::Interrupted => {}
                Err(error) => {
                    if cancelled.load(Ordering::Relaxed) {
                        return Err(ProviderError::Cancelled);
                    }
                    self.process.finish(cancelled)?;
                    return Err(error.into());
                }
            }
        }
        Ok(filled)
    }
}

/// Fin du flux atteinte pendant une lecture d'écoute.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct StreamEnd {
    /// Trame où le flux s'est arrêté.
    pub position: u64,
    /// Vrai si c'est la longueur du son ; faux après une recherche qui n'a rien produit
    /// (la fin réelle est alors au plus à cette position).
    pub exact: bool,
}

/// Résultat d'une lecture d'écoute : trames obtenues, et la fin du flux si elle est atteinte.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct ReadOutcome {
    pub frames: u64,
    pub end: Option<StreamEnd>,
}

pub(crate) struct DirectProvider<'a, F> {
    ffmpeg: &'a Path,
    resolve: F,
    cancelled: &'a AtomicBool,
    /// Un flux par bloc, du plus ancien au plus récent.
    streams: VecDeque<(String, Stream)>,
    bytes: Vec<u8>,
}

impl<'a, F: FnMut(&Source) -> Option<PathBuf>> DirectProvider<'a, F> {
    pub(crate) fn new(ffmpeg: &'a Path, resolve: F, cancelled: &'a AtomicBool) -> Self {
        Self {
            ffmpeg,
            resolve,
            cancelled,
            streams: VecDeque::new(),
            bytes: Vec::new(),
        }
    }

    pub(super) fn resolve_path(&mut self, source: &Source) -> Option<PathBuf> {
        (self.resolve)(source)
    }

    /// Libère le processus d'un bloc terminé (tué à la destruction).
    pub(super) fn release(&mut self, block_id: &str) {
        self.streams.retain(|(id, _)| id != block_id);
    }

    /// Processus ffmpeg encore ouverts (tests et diagnostics).
    #[cfg(test)]
    pub(crate) fn open_streams(&self) -> usize {
        self.streams.len()
    }
}

impl<F: FnMut(&Source) -> Option<PathBuf>> DirectProvider<'_, F> {
    /// Lecture commune : `partial` accepte une fin de flux avant `samples` (écoute) ;
    /// sinon une fin prématurée est une erreur (rendu). Rend le nombre de trames lues.
    fn read_inner(
        &mut self,
        block_id: &str,
        source: &Source,
        first: u64,
        samples: &mut [f32],
        last: bool,
        partial: bool,
    ) -> Result<ReadOutcome, ProviderError> {
        let channels = v1_channels(source.channels);
        let frames = (samples.len() / channels) as u64;
        if first
            .checked_add(frames)
            .is_none_or(|end| end > source.length)
        {
            return Err(ProviderError::OutOfRange {
                first,
                frames,
                length: source.length,
            });
        }
        let position = self.streams.iter().position(|(id, _)| id == block_id);
        let reusable = position.filter(|&index| {
            let stream = &self.streams[index].1;
            stream.next == first && first + frames <= stream.end
        });
        let mut entry = match (position, reusable) {
            (_, Some(index)) => self.streams.remove(index).expect("flux présent"),
            (found, None) => {
                // Saut ou fin de fenêtre : l'ancien processus est tué.
                if let Some(index) = found {
                    self.streams.remove(index);
                }
                let path = (self.resolve)(source)
                    .ok_or_else(|| ProviderError::UnresolvedSource(source.id.clone()))?;
                let stream = Stream::open(
                    self.ffmpeg,
                    &path,
                    source,
                    first,
                    frames,
                    partial,
                    self.cancelled,
                )?;
                (block_id.to_owned(), stream)
            }
        };
        self.bytes.resize(samples.len() * PCM_BYTES, 0);
        let frame_bytes = channels * PCM_BYTES;
        let got = if partial && entry.1.eof {
            0
        } else if partial {
            entry.1.read_partial(&mut self.bytes, self.cancelled)? / frame_bytes
        } else {
            entry.1.read(&mut self.bytes, self.cancelled)?;
            frames as usize
        };
        entry.1.next += got as u64;
        for (sample, bytes) in samples
            .iter_mut()
            .zip(self.bytes[..got * frame_bytes].chunks_exact(PCM_BYTES))
        {
            *sample = f32::from_le_bytes(bytes.try_into().expect("échantillon f32"));
        }
        let end = (partial && (got as u64) < frames).then(|| StreamEnd {
            position: entry.1.next,
            exact: entry.1.ends_exactly(),
        });
        if !last && got as u64 == frames && entry.1.next < entry.1.end {
            self.streams.push_back(entry);
            while self.streams.len() > MAX_STREAMS {
                self.streams.pop_front();
            }
        }
        Ok(ReadOutcome {
            frames: got as u64,
            end,
        })
    }

    /// Écoute : comme `read_frames`, mais indépendante de la longueur annoncée de la
    /// source. Rend le nombre de trames obtenues ; moins que demandé veut dire que le
    /// flux s'est terminé normalement (fin réelle du son). Un échec de ffmpeg ou une
    /// annulation sont des erreurs, jamais une fin normale.
    pub(crate) fn read_available(
        &mut self,
        block_id: &str,
        source: &Source,
        first: u64,
        samples: &mut [f32],
    ) -> Result<ReadOutcome, ProviderError> {
        self.read_inner(block_id, source, first, samples, false, true)
    }
}

impl<F: FnMut(&Source) -> Option<PathBuf>> FrameProvider for DirectProvider<'_, F> {
    type Error = ProviderError;

    fn read_frames(
        &mut self,
        block_id: &str,
        source: &Source,
        first: u64,
        samples: &mut [f32],
        last: bool,
    ) -> Result<(), Self::Error> {
        self.read_inner(block_id, source, first, samples, last, false)
            .map(|_| ())
    }
}
