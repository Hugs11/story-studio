//! Publication tout ou rien, reprise, validation depuis les
//! originaux : vrai ffmpeg, oracles relus hors du moteur.

use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::AtomicBool;
use std::sync::Arc;
use std::time::Duration;

use super::super::gestures::blocks::split_at;
use super::super::gestures::time::cut_range;
use super::super::provider::{CacheConfig, WorkCache};
use super::super::recipe::{Block, Recipe, Source, Track};
use super::super::render::ffmpeg_tests::{ffmpeg, generate, run, take_child_events, Scratch};
use super::super::render::{render_recipe, render_recipe_from_work_copy};
use super::journal::{Journal, Kind};
use super::*;
use crate::services::project_files::{
    audio_edit_dir_for, restore_audio_original, write_audio_edit_sidecar, AudioEditSidecar,
};

#[test]
fn publication_message_has_no_internal_debug_detail() {
    for error in [
        PublishError::OutputExists(PathBuf::from("destination.flac")),
        PublishError::Io(std::io::ErrorKind::PermissionDenied.into()),
    ] {
        let message = error.user_message();
        assert_eq!(message.code, codes::AUDIO_WORKSHOP_PUBLISH_FAILED);
        if matches!(error, PublishError::Io(_)) {
            let detail: UserMessage =
                serde_json::from_str(message.detail.as_deref().unwrap()).unwrap();
            assert_eq!(detail.code, codes::AUDIO_WORKSHOP_ACCESS_DENIED);
            assert_eq!(detail.detail, None);
        } else {
            assert_eq!(message.detail, None);
        }
    }
}

fn pcm16(ffmpeg: &Path, path: &Path) -> Vec<i16> {
    run(
        ffmpeg,
        &[
            "-i",
            path.to_str().unwrap(),
            "-c:a",
            "pcm_s16le",
            "-f",
            "s16le",
            "pipe:1",
        ],
    )
    .chunks_exact(2)
    .map(|bytes| i16::from_le_bytes(bytes.try_into().unwrap()))
    .collect()
}

