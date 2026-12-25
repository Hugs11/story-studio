use super::super::tests::synthetic_source;
use super::blocks::{
    close_gap, copy_block, delete_block, drag_block, move_block, move_blocks, paste_block,
    set_block_gain, split_at, trim_end, trim_start, DropPosition,
};
use super::fades::{crossfade_max, set_crossfade, set_fade, Fade, DEFAULT_FADE};
use super::time::{cut_range, extract, place, Placement};
use super::*;
use crate::services::audio_workshop::units::TIMELINE_RATE;

fn source(id: &str, length: u64) -> Source {
    Source {
        path: format!("{id}.flac"),
        ..synthetic_source(id, 48_000, 2, length)
    }
}

fn track(recipe: &Recipe, id: &str) -> Recipe {
    add_track(recipe, id).unwrap()
}

fn put(recipe: &Recipe, track: &str, id: &str, input: (u64, u64), placement: Placement) -> Recipe {
    place(
        recipe,
        track,
        id,
        &source("src", 100_000),
        input.0,
        input.1,
        placement,
    )
    .unwrap()
}

fn spans(recipe: &Recipe, track: usize) -> Vec<(u64, u64, u64)> {
    recipe.tracks[track]
        .blocks
        .iter()
        .map(|b| (b.at, b.source_in, b.source_out))
        .collect()
}

fn two_blocks() -> Recipe {
    let recipe = track(&Recipe::empty(), "voix");
    let recipe = put(&recipe, "voix", "a", (7, 17), Placement::Append);
    put(&recipe, "voix", "b", (4, 14), Placement::Append)
}

fn paste_entry(track: &str, id: &str, offset: u64, input: (u64, u64)) -> blocks::PasteEntry {
    blocks::PasteEntry {
        track: track.into(),
        id: id.into(),
        clip: blocks::Clip::new(&source("src", 100_000), input.0, input.1),
        offset,
        crossfade_in: 0,
    }
}

#[test]
fn paste_insert_splits_the_occupied_block_and_pushes_the_tail_like_w() {
    let before = two_blocks();
    let clip = copy_block(&before, "voix", "a").unwrap();
    let after = paste_block(&before, "voix", "copy", &clip, Placement::Insert(5)).unwrap();
    assert_eq!(
        spans(&after, 0),
        [(0, 7, 12), (5, 7, 17), (15, 12, 17), (20, 4, 14)]
    );
    assert_eq!(after.length, 30);
}

#[test]
fn paste_group_opens_its_whole_span_once_with_gaps_relative_tracks_and_markers() {
    let before = track(&two_blocks(), "musique");
    let before = track(&before, "autre");
    let before = put(&before, "musique", "m", (20, 30), Placement::Overwrite(3));
    let before = put(&before, "autre", "x", (0, 4), Placement::Overwrite(10));
    let before = add_marker(&before, 10).unwrap();
    let original = before.clone();
    // Durée totale 7, dont un vide de 2 ; pas 2 + 3, ni deux ouvertures.
    let entries = [
        paste_entry("voix", "p", 0, (40, 42)),
        paste_entry("musique", "q", 4, (50, 53)),
    ];
    let after = blocks::insert_paste_group(&before, 5, &entries).unwrap();
    assert_eq!(
        spans(&after, 0),
        [(0, 7, 12), (5, 40, 42), (12, 12, 17), (17, 4, 14)]
    );
    assert_eq!(spans(&after, 1), [(3, 20, 22), (9, 50, 53), (12, 22, 30)]);
    assert_eq!(
        spans(&after, 2),
        [(17, 0, 4)],
        "les autres pistes suivent W"
    );
    assert_eq!(after.markers, [17]);
    assert_eq!(after.length, 27);
    assert_eq!(before, original);
}

#[test]
fn paste_group_on_frozen_track_preserves_existing_sound_in_its_internal_gap() {
    let before = set_follow_time(&two_blocks(), "voix", false).unwrap();
    let entries = [
        paste_entry("voix", "p", 0, (40, 42)),
        paste_entry("voix", "q", 4, (50, 53)),
    ];
    let after = blocks::insert_paste_group(&before, 5, &entries).unwrap();
    // Les poses couvrent [5, 7) et [9, 12) : le son de a reste sur [7, 9).
    assert_eq!(
        spans(&after, 0),
        [
            (0, 7, 12),
            (5, 40, 42),
            (7, 14, 16),
            (9, 50, 53),
            (12, 6, 14)
        ]
    );
    assert_eq!(after.length, before.length);
}

#[test]
fn paste_group_on_frozen_tracks_overwrites_each_block_without_moving_time() {
    let before = track(&two_blocks(), "musique");
    let before = put(&before, "musique", "m", (0, 4), Placement::Overwrite(10));
    let before = set_follow_time(&before, "voix", false).unwrap();
    let before = add_marker(&before, 10).unwrap();
    let entries = [
        paste_entry("voix", "p", 0, (40, 42)),
        paste_entry("voix", "q", 4, (50, 53)),
    ];
    let after = blocks::insert_paste_group(&before, 5, &entries).unwrap();
    assert_eq!(
        spans(&after, 0),
        [
            (0, 7, 12),
            (5, 40, 42),
            (7, 14, 16),
            (9, 50, 53),
            (12, 6, 14)
        ]
    );
    assert_eq!(after.tracks[1], before.tracks[1]);
    assert_eq!(after.markers, before.markers);
    assert_eq!(after.length, before.length);
}

