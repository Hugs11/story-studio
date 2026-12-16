//! Mixage pur sur la ligne de temps. Le fournisseur lit du PCM f32 entrelacé
//! déjà à la fréquence et au nombre de canaux de décodage du profil.

use std::collections::HashMap;
use std::ops::Range;

use super::super::profile::{
    v1_channels, v1_crossfade, v1_crossfade_margin, v1_declick, v1_gain, v1_linear, V1_CLIP,
    V1_RATE,
};
use super::super::recipe::{Block, Recipe, RecipeError, Source};

pub(super) const CHUNK_FRAMES: usize = 2 * V1_RATE as usize;

pub(crate) trait FrameProvider {
    type Error;

    /// Remplit exactement `samples` à partir d'une position dans la source
    /// entière décodée. Les lectures d'un même bloc sont consécutives.
    /// `last` clôt les lectures de ce bloc. Une nouvelle fenêtre indépendante
    /// utilise un nouveau fournisseur.
    fn read_frames(
        &mut self,
        block_id: &str,
        source: &Source,
        first: u64,
        samples: &mut [f32],
        last: bool,
    ) -> Result<(), Self::Error>;
}

#[derive(Clone, Copy)]
enum Fade {
    Linear(u64),
    Started {
        length: u64,
        skip: u64,
        declick: u64,
    },
    Cross(u64),
}

impl Fade {
    fn amplitude(self, inward: u64) -> f32 {
        match self {
            Self::Linear(length) => v1_linear(inward, length),
            Self::Started {
                length,
                skip,
                declick,
            } => v1_linear(inward + skip, length) * v1_linear(inward, declick),
            Self::Cross(length) if inward < length => v1_crossfade(inward, length),
            Self::Cross(_) => 1.0,
        }
    }
}

#[derive(Clone, Copy)]
struct Envelope {
    start: u64,
    end: u64,
    fade_in: Fade,
    fade_out: Fade,
}

struct Span<'a> {
    id: &'a str,
    source: &'a Source,
    source_start: u64,
    start: u64,
    end: u64,
    gain: f32,
    envelope: Envelope,
}

fn continuous(left: &Block, right: &Block) -> bool {
    left.end() == Some(right.at)
        && left.source_id == right.source_id
        && left.source_out == right.source_in
        && left.gain_db == right.gain_db
        && continues_ramp(
            left.fade_in,
            left.fade_in_skip,
            left.duration(),
            right.fade_in,
            right.fade_in_skip,
        )
        && continues_ramp(
            right.fade_out,
            right.fade_out_skip,
            right.duration(),
            left.fade_out,
            left.fade_out_skip,
        )
        && right.crossfade_in == 0
}

fn continues_ramp(
    length: u64,
    skip: Option<u64>,
    duration: u64,
    next: u64,
    next_skip: Option<u64>,
) -> bool {
    let elapsed = skip.unwrap_or_default() + duration;
    if elapsed >= length {
        next == 0
    } else {
        next == length && next_skip == Some(elapsed)
    }
}

pub(crate) struct Mixer<'a> {
    tracks: Vec<Vec<Span<'a>>>,
    length: u64,
    channels: usize,
}

impl<'a> Mixer<'a> {
    pub(crate) fn new(recipe: &'a Recipe) -> Result<Self, RecipeError> {
        recipe.validate()?;
        let sources: HashMap<_, _> = recipe.sources.iter().map(|s| (s.id.as_str(), s)).collect();
        let channels = recipe
            .sources
            .iter()
            .map(|source| v1_channels(source.channels))
            .max()
            .unwrap_or(1);
        let mut tracks = Vec::with_capacity(recipe.tracks.len());
        for track in &recipe.tracks {
            let mut blocks: Vec<_> = track.blocks.iter().collect();
            blocks.sort_by_key(|block| block.at);
            let mut spans = Vec::with_capacity(blocks.len());
            let mut chains = blocks
                .chunk_by(|left, right| continuous(left, right))
                .peekable();
            while let Some(chain) = chains.next() {
                let first = chain[0];
                let last = chain[chain.len() - 1];
                let end = last.at + last.duration();
                let declick = v1_declick(end - first.at);
                let cross_in = first.crossfade_in;
                // Un fondu entrant validé appartient à la jonction précédente.
                let cross_out = chains.peek().map_or(0, |next| next[0].crossfade_in);
                let (in_before, _) = v1_crossfade_margin(cross_in);
                let (_, out_after) = v1_crossfade_margin(cross_out);
                let envelope = Envelope {
                    start: first.at - in_before,
                    end: end + out_after,
                    fade_in: edge_fade(cross_in, first.fade_in, first.fade_in_skip, declick),
                    fade_out: edge_fade(cross_out, last.fade_out, last.fade_out_skip, declick),
                };
                let gain = v1_gain(track.gain_db, first.gain_db);
                for block in chain {
                    let start = if block.at == first.at {
                        envelope.start
                    } else {
                        block.at
                    };
                    let block_end = block.at + block.duration();
                    spans.push(Span {
                        id: &block.id,
                        source: sources[block.source_id.as_str()],
                        source_start: block.source_in - (block.at - start),
                        start,
                        end: if block_end == end {
                            envelope.end
                        } else {
                            block_end
                        },
                        gain,
                        envelope,
                    });
                }
            }
            tracks.push(spans);
        }
        Ok(Self {
            tracks,
            length: recipe.length,
            channels,
        })
    }

