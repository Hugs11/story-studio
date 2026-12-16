use std::collections::HashMap;
use std::convert::Infallible;
use std::ops::Range;

use super::super::gestures::blocks::split_at;
use super::super::profile::v1_quantize_frames;
use super::super::recipe::{Block, Recipe, Source, Track};
use super::super::tests::synthetic_source;
use super::mix::{FrameProvider, Mixer, CHUNK_FRAMES};

pub(super) fn source(id: &str, channels: u16, length: u64) -> Source {
    Source {
        path: id.into(),
        ..synthetic_source(id, 44_100, channels, length)
    }
}

pub(super) fn block(id: &str, source_id: &str, at: u64, range: Range<u64>) -> Block {
    Block {
        id: id.into(),
        source_id: source_id.into(),
        source_in: range.start,
        source_out: range.end,
        at,
        gain_db: 0.0,
        fade_in: 0,
        fade_out: 0,
        fade_in_skip: None,
        fade_out_skip: None,
        crossfade_in: 0,
    }
}

pub(super) fn track(id: &str, blocks: Vec<Block>) -> Track {
    Track {
        id: id.into(),
        gain_db: 0.0,
        follow_time: true,
        blocks,
    }
}

struct Pcm<'a>(HashMap<&'a str, &'a [f32]>);

impl FrameProvider for Pcm<'_> {
    type Error = Infallible;

    fn read_frames(
        &mut self,
        _block_id: &str,
        source: &Source,
        first: u64,
        samples: &mut [f32],
        _last: bool,
    ) -> Result<(), Self::Error> {
        let start = first as usize * usize::from(source.channels.min(2));
        samples.copy_from_slice(&self.0[source.id.as_str()][start..start + samples.len()]);
        Ok(())
    }
}

fn render(
    mixer: &Mixer<'_>,
    pcm: &mut impl FrameProvider<Error = Infallible>,
    range: Range<u64>,
) -> (Vec<f32>, u64) {
    let length = range.end - range.start;
    let mut window = mixer.window(range).unwrap();
    let mut rendered = Vec::new();
    let mut output = Vec::new();
    let mut clipped = 0;
    while let Some(chunk) = window.next_chunk(pcm, &mut output).unwrap() {
        assert!(chunk.frames <= CHUNK_FRAMES as u64);
        assert_eq!(output.len(), chunk.frames as usize * mixer.channels());
        rendered.extend_from_slice(&output);
        clipped += chunk.clipped_samples;
    }
    assert_eq!(rendered.len(), length as usize * mixer.channels());
    (rendered, clipped)
}

#[test]
fn position_gaps_and_explicit_end_are_sample_exact() {
    let recipe = Recipe {
        length: 10,
        sources: vec![source("s", 1, 4)],
        tracks: vec![track(
            "track",
            vec![block("b", "s", 6, 3..4), block("a", "s", 2, 1..2)],
        )],
        ..Recipe::empty()
    };
    let mut pcm = Pcm(HashMap::from([("s", [0.0, 0.25, 0.0, -0.5].as_slice())]));
    assert_eq!(
        render(&Mixer::new(&recipe).unwrap(), &mut pcm, 0..10),
        (vec![0.0, 0.0, 0.25, 0.0, 0.0, 0.0, -0.5, 0.0, 0.0, 0.0], 0)
    );
}

#[test]
fn mono_is_copied_to_stereo_and_tracks_add_with_both_gains() {
    let mut mono = track("mono-track", vec![block("a", "mono", 1, 0..1)]);
    mono.gain_db = 12.0;
    mono.blocks[0].gain_db = 8.0;
    let recipe = Recipe {
        length: 3,
        sources: vec![source("mono", 1, 1), source("stereo", 2, 1)],
        tracks: vec![
            mono,
            track("stereo-track", vec![block("b", "stereo", 1, 0..1)]),
        ],
        ..Recipe::empty()
    };
    let mut pcm = Pcm(HashMap::from([
        ("mono", [0.0625].as_slice()),
        ("stereo", [0.125, -0.25].as_slice()),
    ]));
    let mixer = Mixer::new(&recipe).unwrap();
    assert_eq!(mixer.channels(), 2);
    assert_eq!(
        render(&mixer, &mut pcm, 0..3),
        (vec![0.0, 0.0, 0.75, 0.375, 0.0, 0.0], 0)
    );
}