#[test]
fn paste_group_mixed_tracks_follow_w_and_keep_internal_crossfades_atomically() {
    let before = track(&two_blocks(), "fixe");
    let before = put(&before, "fixe", "f", (0, 20), Placement::Append);
    let before = set_follow_time(&before, "fixe", false).unwrap();
    let mut entries = [
        paste_entry("voix", "p", 0, (40, 44)),
        paste_entry("voix", "q", 4, (50, 54)),
        paste_entry("fixe", "r", 2, (60, 62)),
    ];
    entries[1].crossfade_in = 2;
    let after = blocks::insert_paste_group(&before, 5, &entries).unwrap();
    assert_eq!(
        after.tracks[0]
            .blocks
            .iter()
            .find(|b| b.id == "q")
            .unwrap()
            .crossfade_in,
        2
    );
    assert_eq!(spans(&after, 1), [(0, 0, 7), (7, 60, 62), (9, 9, 20)]);
    assert_eq!(after.length, 28);
    let original = before.clone();
    // Même fichier, autre contenu : la vraie règle protégée (un identifiant repris n'est plus un conflit).
    entries[2].clip.source.identity.sha256 = "f".repeat(64);
    assert_eq!(
        blocks::insert_paste_group(&before, 5, &entries),
        Err(GestureError::SourceConflict)
    );
    assert_eq!(
        before, original,
        "aucun bloc ni décalage partiel après refus tardif"
    );
}

#[test]
fn w_inserts_on_all_following_tracks_even_in_a_target_gap() {
    let mut before = Recipe::empty();
    for id in ["cible", "musique", "effets", "fixe"] {
        before = track(&before, id);
    }
    before = put(&before, "cible", "c", (0, 4), Placement::Overwrite(15));
    before = put(&before, "musique", "m", (20, 40), Placement::Append);
    before = put(&before, "effets", "e", (10, 12), Placement::Overwrite(8));
    before = put(&before, "fixe", "f", (0, 5), Placement::Overwrite(7));
    before = put(&before, "fixe", "g", (20, 25), Placement::Overwrite(15));
    before = set_follow_time(&before, "fixe", false).unwrap();
    before.tracks[3].blocks.reverse(); // Ordre v1 licite.
    before.markers = vec![7, 8, 20];

    let original = before.clone();
    let after = put(&before, "cible", "inséré", (40, 43), Placement::Insert(8));
    assert_eq!(spans(&after, 0), [(8, 40, 43), (18, 0, 4)]);
    assert_eq!(spans(&after, 1), [(0, 20, 28), (11, 28, 40)]);
    assert_eq!(spans(&after, 2), [(11, 10, 12)]);
    assert_eq!(after.tracks[3], before.tracks[3]);
    assert_eq!(after.markers, [7, 11, 23]);
    assert_eq!(after.length, 23);
    assert_eq!(before, original);
}

#[test]
fn w_on_frozen_track_is_identical_to_d() {
    let before = two_blocks();
    let before = track(&before, "musique");
    let before = put(&before, "musique", "m", (20, 35), Placement::Overwrite(5));
    let before = add_marker(&before, 10).unwrap();
    let before = set_follow_time(&before, "voix", false).unwrap();
    let w = put(&before, "voix", "new", (0, 4), Placement::Insert(8));
    let d = put(&before, "voix", "new", (0, 4), Placement::Overwrite(8));
    assert_eq!(w, d);
    assert_eq!(spans(&d, 0), [(0, 7, 15), (8, 0, 4), (12, 6, 14)]);
    assert_eq!(d.tracks[1], before.tracks[1]);
    assert_eq!(d.markers, before.markers);
    assert_eq!(d.length, before.length);
}

#[test]
fn d_splits_around_the_overwrite_and_removes_covered_sources() {
    let before = track(&Recipe::empty(), "voix");
    let before = put(&before, "voix", "a", (10, 20), Placement::Overwrite(2));
    let after = put(&before, "voix", "d", (40, 44), Placement::Overwrite(5));
    assert_eq!(spans(&after, 0), [(2, 10, 13), (5, 40, 44), (9, 17, 20)]);
    assert_eq!(after.tracks[0].blocks[0].id, "a");
    assert_ne!(after.tracks[0].blocks[2].id, "a");

    let other = source("replacement", 25);
    let after = place(
        &after,
        "voix",
        "entier",
        &other,
        0,
        12,
        Placement::Overwrite(0),
    )
    .unwrap();
    assert_eq!(after.sources, [other]);
    assert_eq!(spans(&after, 0), [(0, 0, 12)]);
}

#[test]
fn e_uses_the_target_end_and_accepts_an_empty_track() {
    let before = track(&two_blocks(), "silence");
    let before = put(&before, "silence", "a2", (1, 3), Placement::Append);
    let after = put(&before, "silence", "b2", (5, 10), Placement::Append);
    assert_eq!(spans(&after, 1), [(0, 1, 3), (2, 5, 10)]);
    assert_eq!(after.length, 20);
    assert_eq!(after.tracks[0], before.tracks[0]);
}

#[test]
fn placements_refuse_invalid_ids_sources_bounds_and_tracks() {
    let before = two_blocks();
    let src = &before.sources[0];
    for (track, id, from, to, expected) in [
        ("absence", "new", 0, 1, GestureError::UnknownTrack),
        (
            "voix",
            "a",
            0,
            1,
            RecipeError::DuplicateId("a".into()).into(),
        ),
        (
            "voix",
            "new",
            1,
            1,
            RecipeError::EmptyBlock("new".into()).into(),
        ),
        (
            "voix",
            "new",
            0,
            src.length + 1,
            RecipeError::BeyondSource("new".into()).into(),
        ),
        ("voix", "new", 0, u64::MAX, GestureError::FrameOverflow),
    ] {
        assert_eq!(
            place(&before, track, id, src, from, to, Placement::Append),
            Err(expected)
        );
    }
    let mut wrong = src.clone();
    wrong.length += 1;
    assert_eq!(
        place(&before, "voix", "new", &wrong, 0, 1, Placement::Append),
        Err(GestureError::SourceConflict)
    );
    let mut alias = src.clone();
    alias.id = "alias".into();
    let after = place(&before, "voix", "new", &alias, 0, 1, Placement::Append).unwrap();
    assert_eq!(after.sources, before.sources);
    assert_eq!(after.tracks[0].blocks[2].source_id, src.id);
    alias.identity.sha256 = "f".repeat(64);
    assert_eq!(
        place(&before, "voix", "new", &alias, 0, 1, Placement::Append),
        Err(GestureError::SourceConflict)
    );
}

