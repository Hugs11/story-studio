//! Tâches partagées : un demandeur qui annule s'en détache, la tâche n'est
//! annulée que si plus personne ne l'attend, un demandeur arrivé après
//! l'annulation la relance.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use super::*;

/// Lance une analyse sur un fil ; rend son drapeau d'annulation et son résultat.
fn spawn_request(
    ctx: &AnalysisContext,
    path: &Path,
) -> (
    Arc<AtomicBool>,
    std::thread::JoinHandle<Result<Arc<SoundAnalysis>, AnalysisError>>,
) {
    let cancel = Arc::new(AtomicBool::new(false));
    let flag = cancel.clone();
    let ctx = ctx.clone();
    let path = path.to_path_buf();
    let handle = std::thread::spawn(move || {
        let request = request(&path, MeasureSet::WITH_ENVELOPE);
        analyze(&ctx, &request, &|| flag.load(Ordering::SeqCst))
    });
    (cancel, handle)
}

#[test]
fn one_requester_cancels_the_other_still_gets_the_full_result() {
    let dir = scratch("shared-one");
    let path = sine_wav(&dir, "slow.wav", 4.0);
    let ctx = slow_context();
    let (cancel_a, first) = spawn_request(&ctx, &path);
    wait_for_launch(&ctx, 1);
    let (_cancel_b, second) = spawn_request(&ctx, &path);
    std::thread::sleep(Duration::from_millis(300));
    let canceled_at = Instant::now();
    cancel_a.store(true, Ordering::SeqCst);
    let result_a = first.join().unwrap();
    assert_eq!(result_a.unwrap_err(), AnalysisError::Cancelled);
    assert!(
        canceled_at.elapsed() < Duration::from_secs(2),
        "le demandeur qui annule doit rendre la main vite"
    );
    let result_b = second.join().unwrap();
    let analysis = result_b.expect("B reçoit le résultat complet");
    assert_eq!(analysis.decodability, Decodability::Clean);
    assert!(analysis.envelope.as_ref().is_some_and(|e| e.len() > 100));
    assert_eq!(
        ctx.launch_count(),
        1,
        "un seul lancement pour deux demandeurs"
    );
}

#[test]
fn when_everybody_cancels_the_child_is_killed_and_nothing_is_cached() {
    let dir = scratch("shared-all");
    let path = sine_wav(&dir, "slow.wav", 6.0);
    let ctx = slow_context();
    let (cancel_a, first) = spawn_request(&ctx, &path);
    wait_for_launch(&ctx, 1);
    let (cancel_b, second) = spawn_request(&ctx, &path);
    std::thread::sleep(Duration::from_millis(300));
    let canceled_at = Instant::now();
    cancel_a.store(true, Ordering::SeqCst);
    cancel_b.store(true, Ordering::SeqCst);
    let result_a = first.join().unwrap();
    let result_b = second.join().unwrap();
    assert_eq!(result_a.unwrap_err(), AnalysisError::Cancelled);
    assert_eq!(result_b.unwrap_err(), AnalysisError::Cancelled);
    assert!(
        canceled_at.elapsed() < Duration::from_secs(2),
        "l'enfant doit être tué, pas attendu jusqu'à la fin du son de 6 s"
    );
    assert_eq!(ctx.launch_count(), 1);
    assert_eq!(
        ctx.cached_entries(),
        0,
        "une annulation n'écrit aucune entrée"
    );
}

#[test]
fn a_requester_arriving_after_the_cancellation_restarts_the_analysis() {
    let dir = scratch("shared-late");
    let path = sine_wav(&dir, "slow.wav", 3.0);
    let ctx = slow_context();
    let (cancel_a, first) = spawn_request(&ctx, &path);
    wait_for_launch(&ctx, 1);
    cancel_a.store(true, Ordering::SeqCst);
    let result_a = first.join().unwrap();
    assert_eq!(result_a.unwrap_err(), AnalysisError::Cancelled);
    let (_cancel_b, second) = spawn_request(&ctx, &path);
    let result_b = second.join().unwrap();
    assert_eq!(
        result_b.expect("B relance et réussit").decodability,
        Decodability::Clean
    );
    assert_eq!(ctx.launch_count(), 2);
    assert_eq!(ctx.cached_entries(), 1);
}

#[test]
fn cancellation_before_the_request_starts_no_process() {
    let dir = scratch("shared-early");
    let path = sine_wav(&dir, "short.wav", 0.5);
    let ctx = AnalysisContext::new(ffmpeg());
    let result = analyze(&ctx, &request(&path, MeasureSet::BASE), &|| true);
    assert_eq!(result.unwrap_err(), AnalysisError::Cancelled);
    assert_eq!(ctx.launch_count(), 0);
}

