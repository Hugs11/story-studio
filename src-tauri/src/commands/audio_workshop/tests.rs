//! Contrat IPC de l'atelier : gestes (aller-retour JSON), publication,
//! annulation, reprise. Vrai ffmpeg pour les sources et le rendu.

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::AtomicBool;

use serde_json::{json, Value};

use super::*;
use crate::services::audio_workshop::gestures::{add_marker, add_track, remove_track};
use crate::services::audio_workshop::units::TIMELINE_RATE;
use crate::support::ffmpeg::get_ffmpeg_path;

struct Scratch(PathBuf);

impl Scratch {
    fn new() -> Self {
        let dir =
            std::env::temp_dir().join(format!("ss_workshop_cmd_{}", uuid::Uuid::new_v4().simple()));
        fs::create_dir_all(&dir).unwrap();
        Self(dir)
    }

    fn file(&self, name: &str) -> PathBuf {
        self.0.join(name)
    }
}

impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

/// Trois secondes de sinus, WAV mono 16 bits écrit à la main.
fn write_wav(path: &Path) {
    let rate = TIMELINE_RATE;
    let frames = rate * 3;
    let mut bytes = Vec::new();
    bytes.extend_from_slice(b"RIFF");
    bytes.extend_from_slice(&(36 + frames * 2).to_le_bytes());
    bytes.extend_from_slice(b"WAVEfmt ");
    bytes.extend_from_slice(&16u32.to_le_bytes());
    bytes.extend_from_slice(&1u16.to_le_bytes());
    bytes.extend_from_slice(&1u16.to_le_bytes());
    bytes.extend_from_slice(&rate.to_le_bytes());
    bytes.extend_from_slice(&(rate * 2).to_le_bytes());
    bytes.extend_from_slice(&2u16.to_le_bytes());
    bytes.extend_from_slice(&16u16.to_le_bytes());
    bytes.extend_from_slice(b"data");
    bytes.extend_from_slice(&(frames * 2).to_le_bytes());
    for n in 0..frames {
        let t = f64::from(n) / f64::from(rate);
        let value = (0.4
            * (2.0 * std::f64::consts::PI * (220.0 + 90.0 * t) * t).sin()
            * f64::from(i16::MAX)) as i16;
        bytes.extend_from_slice(&value.to_le_bytes());
    }
    fs::write(path, bytes).unwrap();
}

struct Fixture {
    scratch: Scratch,
    ffmpeg: PathBuf,
    wav: PathBuf,
    source: Source,
}

impl Fixture {
    fn new() -> Self {
        let scratch = Scratch::new();
        let wav = scratch.file("voice.wav");
        write_wav(&wav);
        let ffmpeg = get_ffmpeg_path().expect("FFmpeg requis");
        let source =
            Source::inspect("s".into(), &wav, 0, &ffmpeg, &AtomicBool::new(false)).unwrap();
        Self {
            scratch,
            ffmpeg,
            wav,
            source,
        }
    }

    /// Piste t1 : a (0..1 s) puis b (2..3 s de la source) ; piste t2 vide ; un repère.
    fn recipe(&self) -> Recipe {
        let r = add_track(&Recipe::empty(), "t1").unwrap();
        let r = time::place(&r, "t1", "a", &self.source, 0, 44_100, Placement::Append).unwrap();
        let r = time::place(
            &r,
            "t1",
            "b",
            &self.source,
            88_200,
            132_300,
            Placement::Append,
        )
        .unwrap();
        let r = add_track(&r, "t2").unwrap();
        add_marker(&r, 44_100).unwrap()
    }

    fn workspace(&self) -> String {
        self.scratch
            .file("workspace")
            .to_string_lossy()
            .into_owned()
    }

    fn args(&self, request_id: &str, kind: PublishKindArg, stem: &str) -> PublishArgs {
        PublishArgs {
            request_id: request_id.into(),
            recipe: serde_json::to_value(self.recipe()).unwrap(),
            sources: HashMap::from([("s".to_owned(), self.wav.to_string_lossy().into_owned())]),
            kind,
            output_stem: stem.into(),
            project: "projects/a.mbah".into(),
            previews: Vec::new(),
            workspace_dir: Some(self.workspace()),
            project_destination: None,
        }
    }

    fn publish(
        &self,
        state: &AudioWorkshopState,
        args: PublishArgs,
    ) -> (Result<PublishOutcome, UserMessage>, Vec<PublishEvent>) {
        let events = Mutex::new(Vec::new());
        let result = run_publish(
            state,
            args,
            self.ffmpeg.clone(),
            self.scratch.file("previews"),
            &|event| events.lock().unwrap().push(event),
        );
        (result, events.into_inner().unwrap())
    }
}

