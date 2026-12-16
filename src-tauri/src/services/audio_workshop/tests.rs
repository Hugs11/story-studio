use serde_json::json;

use super::profile::{render_profile, ComputeFormat, OutputFormat, PROFILE_V1};
use super::recipe::{Block, Recipe, RecipeError, Source, StoredRecipe, Track, RECIPE_VERSION};
use super::source::{DecodeProvenance, FfmpegIdentity, QuickKey, SourceIdentity};
use super::units::*;

pub(super) fn synthetic_source(id: &str, rate: u32, channels: u16, length: u64) -> Source {
    let digest = "0".repeat(64);
    Source {
        id: id.into(),
        path: format!("/m/{id}.flac"),
        stream: 0,
        native_rate: rate,
        channels,
        native_length: test_native_length(rate, length),
        length,
        identity: SourceIdentity {
            sha256: digest.clone(),
            quick_key: QuickKey {
                size: 0,
                modified_ms: None,
                created_ms: None,
                edges_sha256: digest.clone(),
            },
        },
        decode: DecodeProvenance {
            ffmpeg: FfmpegIdentity {
                version: "test".into(),
                sha256: digest,
            },
            decoder: "flac".into(),
            profile: "v1".into(),
            position_markers: [None; 4],
        },
    }
}

pub(super) fn test_native_length(rate: u32, length: u64) -> u64 {
    ((u128::from(length) * u128::from(rate) + 22_050) / 44_100) as u64
}

fn src(id: &str, rate: u32) -> Source {
    synthetic_source(id, rate, 2, 2_000_000)
}

fn block(id: &str, s: &str, i: u64, o: u64, at: u64) -> Block {
    Block {
        id: id.into(),
        source_id: s.into(),
        source_in: i,
        source_out: o,
        at,
        gain_db: 0.0,
        fade_in: 0,
        fade_out: 0,
        fade_in_skip: None,
        fade_out_skip: None,
        crossfade_in: 0,
    }
}

fn track(id: &str, blocks: Vec<Block>) -> Track {
    Track {
        id: id.into(),
        gain_db: 0.0,
        follow_time: true,
        blocks,
    }
}

fn sample() -> Recipe {
    let mut r = Recipe::empty();
    r.length = 1_000_000;
    r.sources = vec![src("a", 44_100), src("b", 48_000)];
    let mut b1 = block("b1", "a", 100, 44_200, 0);
    b1.gain_db = -3.5;
    b1.fade_in = 441;
    b1.fade_out = 882;
    let mut t1 = track("t1", vec![b1, block("b2", "b", 0, 147, 44_100)]);
    t1.gain_db = 1.25;
    let mut t2 = track("t2", vec![block("b3", "a", 0, 10, 500_000)]);
    t2.follow_time = false;
    r.tracks = vec![t1, t2];
    r.markers = vec![0, 44_100, 1_000_000];
    r
}

#[test]
fn json_round_trip_is_exact() {
    let r = sample();
    let json = r.to_json().unwrap();
    assert_eq!(Recipe::from_json(&json).unwrap(), r);
    // Seconde sérialisation identique à l'octet près.
    assert_eq!(Recipe::from_json(&json).unwrap().to_json().unwrap(), json);
    let v: serde_json::Value = serde_json::from_str(&json).unwrap();
    assert_eq!(v["timelineRate"], 44_100);
    assert_eq!(v["renderProfile"], "v1");
    assert_eq!(v["tracks"][0]["blocks"][0]["sourceId"], "a");
    assert_eq!(v["tracks"][0]["blocks"][0]["in"], 100);
    assert_eq!(v["tracks"][0]["followTime"], true);
    assert_eq!(v["sources"][1]["nativeRate"], 48_000);
}

#[test]
fn v1_contract_matches_the_project_store_fixture() {
    let json = include_str!("../../../../scripts/fixtures/audio-recipe-v1.json");
    let raw: serde_json::Value = serde_json::from_str(json).unwrap();
    let StoredRecipe::Editable(recipe) = StoredRecipe::read(json).unwrap() else {
        panic!("expected editable v1");
    };
    assert_eq!(serde_json::to_value(recipe).unwrap(), raw);
}