#[test]
fn linear_fades_reach_endpoints_and_midpoint() {
    let mut a = block("a", "s", 0, 0..8);
    a.fade_in = 3;
    a.fade_out = 3;
    let recipe = Recipe {
        length: 8,
        sources: vec![source("s", 1, 8)],
        tracks: vec![track("track", vec![a])],
        ..Recipe::empty()
    };
    let mut pcm = Pcm(HashMap::from([("s", [0.5; 8].as_slice())]));
    assert_eq!(
        render(&Mixer::new(&recipe).unwrap(), &mut pcm, 0..8),
        (vec![0.0, 0.25, 0.5, 0.5, 0.5, 0.5, 0.25, 0.0], 0)
    );
}

#[test]
fn declick_is_bounded_and_preserves_continuous_join() {
    let recipe = Recipe {
        length: 1008,
        sources: vec![source("s", 1, 1008)],
        tracks: vec![track(
            "track",
            vec![block("a", "s", 0, 0..8), block("b", "s", 8, 8..1008)],
        )],
        ..Recipe::empty()
    };
    let mut pcm = Pcm(HashMap::from([("s", [0.5; 1008].as_slice())]));
    let mixer = Mixer::new(&recipe).unwrap();
    assert_eq!(
        render(&mixer, &mut pcm, 0..10).0,
        [0, 1, 2, 3, 4, 5, 6, 7, 8, 9].map(|i| i as f32 / 880.0)
    );
    assert_eq!(
        render(&mixer, &mut pcm, 566..570).0,
        [0.5, 0.5, 439.0 / 880.0, 438.0 / 880.0]
    );
    assert_eq!(render(&mixer, &mut pcm, 1006..1008).0, [1.0 / 880.0, 0.0]);

    let mut changed = recipe.clone();
    changed.tracks[0].blocks[1].gain_db = -20.0;
    let mixer = Mixer::new(&changed).unwrap();
    assert_eq!(render(&mixer, &mut pcm, 7..9).0, [0.0, 0.0]);
}

#[test]
fn splitting_continuous_audio_preserves_every_sample_bit() {
    for duration in [2, 3, 17, 441, 882, 1008, CHUNK_FRAMES as u64 + 3] {
        let at = 5;
        let recipe = Recipe {
            length: at + duration + 4,
            sources: vec![source("s", 2, duration + 7)],
            tracks: vec![track("track", vec![block("a", "s", at, 7..7 + duration)])],
            ..Recipe::empty()
        };
        let stereo = (0..(duration + 7) * 2)
            .map(|i| ((i % 29) as f32 - 14.0) / 32.0)
            .collect::<Vec<_>>();
        let mut pcm = Pcm(HashMap::from([("s", stereo.as_slice())]));
        let whole = render(&Mixer::new(&recipe).unwrap(), &mut pcm, 0..recipe.length).0;
        for cut in [1, 8.min(duration - 1), duration / 2, duration - 1] {
            let split = split_at(&recipe, "track", at + cut).unwrap();
            let actual = render(&Mixer::new(&split).unwrap(), &mut pcm, 0..recipe.length).0;
            assert!(
                actual
                    .iter()
                    .zip(&whole)
                    .all(|(a, b)| a.to_bits() == b.to_bits()),
                "duration {duration}, cut {cut}"
            );
        }
        if duration > 3 {
            let split = split_at(&recipe, "track", at + 1).unwrap();
            let split = split_at(&split, "track", at + duration - 1).unwrap();
            let actual = render(&Mixer::new(&split).unwrap(), &mut pcm, 0..recipe.length).0;
            assert!(actual
                .iter()
                .zip(&whole)
                .all(|(a, b)| a.to_bits() == b.to_bits()));
        }
    }
}

fn crossfade_recipe(join: u64, length: u64) -> Recipe {
    let a = block("a", "left", join - 6, 0..6);
    let mut b = block("b", "right", join, 2..8);
    b.crossfade_in = length;
    Recipe {
        length: join + 8,
        sources: vec![source("left", 2, 9), source("right", 2, 8)],
        tracks: vec![track("track", vec![b, a])],
        ..Recipe::empty()
    }
}