fn validation(previous: Option<&Path>, shared: bool) -> PublishKindArg {
    PublishKindArg::Validation {
        previous_field: previous.map(|p| p.to_string_lossy().into_owned()),
        shared_field: shared,
    }
}

fn stages(events: &[PublishEvent]) -> Vec<&'static str> {
    events.iter().map(|event| event.stage).collect()
}

fn recipe_value(recipe: &Recipe) -> Value {
    serde_json::to_value(recipe).unwrap()
}

fn gesture(value: Value) -> Gesture {
    serde_json::from_value(value).unwrap()
}

#[test]
fn insert_paste_group_wire_returns_only_the_complete_recipe() {
    let fixture = Fixture::new();
    let source = fixture.source;
    let before = add_track(&Recipe::empty(), "t").unwrap();
    let before = time::place(&before, "t", "a", &source, 0, 20, Placement::Append).unwrap();
    let clip = blocks::copy_block(&before, "t", "a").unwrap();
    let request = json!({"kind": "insertPasteGroup", "at": 5, "entries": [
        {"track": "t", "id": "p", "clip": clip, "offset": 0, "crossfadeIn": 0},
        {"track": "t", "id": "q", "clip": clip, "offset": 25, "crossfadeIn": 0}
    ]});
    let outcome = apply_gesture(&recipe_value(&before), gesture(request.clone())).unwrap();
    let after = outcome.recipe.unwrap();
    assert_eq!(after.length, 65);
    assert_eq!(
        after.tracks[0]
            .blocks
            .iter()
            .map(|b| b.at)
            .collect::<Vec<_>>(),
        [0, 5, 30, 50]
    );
    let mut refused = request;
    refused["entries"][1]["track"] = json!("absent");
    assert!(apply_gesture(&recipe_value(&before), gesture(refused)).is_err());
    assert_eq!(before.length, 20);
    assert_eq!(before.tracks[0].blocks.len(), 1);
}

fn edited(recipe: Recipe) -> GestureOutcome {
    GestureOutcome {
        recipe: Some(recipe),
        ..GestureOutcome::default()
    }
}

// ---------------------------------------------------------------- Gestes

