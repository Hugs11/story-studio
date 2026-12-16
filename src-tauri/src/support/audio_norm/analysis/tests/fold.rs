use super::*;

#[test]
fn folded_analysis_remeasures_edges_and_survives_disk_restart() {
    let dir = scratch("fold-disk");
    let source = dir.join("opposed.wav");
    let made = std::process::Command::new(ffmpeg())
        .args([
            "-v",
            "error",
            "-f",
            "lavfi",
            "-i",
            "aevalsrc=0.2*sin(2*PI*997*t)|-0.2*sin(2*PI*997*t):s=48000:d=1",
            "-c:a",
            "pcm_f32le",
        ])
        .arg(&source)
        .output()
        .unwrap();
    assert!(made.status.success());
    let cache = dir.join("cache");
    let req = request(&source, MeasureSet::WITH_ENVELOPE);
    let old = AnalysisContext::new(ffmpeg())
        .with_version(4)
        .with_disk_cache(cache.clone());
    let cancelled = analyze(&old, &req, &never).unwrap();
    assert_eq!(
        cancelled.edges(),
        Some(crate::support::audio_norm::EdgeMeasure::AllSilence)
    );
    let cold = AnalysisContext::new(ffmpeg()).with_disk_cache(cache.clone());
    let folded = analyze_for_plan(&cold, &req, &never).unwrap();
    assert_eq!(
        cold.launch_count(),
        2,
        "ancienne entrée recalculée, puis repli"
    );
    assert_eq!(folded.downmix, DownmixLaw::PolarityFold);
    assert!(matches!(
        folded.edges(),
        Some(crate::support::audio_norm::EdgeMeasure::Measured { .. })
    ));
    assert_eq!(
        folded.mono_assessment().verdict,
        crate::support::audio_norm::mono_compat::MonoVerdict::Fold
    );
    assert_ne!(
        cold.analysis_key(req.content_sha256, None, DownmixLaw::Ordinary),
        cold.analysis_key(req.content_sha256, None, DownmixLaw::PolarityFold)
    );
    let warm = AnalysisContext::new(ffmpeg()).with_disk_cache(cache);
    let reloaded = analyze_for_plan(&warm, &req, &never).unwrap();
    assert_eq!(warm.launch_count(), 0);
    assert_eq!(*folded, *reloaded);
}

#[test]
fn ordinary_plan_adds_no_process() {
    for id in ["wav-stereo-44k", "wav-mono-44k"] {
        let path = witness(id);
        let raw = AnalysisContext::new(ffmpeg());
        let plan = AnalysisContext::new(ffmpeg());
        let req = request(&path, MeasureSet::WITH_ENVELOPE);
        let before = analyze(&raw, &req, &never).unwrap();
        let after = analyze_for_plan(&plan, &req, &never).unwrap();
        assert_eq!(*before, *after);
        assert_eq!(raw.launch_count(), plan.launch_count());
    }
}