#[test]
fn invalid_v1_cases_shared_with_js_are_never_editable() {
    let json = include_str!("../../../../scripts/fixtures/audio-recipe-invalid.json");
    let cases: std::collections::BTreeMap<String, serde_json::Value> =
        serde_json::from_str(json).unwrap();
    assert!(cases.len() >= 7);
    for (name, case) in cases {
        let read = StoredRecipe::read(&case.to_string());
        assert!(
            !matches!(read, Ok(StoredRecipe::Editable(_))),
            "{name} est éditable côté Rust"
        );
    }
}

#[test]
fn future_recipe_is_opaque_even_with_numbers_outside_the_current_format() {
    let json = r#"{ "version": 42, "n": 9007199254740993, "large": 1e400, "name": "\u0061" }"#;
    let recipe = StoredRecipe::read(json).unwrap();
    assert!(matches!(recipe, StoredRecipe::Opaque(_)));
    assert_eq!(recipe.to_json().unwrap().as_bytes(), json.as_bytes());
}

#[test]
fn minimal_recipe_without_optional_keys_is_readable() {
    let mut source = serde_json::to_value(synthetic_source("a", 44100, 1, 1000)).unwrap();
    source.as_object_mut().unwrap().remove("stream");
    source["path"] = json!("x.flac");
    let r = Recipe::from_json(
        &json!({
            "version": 1, "timelineRate": 44100, "renderProfile": "v1", "length": 100,
            "sources": [source],
            "tracks": [{"id": "t",
                "blocks": [{"id": "b", "sourceId": "a", "in": 0, "out": 50, "at": 10}]}]
        })
        .to_string(),
    )
    .unwrap();
    assert_eq!(r.sources[0].stream, 0);
    assert!(r.tracks[0].follow_time);
    assert_eq!(r.tracks[0].gain_db, 0.0);
    assert_eq!(r.tracks[0].blocks[0].fade_in, 0);
    assert!(r.markers.is_empty());
    let bare = json!({"version": 1, "timelineRate": 44100, "renderProfile": "v1", "length": 0});
    assert_eq!(Recipe::from_value(&bare).unwrap(), Recipe::empty());
}

#[test]
fn unknown_version_is_a_dedicated_error_and_leaves_input_intact() {
    let v = json!({"version": 2, "timelineRate": 44100, "futur": {"x": 1}});
    let before = v.clone();
    assert_eq!(
        Recipe::from_value(&v),
        Err(RecipeError::UnknownVersion(Some(2)))
    );
    assert_eq!(v, before);
    assert_eq!(
        Recipe::from_value(&json!({"timelineRate": 44100})),
        Err(RecipeError::UnknownVersion(None))
    );
    assert!(matches!(
        Recipe::from_json("pas du json"),
        Err(RecipeError::Malformed(_))
    ));
}

#[test]
fn render_profile_and_rate_are_checked() {
    let mut r = sample();
    r.render_profile = "v2".into();
    assert!(matches!(
        r.validate(),
        Err(RecipeError::UnknownRenderProfile(_))
    ));
    let mut r = sample();
    r.timeline_rate = 48_000;
    assert_eq!(
        r.validate(),
        Err(RecipeError::UnsupportedTimelineRate(48_000))
    );
    assert_eq!(render_profile("v1"), Some(&PROFILE_V1));
    assert_eq!(render_profile("v0"), None);
    assert_eq!(PROFILE_V1.output_format, OutputFormat::Flac);
    assert_eq!(PROFILE_V1.output_bit_depth, 16);
    assert_eq!(PROFILE_V1.compute_format, ComputeFormat::Float32);
}

#[test]
fn rate_conversion_is_exact_on_adjacent_bounds() {
    // 160 trames natives à 48 kHz = exactement 147 trames de montage.
    assert_eq!(native_duration_to_timeline(0, 160, 48_000), Ok(147));
    assert_eq!(native_duration_to_timeline(160, 320, 48_000), Ok(147));
    // 160 fragments d'une trame, additionnés un à un, NE donnent PAS 160... mais
    // la différence de bornes absolues garde 147 : jamais une somme d'arrondis.
    let by_fragments: u64 = (0..160)
        .map(|n| native_duration_to_timeline(n, n + 1, 48_000).unwrap())
        .sum();
    assert_eq!(by_fragments, 147);
    // Bornes adjacentes : la fin de l'un est le début de l'autre.
    for cut in [1u64, 7, 159, 160, 161, 4_799, 48_000, 123_457] {
        let a = native_duration_to_timeline(0, cut, 48_000).unwrap();
        let b = native_duration_to_timeline(cut, 200_000, 48_000).unwrap();
        assert_eq!(a + b, native_to_timeline(200_000, 48_000).unwrap());
    }
}