/// Chaque variante de `Gesture`, sérialisée en JSON comme le fera l'interface,
/// rend exactement ce que rend la fonction de `gestures` appelée directement.
#[test]
fn every_gesture_variant_round_trips_to_the_direct_call() {
    let f = Fixture::new();
    let r = f.recipe();
    let json_r = recipe_value(&r);
    let source = serde_json::to_value(&f.source).unwrap();
    let clip = blocks::copy_block(&r, "t1", "a").unwrap();
    let clip_json = serde_json::to_value(&clip).unwrap();
    let gap = blocks::move_blocks(&r, &["b"], 1_000).unwrap();
    let gap_json = recipe_value(&gap);
    let with_c = time::place(&r, "t2", "c", &f.source, 0, 22_050, Placement::Append).unwrap();
    let with_c_json = recipe_value(&with_c);
    let place = |track: &str, placement: Placement| {
        edited(time::place(&r, track, "c", &f.source, 0, 22_050, placement).unwrap())
    };

    let cases: Vec<(&str, &Value, Value, GestureOutcome)> = vec![
        (
            "place/append",
            &json_r,
            json!({"kind":"place","track":"t2","id":"c","source":source,"sourceIn":0,"sourceOut":22050,"placement":{"kind":"append"}}),
            place("t2", Placement::Append),
        ),
        (
            "place/insert",
            &json_r,
            json!({"kind":"place","track":"t1","id":"c","source":source,"sourceIn":0,"sourceOut":22050,"placement":{"kind":"insert","at":10000}}),
            place("t1", Placement::Insert(10_000)),
        ),
        (
            "place/overwrite",
            &json_r,
            json!({"kind":"place","track":"t1","id":"c","source":source,"sourceIn":0,"sourceOut":22050,"placement":{"kind":"overwrite","at":10000}}),
            place("t1", Placement::Overwrite(10_000)),
        ),
        (
            "place/drop",
            &json_r,
            json!({"kind":"place","track":"t2","id":"c","source":source,"sourceIn":0,"sourceOut":22050,"placement":{"kind":"drop","at":3000}}),
            place("t2", Placement::Drop(3_000)),
        ),
        (
            "cutRange",
            &json_r,
            json!({"kind":"cutRange","start":1000,"stop":2000}),
            edited(time::cut_range(&r, 1_000, 2_000).unwrap()),
        ),
        (
            "extract",
            &json_r,
            json!({"kind":"extract","start":0,"stop":44100}),
            edited(time::extract(&r, 0, 44_100).unwrap()),
        ),
        (
            "pasteBlock",
            &json_r,
            json!({"kind":"pasteBlock","track":"t2","id":"d","clip":clip_json,"placement":{"kind":"append"}}),
            edited(blocks::paste_block(&r, "t2", "d", &clip, Placement::Append).unwrap()),
        ),
        (
            "splitAt",
            &json_r,
            json!({"kind":"splitAt","track":"t1","at":22050}),
            edited(blocks::split_at(&r, "t1", 22_050).unwrap()),
        ),
        (
            "deleteBlock",
            &json_r,
            json!({"kind":"deleteBlock","track":"t1","id":"a"}),
            edited(blocks::delete_block(&r, "t1", "a").unwrap()),
        ),
        (
            "moveBlock",
            &json_r,
            json!({"kind":"moveBlock","track":"t1","id":"a","destination":"t2","at":1000}),
            edited(blocks::move_block(&r, "t1", "a", "t2", 1_000).unwrap()),
        ),
        (
            "moveBlocks",
            &json_r,
            json!({"kind":"moveBlocks","ids":["b"],"delta":1000}),
            edited(blocks::move_blocks(&r, &["b"], 1_000).unwrap()),
        ),
        (
            "dragBlock/exact",
            &json_r,
            json!({"kind":"dragBlock","track":"t1","id":"b","destination":"t2","drop":{"kind":"exact","at":5000}}),
            edited(blocks::drag_block(&r, "t1", "b", "t2", DropPosition::Exact(5_000)).unwrap()),
        ),
        (
            "dragBlock/free",
            &json_r,
            json!({"kind":"dragBlock","track":"t1","id":"b","destination":"t2","drop":{"kind":"free","at":5000}}),
            edited(blocks::drag_block(&r, "t1", "b", "t2", DropPosition::Free(5_000)).unwrap()),
        ),
        (
            "dragBlock/overwrite",
            &with_c_json,
            json!({"kind":"dragBlock","track":"t1","id":"b","destination":"t2","drop":{"kind":"overwrite","at":5000}}),
            edited(
                blocks::drag_block(&with_c, "t1", "b", "t2", DropPosition::Overwrite(5_000))
                    .unwrap(),
            ),
        ),
        (
            "closeGap",
            &gap_json,
            json!({"kind":"closeGap","track":"t1","at":44500}),
            edited(blocks::close_gap(&gap, "t1", 44_500).unwrap()),
        ),
        (
            "trimStart",
            &json_r,
            json!({"kind":"trimStart","track":"t1","id":"b","at":50000}),
            edited(blocks::trim_start(&r, "t1", "b", 50_000).unwrap()),
        ),
        (
            "trimEnd",
            &json_r,
            json!({"kind":"trimEnd","track":"t1","id":"b","at":80000}),
            edited(blocks::trim_end(&r, "t1", "b", 80_000).unwrap()),
        ),
        (
            "setBlockGain",
            &json_r,
            json!({"kind":"setBlockGain","track":"t1","id":"a","gainDb":-6.5}),
            edited(blocks::set_block_gain(&r, "t1", "a", -6.5).unwrap()),
        ),
        (
            "setFade/in",
            &json_r,
            json!({"kind":"setFade","track":"t1","block":"a","side":"in","duration":1000}),
            edited(fades::set_fade(&r, "t1", "a", Fade::In, Some(1_000)).unwrap()),
        ),
        (
            "setFade/out-default",
            &json_r,
            json!({"kind":"setFade","track":"t1","block":"b","side":"out","duration":null}),
            edited(fades::set_fade(&r, "t1", "b", Fade::Out, None).unwrap()),
        ),
        (
            "setCrossfade",
            &json_r,
            json!({"kind":"setCrossfade","track":"t1","rightBlock":"b","duration":1000}),
            edited(fades::set_crossfade(&r, "t1", "b", 1_000).unwrap()),
        ),
        (
            "addTrack",
            &json_r,
            json!({"kind":"addTrack","id":"t3"}),
            edited(add_track(&r, "t3").unwrap()),
        ),
        (
            "removeTrack",
            &json_r,
            json!({"kind":"removeTrack","id":"t2"}),
            edited(remove_track(&r, "t2").unwrap()),
        ),
        (
            "setFollowTime",
            &json_r,
            json!({"kind":"setFollowTime","id":"t1","followTime":false}),
            edited(gestures::set_follow_time(&r, "t1", false).unwrap()),
        ),
        (
            "setTrackGain",
            &json_r,
            json!({"kind":"setTrackGain","id":"t1","gainDb":-3.0}),
            edited(gestures::set_track_gain(&r, "t1", -3.0).unwrap()),
        ),
        (
            "addMarker",
            &json_r,
            json!({"kind":"addMarker","at":5000}),
            edited(add_marker(&r, 5_000).unwrap()),
        ),
        (
            "removeMarker",
            &json_r,
            json!({"kind":"removeMarker","at":44100}),
            edited(gestures::remove_marker(&r, 44_100).unwrap()),
        ),
        (
            "copyBlock",
            &json_r,
            json!({"kind":"copyBlock","track":"t1","id":"a"}),
            GestureOutcome {
                clip: Some(clip.clone()),
                ..GestureOutcome::default()
            },
        ),
        (
            "crossfadeMax",
            &json_r,
            json!({"kind":"crossfadeMax","track":"t1","rightBlock":"b"}),
            GestureOutcome {
                frames: Some(fades::crossfade_max(&r, "t1", "b").unwrap()),
                ..GestureOutcome::default()
            },
        ),
    ];
    // Les 23 variantes de `Gesture`, avec leurs placements et dépôts : aucune oubliée.
    assert_eq!(cases.len(), 29);
    for (name, recipe, request, expected) in cases {
        let outcome =
            apply_gesture(recipe, gesture(request)).unwrap_or_else(|e| panic!("{name}: {e:?}"));
        assert_eq!(outcome, expected, "{name}");
        // Retour JSON : `{ recipe }`, `{ clip }` ou `{ frames }`, rien d'autre.
        let wire = serde_json::to_value(&outcome).unwrap();
        assert_eq!(wire.as_object().unwrap().len(), 1, "{name}");
    }
}