#[test]
fn odd_crossfade_reads_both_source_margins_with_constant_power() {
    let recipe = crossfade_recipe(6, 5);
    // A vit à gauche et B à droite pour observer leurs poids séparément.
    // Les deux marges sont à 0,5, le reste à 1 sur le canal correspondant.
    let left = [
        1., 0., 1., 0., 1., 0., 1., 0., 1., 0., 1., 0., 0.5, 0., 0.5, 0., 0.5, 0.,
    ];
    let right = [
        0., 0.5, 0., 0.5, 0., 1., 0., 1., 0., 1., 0., 1., 0., 1., 0., 1.,
    ];
    let mut pcm = Pcm(HashMap::from([
        ("left", left.as_slice()),
        ("right", right.as_slice()),
    ]));
    let mixer = Mixer::new(&recipe).unwrap();
    let (whole, clipped) = render(&mixer, &mut pcm, 0..14);
    assert_eq!(clipped, 0);
    assert_eq!(&whole[8..10], &[1.0, 0.0]);
    assert!((whole[10] - 0.923_879_5).abs() < 1e-6);
    assert!((whole[11] - 0.191_341_71).abs() < 1e-6);
    assert!((whole[12] - 0.353_553_38).abs() < 1e-6);
    assert!((whole[13] - 0.707_106_77).abs() < 1e-6);
    assert_eq!(&whole[16..18], &[0.0, 1.0]);
    for (i, frame) in whole[8..18].chunks_exact(2).enumerate() {
        let a = frame[0] * if i >= 2 { 2.0 } else { 1.0 };
        let b = frame[1] * if i < 2 { 2.0 } else { 1.0 };
        assert!((a * a + b * b - 1.0).abs() < 1e-6);
    }
    assert_eq!(&whole[24..28], &[0.0; 4]);
}

#[test]
fn one_frame_crossfade_uses_equal_weights() {
    let recipe = crossfade_recipe(6, 1);
    let left = [1.0, 0.0].repeat(9);
    let right = [0.0, 1.0].repeat(8);
    let mut pcm = Pcm(HashMap::from([
        ("left", left.as_slice()),
        ("right", right.as_slice()),
    ]));
    let mixer = Mixer::new(&recipe).unwrap();
    assert_eq!(
        render(&mixer, &mut pcm, 6..7).0,
        [std::f32::consts::FRAC_1_SQRT_2; 2]
    );
}

#[test]
fn crossfade_preserves_mean_power_for_two_distinct_steady_tones() {
    let mut b = block("b", "right", 4096, 2048..6144);
    b.crossfade_in = 4096;
    let recipe = Recipe {
        length: 8192,
        sources: vec![source("left", 1, 6144), source("right", 1, 6144)],
        tracks: vec![track("track", vec![block("a", "left", 0, 0..4096), b])],
        ..Recipe::empty()
    };
    let tone = |period: f32| {
        (0..6144)
            .map(|i| 0.5 * (std::f32::consts::TAU * (i as f32 / period)).sin())
            .collect::<Vec<_>>()
    };
    let left = tone(16.0);
    let right = tone(32.0);
    let mut pcm = Pcm(HashMap::from([
        ("left", left.as_slice()),
        ("right", right.as_slice()),
    ]));
    let mixer = Mixer::new(&recipe).unwrap();
    let (join, _) = render(&mixer, &mut pcm, 2048..6144);
    let power = join.iter().map(|sample| sample * sample).sum::<f32>() / 4096.0;
    assert!((power - 0.125).abs() < 0.001, "{power}");
}

#[test]
fn windows_match_full_render_even_inside_crossfade_and_across_chunk_end() {
    let join = CHUNK_FRAMES as u64;
    let recipe = crossfade_recipe(join, 5);
    let mut pcm = Pcm(HashMap::from([
        ("left", [0.25; 18].as_slice()),
        ("right", [-0.75; 16].as_slice()),
    ]));
    let mixer = Mixer::new(&recipe).unwrap();
    let (whole, _) = render(&mixer, &mut pcm, 0..recipe.length);
    for window in [
        0..join - 2,
        join - 1..join + 1,
        join..join + 2,
        join + 1..recipe.length,
        join..join,
    ] {
        let expected = &whole[window.start as usize * 2..window.end as usize * 2];
        let actual = render(&mixer, &mut pcm, window).0;
        assert!(actual
            .iter()
            .zip(expected)
            .all(|(a, b)| a.to_bits() == b.to_bits()));
    }
}