#[test]
fn rate_conversion_across_source_rates() {
    // 44,1 kHz : identité.
    for n in [0, 1, 44_100, 987_654_321] {
        assert_eq!(native_to_timeline(n, 44_100), Ok(n));
    }
    // 48 kHz : une seconde = 44 100.
    assert_eq!(native_to_timeline(48_000, 48_000), Ok(44_100));
    // 96 kHz : exactement la moitié ; 1 -> 0.5 arrondi vers le haut.
    assert_eq!(native_to_timeline(96_000, 96_000), Ok(44_100));
    assert_eq!(native_to_timeline(2, 96_000), Ok(1));
    assert_eq!(native_to_timeline(1, 88_200), Ok(1)); // 0,5 -> 1 (demi vers le haut)
    assert_eq!(native_to_timeline(1, 96_000), Ok(0)); // 0,459 -> 0
    assert_eq!(native_to_timeline(3, 96_000), Ok(1)); // 1,378 -> 1
    assert_eq!(native_to_timeline(7, 96_000), Ok(3)); // 3,215 -> 3
                                                      // 22,05 kHz : doublement exact.
    assert_eq!(native_to_timeline(1, 22_050), Ok(2));
    assert_eq!(native_to_timeline(22_050, 22_050), Ok(44_100));
    // 48 kHz, arrondi : 1 -> 0,91875 -> 1 ; 5 -> 4,59 -> 5 ; 160 -> 147.
    assert_eq!(native_to_timeline(1, 48_000), Ok(1));
    assert_eq!(native_to_timeline(5, 48_000), Ok(5));
    assert_eq!(native_to_timeline(160, 48_000), Ok(147));
    // Demi exact vers le haut : 1 trame à 88,2 kHz et 3 trames à 88,2 kHz = 1,5 -> 2.
    assert_eq!(native_to_timeline(3, 88_200), Ok(2));
    // Une heure à 96 kHz sans débordement.
    assert_eq!(native_to_timeline(96_000 * 3600, 96_000), Ok(44_100 * 3600));
}

#[test]
fn conversion_errors_and_overflow() {
    assert_eq!(native_to_timeline(1, 0), Err(UnitsError::ZeroRate));
    assert_eq!(
        native_duration_to_timeline(5, 4, 48_000),
        Err(UnitsError::ReversedRange)
    );
    // u64::MAX natif à 44,1 kHz : trop grand pour JS, refusé sans panique.
    assert_eq!(
        native_to_timeline(u64::MAX, 44_100),
        Err(UnitsError::Overflow)
    );
    assert_eq!(native_to_timeline(u64::MAX, 1), Err(UnitsError::Overflow));
    assert_eq!(
        native_to_timeline(MAX_JS_SAFE_INTEGER, 44_100),
        Ok(MAX_JS_SAFE_INTEGER)
    );
    assert_eq!(
        native_to_timeline(MAX_JS_SAFE_INTEGER + 1, 44_100),
        Err(UnitsError::Overflow)
    );
}

