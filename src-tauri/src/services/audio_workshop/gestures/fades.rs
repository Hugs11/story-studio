use std::collections::{HashMap, HashSet};

use super::super::recipe::{Block, Recipe, Source};
use super::super::units::{MAX_JS_SAFE_INTEGER, TIMELINE_RATE};
use super::{block_index, edit, end, track_index, GestureError, Result};

pub(crate) const DEFAULT_FADE: u64 = TIMELINE_RATE as u64;

#[derive(Debug, Clone, Copy)]
pub(crate) enum Fade {
    In,
    Out,
}

pub(crate) fn set_fade(
    recipe: &Recipe,
    track: &str,
    block: &str,
    side: Fade,
    duration: Option<u64>,
) -> Result<Recipe> {
    edit(recipe, |next| {
        let track = track_index(next, track)?;
        let i = block_index(&next.tracks[track], block)?;
        let blocks = &mut next.tracks[track].blocks;
        let current = &blocks[i];
        let outgoing = blocks.get(i + 1).map_or(0, |b| b.crossfade_in);
        let requested = duration.unwrap_or(DEFAULT_FADE);
        match side {
            // Un bord qui porte un fondu enchaîné n'accepte pas de fondu simple.
            Fade::In if current.crossfade_in > 0 => return Err(GestureError::FadeOnCrossfade),
            Fade::Out if outgoing > 0 => return Err(GestureError::FadeOnCrossfade),
            Fade::In => {
                let right = current.covered_out().max(outgoing / 2);
                blocks[i].fade_in = requested.min(current.duration() - right);
                blocks[i].fade_in_skip = None;
            }
            Fade::Out => {
                blocks[i].fade_out = requested.min(current.duration() - used_at_start(current));
                blocks[i].fade_out_skip = None;
            }
        }
        Ok(())
    })
}

/// La jonction est désignée par le bloc de droite. Un fondu enchaîné non nul
/// remplace les fondus simples des deux bords qui se touchent.
pub(crate) fn set_crossfade(
    recipe: &Recipe,
    track: &str,
    right_block: &str,
    duration: u64,
) -> Result<Recipe> {
    edit(recipe, |next| {
        let i = track_index(next, track)?;
        let j = block_index(&next.tracks[i], right_block)?;
        let sources = source_lengths(&next.sources);
        let limit = junction_limit(&next.tracks[i].blocks, j, &sources)?;
        let blocks = &mut next.tracks[i].blocks;
        let length = duration.min(limit);
        if length > 0 {
            blocks[j - 1].fade_out = 0;
            blocks[j - 1].fade_out_skip = None;
            blocks[j].fade_in = 0;
            blocks[j].fade_in_skip = None;
        }
        blocks[j].crossfade_in = length;
        Ok(())
    })
}

/// Durée maximale du fondu enchaîné à la jonction désignée par son bloc de droite,
/// fondus simples de la jonction déjà retirés (ce que fera `set_crossfade`).
pub(crate) fn crossfade_max(recipe: &Recipe, track: &str, right_block: &str) -> Result<u64> {
    recipe.validate()?;
    let track = &recipe.tracks[track_index(recipe, track)?];
    let mut blocks = track.blocks.clone();
    blocks.sort_by_key(|b| b.at);
    let j = block_index_sorted(&blocks, right_block)?;
    junction_limit(&blocks, j, &source_lengths(&recipe.sources))
}

fn block_index_sorted(blocks: &[Block], id: &str) -> Result<usize> {
    blocks
        .iter()
        .position(|b| b.id == id)
        .ok_or(GestureError::UnknownBlock)
}

/// Blocs triés par position. Refuse une jonction absente.
fn junction_limit(blocks: &[Block], j: usize, sources: &HashMap<&str, u64>) -> Result<u64> {
    if j == 0 || end(&blocks[j - 1]) != blocks[j].at {
        return Err(GestureError::NoAdjacentBlock);
    }
    if blocks[j].source_in == 0 {
        // Sans réserve avant la coupe, le geste n'ouvre pas la jonction.
        return Ok(0);
    }
    let last = (j + 1).min(blocks.len() - 1);
    let mut around = blocks[j - 1..=last].to_vec();
    around[0].fade_out = 0;
    around[0].fade_out_skip = None;
    around[1].fade_in = 0;
    around[1].fade_in_skip = None;
    Ok(crossfade_limit(&around, 1, sources))
}

fn source_lengths(sources: &[Source]) -> HashMap<&str, u64> {
    sources.iter().map(|s| (s.id.as_str(), s.length)).collect()
}

fn used_at_start(block: &Block) -> u64 {
    block
        .covered_in()
        .max(block.crossfade_in - block.crossfade_in / 2)
}