#[test]
fn range_cut_crops_both_sides_and_merges_boundary_markers() {
    let before = track(&two_blocks(), "autre");
    let before = put(&before, "autre", "c", (10, 30), Placement::Append);
    let before = track(&before, "fixe");
    let before = put(&before, "fixe", "f", (0, 5), Placement::Overwrite(13));
    let mut before = set_follow_time(&before, "fixe", false).unwrap();
    before.markers = vec![3, 5, 6, 12, 13, 20];
    let after = cut_range(&before, 5, 12).unwrap();
    assert_eq!(spans(&after, 0), [(0, 7, 12), (5, 6, 14)]);
    assert_eq!(spans(&after, 1), [(0, 10, 15), (5, 22, 30)]);
    assert_eq!(after.tracks[2], before.tracks[2]);
    assert_eq!(after.markers, [3, 5, 6, 13]);
    assert_eq!(after.length, 18); // Le dernier bloc figé prolonge le produit.
    assert_eq!(cut_range(&before, 5, 5), Err(GestureError::InvalidRange));
    assert_eq!(cut_range(&before, 5, 21), Err(GestureError::InvalidRange));
}

#[test]
fn range_cut_can_remove_every_block_and_preserves_zero_marker() {
    let before = add_marker(&add_marker(&two_blocks(), 0).unwrap(), 20).unwrap();
    let after = cut_range(&before, 0, 20).unwrap();
    assert!(after.sources.is_empty());
    assert_eq!(after.markers, [0]);
    assert_eq!(after.length, 0);
}

#[test]
fn cutting_and_inserting_same_duration_recovers_original_length_for_every_subrange() {
    let before = two_blocks();
    for start in 0..before.length {
        for stop in start + 1..=before.length {
            let cut = cut_range(&before, start, stop).unwrap();
            let restored = put(
                &cut,
                "voix",
                "reposé",
                (30, 30 + stop - start),
                Placement::Insert(start),
            );
            assert_eq!(restored.length, before.length);
            restored.validate().unwrap();
        }
    }
}

/// Trois pistes dont une figée qui ne fixe la fin qu'après certaines coupes ;
/// `tail` ajoute un silence final explicite (extrait).
fn frozen_fixture(tail: u64) -> Recipe {
    let mut r = track(&track(&track(&Recipe::empty(), "v"), "m"), "f");
    r = put(&r, "v", "a", (0, 30), Placement::Append);
    r = put(&r, "v", "b", (100, 120), Placement::Overwrite(40));
    r = put(&r, "m", "c", (200, 260), Placement::Overwrite(5));
    r = put(&r, "f", "z", (400, 410), Placement::Overwrite(20));
    r = set_follow_time(&r, "f", false).unwrap();
    r.markers = vec![0, 10, 33, 60];
    r.length += tail;
    r.validate().unwrap();
    r
}

#[test]
fn cut_then_w_of_the_same_duration_restores_positions_and_length_with_a_frozen_track() {
    for tail in [0, 5] {
        let before = frozen_fixture(tail);
        assert_eq!(before.length, 65 + tail);
        for start in 0..before.length {
            for stop in start + 1..=before.length {
                let cut = cut_range(&before, start, stop).unwrap();
                let restored = place(
                    &cut,
                    "v",
                    "reposé",
                    &source("neuf", 1_000),
                    0,
                    stop - start,
                    Placement::Insert(start),
                )
                .unwrap();
                let case = format!("tail {tail}, [{start}, {stop})");
                // Limite de la recette v1 (un seul `length`) : quand la coupe ramène le
                // silence final sous la fin de la piste figée (30), il n'est plus
                // distinguable et la fin redevient celle des blocs.
                if cut.length > cut.content_end() || tail == 0 {
                    assert_eq!(restored.length, before.length, "{case}");
                } else {
                    // Jamais de silence final caché : la fin est celle des blocs ou repères.
                    let last_marker = restored.markers.last().copied().unwrap_or(0);
                    assert_eq!(
                        restored.length,
                        restored.content_end().max(last_marker),
                        "{case}"
                    );
                    assert!(restored.length <= before.length, "{case}");
                }
                assert_eq!(restored.tracks[2], before.tracks[2], "{case}");
                for (t, original) in before.tracks.iter().enumerate().take(2) {
                    for b in original
                        .blocks
                        .iter()
                        .filter(|b| b.at >= stop || b.at + b.duration() <= start)
                    {
                        assert!(
                            restored.tracks[t].blocks.iter().any(|r| r.at == b.at
                                && r.source_id == b.source_id
                                && r.source_in == b.source_in
                                && r.source_out == b.source_out),
                            "{case} : bloc {} déplacé",
                            b.id
                        );
                    }
                }
                for m in before.markers.iter().filter(|m| **m < start || **m >= stop) {
                    assert!(restored.markers.contains(m), "{case} : repère {m}");
                }
            }
        }
    }
}

#[test]
fn w_does_not_extend_an_end_set_by_a_frozen_track() {
    let before = track(&track(&Recipe::empty(), "voix"), "musique");
    let before = put(&before, "voix", "v", (0, 50), Placement::Append);
    let before = put(&before, "musique", "m", (1_000, 1_100), Placement::Append);
    let before = set_follow_time(&before, "musique", false).unwrap();
    let after = put(&before, "voix", "x", (500, 510), Placement::Insert(50));
    assert_eq!(after.length, 100);
    let after = delete_block(&after, "musique", "m").unwrap();
    assert_eq!(after.length, 60);
    // Une fin explicite (silence final d'un extrait) suit le temps.
    let mut tail = before.clone();
    tail.length = 120;
    let after = put(&tail, "voix", "x", (500, 510), Placement::Insert(50));
    assert_eq!(after.length, 130);
}