#[test]
fn a_missing_ffmpeg_is_typed_and_caches_nothing() {
    let dir = scratch("shared-missing");
    let path = sine_wav(&dir, "short.wav", 0.5);
    let ctx = AnalysisContext::new(dir.join("absent-ffmpeg.exe"));
    let result = analyze(&ctx, &request(&path, MeasureSet::BASE), &never);
    assert_eq!(result.unwrap_err(), AnalysisError::NotLaunched);
    assert_eq!(ctx.cached_entries(), 0);
}

#[test]
fn a_deadline_is_typed_and_caches_nothing() {
    let dir = scratch("shared-deadline");
    let path = sine_wav(&dir, "slow.wav", 4.0);
    let ctx = slow_context();
    let mut slow = request(&path, MeasureSet::BASE);
    set_deadline_in(&mut slow, Duration::from_millis(300));
    let result = analyze(&ctx, &slow, &never);
    assert_eq!(result.unwrap_err(), AnalysisError::TimedOut);
    assert_eq!(ctx.cached_entries(), 0);
}

#[test]
fn a_joiner_keeps_its_own_deadline_and_leaves_the_others_running() {
    let dir = scratch("shared-joiner-deadline");
    let path = sine_wav(&dir, "slow.wav", 4.0);
    let ctx = slow_context();
    // Le créateur a tout son temps.
    let (_cancel, creator) = spawn_request(&ctx, &path);
    wait_for_launch(&ctx, 1);
    // Le demandeur qui rejoint a une échéance courte : il la subit, pas celle du créateur.
    let mut hurried = request(&path, MeasureSet::WITH_ENVELOPE);
    set_deadline_in(&mut hurried, Duration::from_millis(300));
    let started = Instant::now();
    let joined = analyze(&ctx, &hurried, &never);
    assert_eq!(joined.unwrap_err(), AnalysisError::TimedOut);
    assert!(
        started.elapsed() < Duration::from_secs(2),
        "le demandeur pressé rend la main à SON échéance"
    );
    let analysis = creator
        .join()
        .unwrap()
        .expect("le créateur reçoit son résultat");
    assert_eq!(analysis.decodability, Decodability::Clean);
    assert_eq!(ctx.launch_count(), 1, "la tâche n'a pas été annulée");
}

#[test]
fn the_creator_timing_out_does_not_cut_a_joiner_with_more_time() {
    // Marge large : sous charge, le demandeur patient doit avoir rejoint la tâche
    // avant l'échéance du créateur (sinon il la relancerait : 2 lancements).
    let dir = scratch("shared-creator-deadline");
    let path = sine_wav(&dir, "slow.wav", 6.0);
    let ctx = slow_context();
    let creator_ctx = ctx.clone();
    let creator_path = path.clone();
    let creator = std::thread::spawn(move || {
        let mut hurried = request(&creator_path, MeasureSet::WITH_ENVELOPE);
        set_deadline_in(&mut hurried, Duration::from_secs(2));
        analyze(&creator_ctx, &hurried, &never)
    });
    wait_for_launch(&ctx, 1);
    let (_cancel, patient) = spawn_request(&ctx, &path);
    assert_eq!(
        creator.join().unwrap().unwrap_err(),
        AnalysisError::TimedOut
    );
    let analysis = patient
        .join()
        .unwrap()
        .expect("le demandeur patient reçoit le résultat");
    assert_eq!(analysis.decodability, Decodability::Clean);
    assert_eq!(ctx.launch_count(), 1);
}

#[test]
fn a_deadline_already_reached_launches_nothing() {
    let dir = scratch("shared-expired");
    let path = sine_wav(&dir, "short.wav", 0.5);
    let ctx = AnalysisContext::new(ffmpeg());
    let mut expired = request(&path, MeasureSet::BASE);
    set_deadline_in(&mut expired, Duration::ZERO);
    assert_eq!(
        analyze(&ctx, &expired, &never).unwrap_err(),
        AnalysisError::TimedOut
    );
    assert_eq!(ctx.launch_count(), 0);
}

#[test]
fn an_expired_deadline_neither_creates_nor_joins_a_task() {
    // La tâche ne doit même pas naître : le travail n'est jamais appelé (sans
    // la garde, un fil est créé pour rien et l'appelle avant de voir `cancel`).
    let dir = scratch("shared-expired-engine");
    let path = sine_wav(&dir, "short.wav", 0.5);
    let ctx = AnalysisContext::new(ffmpeg());
    let key = TaskKey::Analysis(ctx.analysis_key(sha_of(&path), None, DownmixLaw::Ordinary));
    let called = Arc::new(AtomicBool::new(false));
    let seen = called.clone();
    let result = ctx.engine.acquire(
        key,
        MeasureSet::BASE,
        Sharing::Shared,
        Instant::now(),
        &never,
        move |_, _| {
            seen.store(true, Ordering::SeqCst);
            Err(AnalysisError::Internal)
        },
    );
    assert_eq!(result.unwrap_err(), AnalysisError::TimedOut);
    std::thread::sleep(Duration::from_millis(200));
    assert!(
        !called.load(Ordering::SeqCst),
        "une tâche est née pour rien"
    );
}