#[test]
fn block_invariants_are_enforced() {
    let mut r = sample();
    r.tracks[0].blocks[0] = block("b1", "a", 50, 50, 0);
    assert_eq!(r.validate(), Err(RecipeError::EmptyBlock("b1".into())));
    r.tracks[0].blocks[0] = block("b1", "a", 60, 50, 0);
    assert_eq!(r.validate(), Err(RecipeError::EmptyBlock("b1".into())));

    let mut r = sample();
    r.tracks[0].blocks[0] = block("b1", "zzz", 0, 10, 0);
    assert!(matches!(
        r.validate(),
        Err(RecipeError::UnknownSource { .. })
    ));

    // Au-delà de la longueur.
    let mut r = sample();
    r.tracks[1].blocks[0] = block("b3", "a", 0, 10, 999_995);
    assert!(matches!(r.validate(), Err(RecipeError::BeyondLength(_))));
    r.tracks[1].blocks[0] = block("b3", "a", 0, 10, 999_990);
    assert_eq!(r.validate(), Ok(())); // fin exacte = length

    // Fondus trop longs.
    let mut r = sample();
    r.tracks[0].blocks[0].fade_in = 30_000;
    r.tracks[0].blocks[0].fade_out = 14_101;
    assert_eq!(r.validate(), Err(RecipeError::InvalidFade("b1".into())));
    r.tracks[0].blocks[0].fade_out = 14_100;
    assert_eq!(r.validate(), Ok(()));

    // Gains.
    let mut r = sample();
    r.tracks[0].gain_db = f64::NAN;
    assert!(matches!(r.validate(), Err(RecipeError::InvalidGain { .. })));
    let mut r = sample();
    r.tracks[0].blocks[0].gain_db = 30.0;
    assert!(matches!(r.validate(), Err(RecipeError::InvalidGain { .. })));

    // Repère après la fin.
    let mut r = sample();
    r.markers.push(1_000_001);
    assert!(matches!(r.validate(), Err(RecipeError::BeyondLength(_))));
}

#[test]
fn overlap_is_refused_but_adjacency_is_allowed() {
    let mut r = sample();
    r.tracks[0].blocks = vec![block("b1", "a", 0, 100, 0), block("b2", "b", 100, 200, 100)];
    assert_eq!(r.validate(), Ok(())); // [0,100) puis [100,200)
    r.tracks[0].blocks = vec![block("b1", "a", 0, 100, 0), block("b2", "b", 100, 200, 99)];
    assert!(matches!(r.validate(), Err(RecipeError::Overlap { .. })));
    // Ordre de saisie inversé : même refus.
    r.tracks[0].blocks = vec![block("b2", "b", 100, 200, 99), block("b1", "a", 0, 100, 0)];
    assert!(matches!(r.validate(), Err(RecipeError::Overlap { .. })));
    // Même position sur deux pistes différentes : permis.
    r.tracks[0].blocks = vec![block("b1", "a", 0, 100, 0)];
    r.tracks[1].blocks = vec![block("b3", "b", 0, 100, 0)];
    assert_eq!(r.validate(), Ok(()));
}

#[test]
fn identifiers_must_be_unique() {
    let mut r = sample();
    r.tracks[1].id = "t1".into();
    assert!(matches!(r.validate(), Err(RecipeError::DuplicateId(_))));
    let mut r = sample();
    r.tracks[1].blocks[0].id = "b1".into();
    assert!(matches!(r.validate(), Err(RecipeError::DuplicateId(_))));
    let mut r = sample();
    r.sources.push(src("a", 44_100));
    assert!(matches!(r.validate(), Err(RecipeError::DuplicateId(_))));
}

#[test]
fn sources_are_checked() {
    for (rate, ch) in [(0, 2), (44_100, 0), (44_100, 33), (1_000_000, 2)] {
        let mut r = sample();
        r.sources[0].native_rate = rate;
        r.sources[0].channels = ch;
        assert!(
            matches!(r.validate(), Err(RecipeError::InvalidSource { .. })),
            "{rate} {ch}"
        );
    }
}