#[test]
fn quantized_windows_match_the_full_render() {
    let join = CHUNK_FRAMES as u64;
    let recipe = crossfade_recipe(join, 5);
    let right = [0.0, -0.3125].repeat(8);
    let mut pcm = Pcm(HashMap::from([
        ("left", [0.25 / 32768.0; 18].as_slice()),
        ("right", right.as_slice()),
    ]));
    let mixer = Mixer::new(&recipe).unwrap();
    let mut quantized = |range: Range<u64>| {
        let first = range.start;
        let (samples, _) = render(&mixer, &mut pcm, range);
        v1_quantize_frames(first, mixer.channels(), &samples).collect::<Vec<_>>()
    };
    let whole = quantized(0..recipe.length);
    for range in [
        0..join,
        join - 4..join + 5,
        join - 1..join + 1,
        join..recipe.length,
        join + 4..join + 5,
    ] {
        let expected = &whole[range.start as usize * 2..range.end as usize * 2];
        assert_eq!(quantized(range.clone()), expected, "{range:?}");
    }
    assert_eq!(quantized(0..recipe.length), whole);
}

struct ConsecutivePcm<'a> {
    pcm: Pcm<'a>,
    next: HashMap<String, Option<u64>>,
}

impl FrameProvider for ConsecutivePcm<'_> {
    type Error = Infallible;

    fn read_frames(
        &mut self,
        block_id: &str,
        source: &Source,
        first: u64,
        samples: &mut [f32],
        last: bool,
    ) -> Result<(), Self::Error> {
        if let Some(next) = self.next.get(block_id) {
            assert_eq!(*next, Some(first), "{block_id}");
        }
        let frames = samples.len() / usize::from(source.channels.min(2));
        self.next.insert(
            block_id.to_owned(),
            (!last).then_some(first + frames as u64),
        );
        self.pcm.read_frames(block_id, source, first, samples, last)
    }
}

#[test]
fn ramp_windows_keep_source_offsets_across_chunk_boundary() {
    let join = CHUNK_FRAMES as u64 + 1;
    let recipe = crossfade_recipe(join, 5);
    let left = (0..9)
        .flat_map(|i| [i as f32 / 16.0, 0.0])
        .collect::<Vec<_>>();
    let right = (0..8)
        .flat_map(|i| [0.0, -(i as f32) / 8.0])
        .collect::<Vec<_>>();
    let mixer = Mixer::new(&recipe).unwrap();
    let samples = |range: Range<u64>| {
        let mut provider = ConsecutivePcm {
            pcm: Pcm(HashMap::from([
                ("left", left.as_slice()),
                ("right", right.as_slice()),
            ])),
            next: HashMap::new(),
        };
        let pcm = render(&mixer, &mut provider, range).0;
        assert!(provider.next.values().all(Option::is_none));
        pcm
    };
    let whole = samples(0..recipe.length);
    // Premier point du fondu : trame 4 de A seule. Au milieu : trame 6
    // de A et trame 2 de B, chacune pondérée par √½.
    let first = (join as usize - 2) * 2;
    assert_eq!(&whole[first..first + 2], &[0.25, 0.0]);
    assert!((whole[first + 4] - 0.265_165_03).abs() < 1e-7);
    assert!((whole[first + 5] + 0.176_776_69).abs() < 1e-7);
    for start in join - 6..=join + 8 {
        for end in start..=join + 8 {
            let expected = &whole[start as usize * 2..end as usize * 2];
            assert!(
                samples(start..end)
                    .iter()
                    .zip(expected)
                    .all(|(a, b)| a.to_bits() == b.to_bits()),
                "{start}..{end}"
            );
        }
    }
}

#[test]
fn clipping_is_per_sample_after_sum() {
    let recipe = Recipe {
        length: 1,
        sources: vec![source("a", 2, 1), source("b", 2, 1), source("c", 2, 1)],
        tracks: vec![
            track("t1", vec![block("one", "a", 0, 0..1)]),
            track("t2", vec![block("two", "b", 0, 0..1)]),
            track("t3", vec![block("three", "c", 0, 0..1)]),
        ],
        ..Recipe::empty()
    };
    let mut pcm = Pcm(HashMap::from([
        ("a", [0.75, -0.75].as_slice()),
        ("b", [0.75, -0.75].as_slice()),
        ("c", [-0.5, 0.0].as_slice()),
    ]));
    assert_eq!(
        render(&Mixer::new(&recipe).unwrap(), &mut pcm, 0..1),
        (vec![1.0, -1.0], 1)
    );
}