#[test]
fn trimming_one_edge_keeps_the_other_edge_fade_within_the_new_duration() {
    let before = track(&Recipe::empty(), "voix");
    let before = put(&before, "voix", "a", (0, 100), Placement::Append);
    let before = set_fade(&before, "voix", "a", Fade::In, Some(60)).unwrap();
    let before = set_fade(&before, "voix", "a", Fade::Out, Some(40)).unwrap();
    let fades = |r: &Recipe| {
        (
            r.tracks[0].blocks[0].fade_in,
            r.tracks[0].blocks[0].fade_out,
        )
    };
    assert_eq!(
        fades(&trim_start(&before, "voix", "a", 50).unwrap()),
        (10, 40)
    );
    assert_eq!(
        fades(&trim_start(&before, "voix", "a", 70).unwrap()),
        (0, 30)
    );
    assert_eq!(
        fades(&trim_end(&before, "voix", "a", 80).unwrap()),
        (60, 20)
    );
    assert_eq!(fades(&trim_end(&before, "voix", "a", 50).unwrap()), (50, 0));

    // Le fondu enchaîné sortant, à l'autre bord, est gardé lui aussi.
    let before = track(&Recipe::empty(), "voix");
    let before = put(&before, "voix", "a", (100, 200), Placement::Append);
    let before = put(&before, "voix", "b", (300, 400), Placement::Append);
    let before = set_crossfade(&before, "voix", "b", 40).unwrap();
    let before = set_fade(&before, "voix", "a", Fade::In, Some(90)).unwrap();
    assert_eq!(before.tracks[0].blocks[0].fade_in, 80);
    let after = trim_start(&before, "voix", "a", 50).unwrap();
    assert_eq!(after.tracks[0].blocks[0].fade_in, 30);
    assert_eq!(after.tracks[0].blocks[1].crossfade_in, 40);
    // Fondu enchaîné entrant : rogner la fin de b borne son fondu de sortie.
    let before = set_fade(&before, "voix", "b", Fade::Out, Some(70)).unwrap();
    let after = trim_end(&before, "voix", "b", 150).unwrap();
    assert_eq!(after.tracks[0].blocks[1].crossfade_in, 40);
    assert_eq!(after.tracks[0].blocks[1].fade_out, 30);
}

#[test]
fn the_last_track_cannot_be_removed() {
    let before = track(&Recipe::empty(), "voix");
    let snapshot = before.clone();
    assert_eq!(remove_track(&before, "voix"), Err(GestureError::LastTrack));
    assert_eq!(before, snapshot);
    let two = track(&before, "musique");
    assert_eq!(remove_track(&two, "voix").unwrap().tracks.len(), 1);
}

#[test]
fn split_uses_a_shared_source_boundary_and_collision_free_id() {
    let before = track(&two_blocks(), "a~1");
    let before = set_block_gain(&before, "voix", "a", 1.5).unwrap();
    let before = set_fade(&before, "voix", "a", Fade::In, Some(3)).unwrap();
    let before = set_fade(&before, "voix", "a", Fade::Out, Some(4)).unwrap();
    let after = split_at(&before, "voix", 5).unwrap();
    assert_eq!(spans(&after, 0), [(0, 7, 12), (5, 12, 17), (10, 4, 14)]);
    let blocks = &after.tracks[0].blocks;
    assert_eq!(blocks[1].id, "a~2");
    assert_eq!((blocks[0].fade_in, blocks[0].fade_out), (3, 0));
    assert_eq!((blocks[1].fade_in, blocks[1].fade_out), (0, 4));
    assert_eq!(blocks[1].gain_db, 1.5);
    for at in [0, 10, 20, 21] {
        assert_eq!(
            split_at(&before, "voix", at),
            Err(GestureError::NoBlockAtCursor)
        );
    }
}

#[test]
fn delete_leaves_other_blocks_in_place_and_releases_last_source() {
    let before = two_blocks();
    let after = delete_block(&before, "voix", "a").unwrap();
    assert_eq!(spans(&after, 0), [(10, 4, 14)]);
    assert_eq!(after.length, 20);
    assert_eq!(
        delete_block(&after, "voix", "a"),
        Err(GestureError::UnknownBlock)
    );
    let after = delete_block(&after, "voix", "b").unwrap();
    assert!(after.sources.is_empty());
    assert_eq!(after.length, 0);
}

#[test]
fn move_supports_track_changes_and_refuses_exact_overlap_atomically() {
    let before = track(&two_blocks(), "fixe");
    let before = set_follow_time(&before, "fixe", false).unwrap();
    let snapshot = before.clone();
    assert!(matches!(
        move_block(&before, "voix", "a", "voix", 2),
        Err(GestureError::InvalidRecipe(RecipeError::Overlap { .. }))
    ));
    assert_eq!(before, snapshot);
    let after = move_block(&before, "voix", "a", "fixe", 14).unwrap();
    assert_eq!(spans(&after, 0), [(10, 4, 14)]);
    assert_eq!(spans(&after, 1), [(14, 7, 17)]);
    assert_eq!(after.length, 24);
    assert!(!after.tracks[1].follow_time);
}

#[test]
fn drag_stops_at_neighbor_and_finds_a_later_gap() {
    let before = track(&Recipe::empty(), "dest");
    let before = track(&before, "origine");
    let before = put(&before, "origine", "drag", (0, 5), Placement::Append);
    let before = put(&before, "dest", "a", (10, 20), Placement::Overwrite(7));
    let before = put(&before, "dest", "b", (20, 30), Placement::Overwrite(20));
    for (at, expected) in [(4, 2), (8, 2), (18, 30), (28, 30), (40, 40)] {
        let after = drag_block(&before, "origine", "drag", "dest", DropPosition::Free(at)).unwrap();
        assert_eq!(
            after.tracks[0]
                .blocks
                .iter()
                .find(|b| b.id == "drag")
                .unwrap()
                .at,
            expected
        );
    }
    let after = drag_block(
        &before,
        "origine",
        "drag",
        "dest",
        DropPosition::Overwrite(9),
    )
    .unwrap();
    assert_eq!(
        spans(&after, 0),
        [(7, 10, 12), (9, 0, 5), (14, 17, 20), (20, 20, 30)]
    );
    assert_eq!(after.length, before.length);
    let dropped = put(&before, "dest", "copie", (0, 5), Placement::Drop(8));
    assert_eq!(dropped.tracks[0].blocks[0].at, 2);
}