#[test]
fn refused_gestures_carry_the_stable_reason() {
    let f = Fixture::new();
    let r = recipe_value(&f.recipe());
    let single = recipe_value(&add_track(&Recipe::empty(), "t1").unwrap());
    let reason = |recipe: &Value, request: Value| {
        let error = apply_gesture(recipe, gesture(request)).unwrap_err();
        assert_eq!(error.code, codes::AUDIO_WORKSHOP_GESTURE_REFUSED);
        error.params["reason"].as_str().unwrap().to_owned()
    };
    let marker = json!({"kind":"addMarker","at":1});
    assert_eq!(
        reason(&r, json!({"kind":"deleteBlock","track":"zz","id":"a"})),
        "unknownTrack"
    );
    assert_eq!(
        reason(&r, json!({"kind":"deleteBlock","track":"t1","id":"zz"})),
        "unknownBlock"
    );
    assert_eq!(
        reason(&r, json!({"kind":"cutRange","start":10,"stop":5})),
        "invalidRange"
    );
    assert_eq!(
        reason(&r, json!({"kind":"removeMarker","at":7})),
        "noMarker"
    );
    assert_eq!(
        reason(&single, json!({"kind":"removeTrack","id":"t1"})),
        "lastTrack"
    );
    assert_eq!(
        reason(&r, json!({"kind":"closeGap","track":"t1","at":100})),
        "noGap"
    );
    // Quatre pistes au plus.
    let four = ["t3", "t4"]
        .iter()
        .fold(f.recipe(), |recipe, id| add_track(&recipe, id).unwrap());
    assert_eq!(
        reason(&recipe_value(&four), json!({"kind":"addTrack","id":"t5"})),
        "trackLimit"
    );
    // Recette illisible ou d'une autre version : même code, raison `invalidRecipe`.
    let mut future = r.clone();
    future["version"] = json!(2);
    assert_eq!(reason(&future, marker.clone()), "invalidRecipe");
    let mut unknown_field = r.clone();
    unknown_field["surprise"] = json!(true);
    assert_eq!(reason(&unknown_field, marker.clone()), "invalidRecipe");
    assert_eq!(reason(&json!("pas une recette"), marker), "invalidRecipe");
}

/// La liste des raisons est fermée : `gesture_reason` couvre chaque variante de
/// `GestureError` (match exhaustif) et ses noms sont distincts.
#[test]
fn gesture_reasons_are_unique() {
    let errors = [
        GestureError::InvalidRecipe(RecipeError::UnknownVersion(None)),
        GestureError::UnknownTrack,
        GestureError::UnknownBlock,
        GestureError::NoBlockAtCursor,
        GestureError::EmptySelection,
        GestureError::InvalidRange,
        GestureError::FrameOverflow,
        GestureError::TrackLimit,
        GestureError::LastTrack,
        GestureError::FadeOnCrossfade,
        GestureError::NoGap,
        GestureError::NoAdjacentBlock,
        GestureError::NoMarker,
        GestureError::SourceConflict,
    ];
    let names: HashSet<_> = errors.iter().map(gesture_reason).collect();
    assert_eq!(names.len(), errors.len());
}