fn full_block_fade(fade_in: u64, fade_out: u64) -> Vec<f32> {
    let mut a = block("a", "s", 0, 0..8);
    a.fade_in = fade_in;
    a.fade_out = fade_out;
    let recipe = Recipe {
        length: 8,
        sources: vec![source("s", 1, 8)],
        tracks: vec![track("track", vec![a])],
        ..Recipe::empty()
    };
    let mut pcm = Pcm(HashMap::from([("s", [0.5; 8].as_slice())]));
    render(&Mixer::new(&recipe).unwrap(), &mut pcm, 0..8).0
}

#[test]
fn full_fade_in_still_declicks_the_end() {
    let pcm = full_block_fade(8, 0);
    assert_eq!(pcm[7], 0.0);
    assert!((pcm[6] - 1.0 / 7.0).abs() < 1e-7);
}

#[test]
fn full_fade_out_still_declicks_the_start() {
    let pcm = full_block_fade(0, 8);
    assert_eq!(pcm[0], 0.0);
    assert!((pcm[1] - 1.0 / 7.0).abs() < 1e-7);
}

#[test]
fn full_incoming_crossfade_still_declicks_the_end() {
    let mut b = block("b", "right", 8, 4..8);
    b.crossfade_in = 8;
    let recipe = Recipe {
        length: 12,
        sources: vec![source("left", 1, 12), source("right", 1, 8)],
        tracks: vec![track("track", vec![block("a", "left", 0, 0..8), b])],
        ..Recipe::empty()
    };
    let mut pcm = Pcm(HashMap::from([
        ("left", [0.0; 12].as_slice()),
        ("right", [0.5; 8].as_slice()),
    ]));
    let tail = render(&Mixer::new(&recipe).unwrap(), &mut pcm, 10..12).0;
    assert_eq!(tail[1], 0.0);
    assert!((tail[0] - 0.487_463_95).abs() < 1e-7);
}

fn faded_split_join(fade_out: u64, fade_in: u64) -> Vec<f32> {
    let mut a = block("a", "s", 0, 0..8);
    let mut b = block("b", "s", 8, 8..16);
    a.fade_out = fade_out;
    b.fade_in = fade_in;
    let recipe = Recipe {
        length: 16,
        sources: vec![source("s", 1, 16)],
        tracks: vec![track("track", vec![a, b])],
        ..Recipe::empty()
    };
    let mut pcm = Pcm(HashMap::from([("s", [0.5; 16].as_slice())]));
    render(&Mixer::new(&recipe).unwrap(), &mut pcm, 6..10).0
}

#[test]
fn fade_out_on_left_half_breaks_continuity_of_split() {
    assert_eq!(faded_split_join(4, 0), [1.0 / 6.0, 0.0, 0.0, 1.0 / 6.0]);
}

#[test]
fn fade_in_on_right_half_breaks_continuity_of_split() {
    assert_eq!(faded_split_join(0, 4), [1.0 / 6.0, 0.0, 0.0, 1.0 / 6.0]);
}

#[test]
fn nan_becomes_zero_and_opposite_infinities_can_cancel() {
    let recipe = Recipe {
        length: 3,
        sources: vec![source("s", 2, 1), source("t", 1, 1)],
        tracks: vec![
            track(
                "first",
                vec![block("a", "s", 0, 0..1), block("b", "s", 1, 0..1)],
            ),
            track(
                "second",
                vec![block("c", "t", 0, 0..1), block("d", "t", 2, 0..1)],
            ),
        ],
        ..Recipe::empty()
    };
    let mut pcm = Pcm(HashMap::from([
        ("s", [f32::NAN, f32::INFINITY].as_slice()),
        ("t", [f32::NEG_INFINITY].as_slice()),
    ]));
    assert_eq!(
        render(&Mixer::new(&recipe).unwrap(), &mut pcm, 0..3),
        (vec![-1.0, 0.0, 0.0, 1.0, -1.0, -1.0], 0)
    );
}