#[test]
fn selected_blocks_translate_together_across_tracks() {
    let before = track(&two_blocks(), "musique");
    let before = put(&before, "musique", "c", (20, 30), Placement::Overwrite(10));
    let before = add_marker(&before, 10).unwrap();
    let after = move_blocks(&before, &["b", "c"], 3).unwrap();
    assert_eq!(spans(&after, 0), [(0, 7, 17), (13, 4, 14)]);
    assert_eq!(spans(&after, 1), [(13, 20, 30)]);
    assert_eq!(after.markers, [10]);
    assert_eq!(
        move_blocks(&before, &["a"], -1),
        Err(GestureError::FrameOverflow)
    );
    assert_eq!(
        move_blocks(&before, &["b", "absent"], 3),
        Err(GestureError::UnknownBlock)
    );
    assert_eq!(
        move_blocks(&before, &[], 0),
        Err(GestureError::EmptySelection)
    );
}

#[test]
fn trim_at_zero_leaves_a_gap_and_both_edges_can_use_source_margins() {
    let before = two_blocks();
    let trimmed = trim_start(&before, "voix", "a", 3).unwrap();
    assert_eq!(spans(&trimmed, 0), [(3, 10, 17), (10, 4, 14)]);
    assert_eq!(trim_start(&trimmed, "voix", "a", 0).unwrap(), before);
    let shorter = trim_end(&trimmed, "voix", "a", 8).unwrap();
    assert_eq!(spans(&shorter, 0), [(3, 10, 15), (10, 4, 14)]);
    assert_eq!(trim_end(&shorter, "voix", "a", 10).unwrap(), trimmed);
    assert!(matches!(
        trim_start(&before, "voix", "b", 5),
        Err(GestureError::InvalidRecipe(RecipeError::BeyondSource(_)))
    ));
    assert!(matches!(
        trim_end(&trimmed, "voix", "a", 11),
        Err(GestureError::InvalidRecipe(RecipeError::Overlap { .. }))
    ));
    assert!(matches!(
        trim_end(&before, "voix", "b", 100_007),
        Err(GestureError::InvalidRecipe(RecipeError::BeyondSource(_)))
    ));
    assert_eq!(
        trim_start(&before, "voix", "a", 10),
        Err(GestureError::InvalidRange)
    );
    assert_eq!(
        trim_end(&before, "voix", "b", 10),
        Err(GestureError::InvalidRange)
    );
}

#[test]
fn close_initial_and_internal_gaps_on_one_track_only() {
    let before = track(&two_blocks(), "effets");
    let before = put(&before, "effets", "f", (0, 25), Placement::Append);
    let before = add_marker(&before, 12).unwrap();
    let before = trim_start(&before, "voix", "a", 3).unwrap();
    let before = trim_end(&before, "voix", "a", 7).unwrap();
    let after = close_gap(&before, "voix", 0).unwrap();
    assert_eq!(spans(&after, 0), [(0, 10, 14), (7, 4, 14)]);
    let after = close_gap(&after, "voix", 4).unwrap();
    assert_eq!(spans(&after, 0), [(0, 10, 14), (4, 4, 14)]);
    assert_eq!(after.tracks[1], before.tracks[1]);
    assert_eq!(after.markers, [12]);
    assert_eq!(close_gap(&after, "voix", 14), Err(GestureError::NoGap));
    assert_eq!(close_gap(&after, "voix", 4), Err(GestureError::NoGap));
}

#[test]
fn clipboard_can_restore_a_pruned_source_and_individual_envelopes() {
    let before = set_block_gain(&two_blocks(), "voix", "a", -3.1).unwrap();
    let before = set_fade(&before, "voix", "a", Fade::In, Some(5)).unwrap();
    let before = set_crossfade(&before, "voix", "b", 4).unwrap();
    let clip = copy_block(&before, "voix", "a").unwrap();
    let right = copy_block(&before, "voix", "b").unwrap();
    let empty = cut_range(&before, 0, 20).unwrap();
    let after = paste_block(&empty, "voix", "new", &clip, Placement::Append).unwrap();
    let after = paste_block(&after, "voix", "new2", &right, Placement::Append).unwrap();
    assert_eq!(after.sources, before.sources);
    assert_eq!(spans(&after, 0), spans(&before, 0));
    let blocks = &after.tracks[0].blocks;
    assert_eq!((blocks[0].gain_db, blocks[0].fade_in), (-3.1, 5));
    assert_eq!(blocks[1].crossfade_in, 0);
    assert_eq!(
        copy_block(&before, "voix", "absent"),
        Err(GestureError::UnknownBlock)
    );
}

/// Son `file` inscrit sous l'identifiant `id` que l'interface lui donne (`source-N`, premier libre).
fn sound(id: &str, file: &str) -> Source {
    Source {
        id: id.into(),
        path: format!("/m/{file}.flac"),
        ..synthetic_source(id, 48_000, 2, 50_000)
    }
}

fn whole(recipe: &Recipe, id: &str, source: &Source, placement: Placement) -> Recipe {
    place(recipe, "voix", id, source, 0, source.length, placement).unwrap()
}

#[test]
fn a_cut_block_pastes_back_after_its_source_id_went_to_another_sound() {
    // A posé, coupé (sa source quitte la recette), C posé : l'interface lui redonne `source-1`.
    let before = whole(
        &track(&Recipe::empty(), "voix"),
        "a",
        &sound("source-1", "a"),
        Placement::Append,
    );
    let clip = copy_block(&before, "voix", "a").unwrap();
    let cut = delete_block(&before, "voix", "a").unwrap();
    assert!(cut.sources.is_empty());
    let with_c = whole(&cut, "c", &sound("source-1", "c"), Placement::Append);
    let after = paste_block(&with_c, "voix", "a2", &clip, Placement::Append).unwrap();
    let paths: Vec<_> = after
        .sources
        .iter()
        .map(|s| (s.id.as_str(), s.path.as_str()))
        .collect();
    assert_eq!(
        paths,
        [("source-1", "/m/c.flac"), ("source-2", "/m/a.flac")]
    );
    let blocks = &after.tracks[0].blocks;
    assert_eq!(
        (blocks[1].id.as_str(), blocks[1].source_id.as_str()),
        ("a2", "source-2")
    );
    assert_eq!(blocks[1].at, blocks[0].duration());
    // Même règle pour une pose (E, W, D, glisser) qui reprendrait l'identifiant périmé.
    let placed = whole(&with_c, "a3", &clip.source, Placement::Append);
    assert_eq!(placed.sources, after.sources);
    // La règle gardée : un même fichier n'a qu'une forme dans le montage, quel que soit l'identifiant.
    let mut changed = clip.source.clone();
    changed.identity.sha256 = "f".repeat(64);
    assert_eq!(
        paste_block(
            &after,
            "voix",
            "a4",
            &blocks::Clip {
                source: changed,
                block: clip.block.clone()
            },
            Placement::Append
        ),
        Err(GestureError::SourceConflict)
    );
}