#[test]
fn values_beyond_2_pow_53_are_refused() {
    let big = MAX_JS_SAFE_INTEGER + 1; // 2^53
    let mut r = sample();
    r.length = big;
    assert!(matches!(
        r.validate(),
        Err(RecipeError::ValueTooLarge { .. })
    ));
    let mut r = sample();
    r.tracks[1].blocks[0].at = big;
    assert!(matches!(
        r.validate(),
        Err(RecipeError::ValueTooLarge { .. })
    ));
    let mut r = sample();
    r.markers = vec![big];
    assert!(matches!(
        r.validate(),
        Err(RecipeError::ValueTooLarge { .. })
    ));
    // u64::MAX : at + durée déborde, refus sans panique.
    let mut r = sample();
    r.tracks[1].blocks[0].at = u64::MAX;
    assert!(matches!(
        r.validate(),
        Err(RecipeError::ValueTooLarge { .. })
    ));
    let mut r = sample();
    r.length = MAX_JS_SAFE_INTEGER;
    r.tracks[1].blocks[0].at = MAX_JS_SAFE_INTEGER;
    assert_eq!(r.validate(), Err(RecipeError::BlockOverflow("b3".into())));
    // Par le JSON, valeur lue comme u64 puis refusée.
    let json =
        r#"{"version":1,"timelineRate":44100,"renderProfile":"v1","length":9007199254740993}"#;
    assert!(matches!(
        Recipe::from_json(json),
        Err(RecipeError::ValueTooLarge { .. })
    ));
    // Un négatif est illisible.
    let json = r#"{"version":1,"timelineRate":44100,"renderProfile":"v1","length":-1}"#;
    assert!(matches!(
        Recipe::from_json(json),
        Err(RecipeError::Malformed(_))
    ));
    // La borne exacte 2^53 - 1 est acceptée et survit au passage f64 (JS).
    let mut r = Recipe::empty();
    r.length = MAX_JS_SAFE_INTEGER;
    let back = Recipe::from_json(&r.to_json().unwrap()).unwrap();
    assert_eq!(back.length as f64 as u64, MAX_JS_SAFE_INTEGER);
    // to_json refuse d'écrire une valeur inexacte.
    r.length = big;
    assert!(r.to_json().is_err());
}

#[test]
fn content_end_and_trailing_silence() {
    let mut r = sample();
    assert_eq!(r.content_end(), 500_010);
    assert!(r.length > r.content_end()); // silence final préservé
    r.length = 500_009;
    assert!(matches!(r.validate(), Err(RecipeError::BeyondLength(_))));
}

fn two_blocks(cf: u64) -> Recipe {
    // A lit a[500,1500) en [0,1000), B lit b[200,1200) en [1000,2000).
    let mut r = Recipe::empty();
    r.length = 2000;
    r.sources = vec![
        Source {
            length: 1700,
            native_length: 1700,
            ..src("a", 44_100)
        },
        Source {
            length: 5000,
            native_length: 5000,
            ..src("b", 44_100)
        },
    ];
    let mut b = block("B", "b", 200, 1200, 1000);
    b.crossfade_in = cf;
    r.tracks = vec![track("t", vec![block("A", "a", 500, 1500, 0), b])];
    r
}

#[test]
fn crossfade_is_centered_and_uses_source_margins() {
    assert_eq!(two_blocks(0).validate(), Ok(()));
    // before = 200 = B.in exactement ; A.out + 200 = 1700 = longueur de a.
    assert_eq!(two_blocks(400).validate(), Ok(()));
    // Longueur impaire : before = 200, after = 201 (A.out + 201 = 1701 > 1700).
    assert_eq!(
        two_blocks(401).validate(),
        Err(RecipeError::CrossfadeMargin("B".into()))
    );
    let mut r = two_blocks(401);
    r.sources[0].length = 1701;
    r.sources[0].native_length = 1701;
    assert_eq!(r.validate(), Ok(()));
    // before = 201 > B.in = 200.
    r.sources[0].length = 9999;
    r.sources[0].native_length = 9999;
    r.tracks[0].blocks[1].crossfade_in = 402;
    assert_eq!(r.validate(), Err(RecipeError::CrossfadeMargin("B".into())));
    // Marge nulle côté B (in = 0).
    let mut r = two_blocks(2);
    r.tracks[0].blocks[1].source_in = 0;
    r.tracks[0].blocks[1].source_out = 1000;
    assert_eq!(r.validate(), Err(RecipeError::CrossfadeMargin("B".into())));
    // A collé à la fin de sa source : pas de marge.
    let mut r = two_blocks(2);
    r.sources[0].length = 1500;
    r.sources[0].native_length = 1500;
    assert_eq!(r.validate(), Err(RecipeError::CrossfadeMargin("B".into())));
}