#[test]
fn non_finite_source_samples_are_cleaned_before_gain_and_mix() {
    let mut damaged = track("damaged", vec![block("a", "s", 0, 0..1)]);
    damaged.gain_db = -20.0;
    let recipe = Recipe {
        length: 1,
        sources: vec![source("s", 2, 1), source("t", 2, 1)],
        tracks: vec![damaged, track("valid", vec![block("b", "t", 0, 0..1)])],
        ..Recipe::empty()
    };
    let mixer = Mixer::new(&recipe).unwrap();
    let valid = [0.25, -0.25];
    for (infinite, expected) in [
        (f32::INFINITY, -0.25_f32 + 0.1),
        (f32::NEG_INFINITY, -0.25_f32 - 0.1),
    ] {
        let bad = [f32::NAN, infinite];
        let mut pcm = Pcm(HashMap::from([
            ("s", bad.as_slice()),
            ("t", valid.as_slice()),
        ]));
        assert_eq!(render(&mixer, &mut pcm, 0..1), (vec![0.25, expected], 0));
    }
}

/// L'extrait suit le montage hors des 10 ms de micro-fondu à chaque nouveau bord.
#[test]
fn extract_inside_an_explicit_fade_keeps_the_envelope_progress() {
    use super::super::gestures::time::extract;
    const SECOND: u64 = 44_100;
    let max_gap_db = |heard: &[f32], cut: &[f32]| {
        let margin = (SECOND / 100) as usize;
        (margin..heard.len() - margin)
            .map(|i| (20.0 * f64::from(cut[i] / heard[i]).log10()).abs())
            .max_by(f64::total_cmp)
            .unwrap()
    };
    let samples = vec![1.0_f32; (8 * SECOND) as usize];
    let pcm_for = || Pcm(HashMap::from([("s", samples.as_slice())]));
    let mut faded = block("a", "s", 0, 0..8 * SECOND);
    faded.fade_in = 2 * SECOND;
    let original = Recipe {
        length: 8 * SECOND,
        sources: vec![source("s", 1, 8 * SECOND)],
        tracks: vec![track("t", vec![faded])],
        ..Recipe::empty()
    };
    let part = extract(&original, SECOND, 5 * SECOND).unwrap();
    let probe = SECOND / 10; // 0,1 s dans l'extrait, 1,1 s dans le montage
    let (heard, _) = render(
        &Mixer::new(&original).unwrap(),
        &mut pcm_for(),
        SECOND..5 * SECOND,
    );
    let (cut, _) = render(&Mixer::new(&part).unwrap(), &mut pcm_for(), 0..4 * SECOND);
    let at = probe as usize;
    assert!((heard[at] - 0.55).abs() < 0.01, "montage : {}", heard[at]);
    let entry = max_gap_db(&heard, &cut);

    // Symétrique : fondu de sortie de 2 s sur [6 s, 8 s), extrait [3 s, 7 s).
    let mut faded = block("a", "s", 0, 0..8 * SECOND);
    faded.fade_out = 2 * SECOND;
    let original = Recipe {
        tracks: vec![track("t", vec![faded])],
        ..original
    };
    let part = extract(&original, 3 * SECOND, 7 * SECOND).unwrap();
    let (heard, _) = render(
        &Mixer::new(&original).unwrap(),
        &mut pcm_for(),
        3 * SECOND..7 * SECOND,
    );
    let (cut, _) = render(&Mixer::new(&part).unwrap(), &mut pcm_for(), 0..4 * SECOND);
    let at = (4 * SECOND - probe) as usize; // 0,1 s avant la fin de l'extrait
    assert!((heard[at] - 0.55).abs() < 0.01, "montage : {}", heard[at]);
    let exit = max_gap_db(&heard, &cut);
    assert!(
        entry <= 0.5 && exit <= 0.5,
        "écart maximal en entrée {entry:.2} dB, en sortie {exit:.2} dB"
    );
}