// ------------------------------------------------------------ Publication

fn journals(media: &Path) -> Vec<PathBuf> {
    fs::read_dir(media.join(".story-studio-audio-edits"))
        .map(|entries| {
            entries
                .flatten()
                .map(|e| e.path())
                .filter(|p| p.to_string_lossy().ends_with(".publish.json"))
                .collect()
        })
        .unwrap_or_default()
}

#[test]
fn validation_then_confirm_assigned_closes_the_journal() {
    let f = Fixture::new();
    let state = AudioWorkshopState::default();
    let previous = f.scratch.file("old-field.flac");
    fs::write(&previous, b"old").unwrap();
    let (result, events) = f.publish(
        &state,
        f.args("r1", validation(Some(&previous), false), "histoire"),
    );
    let outcome = result.unwrap();
    assert_eq!(stages(&events), ["started", "done"]);
    assert!(events.iter().all(|e| e.request_id == "r1"));
    let output = PathBuf::from(&outcome.output);
    assert_eq!(output.file_name().unwrap(), "histoire.flac");
    let media = Path::new(&f.workspace()).join("fichiers-importes");
    assert_eq!(output.parent().unwrap(), media);
    assert!(output.is_file() && outcome.frames == 44_100 * 2 && outcome.sha256.len() == 64);
    let id = outcome.publication_id.clone().unwrap();
    // Contrat : le journal reste tant que rien n'est confirmé.
    assert_eq!(journals(&media).len(), 1);
    confirm_assigned(&state, &id).unwrap();
    assert!(journals(&media).is_empty());
    assert!(output.is_file());
    // Une seconde confirmation : identifiant inconnu, erreur typée.
    let error = confirm_assigned(&state, &id).unwrap_err();
    assert_eq!(error.code, codes::AUDIO_WORKSHOP_PUBLICATION_UNKNOWN);
}

#[test]
fn validation_then_roll_back_removes_the_output_and_keeps_the_old_field() {
    let f = Fixture::new();
    let state = AudioWorkshopState::default();
    let previous = f.scratch.file("old-field.flac");
    fs::write(&previous, b"old").unwrap();
    let (result, _) = f.publish(
        &state,
        f.args("r1", validation(Some(&previous), true), "histoire"),
    );
    let outcome = result.unwrap();
    let output = PathBuf::from(&outcome.output);
    assert!(output.is_file());
    let id = outcome.publication_id.unwrap();
    roll_back(&state, &id, &[]).unwrap();
    assert!(!output.exists());
    assert_eq!(fs::read(&previous).unwrap(), b"old");
    assert!(journals(output.parent().unwrap()).is_empty());
    let error = roll_back(&state, &id, &[]).unwrap_err();
    assert_eq!(error.code, codes::AUDIO_WORKSHOP_PUBLICATION_UNKNOWN);
}

#[test]
fn roll_back_keeps_an_output_a_recipe_already_depends_on() {
    let f = Fixture::new();
    let state = AudioWorkshopState::default();
    let (result, _) = f.publish(&state, f.args("r1", validation(None, false), "histoire"));
    let outcome = result.unwrap();
    let output = PathBuf::from(&outcome.output);
    roll_back(
        &state,
        &outcome.publication_id.unwrap(),
        std::slice::from_ref(&outcome.output),
    )
    .unwrap();
    assert!(output.is_file());
}

#[test]
fn extract_is_a_file_from_the_start_with_no_registry_entry() {
    let f = Fixture::new();
    let state = AudioWorkshopState::default();
    let (result, events) = f.publish(&state, f.args("r1", PublishKindArg::Extract, "extrait"));
    let outcome = result.unwrap();
    assert_eq!(outcome.publication_id, None);
    assert_eq!(stages(&events), ["started", "done"]);
    assert!(Path::new(&outcome.output).is_file());
    assert!(state.pending.lock().unwrap().is_empty());
    // Aucun journal : rien à reprendre.
    let media = Path::new(&outcome.output).parent().unwrap().to_owned();
    assert!(journals(&media).is_empty());
    let dirs = [media.to_string_lossy().into_owned()];
    assert!(recover("projects/a.mbah", &dirs, &[], &[]).is_empty());
}

#[test]
fn an_existing_output_is_never_overwritten_a_suffix_is_added() {
    let f = Fixture::new();
    let state = AudioWorkshopState::default();
    let (first, _) = f.publish(&state, f.args("r1", PublishKindArg::Extract, "histoire"));
    let first = PathBuf::from(first.unwrap().output);
    let bytes = fs::read(&first).unwrap();
    let (second, _) = f.publish(&state, f.args("r2", PublishKindArg::Extract, "histoire"));
    let second = PathBuf::from(second.unwrap().output);
    assert_ne!(first, second);
    assert!(second
        .file_name()
        .unwrap()
        .to_string_lossy()
        .starts_with("histoire--"));
    assert_eq!(fs::read(&first).unwrap(), bytes);
}

