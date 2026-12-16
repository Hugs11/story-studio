use std::collections::HashSet;

use super::super::recipe::{Block, Recipe, RecipeError, Source};
use super::super::units::MAX_JS_SAFE_INTEGER;
use super::fades::{slice, structural_edit};
use super::time::{put, remove_interval, Placement};
use super::{
    add_frames, block_index, edit, end, frame, local_length_floor, set_length_floor, track_index,
    GestureError, Result,
};

/// Copie autonome : la source peut disparaître de la recette avant le collage.
#[derive(Debug, Clone, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Clip {
    pub(super) source: Source,
    pub(super) block: Block,
}

impl Clip {
    pub(super) fn new(source: &Source, source_in: u64, source_out: u64) -> Self {
        Self {
            source: source.clone(),
            block: Block {
                id: String::new(),
                source_id: source.id.clone(),
                source_in,
                source_out,
                at: 0,
                gain_db: 0.0,
                fade_in: 0,
                fade_out: 0,
                fade_in_skip: None,
                fade_out_skip: None,
                crossfade_in: 0,
            },
        }
    }
}

pub(crate) fn copy_block(recipe: &Recipe, track: &str, id: &str) -> Result<Clip> {
    recipe.validate()?;
    let track = &recipe.tracks[track_index(recipe, track)?];
    let mut block = track.blocks[block_index(track, id)?].clone();
    let source = recipe
        .sources
        .iter()
        .find(|source| source.id == block.source_id)
        .expect("source vérifiée par Recipe::validate")
        .clone();
    block.at = 0;
    block.crossfade_in = 0;
    Ok(Clip { source, block })
}

pub(crate) fn paste_block(
    recipe: &Recipe,
    track: &str,
    id: &str,
    clip: &Clip,
    placement: Placement,
) -> Result<Recipe> {
    put(recipe, track, id, clip, placement)
}

#[derive(Debug, serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct PasteEntry {
    pub track: String,
    pub id: String,
    pub clip: Clip,
    pub offset: u64,
    pub crossfade_in: u64,
}

/// Collage occupé : ouvrir la durée du groupe une fois, puis publier tous les
/// blocs et leurs jonctions ensemble. Une erreur ne publie aucune étape partielle.
pub(crate) fn insert_paste_group(
    recipe: &Recipe,
    at: u64,
    entries: &[PasteEntry],
) -> Result<Recipe> {
    let mut next = structural_edit(recipe, |next, fragments| {
        frame(at)?;
        let mut duration = 0;
        let mut indices = Vec::new();
        for entry in entries {
            fragments.reserve(&entry.id)?;
            indices.push(track_index(next, &entry.track)?);
            duration = duration.max(add_frames(entry.offset, entry.clip.block.duration())?);
        }
        if duration == 0 {
            return Err(GestureError::EmptySelection);
        }
        let stop = add_frames(at, duration)?;
        let follows = indices.iter().any(|&i| next.tracks[i].follow_time);
        let floor = if follows {
            super::time::open_time(next, at, duration, fragments)?
        } else {
            next.length.max(stop)
        };
        // Piste figée = D pour chaque bloc ; les vides du groupe gardent le son.
        for (entry, &i) in entries.iter().zip(&indices) {
            if !next.tracks[i].follow_time {
                let start = add_frames(at, entry.offset)?;
                let stop = add_frames(start, entry.clip.block.duration())?;
                remove_interval(&mut next.tracks[i].blocks, start, stop, false, fragments);
            }
        }
        for entry in entries {
            let i = track_index(next, &entry.track)?;
            let mut block = entry.clip.block.clone();
            block.id.clone_from(&entry.id);
            block.source_id = super::register_source(next, &entry.clip.source)?;
            block.at = add_frames(at, entry.offset)?;
            block.crossfade_in = 0;
            next.tracks[i].blocks.push(block);
        }
        set_length_floor(next, floor);
        Ok(())
    })?;
    let mut ordered: Vec<_> = entries.iter().collect();
    ordered.sort_by_key(|entry| entry.offset);
    for right in ordered {
        if right.crossfade_in > 0
            && entries.iter().any(|left| {
                left.track == right.track
                    && left.offset + left.clip.block.duration() == right.offset
            })
        {
            next = super::fades::set_crossfade(&next, &right.track, &right.id, right.crossfade_in)?;
        }
    }
    Ok(next)
}