fn block(id: &str, at: u64, range: std::ops::Range<u64>) -> Block {
    Block {
        id: id.into(),
        source_id: "s".into(),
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

fn recipe_of(source: Source, length: u64, blocks: Vec<Block>) -> Recipe {
    Recipe {
        length,
        sources: vec![source],
        tracks: vec![Track {
            id: "t".into(),
            gain_db: 0.0,
            follow_time: true,
            blocks,
        }],
        ..Recipe::empty()
    }
}

struct Fixture {
    ffmpeg: PathBuf,
    scratch: Scratch,
    original: PathBuf,
    source: Source,
}

impl Fixture {
    fn new() -> Self {
        let ffmpeg = ffmpeg();
        let scratch = Scratch::new();
        let original = scratch.file("original.wav");
        // Deux sinus de fréquences différentes : tout décalage se voit.
        generate(
            &ffmpeg,
            "aevalsrc=0.45*sin(2*PI*330*t)+0.3*sin(2*PI*1234*t*t/9):s=44100:d=3",
            &["-c:a", "pcm_s16le"],
            &original,
        );
        let source =
            Source::inspect("s".into(), &original, 0, &ffmpeg, &AtomicBool::new(false)).unwrap();
        Self {
            ffmpeg,
            scratch,
            original,
            source,
        }
    }

    fn whole(&self) -> Recipe {
        let length = self.source.length;
        recipe_of(self.source.clone(), length, vec![block("a", 0, 0..length)])
    }

    fn request(&self, recipe: Recipe, output: PathBuf, kind: PublishKind) -> PublishRequest {
        PublishRequest {
            recipe,
            ffmpeg: self.ffmpeg.clone(),
            sources: HashMap::from([("s".to_owned(), self.original.clone())]),
            output,
            kind,
            project: PROJECT.to_owned(),
            previews: Vec::new(),
            preview_root: self.scratch.file("previews"),
            work_cache: None,
        }
    }

    fn validation(&self, output: &Path, previous: Option<&Path>) -> PublishRequest {
        self.request(
            self.whole(),
            output.to_owned(),
            PublishKind::Validation {
                previous_field: previous.map(Path::to_owned),
                shared_field: false,
            },
        )
    }

    fn publish(&self, recipe: Recipe, output: &Path) -> Published {
        publish(self.request(
            recipe,
            output.to_owned(),
            PublishKind::Validation {
                previous_field: None,
                shared_field: false,
            },
        ))
        .unwrap()
    }

    fn cache(&self) -> WorkCache {
        let cache = WorkCache::open(
            self.scratch.file("cache"),
            &self.ffmpeg,
            CacheConfig::default(),
            Arc::new(|_| Ok(u64::MAX / 2)),
        )
        .unwrap();
        // La copie est produite d'abord : le rendu la lit.
        let reader = cache.acquire(&self.source, &self.original);
        assert!(cache.wait_idle(Duration::from_secs(60)));
        drop(reader);
        assert_eq!(cache.stats().entries, 1);
        cache
    }

    fn direct(&self, recipe: &Recipe, name: &str) -> PathBuf {
        let path = self.scratch.file(name);
        render_recipe(
            recipe,
            &self.ffmpeg,
            |_| Some(self.original.clone()),
            &path,
            &AtomicBool::new(false),
        )
        .unwrap();
        path
    }
}

const PROJECT: &str = "projects/a.mbah";

/// Fichiers de tentative (provisoires, journaux) présents pour cette sortie.
fn siblings(output: &Path, dir: &Path, suffix: &str) -> Vec<PathBuf> {
    let name = output.file_name().unwrap().to_str().unwrap().to_owned();
    let Ok(entries) = fs::read_dir(dir) else {
        return Vec::new();
    };
    entries
        .flatten()
        .map(|entry| entry.path())
        .filter(|path| {
            path.file_name()
                .and_then(|n| n.to_str())
                .is_some_and(|n| n.starts_with(&format!("{name}.")) && n.ends_with(suffix))
        })
        .collect()
}

fn journals_of(output: &Path) -> Vec<PathBuf> {
    siblings(
        output,
        &audio_edit_dir_for(output).unwrap(),
        ".publish.json",
    )
}

fn partials_of(output: &Path) -> Vec<PathBuf> {
    siblings(output, output.parent().unwrap(), ".partial")
}

fn journal_for(output: &Path, kind: Kind, project: &str) -> Journal {
    Journal::new(output, &partial_path(output, "x"), kind, None, project, "x")
}

fn never(_: &Path) -> bool {
    false
}

#[test]
fn rendering_recovery_preserves_another_projects_publication() {
    let f = Fixture::new();
    let state = ProjectState {
        assigned: &never,
        depended_on: &never,
    };
    for (name, kind) in [
        (
            "validation.flac",
            PublishKind::Validation {
                previous_field: Some(f.original.clone()),
                shared_field: false,
            },
        ),
        ("extract.flac", PublishKind::Extract),
    ] {
        let output = f.scratch.file(name);
        let interrupted = journal_for(&output, Kind::Validation, PROJECT);
        interrupted.write(&interrupted.path().unwrap()).unwrap();
        let is_extract = kind == PublishKind::Extract;
        let mut request = f.request(f.whole(), output.clone(), kind);
        request.project = "projects/b.mbah".into();
        publish(request).unwrap().confirm_assigned();
        if is_extract {
            // Un extrait n'écrit pas de sidecar. B lui a ajouté un lien de restauration.
            write_audio_edit_sidecar(
                &output,
                &AudioEditSidecar {
                    original_path: f.original.to_string_lossy().into_owned(),
                    ..AudioEditSidecar::default()
                },
            )
            .unwrap();
        }
        let sidecar = journal::sidecar_for(&output);
        let flac_bytes = fs::read(&output).unwrap();
        let sidecar_bytes = fs::read(&sidecar).unwrap();
        recover_publications(PROJECT, &[f.scratch.file("")], &state);
        assert!(
            fs::read(output).is_ok_and(|bytes| bytes == flac_bytes),
            "{name}"
        );
        assert!(
            fs::read(sidecar).is_ok_and(|bytes| bytes == sidecar_bytes),
            "{name}"
        );
    }
}

#[test]
fn publish_preserves_a_sidecar_without_its_flac() {
    let f = Fixture::new();
    let output = f.scratch.file("moved.flac");
    let sidecar = journal::sidecar_for(&output);
    fs::create_dir_all(sidecar.parent().unwrap()).unwrap();
    fs::write(&sidecar, b"foreign sidecar").unwrap();
    let result = publish(f.validation(&output, Some(&f.original)));
    assert_eq!(fs::read(sidecar).unwrap(), b"foreign sidecar");
    assert!(matches!(result, Err(PublishError::OutputExists(_))));
    assert!(!output.exists());
}

#[test]
fn recovery_preserves_a_sidecar_without_its_flac() {
    let scratch = Scratch::new();
    let output = scratch.file("moved.flac");
    let interrupted = journal_for(&output, Kind::Validation, PROJECT);
    interrupted.write(&interrupted.path().unwrap()).unwrap();
    let sidecar = journal::sidecar_for(&output);
    fs::write(&sidecar, b"foreign sidecar").unwrap();
    let state = ProjectState {
        assigned: &never,
        depended_on: &never,
    };
    recover_publications(PROJECT, &[scratch.file("")], &state);
    assert_eq!(
        fs::read(sidecar).ok().as_deref(),
        Some(b"foreign sidecar".as_slice())
    );
}

#[test]
fn unsupported_exclusive_rename_fails_closed() {
    let scratch = Scratch::new();
    let output = scratch.file("foreign.flac");
    let partial = scratch.file("owned.partial");
    fs::write(&partial, b"attempt").unwrap();
    let unsupported = || Err(io::Error::from(io::ErrorKind::Unsupported));
    let result = publish_by_rename_with(&partial, &output, |_, _| unsupported());
    assert!(
        matches!(result, Err(PublishError::Io(error)) if error.kind() == io::ErrorKind::Unsupported)
    );
    assert!(!output.exists());
    let result = publish_by_rename_with(&partial, &output, |_, target| {
        fs::write(target, b"foreign").unwrap();
        unsupported()
    });
    assert_eq!(fs::read(output).unwrap(), b"foreign");
    assert_eq!(fs::read(partial).unwrap(), b"attempt");
    assert!(
        matches!(result, Err(PublishError::Io(error)) if error.kind() == io::ErrorKind::Unsupported)
    );
}

#[test]
fn rollback_preserves_a_replaced_flac() {
    let f = Fixture::new();
    let output = f.scratch.file("replaced.flac");
    let published = publish(f.validation(&output, Some(&f.original))).unwrap();
    fs::remove_file(&output).unwrap();
    fs::write(&output, b"foreign FLAC").unwrap();
    let result = published.roll_back(never);
    assert_eq!(
        fs::read(output).ok().as_deref(),
        Some(b"foreign FLAC".as_slice())
    );
    assert!(result.is_err());
}

#[test]
fn sync_failure_cannot_authorize_assignment() {
    let f = Fixture::new();
    let output = f.scratch.file("sync.flac");
    rename::FAIL_SYNC_DIR.with(|path| path.replace(Some(f.scratch.file(""))));
    let result = publish_blocking(&f.validation(&output, Some(&f.original)));
    rename::FAIL_SYNC_DIR.with(|path| path.replace(None));
    assert!(
        matches!(result, Err(PublishError::Io(error)) if error.to_string() == "injected directory sync failure")
    );
    assert!(!output.exists());
    assert!(!journal::sidecar_for(&output).exists());
}

#[test]
fn publication_is_all_or_nothing_and_never_overwrites() {
    let f = Fixture::new();
    let output = f.scratch.file("out.flac");
    let published = f.publish(f.whole(), &output);
    let info = read_streaminfo(&output).unwrap();
    assert_eq!(
        (info.rate, info.bits, info.channels, info.frames),
        (44_100, 16, 1, f.source.length)
    );
    assert_eq!(published.report.frames_written, f.source.length);
    assert!(
        partials_of(&output).is_empty(),
        "le provisoire est retiré après le renommage"
    );
    assert_eq!(
        journals_of(&output),
        vec![published.journal.clone().unwrap()],
        "journal gardé jusqu'à l'affectation"
    );
    published.confirm_assigned();
    assert!(journals_of(&output).is_empty());

    // Une sortie existante n'est jamais écrasée (octets inchangés).
    let before = fs::read(&output).unwrap();
    let again = publish(f.validation(&output, None));
    assert!(matches!(again, Err(PublishError::OutputExists(_))));
    assert_eq!(fs::read(&output).unwrap(), before);
    assert!(partials_of(&output).is_empty());
    assert!(journals_of(&output).is_empty());
    // Même chose au moment du lien : cible apparue pendant le rendu.
    let racing = f.scratch.file("racing.flac");
    let partial = f.scratch.file("racing.flac.partial");
    fs::write(&partial, b"x").unwrap();
    fs::write(&racing, b"someone else").unwrap();
    assert!(matches!(
        link_no_clobber(&partial, &racing),
        Err(PublishError::OutputExists(_))
    ));
    assert_eq!(fs::read(&racing).unwrap(), b"someone else");
}

#[test]
fn failed_render_leaves_nothing_visible() {
    let f = Fixture::new();
    let output = f.scratch.file("failed.flac");
    let mut request = f.validation(&output, None);
    request.sources.clear();
    let error = publish(request).unwrap_err();
    assert!(matches!(
        error,
        PublishError::Render(RenderError::UnresolvedSource(_))
    ));
    assert!(!output.exists());
    assert!(partials_of(&output).is_empty());
    assert!(journals_of(&output).is_empty());
    assert_eq!(error.user_message().code, "AUDIO_WORKSHOP_CHECK_FAILED");
}

#[test]
fn preview_wav_is_deleted_before_validation_and_never_a_source() {
    let f = Fixture::new();
    let root = f.scratch.file("previews");
    fs::create_dir_all(&root).unwrap();
    let preview = root.join(format!("{AUDIO_PREVIEW_PREFIX}one.wav"));
    fs::copy(&f.original, &preview).unwrap();
    // Le rendu échoue (aucune source résolue) : l'aperçu a pourtant disparu
    // avant, donc la suppression précède le rendu.
    let mut request = f.validation(&f.scratch.file("a.flac"), None);
    request.previews = vec![preview.clone()];
    request.sources.clear();
    assert!(publish(request).is_err());
    assert!(!preview.exists());

    // Succès : l'aperçu est supprimé, le son vient des originaux.
    fs::copy(&f.original, &preview).unwrap();
    let mut request = f.validation(&f.scratch.file("b.flac"), None);
    request.previews = vec![preview.clone()];
    let published = publish(request).unwrap();
    assert!(!preview.exists());
    published.confirm_assigned();

    // Un aperçu ne peut pas être la matière du rendu.
    fs::copy(&f.original, &preview).unwrap();
    let mut request = f.validation(&f.scratch.file("c.flac"), None);
    request.sources.insert("s".into(), preview.clone());
    assert!(matches!(
        publish(request),
        Err(PublishError::PreviewAsSource(_))
    ));
    assert!(!f.scratch.file("c.flac").exists());
    // Un chemin qui n'est pas un aperçu géré est refusé avant tout rendu.
    let mut request = f.validation(&f.scratch.file("d.flac"), None);
    request.previews = vec![f.original.clone()];
    assert!(matches!(publish(request), Err(PublishError::Preview(_))));
    assert!(f.original.exists());
}

#[test]
fn validated_sound_equals_the_direct_render_from_originals() {
    let f = Fixture::new();
    let direct = f.direct(&f.whole(), "direct.flac");
    let published = f.publish(f.whole(), &f.scratch.file("validated.flac"));
    assert_eq!(
        pcm16(&f.ffmpeg, &published.output),
        pcm16(&f.ffmpeg, &direct)
    );
}

fn gapped(f: &Fixture) -> Recipe {
    // Plusieurs blocs de la même source, dans l'ordre, avec trous.
    assert!(f.source.length > 80_000);
    recipe_of(
        f.source.clone(),
        60_000,
        vec![
            block("a", 0, 0..20_000),
            block("b", 20_000, 30_000..50_000),
            block("c", 40_000, 60_000..80_000),
        ],
    )
}

#[test]
fn work_copy_render_is_pcm_equal_to_the_direct_pipe_and_checks_identity() {
    let f = Fixture::new();
    let recipe = gapped(&f);
    let direct = f.direct(&recipe, "direct.flac");
    let cache = f.cache();
    let copied = f.scratch.file("copied.flac");
    render_recipe_from_work_copy(
        &recipe,
        &f.ffmpeg,
        |_| Some(f.original.clone()),
        &cache,
        &copied,
        &AtomicBool::new(false),
    )
    .unwrap();
    assert_eq!(pcm16(&f.ffmpeg, &copied), pcm16(&f.ffmpeg, &direct));

    // Identité forte : un original modifié (même taille, un octet changé au
    // milieu) est refusé même avec une copie en cache.
    let mut bytes = fs::read(&f.original).unwrap();
    let middle = bytes.len() / 2;
    bytes[middle] ^= 1;
    let altered = f.scratch.file("altered.wav");
    fs::write(&altered, &bytes).unwrap();
    let refused = f.scratch.file("refused.flac");
    let error = render_recipe_from_work_copy(
        &recipe,
        &f.ffmpeg,
        |_| Some(altered.clone()),
        &cache,
        &refused,
        &AtomicBool::new(false),
    )
    .unwrap_err();
    assert!(matches!(error, RenderError::SourceCheck { .. }));
    assert!(!refused.exists());

    // Par le publieur : même son que depuis les originaux.
    let mut request = f.request(
        recipe.clone(),
        f.scratch.file("via-publisher.flac"),
        PublishKind::Extract,
    );
    request.work_cache = Some(Arc::new(cache));
    let published = publish(request).unwrap();
    assert_eq!(
        pcm16(&f.ffmpeg, &published.output),
        pcm16(&f.ffmpeg, &direct)
    );
}

#[test]
fn blocks_of_one_source_share_a_decoder_without_changing_a_sample() {
    let f = Fixture::new();
    let recipe = gapped(&f);
    take_child_events();
    let output = f.direct(&recipe, "shared.flac");
    let events = take_child_events();
    // Un décodeur pour les trois blocs + l'encodeur, tous attendus.
    assert_eq!(events.len(), 2, "{events:?}");
    assert!(events.iter().all(|(_, waited)| *waited));
    // Oracle indépendant : la copie de travail (décodage intégral, sans partage).
    let cache = f.cache();
    let reference = f.scratch.file("reference.flac");
    render_recipe_from_work_copy(
        &recipe,
        &f.ffmpeg,
        |_| Some(f.original.clone()),
        &cache,
        &reference,
        &AtomicBool::new(false),
    )
    .unwrap();
    assert_eq!(pcm16(&f.ffmpeg, &output), pcm16(&f.ffmpeg, &reference));
    // Un bloc qui revient en arrière dans la source ouvre un second décodeur.
    let backwards = recipe_of(
        f.source.clone(),
        40_000,
        vec![block("a", 0, 50_000..70_000), block("b", 20_000, 0..20_000)],
    );
    take_child_events();
    f.direct(&backwards, "backwards.flac");
    assert_eq!(take_child_events().len(), 3);
}

#[test]
fn cut_is_identity_on_the_kept_range() {
    let f = Fixture::new();
    let whole = f.whole();
    let render = |recipe: &Recipe, name: &str| pcm16(&f.ffmpeg, &f.direct(recipe, name));
    let uncut = render(&whole, "uncut.flac");
    let source_pcm = pcm16(&f.ffmpeg, &f.original);

    // Couper en plusieurs endroits sans autre geste : mêmes codes s16, au bit près.
    let split = split_at(&whole, "t", 50_000).unwrap();
    let split = split_at(&split, "t", 90_001).unwrap();
    let split = split_at(&split, "t", 90_002).unwrap();
    assert_eq!(render(&split, "split.flac"), uncut);

    // Retirer une plage : l'avant est identique au bit près (mêmes positions,
    // donc même tramage) ; l'après est la source à ±1 LSB (tramage décalé),
    // hors micro-fondus de 441 trames aux raccords et en fin de fichier.
    let (start, stop) = (40_000usize, 60_000usize);
    let cut = cut_range(&whole, start as u64, stop as u64).unwrap();
    let kept = render(&cut, "cut.flac");
    assert_eq!(kept.len(), uncut.len() - (stop - start));
    assert_eq!(kept[..start - 441], uncut[..start - 441]);
    for index in start + 441..kept.len() - 441 {
        let wanted = i32::from(source_pcm[index + (stop - start)]);
        assert!(
            (i32::from(kept[index]) - wanted).abs() <= 1,
            "trame {index}"
        );
    }
}

fn assigned_to(target: &Path) -> impl Fn(&Path) -> bool + '_ {
    move |path| path == target
}

#[test]
fn interruption_between_flac_and_assignment_keeps_the_old_field_on_reopen() {
    let f = Fixture::new();
    let previous = f.scratch.file("old-field.flac");
    fs::write(&previous, b"old field sound").unwrap();
    let output = f.scratch.file("new.flac");
    let published = publish(f.validation(&output, Some(&previous))).unwrap();
    // Plantage : ni `confirm_assigned` ni enregistrement du projet.
    drop(published);
    assert!(output.exists() && !journals_of(&output).is_empty());
    let old_field = assigned_to(&previous);
    let state = ProjectState {
        assigned: &old_field,
        depended_on: &never,
    };
    let outcomes = recover_publications(PROJECT, &[f.scratch.file("")], &state);
    assert_eq!(outcomes, vec![Recovery::RolledBack(output.clone())]);
    // Un seul des deux états : l'ancien champ, rien du nouveau.
    assert_eq!(fs::read(&previous).unwrap(), b"old field sound");
    assert!(!output.exists());
    assert!(journals_of(&output).is_empty());
    assert!(!super::journal::sidecar_for(&output).exists());
    // Une seconde réouverture ne trouve plus rien.
    assert!(recover_publications(PROJECT, &[f.scratch.file("")], &state).is_empty());
}

#[test]
fn interruption_after_the_project_was_saved_completes_on_reopen() {
    let f = Fixture::new();
    let output = f.scratch.file("new.flac");
    let published = f.publish(f.whole(), &output);
    let bytes = fs::read(&output).unwrap();
    drop(published);
    let new_field = assigned_to(&output);
    let state = ProjectState {
        assigned: &new_field,
        depended_on: &never,
    };
    assert_eq!(
        recover_publications(PROJECT, &[f.scratch.file("")], &state),
        vec![Recovery::Completed(output.clone())]
    );
    assert_eq!(fs::read(&output).unwrap(), bytes);
    assert!(journals_of(&output).is_empty());
}

#[test]
fn interruption_during_rendering_removes_the_partial_only() {
    let f = Fixture::new();
    let output = f.scratch.file("never.flac");
    let partial = partial_path(&output, "x");
    let dir = partial.parent().unwrap();
    fs::create_dir(dir).unwrap();
    fs::write(&partial, b"fLaC half written").unwrap();
    let mut journal = journal_for(&output, Kind::Validation, PROJECT);
    journal.reserve_partial(
        FileIdentity::directory_at(dir).unwrap(),
        FileIdentity::at(&partial).unwrap(),
    );
    journal.write(&journal.path().unwrap()).unwrap();
    let state = ProjectState {
        assigned: &never,
        depended_on: &never,
    };
    assert_eq!(
        recover_publications(PROJECT, &[f.scratch.file("")], &state),
        vec![Recovery::NothingPublished]
    );
    assert!(!partial.exists() && !output.exists());
}

#[test]
fn reopening_preserves_a_foreign_replacement_for_an_interrupted_partial() {
    let scratch = Scratch::new();
    let output = scratch.file("interrupted.flac");
    let partial = partial_path(&output, "x");
    let dir = partial.parent().unwrap();
    fs::create_dir(dir).unwrap();
    fs::write(&partial, b"fLaC half written").unwrap();
    let mut journal = journal_for(&output, Kind::Validation, PROJECT);
    journal.reserve_partial(
        FileIdentity::directory_at(dir).unwrap(),
        FileIdentity::at(&partial).unwrap(),
    );
    journal.write(&journal.path().unwrap()).unwrap();

    // Garder l'ancien fichier vivant exclut toute réutilisation de son identité.
    fs::rename(&partial, scratch.file("original.partial")).unwrap();
    let foreign = b"\x00foreign partial\xff\r\n";
    fs::write(&partial, foreign).unwrap();
    let state = ProjectState {
        assigned: &never,
        depended_on: &never,
    };
    assert_eq!(
        recover_publications(PROJECT, &[scratch.file("")], &state),
        vec![Recovery::NothingPublished]
    );
    assert_eq!(fs::read(&partial).unwrap(), foreign);
}

#[test]
fn reopen_protects_dependent_and_damaged_files_and_keeps_extracts() {
    let f = Fixture::new();
    // Extrait déjà créé : intact après la reprise, même si d'autres
    // publications interrompues sont jugées en même temps.
    let extract = f.scratch.file("extract.flac");
    let kept = publish(f.request(f.whole(), extract.clone(), PublishKind::Extract)).unwrap();
    let extract_bytes = fs::read(&extract).unwrap();
    assert!(kept.journal.is_none() && journals_of(&extract).is_empty());
    // Un extrait dont le journal est resté (plantage avant sa clôture).
    let stale = f.scratch.file("stale-extract.flac");
    fs::copy(&extract, &stale).unwrap();
    let stale_journal = journal_for(&stale, Kind::Extract, PROJECT);
    stale_journal.write(&stale_journal.path().unwrap()).unwrap();

    let dependent = f.scratch.file("dependent.flac");
    let damaged = f.scratch.file("damaged.flac");
    let orphan = f.scratch.file("orphan.flac");
    for path in [&dependent, &damaged, &orphan] {
        f.publish(f.whole(), path);
    }
    let mut bytes = fs::read(&damaged).unwrap();
    let last = bytes.len() - 1;
    bytes[last] ^= 0xff;
    fs::write(&damaged, bytes).unwrap();
    let depended = |path: &Path| path == dependent;
    let state = ProjectState {
        assigned: &never,
        depended_on: &depended,
    };
    let mut outcomes = recover_publications(PROJECT, &[f.scratch.file("")], &state);
    outcomes.sort_by_key(|outcome| format!("{outcome:?}"));
    assert_eq!(
        outcomes,
        vec![
            Recovery::Damaged(damaged.clone()),
            Recovery::ExtractKept(stale.clone()),
            Recovery::ProtectedKept(dependent.clone()),
            Recovery::RolledBack(orphan.clone()),
        ]
    );
    assert!(dependent.exists() && damaged.exists() && stale.exists());
    assert!(!orphan.exists());
    assert_eq!(fs::read(&extract).unwrap(), extract_bytes);
    assert!(recover_publications(PROJECT, &[f.scratch.file("")], &state).is_empty());
}

#[test]
fn roll_back_after_a_failed_assignment_keeps_the_old_field() {
    let f = Fixture::new();
    let previous = f.scratch.file("field.flac");
    fs::write(&previous, b"field").unwrap();
    let output = f.scratch.file("replacement.flac");
    let published = publish(f.validation(&output, Some(&previous))).unwrap();
    published.roll_back(never).unwrap();
    assert!(!output.exists() && journals_of(&output).is_empty());
    assert_eq!(fs::read(&previous).unwrap(), b"field");
}

#[test]
fn restoration_still_works_from_an_old_sidecar_after_a_new_validation() {
    let f = Fixture::new();
    let workspace = f.scratch.file("workspace");
    let media = workspace.join("fichiers-importes");
    fs::create_dir_all(&media).unwrap();
    // Ancienne chaîne : champ édité + original + sidecar au format historique.
    let original = media.join("voice.original.wav");
    fs::copy(&f.original, &original).unwrap();
    let previous = media.join("voice_edit_1.flac");
    fs::write(&previous, b"previously edited").unwrap();
    write_audio_edit_sidecar(
        &previous,
        &AudioEditSidecar {
            original_path: original.to_string_lossy().into_owned(),
            mode: "chain".into(),
            ..AudioEditSidecar::default()
        },
    )
    .unwrap();
    let output = media.join("voice_edit_2.flac");
    let published = publish(f.validation(&output, Some(&previous))).unwrap();
    // Le nouveau fichier garde l'original d'origine, pas l'ancien champ.
    let sidecar = crate::services::project_files::read_audio_edit_sidecar(&output).unwrap();
    assert_eq!(Path::new(&sidecar.original_path), original);
    let restored = restore_audio_original(
        output.to_str().unwrap(),
        None,
        Some(workspace.to_str().unwrap()),
        true,
    )
    .unwrap();
    assert!(restored.path_changed);
    let restored_path = PathBuf::from(&restored.output_path);
    assert_eq!(
        fs::read(&restored_path).unwrap(),
        fs::read(&original).unwrap()
    );
    // L'ancien champ et son sidecar sont intacts.
    assert_eq!(fs::read(&previous).unwrap(), b"previously edited");
    assert!(crate::services::project_files::read_audio_edit_sidecar(&previous).is_some());
    published.confirm_assigned();
    assert!(audio_edit_dir_for(&output).is_ok());
}

/// Une relance vers la même sortie, pendant que la tentative annulée n'a pas
/// encore fini de se défaire : le réveil tardif de l'ancienne ne touche à rien
/// de la nouvelle (sortie, sidecar, journal).

#[test]
fn another_projects_journals_are_left_in_place() {
    let f = Fixture::new();
    let output = f.scratch.file("shared.flac");
    let mut request = f.validation(&output, None);
    request.project = "projects/a.mbah".into();
    let published = publish(request).unwrap();
    let journal = published.journal.clone().unwrap();
    drop(published);
    // Le projet B (même dossier médias) est ouvert : l'état de B ne désigne
    // rien, mais la publication de A n'est pas la sienne.
    let state = ProjectState {
        assigned: &never,
        depended_on: &never,
    };
    assert!(recover_publications("projects/b.mbah", &[f.scratch.file("")], &state).is_empty());
    assert!(output.exists() && journal.exists());
    // A rouvert avec son état enregistré : la reprise est la sienne.
    let a_field = assigned_to(&output);
    let state = ProjectState {
        assigned: &a_field,
        depended_on: &never,
    };
    assert_eq!(
        recover_publications("projects/a.mbah", &[f.scratch.file("")], &state),
        vec![Recovery::Completed(output.clone())]
    );
    assert!(output.exists() && !journal.exists());
}

#[test]
fn an_existing_outputs_sidecar_is_never_rewritten_or_removed() {
    let f = Fixture::new();
    let output = f.scratch.file("twice.flac");
    let previous = f.scratch.file("previous.flac");
    fs::write(&previous, b"previous").unwrap();
    // La relance a publié : sortie, sidecar, journal.
    let published = publish(f.validation(&output, Some(&previous))).unwrap();
    // Une autre sortie occupée : refusée, et sans toucher au sidecar existant.
    let sidecar = super::journal::sidecar_for(&output);
    let sidecar_bytes = fs::read(&sidecar).unwrap();
    let second = publish(f.validation(&output, Some(&previous)));
    assert!(matches!(second, Err(PublishError::OutputExists(_))));
    assert_eq!(fs::read(&sidecar).unwrap(), sidecar_bytes);
    assert!(published.journal.as_ref().unwrap().exists());
    // Un sidecar étranger n'est jamais écrasé (create_new), même si la sortie
    // n'existe pas encore au moment du contrôle.
    let foreign = f.scratch.file("foreign.flac");
    fs::create_dir_all(audio_edit_dir_for(&foreign).unwrap()).unwrap();
    // Sortie présente avec son sidecar : refus avant écriture.
    fs::write(&foreign, b"foreign").unwrap();
    fs::write(super::journal::sidecar_for(&foreign), b"{\"theirs\":1}").unwrap();
    assert!(write_validation_sidecar(&foreign, &previous, false).is_err());
    assert_eq!(
        fs::read(super::journal::sidecar_for(&foreign)).unwrap(),
        b"{\"theirs\":1}"
    );
}

#[test]
fn a_busy_output_is_refused_while_an_attempt_lives() {
    let f = Fixture::new();
    let output = f.scratch.file("busy.flac");
    let claim = LiveOutput::claim(&output).unwrap();
    let refused = publish(f.validation(&output, None));
    assert!(matches!(refused, Err(PublishError::OutputBusy(_))));
    assert!(!output.exists());
    drop(claim);
    f.publish(f.whole(), &output).confirm_assigned();
}

#[test]
fn rename_never_replaces_an_existing_target() {
    let scratch = Scratch::new();
    let (from, to) = (scratch.file("from.bin"), scratch.file("to.bin"));
    fs::write(&from, b"new").unwrap();
    fs::write(&to, b"existing").unwrap();
    let error = rename::rename_no_replace(&from, &to).unwrap_err();
    assert_eq!(error.kind(), io::ErrorKind::AlreadyExists, "{error:?}");
    assert_eq!(fs::read(&to).unwrap(), b"existing");
    assert!(from.exists());
    // Même contrat par le repli de publication.
    assert!(matches!(
        publish_by_rename(&from, &to),
        Err(PublishError::OutputExists(_))
    ));
    assert_eq!(fs::read(&to).unwrap(), b"existing");
    fs::remove_file(&to).unwrap();
    publish_by_rename(&from, &to).unwrap();
    assert_eq!(fs::read(&to).unwrap(), b"new");
    assert!(!from.exists());
    rename::sync_dir(to.parent().unwrap()).unwrap();
}

/// Contrat #44 : l'attente vient du code publié en 0.9.13 (`apply_audio_edit`,
/// figé par `git show 5948eb8f:src-tauri/src/services/project_files/audio/edit/operations.rs`
/// dans la fixture, jamais déduit de `write_validation_sidecar`.
#[test]
fn shared_field_sidecar_matches_the_published_0_9_13_rule() {
    use crate::services::project_files::read_audio_edit_sidecar;
    let f = Fixture::new();
    let workspace = f.scratch.file("workspace");
    let media = workspace.join("fichiers-importes");
    fs::create_dir_all(&media).unwrap();
    let original = media.join("voice.original.wav");
    fs::copy(&f.original, &original).unwrap();
    // Premier dérivé : un vrai FLAC, relié à l'original par son sidecar.
    let first = media.join("voice_edit_1.flac");
    fs::copy(f.direct(&f.whole(), "derived.flac"), &first).unwrap();
    let link = |path: &Path| {
        write_audio_edit_sidecar(
            path,
            &AudioEditSidecar {
                original_path: original.to_string_lossy().into_owned(),
                mode: "chain".into(),
                ..AudioEditSidecar::default()
            },
        )
        .unwrap();
    };
    link(&first);
    let oracle: serde_json::Value =
        serde_json::from_str(include_str!("fixtures/legacy-sidecar-5948eb8f.json")).unwrap();
    let same = |a: &Path, b: &Path| fs::canonicalize(a).unwrap() == fs::canonicalize(b).unwrap();
    let publish_with = |output: &str, previous: &Path, shared_field: bool| {
        let output = media.join(output);
        let mut request = f.validation(&output, Some(previous));
        request.kind = PublishKind::Validation {
            previous_field: Some(previous.to_owned()),
            shared_field,
        };
        publish(request).unwrap().confirm_assigned();
        PathBuf::from(read_audio_edit_sidecar(&output).unwrap().original_path)
    };

    // Champ partagé : 0.9.13 rattache la copie au premier dérivé, pas à l'original.
    let expected_shared = match oracle["sharedOriginal"].as_str() {
        Some("firstDerivative") => first.clone(),
        other => panic!("unexpected legacy oracle: {other:?}"),
    };
    assert!(same(&expected_shared, &first), "{expected_shared:?}");
    let ours_shared = publish_with("copy_edit_2.flac", &first, true);
    assert!(same(&ours_shared, &expected_shared), "{ours_shared:?}");

    // Champ non partagé : 0.9.13 garde l'original d'origine.
    let second = media.join("voice_edit_3.flac");
    fs::copy(&first, &second).unwrap();
    link(&second);
    let expected_alone = match oracle["unsharedOriginal"].as_str() {
        Some("original") => original.clone(),
        other => panic!("unexpected legacy oracle: {other:?}"),
    };
    assert!(same(&expected_alone, &original), "{expected_alone:?}");
    let ours_alone = publish_with("alone_edit_4.flac", &first, false);
    assert!(same(&ours_alone, &expected_alone), "{ours_alone:?}");

    // Restaurer la copie rend d'abord le premier dérivé, puis la source.
    let copy = media.join("copy_edit_2.flac");
    let restore = |path: &Path| {
        let restored =
            restore_audio_original(path.to_str().unwrap(), None, workspace.to_str(), true).unwrap();
        fs::read(restored.output_path).unwrap()
    };
    assert_eq!(restore(&copy), fs::read(&first).unwrap());
    assert_eq!(restore(&first), fs::read(&original).unwrap());
}
