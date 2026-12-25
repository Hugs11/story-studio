//! Gestes sur une recette v1. L'appelant garde l'original pour l'annulation.

pub(crate) mod blocks;
pub(crate) mod fades;
pub(crate) mod time;

use std::collections::{HashMap, HashSet};

use super::recipe::{Block, Recipe, RecipeError, Source, Track};
use super::units::MAX_JS_SAFE_INTEGER;

pub(crate) const MAX_TRACKS: usize = 4;

#[derive(Debug, Clone, PartialEq)]
pub(crate) enum GestureError {
    InvalidRecipe(RecipeError),
    UnknownTrack,
    UnknownBlock,
    NoBlockAtCursor,
    EmptySelection,
    InvalidRange,
    FrameOverflow,
    TrackLimit,
    /// La ligne de temps garde toujours au moins une piste (§4).
    LastTrack,
    /// Fondu simple demandé sur un bord qui porte un fondu enchaîné.
    FadeOnCrossfade,
    NoGap,
    NoAdjacentBlock,
    NoMarker,
    SourceConflict,
}

impl From<RecipeError> for GestureError {
    fn from(error: RecipeError) -> Self {
        Self::InvalidRecipe(error)
    }
}

type Result<T> = std::result::Result<T, GestureError>;

fn edit(recipe: &Recipe, apply: impl FnOnce(&mut Recipe) -> Result<()>) -> Result<Recipe> {
    recipe.validate()?;
    let mut next = recipe.clone();
    // Une recette v1 valide peut contenir des blocs dans un ordre quelconque.
    for track in &mut next.tracks {
        track.blocks.sort_by_key(|block| block.at);
    }
    apply(&mut next)?;
    // Garder également l'ordre d'origine des pistes dont aucun bloc n'a changé.
    let original_tracks: HashMap<_, _> = recipe.tracks.iter().map(|t| (&t.id, &t.blocks)).collect();
    for track in &mut next.tracks {
        if let Some(original) = original_tracks.get(&track.id) {
            if !original.is_sorted_by_key(|block| block.at) {
                let mut sorted: Vec<_> = original.iter().collect();
                sorted.sort_by_key(|block| block.at);
                if sorted.into_iter().eq(&track.blocks) {
                    track.blocks.clone_from(original);
                }
            }
        }
    }
    let used: HashSet<_> = next
        .tracks
        .iter()
        .flat_map(|t| &t.blocks)
        .map(|b| b.source_id.as_str())
        .collect();
    next.sources
        .retain(|source| used.contains(source.id.as_str()));
    next.validate()?;
    Ok(next)
}

fn track_index(recipe: &Recipe, id: &str) -> Result<usize> {
    recipe
        .tracks
        .iter()
        .position(|t| t.id == id)
        .ok_or(GestureError::UnknownTrack)
}

fn block_index(track: &Track, id: &str) -> Result<usize> {
    track
        .blocks
        .iter()
        .position(|b| b.id == id)
        .ok_or(GestureError::UnknownBlock)
}

fn frame(value: u64) -> Result<u64> {
    if value > MAX_JS_SAFE_INTEGER {
        return Err(GestureError::FrameOverflow);
    }
    Ok(value)
}

fn add_frames(at: u64, duration: u64) -> Result<u64> {
    frame(
        at.checked_add(duration)
            .ok_or(GestureError::FrameOverflow)?,
    )
}

// Les blocs sont validés à l'entrée. Toute nouvelle fin est vérifiée avant stockage.
fn end(block: &Block) -> u64 {
    block.at + block.duration()
}

fn range(recipe: &Recipe, start: u64, stop: u64) -> Result<()> {
    if start >= stop || stop > recipe.length {
        return Err(GestureError::InvalidRange);
    }
    Ok(())
}

fn set_length_floor(recipe: &mut Recipe, floor: u64) {
    recipe.length = floor
        .max(recipe.content_end())
        .max(recipe.markers.last().copied().unwrap_or(0));
}