#[test]
fn a_cut_group_pastes_back_after_its_source_ids_went_to_another_sound() {
    // A, puis B inséré avant A (W) ; les deux coupés ; C posé ; le groupe collé dans C (occupé) puis après C.
    let recipe = whole(
        &track(&Recipe::empty(), "voix"),
        "a",
        &sound("source-1", "a"),
        Placement::Append,
    );
    let recipe = whole(&recipe, "b", &sound("source-2", "b"), Placement::Insert(0));
    let length = recipe.tracks[0].blocks[0].duration();
    let entries: Vec<_> = ["b", "a"]
        .iter()
        .enumerate()
        .map(|(i, id)| blocks::PasteEntry {
            track: "voix".into(),
            id: format!("{id}2"),
            clip: copy_block(&recipe, "voix", id).unwrap(),
            offset: i as u64 * length,
            crossfade_in: 0,
        })
        .collect();
    let cut = delete_block(&delete_block(&recipe, "voix", "a").unwrap(), "voix", "b").unwrap();
    let with_c = whole(&cut, "c", &sound("source-1", "c"), Placement::Append);
    for at in [length / 2, length] {
        let after = blocks::insert_paste_group(&with_c, at, &entries).unwrap();
        let mut paths: Vec<_> = after.sources.iter().map(|s| s.path.as_str()).collect();
        paths.sort_unstable();
        assert_eq!(paths, ["/m/a.flac", "/m/b.flac", "/m/c.flac"]);
        let ids: HashSet<_> = after.sources.iter().map(|s| s.id.as_str()).collect();
        assert_eq!(ids.len(), 3);
        let a = after.tracks[0]
            .blocks
            .iter()
            .find(|b| b.id == "a2")
            .unwrap();
        let a_source = after.sources.iter().find(|s| s.id == a.source_id).unwrap();
        assert_eq!(a_source.path, "/m/a.flac");
    }
}

#[test]
fn simple_fades_default_to_one_second_and_share_the_block_duration() {
    let before = track(&Recipe::empty(), "voix");
    let before = put(&before, "voix", "a", (0, 65_000), Placement::Append);
    let after = set_fade(&before, "voix", "a", Fade::In, None).unwrap();
    let after = set_fade(&after, "voix", "a", Fade::Out, None).unwrap();
    let block = &after.tracks[0].blocks[0];
    assert_eq!(DEFAULT_FADE, u64::from(TIMELINE_RATE));
    assert_eq!((block.fade_in, block.fade_out), (44_100, 20_900));
    let shortened = trim_end(&after, "voix", "a", 12).unwrap();
    let block = &shortened.tracks[0].blocks[0];
    assert_eq!((block.fade_in, block.fade_out), (12, 0));
    let reset = set_fade(&after, "voix", "a", Fade::In, Some(0)).unwrap();
    let saturated = set_fade(&reset, "voix", "a", Fade::Out, Some(u64::MAX)).unwrap();
    let block = &saturated.tracks[0].blocks[0];
    assert_eq!((block.fade_in, block.fade_out), (0, 65_000));
    assert_eq!(
        set_fade(&before, "voix", "absent", Fade::In, None),
        Err(GestureError::UnknownBlock)
    );
}

#[test]
fn centered_crossfade_respects_margins_and_refuses_missing_junctions() {
    let before = add_marker(&two_blocks(), 10).unwrap();
    let after = set_crossfade(&before, "voix", "b", u64::MAX).unwrap();
    assert_eq!(after.tracks[0].blocks[1].crossfade_in, 9); // quatre avant, cinq après
    assert_eq!(after.length, before.length);
    assert_eq!(after.markers, before.markers);
    assert_eq!(spans(&after, 0), spans(&before, 0));
    assert_eq!(set_crossfade(&after, "voix", "b", 0).unwrap(), before);
    assert_eq!(
        set_crossfade(&before, "voix", "a", 1),
        Err(GestureError::NoAdjacentBlock)
    );
    let gap = move_block(&before, "voix", "b", "voix", 11).unwrap();
    assert_eq!(
        set_crossfade(&gap, "voix", "b", 1),
        Err(GestureError::NoAdjacentBlock)
    );

    let start = put(&before, "voix", "c", (0, 10), Placement::Append);
    assert_eq!(set_crossfade(&start, "voix", "c", 12).unwrap(), start);
    let beyond = track(&Recipe::empty(), "voix");
    let beyond = put(&beyond, "voix", "a", (99_990, 100_000), Placement::Append);
    let beyond = put(&beyond, "voix", "b", (20, 30), Placement::Append);
    assert_eq!(set_crossfade(&beyond, "voix", "b", 12).unwrap(), beyond);
}