#[test]
fn an_invalid_stem_or_workspace_is_refused_before_any_file() {
    let f = Fixture::new();
    let state = AudioWorkshopState::default();
    let (bad_stem, events) = f.publish(&state, f.args("r1", PublishKindArg::Extract, "a/b"));
    assert!(bad_stem.is_err());
    assert_eq!(stages(&events), ["started", "failed"]);
    let mut no_workspace = f.args("r2", PublishKindArg::Extract, "histoire");
    no_workspace.workspace_dir = None;
    let (result, events) = f.publish(&state, no_workspace);
    assert!(result.is_err());
    assert_eq!(stages(&events), ["started", "failed"]);
    assert!(!Path::new(&f.workspace()).exists());
}

#[test]
fn an_already_running_request_id_is_refused_without_disturbing_the_first() {
    let f = Fixture::new();
    let state = AudioWorkshopState::default();
    locked(&state.running).insert("r1".into());
    let (result, events) = f.publish(&state, f.args("r1", PublishKindArg::Extract, "histoire"));
    assert_eq!(
        result.unwrap_err().code,
        codes::AUDIO_WORKSHOP_PUBLISH_FAILED
    );
    assert!(events.is_empty());
    assert!(locked(&state.running).contains("r1"));
}

// ---------------------------------------------------------------- Reprise

/// Journal écrit à la main, au format du moteur (camelCase), pour les états que
/// `publish` ne laisse qu'après un plantage en plein rendu.
fn hand_written_journal(output: &Path, kind: &str, stage: &str) {
    let attempt = "deadbeef";
    let partial = format!("{}.{attempt}.partial", output.display());
    let name = output.file_name().unwrap().to_string_lossy();
    let dir = output.parent().unwrap().join(".story-studio-audio-edits");
    fs::create_dir_all(&dir).unwrap();
    let journal = json!({
        "version": 1, "output": output, "partial": partial, "kind": kind,
        "project": "projects/a.mbah", "attempt": attempt, "previousField": null,
        "stage": stage, "frames": 0, "channels": 0, "sha256": null
    });
    fs::write(
        dir.join(format!("{name}.{attempt}.publish.json")),
        serde_json::to_vec(&journal).unwrap(),
    )
    .unwrap();
}

fn report(state: &'static str, output: Option<&str>) -> RecoveryReport {
    RecoveryReport {
        state,
        output: output.map(str::to_owned),
    }
}

/// Un test par variante de `Recovery`, par la commande.
#[test]
fn recover_reports_every_recovery_state() {
    let f = Fixture::new();
    let media = Path::new(&f.workspace()).join("fichiers-importes");
    let dirs = [media.to_string_lossy().into_owned()];
    let project = "projects/a.mbah";
    let previous = f.scratch.file("old-field.flac");
    fs::write(&previous, b"old").unwrap();
    let previous_text = previous.to_string_lossy().into_owned();
    let published = |name: &str| {
        // Plantage : la publication validée n'est jamais confirmée (registre perdu).
        let state = AudioWorkshopState::default();
        let (result, _) = f.publish(
            &state,
            f.args(name, validation(Some(&previous), false), name),
        );
        let outcome = result.unwrap();
        locked(&state.pending).clear();
        outcome.output
    };

    // RolledBack : le projet enregistré désigne encore l'ancien champ.
    let rolled_back = published("rolled");
    assert_eq!(
        recover(project, &dirs, std::slice::from_ref(&previous_text), &[]),
        [report("rolledBack", Some(&rolled_back))]
    );
    assert!(!Path::new(&rolled_back).exists());

    // Completed : le projet enregistré désigne la sortie.
    let completed = published("completed");
    assert_eq!(
        recover(project, &dirs, std::slice::from_ref(&completed), &[]),
        [report("completed", Some(&completed))]
    );
    assert!(Path::new(&completed).is_file());

    // ProtectedKept : orpheline mais utilisée comme matière par une recette.
    let protected = published("protected");
    assert_eq!(
        recover(project, &dirs, &[], std::slice::from_ref(&protected)),
        [report("protectedKept", Some(&protected))]
    );
    assert!(Path::new(&protected).is_file());

    // Damaged : le contenu ne correspond plus à celui publié.
    let damaged = published("damaged");
    fs::write(&damaged, b"edited elsewhere").unwrap();
    assert_eq!(
        recover(project, &dirs, std::slice::from_ref(&damaged), &[]),
        [report("damaged", Some(&damaged))]
    );
    assert!(Path::new(&damaged).is_file());

    // NothingPublished : plantage en plein rendu, aucune sortie.
    hand_written_journal(&media.join("never.flac"), "validation", "rendering");
    assert_eq!(
        recover(project, &dirs, &[], &[]),
        [report("nothingPublished", None)]
    );

    // ExtractKept : un extrait reste (un fichier dès sa création).
    let extract = media.join("extract.flac");
    fs::write(&extract, b"extract").unwrap();
    hand_written_journal(&extract, "extract", "rendering");
    assert_eq!(
        recover(project, &dirs, &[], &[]),
        [report("extractKept", Some(&extract.to_string_lossy()))]
    );

    // Les journaux sont clos ; celui d'un autre projet n'est jamais jugé.
    assert!(journals(&media).is_empty());
    hand_written_journal(&media.join("other.flac"), "extract", "rendering");
    assert!(recover("projects/b.mbah", &dirs, &[], &[]).is_empty());
    assert_eq!(journals(&media).len(), 1);
}