pub(crate) fn split_at(recipe: &Recipe, track: &str, at: u64) -> Result<Recipe> {
    structural_edit(recipe, |next, fragments| {
        frame(at)?;
        let index = track_index(next, track)?;
        let blocks = &mut next.tracks[index].blocks;
        let i = blocks
            .iter()
            .position(|b| b.at < at && at < end(b))
            .ok_or(GestureError::NoBlockAtCursor)?;
        let block = &blocks[i];
        let left = slice(block, block.at, at);
        let mut right = slice(block, at, end(block));
        right.id = fragments.new_id(&block.id);
        blocks[i] = left;
        blocks.insert(i + 1, right);
        Ok(())
    })
}

pub(crate) fn delete_block(recipe: &Recipe, track: &str, id: &str) -> Result<Recipe> {
    structural_edit(recipe, |next, _| {
        let floor = local_length_floor(next);
        let index = track_index(next, track)?;
        let i = block_index(&next.tracks[index], id)?;
        next.tracks[index].blocks.remove(i);
        set_length_floor(next, floor);
        Ok(())
    })
}

/// Déplacement à une position déjà résolue. Un recouvrement est refusé.
pub(crate) fn move_block(
    recipe: &Recipe,
    track: &str,
    id: &str,
    destination: &str,
    at: u64,
) -> Result<Recipe> {
    relocate(recipe, track, id, destination, DropPosition::Exact(at))
}

/// Translation horizontale de la sélection, chaque bloc restant sur sa piste.
pub(crate) fn move_blocks(recipe: &Recipe, ids: &[&str], delta: i64) -> Result<Recipe> {
    structural_edit(recipe, |next, _| {
        let mut remaining: HashSet<_> = ids.iter().copied().collect();
        if remaining.is_empty() {
            return Err(GestureError::EmptySelection);
        }
        let floor = local_length_floor(next);
        for block in next.tracks.iter_mut().flat_map(|track| &mut track.blocks) {
            if remaining.remove(block.id.as_str()) {
                let at = block
                    .at
                    .checked_add_signed(delta)
                    .ok_or(GestureError::FrameOverflow)?;
                add_frames(at, block.duration())?;
                block.at = at;
            }
        }
        if !remaining.is_empty() {
            return Err(GestureError::UnknownBlock);
        }
        set_length_floor(next, floor);
        Ok(())
    })
}

#[derive(Debug, Clone, Copy)]
pub(crate) enum DropPosition {
    Exact(u64),
    Free(u64),
    Overwrite(u64),
}

pub(crate) fn drag_block(
    recipe: &Recipe,
    track: &str,
    id: &str,
    destination: &str,
    drop: DropPosition,
) -> Result<Recipe> {
    relocate(recipe, track, id, destination, drop)
}

fn relocate(
    recipe: &Recipe,
    track: &str,
    id: &str,
    destination: &str,
    drop: DropPosition,
) -> Result<Recipe> {
    structural_edit(recipe, |next, fragments| {
        let floor = local_length_floor(next);
        let source_index = track_index(next, track)?;
        let dest_index = track_index(next, destination)?;
        let i = block_index(&next.tracks[source_index], id)?;
        let mut block = next.tracks[source_index].blocks.remove(i);
        let dest = &mut next.tracks[dest_index].blocks;
        block.at = match drop {
            DropPosition::Exact(at) | DropPosition::Overwrite(at) => frame(at)?,
            DropPosition::Free(at) => free_drop(dest, frame(at)?, block.duration())?,
        };
        let stop = add_frames(block.at, block.duration())?;
        if matches!(drop, DropPosition::Overwrite(_)) {
            remove_interval(dest, block.at, stop, false, fragments);
        }
        dest.push(block);
        set_length_floor(next, floor);
        Ok(())
    })
}

/// Position du début du bloc fantôme, après aimantation éventuelle par l'appelant.
pub(super) fn free_drop(blocks: &[Block], at: u64, duration: u64) -> Result<u64> {
    let i = blocks.partition_point(|b| end(b) <= at);
    let gap_start = i.checked_sub(1).map_or(0, |j| end(&blocks[j]));
    let Some(obstacle) = blocks.get(i) else {
        add_frames(at, duration)?;
        return Ok(at);
    };
    let left = obstacle
        .at
        .checked_sub(duration)
        .filter(|start| *start >= gap_start);
    if let Some(last_start) =
        left.filter(|_| at < obstacle.at || at - obstacle.at <= end(obstacle) - at)
    {
        return Ok(at.min(last_start));
    }
    // Le premier espace suffisant après le bloc bloquant.
    for j in i..blocks.len() {
        let start = end(&blocks[j]);
        let stop = blocks.get(j + 1).map_or(MAX_JS_SAFE_INTEGER, |b| b.at);
        if stop - start >= duration {
            return Ok(start);
        }
    }
    Err(GestureError::FrameOverflow)
}