#[test]
fn started_fades_match_the_original_outside_the_new_edge_declicks() {
    let mut b = block("a", "s", 0, 0..8000);
    b.fade_in = 2000;
    b.fade_out = 2000;
    let recipe = Recipe {
        length: 8000,
        sources: vec![source("s", 1, 8000)],
        tracks: vec![track("t", vec![b])],
        ..Recipe::empty()
    };
    let part = super::super::gestures::time::extract(&recipe, 1000, 7000).unwrap();
    let samples = vec![1.0; 8000];
    let mut pcm = Pcm(HashMap::from([("s", samples.as_slice())]));
    let (heard, _) = render(&Mixer::new(&recipe).unwrap(), &mut pcm, 1000..7000);
    let (cut, _) = render(&Mixer::new(&part).unwrap(), &mut pcm, 0..6000);
    let margin = 441; // 10 ms à chaque nouveau bord
    assert_eq!(heard[margin..6000 - margin], cut[margin..6000 - margin]);
    for i in 0..margin {
        let weight = i as f32 / 440.0;
        assert_eq!(cut[i], heard[i] * weight);
        assert_eq!(cut[5999 - i], heard[5999 - i] * weight);
    }
}

fn check_gain_after_split(entry: bool) {
    let mut b = block("a", "s", 0, 0..88200);
    if entry {
        b.fade_in = 88200;
    } else {
        b.fade_out = 88200;
    }
    let recipe = Recipe {
        length: 88200,
        sources: vec![source("s", 1, 88200)],
        tracks: vec![track("t", vec![b])],
        ..Recipe::empty()
    };
    let mut split = split_at(&recipe, "t", 44100).unwrap();
    split.tracks[0].blocks[1].gain_db = -6.0;
    let samples = vec![1.0; 88200];
    let mut pcm = Pcm(HashMap::from([("s", samples.as_slice())]));
    let edge = render(&Mixer::new(&split).unwrap(), &mut pcm, 43659..44541).0;
    assert_eq!(&edge[440..442], &[0.0, 0.0]);
    assert!(edge[0] > 0.49 && edge[881] > 0.24);
    assert!(edge.windows(2).all(|p| (p[1] - p[0]).abs() <= 0.51 / 440.0));
}

#[test]
fn gain_after_split_inside_fade_in_declicks_both_edges() {
    check_gain_after_split(true);
}

#[test]
fn gain_after_split_inside_fade_out_declicks_both_edges() {
    check_gain_after_split(false);
}

#[test]
fn splitting_inside_ramp_preserves_pcm() {
    for entry in [true, false] {
        let mut b = block("a", "s", 0, 0..132300);
        let cut = if entry {
            b.fade_in = 88200;
            44100
        } else {
            b.fade_out = 88200;
            88200
        };
        let recipe = Recipe {
            length: 132300,
            sources: vec![source("s", 1, 132300)],
            tracks: vec![track("t", vec![b])],
            ..Recipe::empty()
        };
        let samples = vec![0.5; 132300];
        let mut pcm = Pcm(HashMap::from([("s", samples.as_slice())]));
        let split = split_at(&recipe, "t", cut).unwrap();
        let whole = render(&Mixer::new(&recipe).unwrap(), &mut pcm, 0..recipe.length).0;
        let actual = render(&Mixer::new(&split).unwrap(), &mut pcm, 0..recipe.length).0;
        assert!(
            actual
                .iter()
                .zip(whole)
                .all(|(a, b)| a.to_bits() == b.to_bits()),
            "cut {cut}"
        );
    }
}

#[test]
fn extract_entirely_inside_ramp_preserves_pcm() {
    let mut b = block("a", "s", 0, 0..132300);
    b.fade_in = 88200;
    let recipe = Recipe {
        length: 132300,
        sources: vec![source("s", 1, 132300)],
        tracks: vec![track("t", vec![b])],
        ..Recipe::empty()
    };
    let samples = vec![1.0; 132300];
    let mut pcm = Pcm(HashMap::from([("s", samples.as_slice())]));
    let part = super::super::gestures::time::extract(&recipe, 22050, 44100).unwrap();
    let heard = render(&Mixer::new(&recipe).unwrap(), &mut pcm, 22050..44100).0;
    let cut = render(&Mixer::new(&part).unwrap(), &mut pcm, 0..22050).0;
    assert!((heard[0] - 0.25).abs() < 0.0001 && (heard[22049] - 0.5).abs() < 0.0001);
    assert!(cut[441..21609] == heard[441..21609]);
}