#[test]
fn crossfade_needs_an_adjacent_previous_block_and_no_stacked_fades() {
    let mut r = two_blocks(100);
    r.tracks[0].blocks[1].at = 1001;
    r.length = 2001;
    assert_eq!(
        r.validate(),
        Err(RecipeError::CrossfadeWithoutNeighbour("B".into()))
    );
    let mut r = two_blocks(100);
    r.tracks[0].blocks[0].crossfade_in = 10; // premier bloc : pas de voisin
    assert_eq!(
        r.validate(),
        Err(RecipeError::CrossfadeWithoutNeighbour("A".into()))
    );
    let mut r = two_blocks(100);
    r.tracks[0].blocks[1].fade_in = 1;
    assert_eq!(r.validate(), Err(RecipeError::CrossfadeFit("B".into())));
    let mut r = two_blocks(100);
    r.tracks[0].blocks[0].fade_out = 1;
    assert_eq!(r.validate(), Err(RecipeError::CrossfadeFit("B".into())));
}

#[test]
fn short_block_between_two_crossfades() {
    let mut r = Recipe::empty();
    r.length = 2000;
    r.sources = vec![Source {
        length: 100_000,
        native_length: 100_000,
        ..src("s", 44_100)
    }];
    let mut b = block("B", "s", 3000, 3100, 1000);
    b.crossfade_in = 100; // B consomme 50 à gauche
    let mut c = block("C", "s", 5000, 5500, 1100);
    c.crossfade_in = 100; // B consomme 50 à droite : 100 <= 100
    r.tracks = vec![track("t", vec![block("A", "s", 1000, 2000, 0), b, c])];
    assert_eq!(r.validate(), Ok(()));
    r.tracks[0].blocks[2].crossfade_in = 102; // 50 + 51 > 100
    assert_eq!(r.validate(), Err(RecipeError::CrossfadeFit("B".into())));
}

#[test]
fn crossfade_json_round_trip_with_and_without_the_key() {
    let r = two_blocks(400);
    let json = r.to_json().unwrap();
    assert!(json.contains("\"crossfadeIn\":400"));
    assert_eq!(Recipe::from_json(&json).unwrap(), r);
    let mut v: serde_json::Value = serde_json::from_str(&two_blocks(0).to_json().unwrap()).unwrap();
    for b in v["tracks"][0]["blocks"].as_array_mut().unwrap() {
        b.as_object_mut().unwrap().remove("crossfadeIn");
    }
    assert_eq!(Recipe::from_value(&v).unwrap(), two_blocks(0));
}

#[test]
fn block_cannot_read_beyond_its_source() {
    let mut r = two_blocks(0);
    r.tracks[0].blocks[0].source_out = 1701;
    assert_eq!(r.validate(), Err(RecipeError::BeyondSource("A".into())));
}

#[test]
fn unknown_fields_are_refused_and_input_is_left_intact() {
    let base = || sample().to_json().unwrap();
    let mut v: serde_json::Value = serde_json::from_str(&base()).unwrap();
    v["futur"] = json!(1);
    let before = v.clone();
    assert!(matches!(
        Recipe::from_value(&v),
        Err(RecipeError::UnknownField(_))
    ));
    assert_eq!(v, before);
    let mut v: serde_json::Value = serde_json::from_str(&base()).unwrap();
    v["tracks"][0]["blocks"][0]["curve"] = json!("log");
    assert!(matches!(
        Recipe::from_value(&v),
        Err(RecipeError::UnknownField(_))
    ));
    let mut v: serde_json::Value = serde_json::from_str(&base()).unwrap();
    v["sources"][0]["codec"] = json!("mp3");
    assert!(matches!(
        Recipe::from_value(&v),
        Err(RecipeError::UnknownField(_))
    ));
}

#[test]
fn version_and_root_shapes() {
    for bad in [json!("1"), json!(1.0), json!(null), json!(-1)] {
        let v = json!({"version": bad, "timelineRate": 44100, "renderProfile": "v1", "length": 0});
        assert_eq!(
            Recipe::from_value(&v),
            Err(RecipeError::UnknownVersion(None)),
            "{v}"
        );
    }
    assert_eq!(RECIPE_VERSION, 1);
    for root in [json!([]), json!(42), json!("x"), json!(null)] {
        assert!(
            matches!(Recipe::from_value(&root), Err(RecipeError::Malformed(_))),
            "{root}"
        );
    }
}