#[test]
fn a_requester_whose_cancel_probe_panics_is_detached_and_the_task_is_killed() {
    let dir = scratch("shared-panic");
    let path = sine_wav(&dir, "slow.wav", 6.0);
    let ctx = slow_context();
    let panicking_ctx = ctx.clone();
    let panicking_path = path.clone();
    let started = Instant::now();
    let panicking = std::thread::spawn(move || {
        let request = request(&panicking_path, MeasureSet::WITH_ENVELOPE);
        analyze(&panicking_ctx, &request, &|| {
            assert!(
                started.elapsed() < Duration::from_millis(600),
                "sonde d'annulation en panne"
            );
            false
        })
    });
    wait_for_launch(&ctx, 1);
    let (cancel_b, second) = spawn_request(&ctx, &path);
    assert!(panicking.join().is_err(), "la sonde en panne se propage");
    let canceled_at = Instant::now();
    cancel_b.store(true, Ordering::SeqCst);
    assert_eq!(
        second.join().unwrap().unwrap_err(),
        AnalysisError::Cancelled
    );
    assert!(
        canceled_at.elapsed() < Duration::from_secs(2),
        "le demandeur en panne ne doit plus compter : le dernier tue l'enfant"
    );
    let (cancel_c, third) = spawn_request(&ctx, &path);
    wait_for_launch(&ctx, 2);
    cancel_c.store(true, Ordering::SeqCst);
    assert_eq!(third.join().unwrap().unwrap_err(), AnalysisError::Cancelled);
    assert_eq!(
        ctx.launch_count(),
        2,
        "la tâche orpheline aurait été rejointe, pas relancée"
    );
}

#[test]
fn a_shared_requester_never_gets_a_local_only_task_into_the_shared_cache() {
    let dir = scratch("shared-local-only");
    let path = sine_wav(&dir, "slow.wav", 2.0);
    let ctx = slow_context();
    let local_ctx = ctx.clone();
    let local_path = path.clone();
    let local = std::thread::spawn(move || {
        let mut request = request(&local_path, MeasureSet::WITH_ENVELOPE);
        request.sharing = Sharing::LocalOnly;
        analyze(&local_ctx, &request, &never)
    });
    wait_for_launch(&ctx, 1);
    let shared = analyze(&ctx, &request(&path, MeasureSet::WITH_ENVELOPE), &never)
        .expect("le demandeur partagé obtient son propre résultat");
    assert_eq!(shared.decodability, Decodability::Clean);
    local.join().unwrap().expect("la pastille a son résultat");
    assert_eq!(
        ctx.launch_count(),
        2,
        "le demandeur partagé relance au lieu de lire le résultat local"
    );
    assert_eq!(
        ctx.cached_entries(),
        1,
        "seule l'analyse partagée entre au cache"
    );
}

/// La source du créateur disparaît : ce n'est pas un fait sur le contenu. Le demandeur
/// qui a rejoint la tâche relance avec sa propre source et reçoit son résultat.
#[test]
fn a_joiner_reruns_with_its_own_work_when_the_creators_source_is_gone() {
    use super::super::loudness_pass::LoudnessKey;
    let ctx = AnalysisContext::new(ffmpeg());
    let key = TaskKey::Loudness(LoudnessKey {
        analysis: ctx.analysis_key([7; 32], None, DownmixLaw::Ordinary),
        filters: "f".to_string(),
        mode: LoudnessMode::Generation,
    });
    let creator_ctx = ctx.clone();
    let creator_key = key.clone();
    let creator = std::thread::spawn(move || {
        creator_ctx.engine.acquire(
            creator_key,
            MeasureSet::BASE,
            Sharing::Shared,
            Instant::now() + Duration::from_secs(30),
            &never,
            |_, _| {
                std::thread::sleep(Duration::from_millis(400));
                Err(AnalysisError::SourceGone)
            },
        )
    });
    std::thread::sleep(Duration::from_millis(100));
    let joined = ctx.engine.acquire(
        key,
        MeasureSet::BASE,
        Sharing::Shared,
        Instant::now() + Duration::from_secs(30),
        &never,
        |_, _| {
            Ok(WorkOutput {
                value: TaskValue::Loudness(LoudnessOutcome::SummaryMissing),
                cacheable: false,
            })
        },
    );
    assert!(matches!(
        joined,
        Ok(TaskValue::Loudness(LoudnessOutcome::SummaryMissing))
    ));
    assert_eq!(
        creator.join().unwrap().unwrap_err(),
        AnalysisError::SourceGone
    );
}