// Une longueur au-delà du dernier bloc représente une fin explicite, notamment
// pour un extrait. Un geste local peut la recouvrir, mais ne la raccourcit pas.
fn local_length_floor(recipe: &Recipe) -> u64 {
    if recipe.length > recipe.content_end() {
        recipe.length
    } else {
        0
    }
}

/// Inscrit la source d'un bloc posé (pose, collage, collage groupé) et rend son identifiant dans la recette.
///
/// Un même fichier (chemin + flux) n'a qu'une forme dans un montage : une autre empreinte, longueur ou
/// fréquence pour ce fichier est refusée (`SourceConflict`). L'identifiant, lui, n'est qu'une étiquette de
/// la recette : une source retirée (son dernier bloc coupé) libère le sien, que l'interface peut redonner
/// à un autre son ; un bloc collé ensuite depuis le presse-papiers reçoit alors un identifiant libre.
fn register_source(recipe: &mut Recipe, source: &Source) -> Result<String> {
    if let Some(existing) = recipe
        .sources
        .iter()
        .find(|s| s.path == source.path && s.stream == source.stream)
    {
        if existing.native_rate != source.native_rate
            || existing.channels != source.channels
            || existing.native_length != source.native_length
            || existing.length != source.length
            || existing.identity.sha256 != source.identity.sha256
            || source.id.is_empty()
        {
            return Err(GestureError::SourceConflict);
        }
        return Ok(existing.id.clone());
    }
    let mut registered = source.clone();
    if recipe.sources.iter().any(|s| s.id == source.id) {
        registered.id = free_source_id(recipe);
    }
    let id = registered.id.clone();
    recipe.sources.push(registered);
    Ok(id)
}

/// Même forme que les identifiants proposés par l'interface (`source-N`, `workshopTimeline.js`).
fn free_source_id(recipe: &Recipe) -> String {
    let used: HashSet<_> = recipe.sources.iter().map(|s| s.id.as_str()).collect();
    (1..)
        .map(|n| format!("source-{n}"))
        .find(|id| !used.contains(id.as_str()))
        .expect("un identifiant libre existe toujours")
}

pub(crate) fn add_track(recipe: &Recipe, id: &str) -> Result<Recipe> {
    edit(recipe, |next| {
        if next.tracks.len() >= MAX_TRACKS {
            return Err(GestureError::TrackLimit);
        }
        next.tracks.push(Track {
            id: id.into(),
            gain_db: 0.0,
            follow_time: true,
            blocks: Vec::new(),
        });
        Ok(())
    })
}

pub(crate) fn remove_track(recipe: &Recipe, id: &str) -> Result<Recipe> {
    edit(recipe, |next| {
        let index = track_index(next, id)?;
        if next.tracks.len() == 1 {
            return Err(GestureError::LastTrack);
        }
        let floor = local_length_floor(next);
        next.tracks.remove(index);
        set_length_floor(next, floor);
        Ok(())
    })
}

pub(crate) fn set_follow_time(recipe: &Recipe, id: &str, follow_time: bool) -> Result<Recipe> {
    edit(recipe, |next| {
        let index = track_index(next, id)?;
        next.tracks[index].follow_time = follow_time;
        Ok(())
    })
}

pub(crate) fn set_track_gain(recipe: &Recipe, id: &str, gain_db: f64) -> Result<Recipe> {
    edit(recipe, |next| {
        let index = track_index(next, id)?;
        next.tracks[index].gain_db = gain_db;
        Ok(())
    })
}

pub(crate) fn add_marker(recipe: &Recipe, at: u64) -> Result<Recipe> {
    edit(recipe, |next| {
        frame(at)?;
        if at > next.length {
            return Err(GestureError::InvalidRange);
        }
        if let Err(index) = next.markers.binary_search(&at) {
            next.markers.insert(index, at);
        }
        Ok(())
    })
}

pub(crate) fn remove_marker(recipe: &Recipe, at: u64) -> Result<Recipe> {
    edit(recipe, |next| {
        let index = next
            .markers
            .binary_search(&at)
            .map_err(|_| GestureError::NoMarker)?;
        next.markers.remove(index);
        Ok(())
    })
}

#[cfg(test)]
mod tests;