#[test]
fn recover_ignores_missing_media_dirs() {
    let f = Fixture::new();
    let missing = f.scratch.file("nowhere");
    let dirs = [missing.to_string_lossy().into_owned()];
    assert!(recover("projects/a.mbah", &dirs, &[], &[]).is_empty());
}

// -------------------------------------------------------- Forme du contrat

#[test]
fn argument_and_result_shapes_are_the_documented_ones() {
    let kind: PublishKindArg = serde_json::from_value(
        json!({"validation": {"previousField": "a.flac", "sharedField": true}}),
    )
    .unwrap();
    assert!(matches!(
        kind,
        PublishKindArg::Validation {
            previous_field: Some(_),
            shared_field: true
        }
    ));
    let none: PublishKindArg = serde_json::from_value(
        json!({"validation": {"previousField": null, "sharedField": false}}),
    )
    .unwrap();
    assert!(matches!(
        none,
        PublishKindArg::Validation {
            previous_field: None,
            ..
        }
    ));
    assert!(matches!(
        serde_json::from_value::<PublishKindArg>(json!("extract")).unwrap(),
        PublishKindArg::Extract
    ));
    assert_eq!(
        serde_json::to_value(PublishEvent {
            request_id: "r".into(),
            stage: "done"
        })
        .unwrap(),
        json!({"requestId": "r", "stage": "done"})
    );
    assert_eq!(
        serde_json::to_value(report("rolledBack", Some("x"))).unwrap(),
        json!({"state": "rolledBack", "output": "x"})
    );
    assert_eq!(
        serde_json::to_value(report("nothingPublished", None)).unwrap(),
        json!({"state": "nothingPublished"})
    );
    // Un geste inconnu est refusé à la désérialisation.
    assert!(serde_json::from_value::<Gesture>(json!({"kind": "teleport"})).is_err());
}

/// D1 : la reprise et `roll_back` comparent les chemins par le jeton commun
/// (séparateurs, casse d'un chemin Windows), pas par chaîne.
#[cfg(windows)]
#[test]
fn recover_and_roll_back_compare_paths_with_the_common_key() {
    let f = Fixture::new();
    let media = Path::new(&f.workspace()).join("fichiers-importes");
    let dirs = [media.to_string_lossy().into_owned()];
    let previous = f.scratch.file("old-field.flac");
    fs::write(&previous, b"old").unwrap();
    let disguise = |path: &str| path.to_lowercase().replace(char::from(92u8), "/");

    let state = AudioWorkshopState::default();
    let (result, _) = f.publish(
        &state,
        f.args("r1", validation(Some(&previous), false), "histoire"),
    );
    let outcome = result.unwrap();
    locked(&state.pending).clear();
    assert_eq!(
        recover("projects/a.mbah", &dirs, &[disguise(&outcome.output)], &[]),
        [report("completed", Some(&outcome.output))]
    );
    assert!(Path::new(&outcome.output).is_file());

    let state = AudioWorkshopState::default();
    let (result, _) = f.publish(&state, f.args("r2", validation(None, false), "histoire2"));
    let outcome = result.unwrap();
    roll_back(
        &state,
        &outcome.publication_id.unwrap(),
        &[disguise(&outcome.output)],
    )
    .unwrap();
    assert!(Path::new(&outcome.output).is_file());
}