pub(crate) fn close_gap(recipe: &Recipe, track: &str, at: u64) -> Result<Recipe> {
    structural_edit(recipe, |next, _| {
        frame(at)?;
        let floor = local_length_floor(next);
        let index = track_index(next, track)?;
        let blocks = &mut next.tracks[index].blocks;
        let i = blocks.partition_point(|block| end(block) <= at);
        let gap_start = i.checked_sub(1).map_or(0, |j| end(&blocks[j]));
        let gap_end = blocks
            .get(i)
            .filter(|block| at < block.at)
            .ok_or(GestureError::NoGap)?
            .at;
        for block in &mut blocks[i..] {
            block.at -= gap_end - gap_start;
        }
        set_length_floor(next, floor);
        Ok(())
    })
}

pub(crate) fn trim_start(recipe: &Recipe, track: &str, id: &str, at: u64) -> Result<Recipe> {
    trim(recipe, track, id, at, true)
}

pub(crate) fn trim_end(recipe: &Recipe, track: &str, id: &str, at: u64) -> Result<Recipe> {
    trim(recipe, track, id, at, false)
}

fn trim(recipe: &Recipe, track: &str, id: &str, at: u64, start: bool) -> Result<Recipe> {
    structural_edit(recipe, |next, _| {
        frame(at)?;
        let floor = local_length_floor(next);
        let index = track_index(next, track)?;
        let i = block_index(&next.tracks[index], id)?;
        // Demi-fondu enchaîné sortant (jonction gardée par un rognage du début).
        let outgoing = {
            let blocks = &next.tracks[index].blocks;
            blocks
                .get(i + 1)
                .filter(|n| n.at == end(&blocks[i]))
                .map_or(0, |n| n.crossfade_in / 2)
        };
        let block = &mut next.tracks[index].blocks[i];
        // Part du fondu enchaîné entrant (jonction gardée par un rognage de la fin).
        let incoming = block.crossfade_in - block.crossfade_in / 2;
        let old_end = end(block);
        if (start && at >= old_end) || (!start && at <= block.at) {
            return Err(GestureError::InvalidRange);
        }
        if start {
            block.source_in = if at >= block.at {
                block.source_in + (at - block.at)
            } else {
                block
                    .source_in
                    .checked_sub(block.at - at)
                    .ok_or_else(|| RecipeError::BeyondSource(id.into()))?
            };
            block.at = at;
        } else {
            block.source_out = add_frames(block.source_in, at - block.at)?;
            let source = next
                .sources
                .iter()
                .find(|source| source.id == block.source_id)
                .expect("source vérifiée par Recipe::validate");
            if block.source_out > source.length {
                return Err(RecipeError::BeyondSource(id.into()).into());
            }
        }
        // Le bord rogné cède : le fondu de l'autre bord n'est que borné à la durée.
        let duration = block.duration();
        if start {
            clamp_ramp(&mut block.fade_out, &mut block.fade_out_skip, duration);
            let room = duration.saturating_sub(block.covered_out().max(outgoing));
            clamp_ramp(&mut block.fade_in, &mut block.fade_in_skip, room);
        } else {
            clamp_ramp(&mut block.fade_in, &mut block.fade_in_skip, duration);
            let room = duration.saturating_sub(block.covered_in().max(incoming));
            clamp_ramp(&mut block.fade_out, &mut block.fade_out_skip, room);
        }
        set_length_floor(next, floor);
        Ok(())
    })
}

pub(crate) fn set_block_gain(
    recipe: &Recipe,
    track: &str,
    id: &str,
    gain_db: f64,
) -> Result<Recipe> {
    edit(recipe, |next| {
        let index = track_index(next, track)?;
        let i = block_index(&next.tracks[index], id)?;
        next.tracks[index].blocks[i].gain_db = gain_db;
        Ok(())
    })
}

fn clamp_ramp(length: &mut u64, skip: &mut Option<u64>, room: u64) {
    if *length - skip.unwrap_or_default() > room {
        *length = room;
        *skip = None;
    }
}