    pub(crate) fn channels(&self) -> usize {
        self.channels
    }

    /// Les fenêtres conservent les enveloppes et les canaux de la recette entière.
    pub(crate) fn window(&self, range: Range<u64>) -> Option<MixWindow<'_, 'a>> {
        (range.start <= range.end && range.end <= self.length).then_some(MixWindow {
            mixer: self,
            remaining: range,
            scratch: Vec::new(),
            chunk_frames: CHUNK_FRAMES,
        })
    }
}

fn edge_fade(crossfade: u64, explicit: u64, skip: Option<u64>, declick: u64) -> Fade {
    match (crossfade, explicit, skip.unwrap_or_default()) {
        (0, 0, _) => Fade::Linear(declick),
        (0, length, 0) => Fade::Linear(length),
        (0, length, skip) => Fade::Started {
            length,
            skip,
            declick,
        },
        (length, _, _) => Fade::Cross(length),
    }
}

pub(crate) struct MixWindow<'m, 'r> {
    mixer: &'m Mixer<'r>,
    remaining: Range<u64>,
    scratch: Vec<f32>,
    chunk_frames: usize,
}

#[derive(Debug, Default, PartialEq, Eq)]
pub(crate) struct ChunkReport {
    pub frames: u64,
    pub clipped_samples: u64,
}

impl MixWindow<'_, '_> {
    /// Réduit la taille des morceaux (le résultat trame par trame ne change pas) :
    /// le transport natif démarre ainsi sans attendre deux secondes de mixage.
    pub(crate) fn with_chunk_frames(mut self, frames: usize) -> Self {
        self.chunk_frames = frames.max(1);
        self
    }

    /// Remplace le contenu du tampon par le prochain morceau de PCM.
    pub(crate) fn next_chunk<P: FrameProvider>(
        &mut self,
        provider: &mut P,
        output: &mut Vec<f32>,
    ) -> Result<Option<ChunkReport>, P::Error> {
        output.clear();
        if self.remaining.is_empty() {
            return Ok(None);
        }
        let start = self.remaining.start;
        let end = self.remaining.end.min(start + self.chunk_frames as u64);
        let frames = end - start;
        let channels = self.mixer.channels;
        output.resize(frames as usize * channels, 0.0);
        for track in &self.mixer.tracks {
            // La validation impose des fondus qui tiennent de part et d'autre
            // de la jonction. Les bornes restent triées après prolongement.
            let first = track.partition_point(|span| span.end <= start);
            for span in track[first..].iter().take_while(|span| span.start < end) {
                let from = span.start.max(start);
                let to = span.end.min(end);
                let source_channels = v1_channels(span.source.channels);
                self.scratch
                    .resize((to - from) as usize * source_channels, 0.0);
                provider.read_frames(
                    span.id,
                    span.source,
                    span.source_start + (from - span.start),
                    &mut self.scratch,
                    to == span.end.min(self.remaining.end),
                )?;
                let output_start = (from - start) as usize * channels;
                let output_end = (to - start) as usize * channels;
                for (index, (input, frame)) in self
                    .scratch
                    .chunks_exact(source_channels)
                    .zip(output[output_start..output_end].chunks_exact_mut(channels))
                    .enumerate()
                {
                    let at = from + index as u64;
                    let gain = span.gain
                        * span.envelope.fade_in.amplitude(at - span.envelope.start)
                        * span.envelope.fade_out.amplitude(span.envelope.end - 1 - at);
                    for (channel, sample) in frame.iter_mut().enumerate() {
                        let decoded = match input[channel % source_channels] {
                            f32::INFINITY => V1_CLIP,
                            f32::NEG_INFINITY => -V1_CLIP,
                            value if value.is_nan() => 0.0,
                            value => value,
                        };
                        *sample += decoded * gain;
                    }
                }
            }
        }
        let mut clipped_samples = 0;
        for sample in output {
            if sample.is_nan() {
                *sample = 0.0;
            } else if sample.abs() > V1_CLIP {
                clipped_samples += 1;
                *sample = sample.clamp(-V1_CLIP, V1_CLIP);
            }
        }
        self.remaining.start = end;
        Ok(Some(ChunkReport {
            frames,
            clipped_samples,
        }))
    }
}