#[test]
fn markers_must_be_strictly_increasing() {
    let mut r = sample();
    r.markers = vec![10, 5];
    assert_eq!(r.validate(), Err(RecipeError::MarkersNotIncreasing(1)));
    r.markers = vec![10, 10];
    assert_eq!(r.validate(), Err(RecipeError::MarkersNotIncreasing(1)));
    r.markers = vec![5, 10];
    assert_eq!(r.validate(), Ok(()));
}

#[test]
fn canonical_form_unused_and_duplicate_sources_and_empty_ids() {
    let mut r = sample();
    r.sources.push(src("z", 44_100));
    assert_eq!(r.validate(), Err(RecipeError::UnusedSource("z".into())));
    let mut r = sample();
    r.sources[1].path = r.sources[0].path.clone();
    assert_eq!(
        r.validate(),
        Err(RecipeError::DuplicateSourcePath("b".into()))
    );
    r.sources[1].stream = 1; // un autre flux du même fichier est permis
    assert_eq!(r.validate(), Ok(()));
    let mut r = sample();
    r.tracks[0].id = String::new();
    assert!(matches!(r.validate(), Err(RecipeError::DuplicateId(_))));
}

#[test]
fn non_dyadic_gain_round_trips_exactly() {
    let mut r = sample();
    r.tracks[0].gain_db = -3.1;
    r.tracks[0].blocks[0].gain_db = 0.1;
    r.tracks[1].gain_db = -0.30000000000000004;
    let back = Recipe::from_json(&r.to_json().unwrap()).unwrap();
    assert_eq!(back.tracks[0].gain_db.to_bits(), (-3.1f64).to_bits());
    assert_eq!(back.tracks[0].blocks[0].gain_db.to_bits(), 0.1f64.to_bits());
    assert_eq!(
        back.tracks[1].gain_db.to_bits(),
        (-0.30000000000000004f64).to_bits()
    );
}

#[test]
fn huge_fades_do_not_overflow() {
    let mut r = sample();
    r.tracks[0].blocks[0].fade_in = MAX_JS_SAFE_INTEGER;
    r.tracks[0].blocks[0].fade_out = MAX_JS_SAFE_INTEGER;
    assert_eq!(r.validate(), Err(RecipeError::InvalidFade("b1".into())));
}

#[test]
fn empty_extract_is_valid() {
    // Extrait I/O d'une plage vide : length = O - I, aucun bloc, aucune source.
    let mut r = Recipe::empty();
    r.length = 44_100;
    assert_eq!(Recipe::from_json(&r.to_json().unwrap()).unwrap(), r);
}

#[test]
fn conversion_matches_an_independent_oracle_and_is_monotonic() {
    for fs in [
        8_000u64, 11_025, 16_000, 22_050, 32_000, 44_100, 48_000, 88_200, 96_000, 176_400, 192_000,
    ] {
        let mut last = 0u64;
        let probes = (0..3000u64).chain((0..200).map(|k| 1_000_000_007 + k * 7919));
        for n in probes {
            let t = native_to_timeline(n, fs as u32).unwrap();
            let x = 2 * n * 44_100 + fs;
            assert!(
                2 * fs * t <= x && x < 2 * fs * (t + 1),
                "fs={fs} n={n} t={t}"
            );
            if n < 3000 {
                assert!(t >= last, "monotonic fs={fs} n={n}");
                last = t;
            }
        }
    }
}

#[test]
fn adjacent_bounds_at_22_05_and_96_khz() {
    for fs in [22_050u32, 96_000] {
        let total = native_to_timeline(1_000_003, fs).unwrap();
        for cut in [1u64, 3, 5, 7, 11, 12_345, 500_001] {
            let a = native_duration_to_timeline(0, cut, fs).unwrap();
            let b = native_duration_to_timeline(cut, 1_000_003, fs).unwrap();
            assert_eq!(a + b, total, "fs={fs} cut={cut}");
            assert_eq!(a, native_to_timeline(cut, fs).unwrap());
        }
    }
    // 22,05 kHz : toute borne est paire (x2), donc une borne impaire du modèle tombe entre deux échantillons natifs.
    assert_eq!(native_to_timeline(5, 22_050), Ok(10));
    assert_eq!(native_to_timeline(1, 22_050).unwrap() % 2, 0);
}
