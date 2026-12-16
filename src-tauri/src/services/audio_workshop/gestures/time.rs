use super::super::recipe::{Block, Recipe, RecipeError, Source};
use super::blocks::{free_drop, Clip};
use super::fades::{slice, structural_edit, Fragments};
use super::{
    add_frames, end, frame, range, register_source, set_length_floor, track_index, Result,
};

#[derive(Debug, Clone, Copy)]
pub(crate) enum Placement {
    Insert(u64),    // W
    Overwrite(u64), // D
    Append,         // E
    Drop(u64),      // Dépôt sans la touche d'écrasement.
}

pub(crate) fn place(
    recipe: &Recipe,
    track: &str,
    id: &str,
    source: &Source,
    source_in: u64,
    source_out: u64,
    placement: Placement,
) -> Result<Recipe> {
    put(
        recipe,
        track,
        id,
        &Clip::new(source, source_in, source_out),
        placement,
    )
}

pub(super) fn put(
    recipe: &Recipe,
    track: &str,
    id: &str,
    clip: &Clip,
    placement: Placement,
) -> Result<Recipe> {
    structural_edit(recipe, |next, fragments| {
        let index = track_index(next, track)?;
        fragments.reserve(id)?;
        let mut block = clip.block.clone();
        block.id = id.into();
        block.source_id = register_source(next, &clip.source)?;
        frame(block.source_in)?;
        frame(block.source_out)?;
        let duration = block.duration();
        if duration == 0 {
            return Err(RecipeError::EmptyBlock(id.into()).into());
        }
        if block.source_out > clip.source.length {
            return Err(RecipeError::BeyondSource(id.into()).into());
        }
        let target = &next.tracks[index];
        block.at = match placement {
            Placement::Insert(at) | Placement::Overwrite(at) => frame(at)?,
            Placement::Append => target.blocks.last().map_or(0, end),
            Placement::Drop(at) => free_drop(&target.blocks, frame(at)?, duration)?,
        };
        let stop = add_frames(block.at, duration)?;
        let floor = if matches!(placement, Placement::Insert(_)) && target.follow_time {
            open_time(next, block.at, duration, fragments)?
        } else {
            if matches!(placement, Placement::Insert(_) | Placement::Overwrite(_)) {
                remove_interval(
                    &mut next.tracks[index].blocks,
                    block.at,
                    stop,
                    false,
                    fragments,
                );
            }
            next.length.max(stop)
        };
        // La position de la dernière insertion n'est pas forcément la plus tardive.
        next.tracks[index].blocks.push(block);
        set_length_floor(next, floor);
        Ok(())
    })
}

/// Ouverture commune à W et au collage groupé : une seule translation du temps.
pub(super) fn open_time(
    next: &mut Recipe,
    at: u64,
    duration: u64,
    fragments: &mut Fragments,
) -> Result<u64> {
    // Seule une fin explicite (silence final d'un extrait) suit le temps.
    let floor = if next.length > next.content_end() && next.length >= at {
        add_frames(next.length, duration)?
    } else {
        0
    };
    insert_time(next, at, duration, fragments)?;
    Ok(floor)
}

fn insert_time(next: &mut Recipe, at: u64, duration: u64, fragments: &mut Fragments) -> Result<()> {
    for track in next.tracks.iter_mut().filter(|track| track.follow_time) {
        let mut blocks = Vec::new();
        for mut block in track.blocks.drain(..) {
            if block.at < at && at < end(&block) {
                let left = slice(&block, block.at, at);
                let mut right = slice(&block, at, end(&block));
                right.id = fragments.new_id(&block.id);
                right.at = add_frames(at, duration)?;
                blocks.extend([left, right]);
            } else {
                if block.at >= at {
                    block.at = add_frames(block.at, duration)?;
                }
                blocks.push(block);
            }
        }
        track.blocks = blocks;
    }
    for marker in next.markers.iter_mut().filter(|marker| **marker >= at) {
        *marker = add_frames(*marker, duration)?;
    }
    Ok(())
}

pub(crate) fn cut_range(recipe: &Recipe, start: u64, stop: u64) -> Result<Recipe> {
    structural_edit(recipe, |next, fragments| {
        range(next, start, stop)?;
        let duration = stop - start;
        for track in next.tracks.iter_mut().filter(|track| track.follow_time) {
            remove_interval(&mut track.blocks, start, stop, true, fragments);
        }
        next.markers.retain_mut(|marker| {
            if *marker >= stop {
                *marker -= duration;
                true
            } else {
                *marker <= start
            }
        });
        next.markers.dedup();
        set_length_floor(next, next.length - duration);
        Ok(())
    })
}

/// Évide [start, stop) sur la piste, avec ou sans recollement du temps.
pub(super) fn remove_interval(
    blocks: &mut Vec<Block>,
    start: u64,
    stop: u64,
    ripple: bool,
    fragments: &mut Fragments,
) {
    let duration = if ripple { stop - start } else { 0 };
    let mut remaining = Vec::new();
    for block in blocks.drain(..) {
        let block_end = end(&block);
        if block_end <= start {
            remaining.push(block);
        } else if block.at >= stop {
            let mut block = block;
            block.at -= duration;
            remaining.push(block);
        } else {
            if block.at < start {
                remaining.push(slice(&block, block.at, start));
            }
            if block_end > stop {
                let mut right = slice(&block, stop, block_end);
                if block.at < start {
                    right.id = fragments.new_id(&block.id);
                }
                right.at -= duration;
                remaining.push(right);
            }
        }
    }
    *blocks = remaining;
}

/// Recette d'un extrait I/O, de longueur exacte même si la plage est vide.
pub(crate) fn extract(recipe: &Recipe, start: u64, stop: u64) -> Result<Recipe> {
    structural_edit(recipe, |next, _| {
        range(next, start, stop)?;
        for track in &mut next.tracks {
            track.blocks = track
                .blocks
                .iter()
                .filter_map(|block| {
                    let first = block.at.max(start);
                    let last = end(block).min(stop);
                    if first >= last {
                        return None;
                    }
                    let mut part = slice(block, first, last);
                    part.at -= start;
                    Some(part)
                })
                .collect();
        }
        next.markers.retain_mut(|marker| {
            let keep = (start..stop).contains(marker);
            if keep {
                *marker -= start;
            }
            keep
        });
        next.length = stop - start;
        Ok(())
    })
}