#[test]
fn crossfade_budget_accounts_for_short_blocks_and_other_fades() {
    let before = two_blocks();
    let before = put(&before, "voix", "c", (20, 30), Placement::Append);
    let before = set_fade(&before, "voix", "a", Fade::In, Some(9)).unwrap();
    let before = set_fade(&before, "voix", "c", Fade::Out, Some(8)).unwrap();
    let before = trim_end(&before, "voix", "b", 17).unwrap();
    let before = move_block(&before, "voix", "c", "voix", 17).unwrap();
    let after = set_crossfade(&before, "voix", "c", u64::MAX).unwrap();
    assert_eq!(after.tracks[0].blocks[2].crossfade_in, 4);
    let after = set_crossfade(&after, "voix", "b", u64::MAX).unwrap();
    assert_eq!(after.tracks[0].blocks[1].crossfade_in, 3);
    // Attente changée (Q1) : un fondu simple sur un bord à fondu enchaîné est refusé.
    for (block, side) in [("b", Fade::Out), ("c", Fade::In), ("b", Fade::In)] {
        assert_eq!(
            set_fade(&after, "voix", block, side, Some(4)),
            Err(GestureError::FadeOnCrossfade)
        );
    }

    // Attente changée (Q1) : le fondu enchaîné remplace les fondus simples de la jonction.
    let before = set_fade(&before, "voix", "a", Fade::Out, Some(1)).unwrap();
    assert_eq!(crossfade_max(&before, "voix", "b"), Ok(3));
    let after = set_crossfade(&before, "voix", "b", 4).unwrap();
    let blocks = &after.tracks[0].blocks;
    assert_eq!((blocks[0].fade_in, blocks[0].fade_out), (9, 0));
    assert_eq!(blocks[1].crossfade_in, 3);
}

#[test]
fn crossfade_replaces_junction_fades_and_exposes_its_limit() {
    let before = track(&Recipe::empty(), "voix");
    let before = put(&before, "voix", "a", (100, 200), Placement::Append);
    let before = put(&before, "voix", "b", (300, 400), Placement::Append);
    let before = set_fade(&before, "voix", "a", Fade::In, Some(10)).unwrap();
    let before = set_fade(&before, "voix", "a", Fade::Out, Some(30)).unwrap();
    let before = set_fade(&before, "voix", "b", Fade::In, Some(20)).unwrap();
    let before = set_fade(&before, "voix", "b", Fade::Out, Some(15)).unwrap();
    // Avant : 90 (a) ; après : marge source de a 99 800, place dans b 85 -> 2 x 85.
    assert_eq!(crossfade_max(&before, "voix", "b"), Ok(170));
    let after = set_crossfade(&before, "voix", "b", 40).unwrap();
    let (a, b) = (&after.tracks[0].blocks[0], &after.tracks[0].blocks[1]);
    assert_eq!((a.fade_in, a.fade_out), (10, 0));
    assert_eq!((b.fade_in, b.fade_out, b.crossfade_in), (0, 15, 40));
    // Une durée nulle ne retire rien : c'est une simple jonction.
    assert_eq!(set_crossfade(&before, "voix", "b", 0).unwrap(), before);
    assert_eq!(
        crossfade_max(&before, "voix", "a"),
        Err(GestureError::NoAdjacentBlock)
    );
    assert_eq!(
        crossfade_max(&before, "voix", "absent"),
        Err(GestureError::UnknownBlock)
    );
    // Bloc au début de son fichier : aucune marge, limite nulle.
    let start = put(&before, "voix", "c", (0, 10), Placement::Append);
    assert_eq!(crossfade_max(&start, "voix", "c"), Ok(0));
}

#[test]
fn structural_edits_preserve_only_surviving_crossfade_junctions() {
    let before = set_crossfade(&two_blocks(), "voix", "b", 8).unwrap();
    let split = split_at(&before, "voix", 9).unwrap();
    assert_eq!(split.tracks[0].blocks[2].crossfade_in, 3);
    let shifted = move_blocks(&before, &["a", "b"], 5).unwrap();
    assert_eq!(shifted.tracks[0].blocks[1].crossfade_in, 8);
    let separated = put(&before, "voix", "new", (20, 21), Placement::Insert(10));
    assert_eq!(separated.tracks[0].blocks[2].crossfade_in, 0);
    let trimmed = trim_end(&before, "voix", "a", 9).unwrap();
    assert_eq!(trimmed.tracks[0].blocks[1].crossfade_in, 0);
    let overwritten = put(&before, "voix", "new", (20, 30), Placement::Overwrite(0));
    assert_eq!(overwritten.tracks[0].blocks[1].crossfade_in, 0);
}

#[test]
fn gain_defaults_reset_and_reject_out_of_range_or_nonfinite_values() {
    let before = two_blocks();
    assert_eq!(before.tracks[0].gain_db, 0.0);
    assert_eq!(before.tracks[0].blocks[0].gain_db, 0.0);
    let after = set_block_gain(&before, "voix", "a", -3.1).unwrap();
    let after = set_track_gain(&after, "voix", 2.0).unwrap();
    assert_eq!(after.tracks[0].gain_db, 2.0);
    assert_eq!(after.tracks[0].blocks[0].gain_db, -3.1);
    let after = set_block_gain(&after, "voix", "a", 0.0).unwrap();
    assert_eq!(set_track_gain(&after, "voix", 0.0).unwrap(), before);
    for invalid in [f64::NAN, f64::NEG_INFINITY, 24.1, -120.1] {
        assert_eq!(
            set_block_gain(&before, "voix", "a", invalid),
            Err(RecipeError::InvalidGain { owner: "a".into() }.into())
        );
        assert_eq!(
            set_track_gain(&before, "voix", invalid),
            Err(RecipeError::InvalidGain {
                owner: "voix".into()
            }
            .into())
        );
    }
}

#[test]
fn track_limit_is_applied_to_additions_and_removal_prunes_owned_sound() {
    let before = two_blocks();
    assert!(before.tracks[0].follow_time);
    let before = track(&track(&track(&before, "p2"), "p3"), "p4");
    assert_eq!(add_track(&before, "e"), Err(GestureError::TrackLimit));
    assert_eq!(
        remove_track(&before, "absente"),
        Err(GestureError::UnknownTrack)
    );
    assert_eq!(
        set_follow_time(&before, "absente", false),
        Err(GestureError::UnknownTrack)
    );
    let after = remove_track(&before, "voix").unwrap();
    assert!(after.sources.is_empty());
    assert_eq!(after.length, 0);
    assert_eq!(
        after
            .tracks
            .iter()
            .map(|t| t.id.as_str())
            .collect::<Vec<_>>(),
        ["p2", "p3", "p4"]
    );
    let after = add_track(&after, "e").unwrap();
    assert!(after.tracks[3].follow_time);
    let after = set_follow_time(&after, "e", false).unwrap();
    assert!(!after.tracks[3].follow_time);
}