/// D2 : une validation publiée qui attend sa confirmation n'est pas jugée par
/// `recover` (rechargement de page ou réouverture dans la même session).
#[test]
fn recover_leaves_a_publication_waiting_for_confirmation() {
    let f = Fixture::new();
    let state = AudioWorkshopState::default();
    let media = Path::new(&f.workspace()).join("fichiers-importes");
    let dirs = [media.to_string_lossy().into_owned()];
    let (result, _) = f.publish(&state, f.args("r1", validation(None, false), "histoire"));
    let outcome = result.unwrap();
    let id = outcome.publication_id.clone().unwrap();
    assert!(recover_in(&state, "projects/a.mbah", &dirs, &[], &[]).is_empty());
    assert!(Path::new(&outcome.output).is_file());
    assert_eq!(journals(&media).len(), 1);
    confirm_assigned(&state, &id).unwrap();
    assert!(journals(&media).is_empty());
    assert!(Path::new(&outcome.output).is_file());
}

/// D3 : champ inconnu refusé, `previousField` et `duration` obligatoires
/// (mais `null` accepté).
#[test]
fn unknown_or_missing_fields_are_refused() {
    let gesture_err = |value: Value| serde_json::from_value::<Gesture>(value).is_err();
    assert!(gesture_err(
        json!({"kind": "cutRange", "start": 0, "stop": 1, "strat": 2})
    ));
    assert!(gesture_err(
        json!({"kind": "cutRange", "start": 0, "end": 1})
    ));
    assert!(!gesture_err(
        json!({"kind": "cutRange", "start": 0, "stop": 1})
    ));
    let f = Fixture::new();
    let source = serde_json::to_value(&f.source).unwrap();
    let place = |placement: Value| {
        json!({"kind": "place", "track": "t2", "id": "c", "source": source,
               "sourceIn": 0, "sourceOut": 22050, "placement": placement})
    };
    assert!(!gesture_err(place(json!({"kind": "append"}))));
    assert!(gesture_err(place(json!({"kind": "append", "x": 1}))));
    assert!(gesture_err(
        json!({"kind": "dragBlock", "track": "t", "id": "b", "destination": "t",
               "drop": {"kind": "exact", "at": 1, "x": 1}})
    ));
    let set_fade = |extra: Value| {
        let mut value = json!({"kind": "setFade", "track": "t", "block": "b", "side": "in"});
        value
            .as_object_mut()
            .unwrap()
            .extend(extra.as_object().unwrap().clone());
        value
    };
    assert!(gesture_err(set_fade(json!({}))));
    assert!(!gesture_err(set_fade(json!({"duration": null}))));
    assert!(!gesture_err(set_fade(json!({"duration": 10}))));

    let kind = |value: Value| serde_json::from_value::<PublishKindArg>(value).is_ok();
    assert!(kind(
        json!({"validation": {"previousField": null, "sharedField": false}})
    ));
    assert!(!kind(
        json!({"validation": {"previousFile": "x", "sharedField": false}})
    ));
    assert!(!kind(json!({"validation": {"sharedField": false}})));
    assert!(!kind(
        json!({"validation": {"previousField": null, "sharedField": false, "x": 1}})
    ));
}

/// Garde d'identité : un chemin `assigned` que `path_key` juge différent mais qui
/// désigne le même fichier (alias de casse d'APFS, simulé par un lien dur) protège
/// la sortie.
#[cfg(unix)]
#[test]
fn recover_keeps_an_output_an_assigned_alias_designates() {
    let f = Fixture::new();
    let media = Path::new(&f.workspace()).join("fichiers-importes");
    let dirs = [media.to_string_lossy().into_owned()];
    let state = AudioWorkshopState::default();
    let (result, _) = f.publish(&state, f.args("r1", validation(None, false), "histoire"));
    let outcome = result.unwrap();
    locked(&state.pending).clear();
    let alias = f.scratch.file("Alias.flac");
    fs::hard_link(&outcome.output, &alias).unwrap();
    assert_eq!(
        recover(
            "projects/a.mbah",
            &dirs,
            &[alias.to_string_lossy().into_owned()],
            &[]
        ),
        [report("completed", Some(&outcome.output))]
    );
    assert!(Path::new(&outcome.output).is_file());
}

/// Le `requestId` quitte le registre même si le fil de publication panique.
#[test]
fn the_request_id_leaves_the_registry_when_the_worker_panics() {
    let f = Fixture::new();
    let state = AudioWorkshopState::default();
    register(&state, "r1").unwrap();
    let panicked = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        let _ = run_registered(
            &state,
            f.args("r1", validation(None, false), "histoire"),
            f.ffmpeg.clone(),
            f.scratch.file("previews"),
            &|_| panic!("émission"),
        );
    }));
    assert!(panicked.is_err());
    assert!(register(&state, "r1").is_ok());
}
