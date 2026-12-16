//! La branche native ne change aucune autre mesure ni aucun lancement.
use super::*;

#[test]
fn native_pcm_preserves_pass_a_bits_and_launch_count_on_every_witness() {
    for (id, path) in all_witnesses() {
        for measures in [MeasureSet::BASE, MeasureSet::WITH_ENVELOPE] {
            let mut without = AnalysisContext::new(ffmpeg());
            without.mono_enabled = false;
            let with = AnalysisContext::new(ffmpeg());
            let before = analyze_now(&without, &path, measures);
            let after = analyze_now(&with, &path, measures);
            assert_eq!(without.launch_count(), with.launch_count(), "{id}");
            assert_eq!(
                std::mem::discriminant(&before.decodability),
                std::mem::discriminant(&after.decodability),
                "{id}"
            );
            assert_eq!(before.stream, after.stream, "{id}");
            assert_eq!(before.clip, after.clip, "{id}");
            // Le codec conserve les bits exacts, y compris les sentinelles.
            assert_eq!(before.envelope, after.envelope, "{id}");
        }
    }
}

#[test]
fn old_entries_without_mono_are_recomputed_and_cold_equals_warm() {
    let dir = scratch("mono-disk-upgrade");
    let path = witness("wav-stereo-44k");
    let mut old = AnalysisContext::new(ffmpeg()).with_disk_cache(dir.clone());
    old.mono_enabled = false;
    let before = analyze_now(&old, &path, MeasureSet::BASE);
    assert!(before.mono.is_none());
    let cold = AnalysisContext::new(ffmpeg()).with_disk_cache(dir.clone());
    let measured = analyze_now(&cold, &path, MeasureSet::BASE);
    assert_eq!(
        cold.launch_count(),
        1,
        "ancienne entrée sans sommes : recalcul"
    );
    assert!(measured.mono.is_some());
    let warm = AnalysisContext::new(ffmpeg()).with_disk_cache(dir);
    let cached = analyze_now(&warm, &path, MeasureSet::BASE);
    assert_eq!(warm.launch_count(), 0);
    assert_eq!(measured.mono, cached.mono);
    assert_eq!(measured.mono_assessment(), cached.mono_assessment());
}
