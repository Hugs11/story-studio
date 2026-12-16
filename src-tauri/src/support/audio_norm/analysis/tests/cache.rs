//! Cache mémoire : jeux de mesures, partage, clé, borne.

use super::*;

#[test]
fn a_wider_request_recomputes_and_replaces_then_a_narrower_one_is_served() {
    let ctx = AnalysisContext::new(ffmpeg());
    let path = witness("wav-stereo-44k");
    let base = analyze_now(&ctx, &path, MeasureSet::BASE);
    assert_eq!(ctx.launch_count(), 1);
    assert!(base.envelope.is_none());

    let wide = analyze_now(&ctx, &path, MeasureSet::WITH_ENVELOPE);
    assert_eq!(ctx.launch_count(), 2, "demande plus large : recalcul");
    assert!(wide.envelope.is_some());
    assert_eq!(
        ctx.cached_entries(),
        1,
        "l'entrée est remplacée, pas doublée"
    );

    let again = analyze_now(&ctx, &path, MeasureSet::BASE);
    assert_eq!(
        ctx.launch_count(),
        2,
        "demande incluse : servie par l'entrée"
    );
    assert!(Arc::ptr_eq(&wide, &again));
}

#[test]
fn the_same_request_twice_is_served_from_memory() {
    let ctx = AnalysisContext::new(ffmpeg());
    let path = witness("wav-mono-44k");
    let first = analyze_now(&ctx, &path, MeasureSet::WITH_ENVELOPE);
    let second = analyze_now(&ctx, &path, MeasureSet::WITH_ENVELOPE);
    assert!(Arc::ptr_eq(&first, &second));
    assert_eq!(ctx.launch_count(), 1);
}

#[test]
fn local_only_never_writes_the_shared_entry_but_reads_it() {
    let path = witness("wav-mono-44k");
    let local = |ctx: &AnalysisContext| {
        let mut wanted = request(&path, MeasureSet::BASE);
        wanted.sharing = Sharing::LocalOnly;
        analyze(ctx, &wanted, &never).unwrap()
    };
    let ctx = AnalysisContext::new(ffmpeg());
    local(&ctx);
    assert_eq!(ctx.cached_entries(), 0, "LocalOnly n'écrit rien");
    analyze_now(&ctx, &path, MeasureSet::BASE);
    assert_eq!(
        ctx.launch_count(),
        2,
        "rien n'avait été gardé par LocalOnly"
    );
    assert_eq!(ctx.cached_entries(), 1);
    local(&ctx);
    assert_eq!(ctx.launch_count(), 2, "LocalOnly lit l'entrée partagée");
}

#[test]
fn rank_measures_version_and_ffmpeg_identity_are_part_of_the_key() {
    let path = witness("multi-stream");
    let ctx = AnalysisContext::new(ffmpeg());
    analyze_now(&ctx, &path, MeasureSet::BASE);
    assert_eq!(ctx.launch_count(), 1);

    let mut other_rank = request(&path, MeasureSet::BASE);
    other_rank.stream_rank = Some(1);
    analyze(&ctx, &other_rank, &never).unwrap();
    assert_eq!(ctx.launch_count(), 2, "autre rang de flux");

    let mut explicit_first = request(&path, MeasureSet::BASE);
    explicit_first.stream_rank = Some(0);
    analyze(&ctx, &explicit_first, &never).unwrap();
    assert_eq!(ctx.launch_count(), 2, "None et Some(0) sont le même flux");

    let newer = ctx.with_version(ANALYSIS_VERSION + 1);
    analyze_now(&newer, &path, MeasureSet::BASE);
    assert_eq!(ctx.launch_count(), 3, "autre version d'analyse");

    let moved = ctx.with_identity(FfmpegIdentity::of(&ffmpeg()).altered());
    analyze_now(&moved, &path, MeasureSet::BASE);
    assert_eq!(ctx.launch_count(), 4, "autre identité de ffmpeg");

    let other_content = request(&path, MeasureSet::BASE);
    let mut changed = AnalysisRequest {
        content_sha256: [7; 32],
        ..other_content
    };
    changed.measures = MeasureSet::BASE;
    analyze(&ctx, &changed, &never).unwrap();
    assert_eq!(ctx.launch_count(), 5, "autres octets");
}

#[test]
fn the_memory_bound_evicts_the_oldest_entries_first() {
    let first_path = witness("wav-stereo-44k");
    let second_path = witness("wav-stereo-48k");
    let probe = AnalysisContext::new(ffmpeg());
    analyze_now(&probe, &first_path, MeasureSet::WITH_ENVELOPE);
    let one_entry = probe.cached_bytes();
    assert!(one_entry > 0);

    // Place pour une entrée et demie : la deuxième évince la première.
    let ctx = AnalysisContext::with_cache_limit(ffmpeg(), one_entry * 3 / 2);
    analyze_now(&ctx, &first_path, MeasureSet::WITH_ENVELOPE);
    analyze_now(&ctx, &second_path, MeasureSet::WITH_ENVELOPE);
    assert_eq!(ctx.cached_entries(), 1);
    assert!(ctx.cached_bytes() <= one_entry * 3 / 2 + one_entry);
    let launches = ctx.launch_count();
    analyze_now(&ctx, &second_path, MeasureSet::WITH_ENVELOPE);
    assert_eq!(ctx.launch_count(), launches, "la plus récente reste");
    analyze_now(&ctx, &first_path, MeasureSet::WITH_ENVELOPE);
    assert_eq!(
        ctx.launch_count(),
        launches + 1,
        "la plus ancienne a été évincée"
    );
}

#[test]
fn a_cache_of_zero_bytes_keeps_nothing_but_still_answers() {
    let ctx = AnalysisContext::with_cache_limit(ffmpeg(), 0);
    let path = witness("wav-mono-44k");
    let analysis = analyze_now(&ctx, &path, MeasureSet::BASE);
    assert_eq!(analysis.decodability, Decodability::Clean);
    assert_eq!(ctx.cached_entries(), 0);
}

#[test]
fn reading_an_entry_keeps_it_when_the_bound_evicts() {
    let a = witness("wav-stereo-44k");
    let b = witness("wav-stereo-48k");
    let c = witness("wav-mono-44k");
    let size_of = |path: &Path| {
        let probe = AnalysisContext::new(ffmpeg());
        analyze_now(&probe, path, MeasureSet::WITH_ENVELOPE);
        probe.cached_bytes()
    };
    let (size_a, size_b, size_c) = (size_of(&a), size_of(&b), size_of(&c));
    // Place pour A avec B, ou pour A avec C, jamais pour les trois.
    let ctx = AnalysisContext::with_cache_limit(ffmpeg(), (size_a + size_b).max(size_a + size_c));
    analyze_now(&ctx, &a, MeasureSet::WITH_ENVELOPE);
    analyze_now(&ctx, &b, MeasureSet::WITH_ENVELOPE);
    // A est lue : B devient la moins récemment utilisée.
    analyze_now(&ctx, &a, MeasureSet::WITH_ENVELOPE);
    analyze_now(&ctx, &c, MeasureSet::WITH_ENVELOPE);
    let launches = ctx.launch_count();
    analyze_now(&ctx, &a, MeasureSet::WITH_ENVELOPE);
    assert_eq!(ctx.launch_count(), launches, "A, lue récemment, reste");
    analyze_now(&ctx, &b, MeasureSet::WITH_ENVELOPE);
    assert_eq!(
        ctx.launch_count(),
        launches + 1,
        "B, la moins utilisée, a été évincée"
    );
}