#[test]
fn markers_are_sorted_unique_and_bounded() {
    let before = two_blocks();
    let after = add_marker(&before, 20).unwrap();
    let after = add_marker(&after, 0).unwrap();
    assert_eq!(after.markers, [0, 20]);
    assert_eq!(add_marker(&after, 20).unwrap(), after);
    assert_eq!(add_marker(&after, 21), Err(GestureError::InvalidRange));
    assert_eq!(remove_marker(&after, 15), Err(GestureError::NoMarker));
    assert_eq!(remove_marker(&after, 20).unwrap().markers, [0]);
}

#[test]
fn extract_rebases_all_tracks_and_keeps_silence_and_source_margins() {
    let before = track(&two_blocks(), "fixe");
    let before = put(&before, "fixe", "c", (20, 30), Placement::Overwrite(10));
    let mut before = set_follow_time(&before, "fixe", false).unwrap();
    before.length = 30;
    before.markers = vec![7, 8, 10, 24, 25];
    let after = extract(&before, 8, 25).unwrap();
    assert_eq!(spans(&after, 0), [(0, 15, 17), (2, 4, 14)]);
    assert_eq!(spans(&after, 1), [(2, 20, 30)]);
    assert_eq!(after.length, 17);
    assert_eq!(after.content_end(), 12);
    assert_eq!(after.markers, [0, 2, 16]);
    assert_eq!(after.sources, before.sources);
    assert!(!after.tracks[1].follow_time);
    let longer = trim_end(&after, "voix", "b", 14).unwrap();
    assert_eq!(longer.length, 17);
    let silence = extract(&before, 26, 30).unwrap();
    assert_eq!(silence.length, 4);
    assert!(silence.sources.is_empty());
    assert_eq!(silence.content_end(), 0);
    assert_eq!(extract(&before, 12, 2), Err(GestureError::InvalidRange));
}

#[test]
fn exact_integer_limit_and_oversized_inputs_are_safe() {
    let max = MAX_JS_SAFE_INTEGER;
    let before = track(&Recipe::empty(), "voix");
    let src = synthetic_source("long", TIMELINE_RATE, 2, max);
    let before = place(
        &before,
        "voix",
        "a",
        &src,
        max - 2,
        max,
        Placement::Overwrite(max - 2),
    )
    .unwrap();
    let before = add_marker(&before, max).unwrap();
    assert_eq!(before.length, max);
    assert_eq!(
        place(&before, "voix", "b", &src, 0, 1, Placement::Insert(0)),
        Err(GestureError::FrameOverflow)
    );
    assert_eq!(
        place(&before, "voix", "b", &src, 0, 1, Placement::Append),
        Err(GestureError::FrameOverflow)
    );
    assert_eq!(
        move_block(&before, "voix", "a", "voix", u64::MAX),
        Err(GestureError::FrameOverflow)
    );
    assert_eq!(
        trim_end(&before, "voix", "a", u64::MAX),
        Err(GestureError::FrameOverflow)
    );
    let cut = cut_range(&before, max - 1, max).unwrap();
    assert_eq!(cut.length, max - 1);
    assert_eq!(cut.markers, [max - 1]);
    let split = split_at(&before, "voix", max - 1).unwrap();
    assert_eq!(
        spans(&split, 0),
        [(max - 2, max - 2, max - 1), (max - 1, max - 1, max)]
    );
    assert_eq!(extract(&before, max - 1, max).unwrap().length, 1);
}

#[test]
fn gestures_reject_invalid_input_before_using_its_frames() {
    let mut invalid = two_blocks();
    invalid.tracks[0].blocks[0].at = u64::MAX;
    assert!(matches!(
        cut_range(&invalid, 0, 1),
        Err(GestureError::InvalidRecipe(
            RecipeError::ValueTooLarge { .. }
        ))
    ));
}

#[test]
fn free_drop_matches_shared_preview_fixture() {
    #[derive(serde::Deserialize)]
    struct Case {
        name: String,
        blocks: Vec<Block>,
        at: u64,
        duration: u64,
        expected: u64,
    }
    #[derive(serde::Deserialize)]
    struct Fixture {
        cases: Vec<Case>,
    }
    // Source d'origine : git show 58d7582a:src-tauri/src/services/audio_workshop/gestures/{blocks,tests}.rs.
    let fixture: Fixture = serde_json::from_str(include_str!(
        "../../../../../scripts/fixtures/audio-workshop/free-drop.json"
    ))
    .unwrap();
    for case in fixture.cases {
        let mut blocks = case.blocks;
        // Même préparation que edit(), y compris la recette v1 non triée.
        blocks.sort_by_key(|block| block.at);
        assert_eq!(
            super::blocks::free_drop(&blocks, case.at, case.duration).unwrap(),
            case.expected,
            "{}",
            case.name
        );
    }
}

#[test]
fn nested_extract_accumulates_skips_and_editing_resets_only_one_edge() {
    let base = two_blocks();
    assert!(!base.to_json().unwrap().contains("Skip"));
    let r = set_fade(&base, "voix", "a", Fade::In, Some(4)).unwrap();
    let r = set_fade(&r, "voix", "a", Fade::Out, Some(4)).unwrap();
    let r = extract(&r, 1, 9).unwrap();
    let r = extract(&r, 1, 7).unwrap();
    let b = &r.tracks[0].blocks[0];
    assert_eq!(
        (b.fade_in, b.fade_in_skip, b.fade_out, b.fade_out_skip),
        (4, Some(2), 4, Some(2))
    );
    assert_eq!(Recipe::from_json(&r.to_json().unwrap()).unwrap(), r);
    let r = set_fade(&r, "voix", "a", Fade::In, Some(1)).unwrap();
    let b = &r.tracks[0].blocks[0];
    assert_eq!((b.fade_in_skip, b.fade_out_skip), (None, Some(2)));
    let mut r = set_fade(&r, "voix", "a", Fade::Out, Some(0)).unwrap();
    assert!(!r.to_json().unwrap().contains("Skip"));
    r.tracks[0].blocks[0].fade_out_skip = Some(1);
    assert!(matches!(r.validate(), Err(RecipeError::InvalidFade(_))));
}