fn crossfade_limit(blocks: &[Block], i: usize, lengths: &HashMap<&str, u64>) -> u64 {
    let left = &blocks[i - 1];
    let right = &blocks[i];
    if left.fade_out > 0 || right.fade_in > 0 {
        return 0;
    }
    let right_out = blocks
        .get(i + 1)
        .map_or(0, |b| b.crossfade_in / 2)
        .max(right.covered_out());
    let before = right
        .source_in
        .min(left.duration().saturating_sub(used_at_start(left)));
    let after = (lengths[left.source_id.as_str()] - left.source_out)
        .min(right.duration().saturating_sub(right_out));
    // Le demi-fondu impair a sa trame supplémentaire à droite.
    (2 * before + 1).min(2 * after).min(MAX_JS_SAFE_INTEGER)
}

struct Junction {
    left_id: String,
    left_out: u64,
    right_in: u64,
}

/// Suivi des identités pendant un geste structurel. Les morceaux créés restent
/// rattachés à leur bloc d'origine pour conserver ses jonctions extérieures.
pub(super) struct Fragments {
    reserved: HashSet<String>,
    origins: HashMap<String, String>,
    junctions: HashMap<String, Junction>,
}

impl Fragments {
    fn new(recipe: &Recipe) -> Self {
        let reserved = recipe
            .tracks
            .iter()
            .flat_map(|t| std::iter::once(&t.id).chain(t.blocks.iter().map(|b| &b.id)))
            .cloned()
            .collect();
        let junctions = recipe
            .tracks
            .iter()
            .flat_map(|t| t.blocks.windows(2))
            .filter(|pair| pair[1].crossfade_in > 0)
            .map(|pair| {
                (
                    pair[1].id.clone(),
                    Junction {
                        left_id: pair[0].id.clone(),
                        left_out: pair[0].source_out,
                        right_in: pair[1].source_in,
                    },
                )
            })
            .collect();
        Self {
            reserved,
            origins: HashMap::new(),
            junctions,
        }
    }

    pub(super) fn reserve(&mut self, id: &str) -> Result<()> {
        if id.is_empty() || !self.reserved.insert(id.into()) {
            return Err(super::super::recipe::RecipeError::DuplicateId(id.into()).into());
        }
        Ok(())
    }

    pub(super) fn new_id(&mut self, original: &str) -> String {
        // "reserved.len() + 1" candidats suffisent par construction.
        for index in 1..=self.reserved.len() + 1 {
            let id = format!("{original}~{index}");
            if self.reserved.insert(id.clone()) {
                self.origins.insert(id.clone(), original.into());
                return id;
            }
        }
        unreachable!()
    }

    fn origin<'a>(&'a self, id: &'a str) -> &'a str {
        self.origins.get(id).map_or(id, String::as_str)
    }

    fn reconcile(&self, recipe: &mut Recipe) {
        let sources = source_lengths(&recipe.sources);
        for track in &mut recipe.tracks {
            let blocks = &mut track.blocks;
            blocks.sort_by_key(|b| b.at);
            if let Some(first) = blocks.first_mut() {
                first.crossfade_in = 0;
            }
            // Effacer les anciennes jonctions rompues avant de calculer les budgets.
            for i in 1..blocks.len() {
                let left = &blocks[i - 1];
                let right = &blocks[i];
                let preserved = end(left) == right.at
                    && self
                        .junctions
                        .get(self.origin(&right.id))
                        .is_some_and(|join| {
                            join.left_id == self.origin(&left.id)
                                && join.left_out == left.source_out
                                && join.right_in == right.source_in
                        });
                if !preserved {
                    blocks[i].crossfade_in = 0;
                }
            }
            for i in 1..blocks.len() {
                if blocks[i].crossfade_in > 0 {
                    blocks[i].crossfade_in = blocks[i]
                        .crossfade_in
                        .min(crossfade_limit(blocks, i, &sources));
                }
            }
        }
    }
}

pub(super) fn structural_edit(
    recipe: &Recipe,
    apply: impl FnOnce(&mut Recipe, &mut Fragments) -> Result<()>,
) -> Result<Recipe> {
    edit(recipe, |next| {
        let mut fragments = Fragments::new(next);
        apply(next, &mut fragments)?;
        fragments.reconcile(next);
        Ok(())
    })
}

/// Intersection non vide avec le bloc, exprimée dans ses coordonnées de montage.
pub(super) fn slice(block: &Block, start: u64, stop: u64) -> Block {
    let mut part = block.clone();
    part.source_in = block.source_in + (start - block.at);
    part.source_out = block.source_in + (stop - block.at);
    part.at = start;
    let left = start - block.at;
    let right = end(block) - stop;
    if left > 0 {
        part.crossfade_in = 0;
    }
    let duration = part.duration();
    slice_ramp(&mut part.fade_in, &mut part.fade_in_skip, left, duration);
    slice_ramp(&mut part.fade_out, &mut part.fade_out_skip, right, duration);
    part
}

fn slice_ramp(length: &mut u64, skip: &mut Option<u64>, offset: u64, duration: u64) {
    let elapsed = skip.unwrap_or_default() + offset;
    if elapsed >= *length {
        *length = 0;
        *skip = None;
    } else if elapsed > 0 || *length > duration {
        *skip = Some(elapsed);
    }
}
