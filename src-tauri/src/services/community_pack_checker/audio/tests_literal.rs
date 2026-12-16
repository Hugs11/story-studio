//! Valeurs littérales relevées sur le code d'avant l'analyse unique.
//!
//! Provenance : `2096f1c8` (zones identiques à `b87db144`), copie propre `git archive`.
//! Le code d'avant est piloté par un faux ffmpeg qui journalise ses arguments et rend des mesures
//! synthétiques (LUFS, crête, bords, durée) : `cargo test --lib old_survey` et `old_decisions`
//! (tests temporaires, jamais commités). Rien ici ne dépend du ffmpeg de la machine : les chaînes de
//! filtres et les décisions sortent de fonctions pures.
//!
//! Les gains de `edge-short-by-gain` (16 dB), `short-sound` (8 dB) et
//! `forced-gain-with-edges` (11 dB) sont ceux que `plan_loudness_fix` de la copie propre de
//! `321cbb5f` (`old-321`) rend sur la mesure du diagnostic : (-30, -15), (-22, -9), (-25, -10) →
//! `GainLimit { gain_db: 16, 8, 11 }`. Relevé en compilant à part la fonction
//! extraite de `old-321/.../audio_norm/loudness.rs` (scripts : `oldplan/build.mjs`, puis
//! `rustc --edition 2021 main.rs`) ; `loudness.rs` et `types.rs` sont d'ailleurs identiques
//! au bit dans le worktree.

use super::*;
use crate::services::community_pack_checker::models::FixDisposition;

fn base_probe() -> AudioProbe {
    AudioProbe {
        duration_secs: Some(3.0),
        codec: Some("mp3".to_string()),
        sample_rate: Some(44100),
        channels: Some("mono".to_string()),
        leading_silence_secs: Some(0.4),
        trailing_silence_secs: Some(0.4),
        true_peak_db: Some(-6.0),
        ..AudioProbe::default()
    }
}

/// Les sondes synthétiques du tableau des décisions, dans l'ordre du relevé.
fn decision_cases() -> Vec<(String, AudioProbe, &'static str)> {
    let mut cases: Vec<(String, AudioProbe, &'static str)> = Vec::new();
    for lufs in [
        -20.0, -19.5, -20.5, -10.0, -10.5, -9.5, -14.0, -25.0, -50.0, -45.0,
    ] {
        let mut p = base_probe();
        p.integrated_lufs = Some(lufs);
        cases.push((format!("mp3-lufs{lufs}"), p.clone(), "a.mp3"));
        let mut q = p.clone();
        q.codec = Some("pcm_s16le".to_string());
        cases.push((format!("wav-lufs{lufs}"), q, "a.wav"));
    }
    let mut p = base_probe();
    p.integrated_lufs = Some(-45.0);
    p.true_peak_db = Some(0.0);
    p.loudness_stays_quiet = true;
    p.predicted_lufs = Some(-22.0);
    cases.push(("best-effort".into(), p, "a.mp3"));
    let mut p = base_probe();
    p.integrated_lufs = Some(-30.0);
    p.edges_after_gain = Some((0.0, 0.2));
    cases.push(("edges-after-gain-short".into(), p, "a.mp3"));
    let mut p = base_probe();
    p.integrated_lufs = None;
    p.true_peak_db = None;
    cases.push(("unmeasured".into(), p, "a.mp3"));
    let mut p = base_probe();
    p.audio_is_silent = true;
    p.integrated_lufs = None;
    cases.push(("silent".into(), p, "a.mp3"));
    let mut p = base_probe();
    p.duration_secs = Some(0.2);
    p.integrated_lufs = Some(-14.0);
    cases.push(("too-short".into(), p, "a.mp3"));
    let mut p = base_probe();
    p.integrated_lufs = Some(-14.0);
    p.leading_silence_secs = Some(0.1);
    p.trailing_silence_secs = Some(2.5);
    cases.push(("edges-short-long".into(), p, "a.mp3"));
    let mut p = base_probe();
    p.integrated_lufs = Some(-14.0);
    p.clipped_samples = Some(500);
    p.total_samples = Some(100000);
    cases.push(("clipped".into(), p, "a.mp3"));
    cases
}

fn describe(name: &str, probe: AudioProbe, asset: &str) -> String {
    let (item, issues) = analyze_audio_probe(probe, asset, "L", "story");
    let plan = automatic_fix_plan(&item, &issues);
    let mut line = format!(
        "{name} | plan={plan:?} | status={} auto={} | ",
        item.status, item.auto_fix_available
    );
    for issue in &issues {
        line.push_str(&format!(
            "[{:?} {:?} {:?} auto={}] ",
            issue.code, issue.severity, issue.fix_disposition, issue.auto_fix_available
        ));
    }
    line
}

/// Décisions et plans de correction pour des sondes synthétiques : les six bornes de
/// la fenêtre de validation (avec et sans autre correction du signal), le son « au
/// mieux », un bord rendu court par le gain, volume non mesuré, silencieux, trop court,
/// silences facultatifs, écrêtage.
const DECISIONS: [&str; 27] = [
    "mp3-lufs-20 | plan=AudioFixPlan { fix_format_or_channels: false, fix_loudness: false, rebuild_leading_silence: false, rebuild_trailing_silence: false } | status=ok auto=false | ",
    "wav-lufs-20 | plan=AudioFixPlan { fix_format_or_channels: true, fix_loudness: true, rebuild_leading_silence: false, rebuild_trailing_silence: false } | status=warning auto=true | [Some(\"CHECKER_AUDIO_FORMAT\") Warning Automatic auto=true] ",
    "mp3-lufs-19.5 | plan=AudioFixPlan { fix_format_or_channels: false, fix_loudness: false, rebuild_leading_silence: false, rebuild_trailing_silence: false } | status=ok auto=false | ",
    "wav-lufs-19.5 | plan=AudioFixPlan { fix_format_or_channels: true, fix_loudness: false, rebuild_leading_silence: false, rebuild_trailing_silence: false } | status=warning auto=true | [Some(\"CHECKER_AUDIO_FORMAT\") Warning Automatic auto=true] ",
    "mp3-lufs-20.5 | plan=AudioFixPlan { fix_format_or_channels: false, fix_loudness: true, rebuild_leading_silence: false, rebuild_trailing_silence: false } | status=warning auto=true | [Some(\"CHECKER_AUDIO_VOLUME\") Warning Automatic auto=true] ",
    "wav-lufs-20.5 | plan=AudioFixPlan { fix_format_or_channels: true, fix_loudness: true, rebuild_leading_silence: false, rebuild_trailing_silence: false } | status=warning auto=true | [Some(\"CHECKER_AUDIO_FORMAT\") Warning Automatic auto=true] [Some(\"CHECKER_AUDIO_VOLUME\") Warning Automatic auto=true] ",
    "mp3-lufs-10 | plan=AudioFixPlan { fix_format_or_channels: false, fix_loudness: false, rebuild_leading_silence: false, rebuild_trailing_silence: false } | status=ok auto=false | ",
    "wav-lufs-10 | plan=AudioFixPlan { fix_format_or_channels: true, fix_loudness: true, rebuild_leading_silence: false, rebuild_trailing_silence: false } | status=warning auto=true | [Some(\"CHECKER_AUDIO_FORMAT\") Warning Automatic auto=true] ",
    "mp3-lufs-10.5 | plan=AudioFixPlan { fix_format_or_channels: false, fix_loudness: false, rebuild_leading_silence: false, rebuild_trailing_silence: false } | status=ok auto=false | ",
    "wav-lufs-10.5 | plan=AudioFixPlan { fix_format_or_channels: true, fix_loudness: false, rebuild_leading_silence: false, rebuild_trailing_silence: false } | status=warning auto=true | [Some(\"CHECKER_AUDIO_FORMAT\") Warning Automatic auto=true] ",
    "mp3-lufs-9.5 | plan=AudioFixPlan { fix_format_or_channels: false, fix_loudness: true, rebuild_leading_silence: false, rebuild_trailing_silence: false } | status=warning auto=true | [Some(\"CHECKER_AUDIO_VOLUME\") Warning Automatic auto=true] ",
    "wav-lufs-9.5 | plan=AudioFixPlan { fix_format_or_channels: true, fix_loudness: true, rebuild_leading_silence: false, rebuild_trailing_silence: false } | status=warning auto=true | [Some(\"CHECKER_AUDIO_FORMAT\") Warning Automatic auto=true] [Some(\"CHECKER_AUDIO_VOLUME\") Warning Automatic auto=true] ",
    "mp3-lufs-14 | plan=AudioFixPlan { fix_format_or_channels: false, fix_loudness: false, rebuild_leading_silence: false, rebuild_trailing_silence: false } | status=ok auto=false | ",
    "wav-lufs-14 | plan=AudioFixPlan { fix_format_or_channels: true, fix_loudness: false, rebuild_leading_silence: false, rebuild_trailing_silence: false } | status=warning auto=true | [Some(\"CHECKER_AUDIO_FORMAT\") Warning Automatic auto=true] ",
    "mp3-lufs-25 | plan=AudioFixPlan { fix_format_or_channels: false, fix_loudness: true, rebuild_leading_silence: false, rebuild_trailing_silence: false } | status=warning auto=true | [Some(\"CHECKER_AUDIO_VOLUME\") Warning Automatic auto=true] ",
    "wav-lufs-25 | plan=AudioFixPlan { fix_format_or_channels: true, fix_loudness: true, rebuild_leading_silence: false, rebuild_trailing_silence: false } | status=warning auto=true | [Some(\"CHECKER_AUDIO_FORMAT\") Warning Automatic auto=true] [Some(\"CHECKER_AUDIO_VOLUME\") Warning Automatic auto=true] ",
    "mp3-lufs-50 | plan=AudioFixPlan { fix_format_or_channels: false, fix_loudness: true, rebuild_leading_silence: false, rebuild_trailing_silence: false } | status=warning auto=true | [Some(\"CHECKER_AUDIO_NEAR_MUTE\") Warning Automatic auto=true] ",
    "wav-lufs-50 | plan=AudioFixPlan { fix_format_or_channels: true, fix_loudness: true, rebuild_leading_silence: false, rebuild_trailing_silence: false } | status=warning auto=true | [Some(\"CHECKER_AUDIO_FORMAT\") Warning Automatic auto=true] [Some(\"CHECKER_AUDIO_NEAR_MUTE\") Warning Automatic auto=true] ",
    "mp3-lufs-45 | plan=AudioFixPlan { fix_format_or_channels: false, fix_loudness: true, rebuild_leading_silence: false, rebuild_trailing_silence: false } | status=warning auto=true | [Some(\"CHECKER_AUDIO_VOLUME\") Warning Automatic auto=true] ",
    "wav-lufs-45 | plan=AudioFixPlan { fix_format_or_channels: true, fix_loudness: true, rebuild_leading_silence: false, rebuild_trailing_silence: false } | status=warning auto=true | [Some(\"CHECKER_AUDIO_FORMAT\") Warning Automatic auto=true] [Some(\"CHECKER_AUDIO_VOLUME\") Warning Automatic auto=true] ",
    "best-effort | plan=AudioFixPlan { fix_format_or_channels: false, fix_loudness: true, rebuild_leading_silence: false, rebuild_trailing_silence: false } | status=warning auto=true | [Some(\"CHECKER_AUDIO_VOLUME\") Warning Automatic auto=true] ",
    "edges-after-gain-short | plan=AudioFixPlan { fix_format_or_channels: false, fix_loudness: true, rebuild_leading_silence: true, rebuild_trailing_silence: true } | status=warning auto=true | [Some(\"CHECKER_AUDIO_VOLUME\") Warning Automatic auto=true] ",
    "unmeasured | plan=AudioFixPlan { fix_format_or_channels: false, fix_loudness: false, rebuild_leading_silence: false, rebuild_trailing_silence: false } | status=warning auto=false | [Some(\"CHECKER_AUDIO_VOLUME_UNMEASURABLE\") Warning None auto=false] ",
    "silent | plan=AudioFixPlan { fix_format_or_channels: false, fix_loudness: false, rebuild_leading_silence: false, rebuild_trailing_silence: false } | status=error auto=false | [Some(\"CHECKER_AUDIO_SILENT\") Error None auto=false] [Some(\"CHECKER_AUDIO_VOLUME_UNMEASURABLE\") Warning None auto=false] ",
    "too-short | plan=AudioFixPlan { fix_format_or_channels: false, fix_loudness: false, rebuild_leading_silence: false, rebuild_trailing_silence: false } | status=error auto=false | [Some(\"CHECKER_AUDIO_TOO_SHORT\") Error None auto=false] ",
    "edges-short-long | plan=AudioFixPlan { fix_format_or_channels: false, fix_loudness: false, rebuild_leading_silence: true, rebuild_trailing_silence: false } | status=warning auto=true | [Some(\"audioLeadingSilenceTooShort\") Warning Automatic auto=true] [Some(\"audioTrailingSilenceLong\") Info Optional auto=true] ",
    "clipped | plan=AudioFixPlan { fix_format_or_channels: false, fix_loudness: false, rebuild_leading_silence: false, rebuild_trailing_silence: false } | status=warning auto=false | [Some(\"CHECKER_AUDIO_CLIPPED\") Warning None auto=false] ",
];

#[test]
fn decisions_and_plans_match_the_values_read_on_the_code_before_the_analysis() {
    let cases = decision_cases();
    assert_eq!(cases.len(), DECISIONS.len());
    for ((name, probe, asset), expected) in cases.into_iter().zip(DECISIONS) {
        assert_eq!(describe(&name, probe, asset), expected, "{name}");
    }
    // L'enum `FixDisposition` est lu par son nom Debug ci-dessus.
    let _ = FixDisposition::Automatic;
}

struct ChainCase {
    name: &'static str,
    ext: &'static str,
    /// Sonde telle que le code d'avant l'a lue du faux ffmpeg.
    leading: Option<f64>,
    trailing: Option<f64>,
    duration: f64,
    edges_after_gain: Option<(f64, f64)>,
    codec: &'static str,
    rate: u32,
    channels: &'static str,
    /// Mesure du diagnostic : la seule sur laquelle se décide le gain (Q2).
    lufs: f64,
    peak: f64,
    /// Plan imposé : silences facultatifs choisis (début, fin) et gain.
    forced: Option<(bool, bool, bool)>,
    diagnostic: &'static str,
    /// `None` : aucune prévision (rien à corriger, ou volume dans la fenêtre).
    forecast: Option<Forecast>,
    /// `None` : aucune correction.
    fix: Option<Fix>,
}

struct Forecast {
    preview: &'static str,
}

struct Fix {
    /// Le plan corrige le volume : le gain se mesure sur la chaîne du diagnostic.
    measured: bool,
    encode: &'static str,
}

fn chain_cases() -> Vec<ChainCase> {
    vec![
    ChainCase {
        name: "in-window",
        ext: "mp3",
        leading: Some(0.4179591836734694),
        trailing: Some(0.4411791383219956),
        duration: 3.0,
        edges_after_gain: None,
        codec: "mp3",
        rate: 44100,
        channels: "mono",
        lufs: -14.0,
        peak: -3.0,
        forced: None,
        diagnostic: "atrim=start=0.397959,asetpts=PTS-STARTPTS,areverse,atrim=start=0.421179,asetpts=PTS-STARTPTS,areverse,asetpts=PTS-STARTPTS,aresample=ochl=mono:rematrix_maxval=1.0,ebur128=peak=true",
        forecast: None,
        fix: None,
    },
    ChainCase {
        name: "gain-only",
        ext: "mp3",
        leading: Some(0.4179591836734694),
        trailing: Some(0.4411791383219956),
        duration: 3.0,
        edges_after_gain: Some((0.4179591836734694, 0.4411791383219956)),
        codec: "mp3",
        rate: 44100,
        channels: "mono",
        lufs: -25.0,
        peak: -12.0,
        forced: None,
        diagnostic: "atrim=start=0.397959,asetpts=PTS-STARTPTS,areverse,atrim=start=0.421179,asetpts=PTS-STARTPTS,areverse,asetpts=PTS-STARTPTS,aresample=ochl=mono:rematrix_maxval=1.0,ebur128=peak=true",
        forecast: Some(Forecast { preview: "aresample=ochl=mono:rematrix_maxval=1.0,volume=11dB,alimiter=limit=0.794328:level=disabled,aresample=44100" }),
        fix: Some(Fix { measured: true, encode: "aformat=channel_layouts=mono,volume=11dB,alimiter=limit=0.794328:level=disabled" }),
    },
    ChainCase {
        name: "gain-limiter",
        ext: "mp3",
        leading: Some(0.4179591836734694),
        trailing: Some(0.4411791383219956),
        duration: 3.0,
        edges_after_gain: Some((0.4179591836734694, 0.4411791383219956)),
        codec: "mp3",
        rate: 44100,
        channels: "mono",
        lufs: -25.0,
        peak: -4.0,
        forced: None,
        diagnostic: "atrim=start=0.397959,asetpts=PTS-STARTPTS,areverse,atrim=start=0.421179,asetpts=PTS-STARTPTS,areverse,asetpts=PTS-STARTPTS,aresample=ochl=mono:rematrix_maxval=1.0,ebur128=peak=true",
        forecast: Some(Forecast { preview: "aresample=ochl=mono:rematrix_maxval=1.0,volume=8dB,alimiter=limit=0.794328:level=disabled,aresample=44100" }),
        fix: Some(Fix { measured: true, encode: "aformat=channel_layouts=mono,volume=8dB,alimiter=limit=0.794328:level=disabled" }),
    },
    ChainCase {
        name: "edge-short-by-gain",
        ext: "mp3",
        leading: Some(0.0),
        trailing: Some(0.4411791383219956),
        duration: 3.0,
        edges_after_gain: Some((0.0, 0.4411791383219956)),
        codec: "mp3",
        rate: 44100,
        channels: "mono",
        lufs: -30.0,
        peak: -15.0,
        forced: None,
        diagnostic: "areverse,atrim=start=0.421179,asetpts=PTS-STARTPTS,areverse,asetpts=PTS-STARTPTS,aresample=ochl=mono:rematrix_maxval=1.0,ebur128=peak=true",
        forecast: Some(Forecast { preview: "aresample=ochl=mono:rematrix_maxval=1.0,volume=16dB,alimiter=limit=0.794328:level=disabled,adelay=400,aresample=44100" }),
        fix: Some(Fix { measured: true, encode: "aformat=channel_layouts=mono,volume=16dB,alimiter=limit=0.794328:level=disabled,adelay=400" }),
    },
    ChainCase {
        name: "short-sound",
        ext: "mp3",
        leading: Some(0.06965986394557823),
        trailing: Some(0.06965986394557819),
        duration: 0.3,
        edges_after_gain: Some((0.06965986394557823, 0.06965986394557819)),
        codec: "mp3",
        rate: 44100,
        channels: "mono",
        lufs: -22.0,
        peak: -9.0,
        forced: None,
        diagnostic: "atrim=start=0.04966,asetpts=PTS-STARTPTS,areverse,atrim=start=0.04966,asetpts=PTS-STARTPTS,areverse,asetpts=PTS-STARTPTS,aresample=ochl=mono:rematrix_maxval=1.0,ebur128=peak=true",
        forecast: Some(Forecast { preview: "atrim=start=0.04966,asetpts=PTS-STARTPTS,areverse,atrim=start=0.04966,asetpts=PTS-STARTPTS,areverse,asetpts=PTS-STARTPTS,aresample=ochl=mono:rematrix_maxval=1.0,volume=8dB,alimiter=limit=0.794328:level=disabled,adelay=400,apad=pad_dur=0.4,aresample=44100" }),
        fix: Some(Fix { measured: true, encode: "atrim=start=0.04966,asetpts=PTS-STARTPTS,areverse,atrim=start=0.04966,asetpts=PTS-STARTPTS,areverse,asetpts=PTS-STARTPTS,aformat=channel_layouts=mono,volume=8dB,alimiter=limit=0.794328:level=disabled,adelay=400,apad=pad_dur=0.4" }),
    },
    ChainCase {
        name: "format-invalid-wav",
        ext: "wav",
        leading: Some(0.4179591836734694),
        trailing: Some(0.4411791383219956),
        duration: 3.0,
        edges_after_gain: None,
        codec: "pcm_s16le",
        rate: 48000,
        channels: "stereo",
        lufs: -14.0,
        peak: -3.0,
        forced: None,
        diagnostic: "atrim=start=0.397959,asetpts=PTS-STARTPTS,areverse,atrim=start=0.421179,asetpts=PTS-STARTPTS,areverse,asetpts=PTS-STARTPTS,aresample=ochl=mono:rematrix_maxval=1.0,ebur128=peak=true",
        forecast: None,
        fix: Some(Fix { measured: false, encode: "aformat=channel_layouts=mono" }),
    },
    ChainCase {
        name: "edges-short-both",
        ext: "mp3",
        leading: Some(0.11609977324263039),
        trailing: Some(0.13931972789115665),
        duration: 3.0,
        edges_after_gain: None,
        codec: "mp3",
        rate: 44100,
        channels: "mono",
        lufs: -14.0,
        peak: -3.0,
        forced: None,
        diagnostic: "atrim=start=0.0961,asetpts=PTS-STARTPTS,areverse,atrim=start=0.11932,asetpts=PTS-STARTPTS,areverse,asetpts=PTS-STARTPTS,aresample=ochl=mono:rematrix_maxval=1.0,ebur128=peak=true",
        forecast: None,
        fix: Some(Fix { measured: false, encode: "atrim=start=0.0961,asetpts=PTS-STARTPTS,areverse,atrim=start=0.11932,asetpts=PTS-STARTPTS,areverse,asetpts=PTS-STARTPTS,aformat=channel_layouts=mono,adelay=400,apad=pad_dur=0.4" }),
    },
    ChainCase {
        name: "boundary-with-format",
        ext: "wav",
        leading: Some(0.4179591836734694),
        trailing: Some(0.4411791383219956),
        duration: 3.0,
        edges_after_gain: Some((0.4179591836734694, 0.4411791383219956)),
        codec: "pcm_s16le",
        rate: 44100,
        channels: "mono",
        lufs: -19.8,
        peak: -6.0,
        forced: None,
        diagnostic: "atrim=start=0.397959,asetpts=PTS-STARTPTS,areverse,atrim=start=0.421179,asetpts=PTS-STARTPTS,areverse,asetpts=PTS-STARTPTS,aresample=ochl=mono:rematrix_maxval=1.0,ebur128=peak=true",
        forecast: Some(Forecast { preview: "aresample=ochl=mono:rematrix_maxval=1.0,volume=5.8dB,alimiter=limit=0.794328:level=disabled,aresample=44100" }),
        fix: Some(Fix { measured: true, encode: "aformat=channel_layouts=mono,volume=5.8dB,alimiter=limit=0.794328:level=disabled" }),
    },
    ChainCase {
        name: "unreadable-edges",
        ext: "mp3",
        leading: None,
        trailing: None,
        duration: 3.0,
        edges_after_gain: None,
        codec: "mp3",
        rate: 44100,
        channels: "mono",
        lufs: -25.0,
        peak: -10.0,
        forced: None,
        diagnostic: "aresample=ochl=mono:rematrix_maxval=1.0,ebur128=peak=true",
        forecast: Some(Forecast { preview: "aresample=ochl=mono:rematrix_maxval=1.0,volume=11dB,alimiter=limit=0.794328:level=disabled,aresample=44100" }),
        fix: Some(Fix { measured: true, encode: "aformat=channel_layouts=mono,volume=11dB,alimiter=limit=0.794328:level=disabled" }),
    },
    ChainCase {
        name: "near-mute-boost",
        ext: "mp3",
        leading: Some(0.4179591836734694),
        trailing: Some(0.4411791383219956),
        duration: 3.0,
        edges_after_gain: Some((0.4179591836734694, 0.4411791383219956)),
        codec: "mp3",
        rate: 44100,
        channels: "mono",
        lufs: -50.0,
        peak: -40.0,
        forced: None,
        diagnostic: "atrim=start=0.397959,asetpts=PTS-STARTPTS,areverse,atrim=start=0.421179,asetpts=PTS-STARTPTS,areverse,asetpts=PTS-STARTPTS,aresample=ochl=mono:rematrix_maxval=1.0,ebur128=peak=true",
        forecast: Some(Forecast { preview: "aresample=ochl=mono:rematrix_maxval=1.0,volume=36dB,aresample=44100" }),
        fix: Some(Fix { measured: true, encode: "aformat=channel_layouts=mono,volume=36dB" }),
    },
    ChainCase {
        name: "best-effort-quiet",
        ext: "mp3",
        leading: Some(0.4179591836734694),
        trailing: Some(0.4411791383219956),
        duration: 3.0,
        edges_after_gain: Some((0.4179591836734694, 0.4411791383219956)),
        codec: "mp3",
        rate: 44100,
        channels: "mono",
        lufs: -45.0,
        peak: 0.0,
        forced: None,
        diagnostic: "atrim=start=0.397959,asetpts=PTS-STARTPTS,areverse,atrim=start=0.421179,asetpts=PTS-STARTPTS,areverse,asetpts=PTS-STARTPTS,aresample=ochl=mono:rematrix_maxval=1.0,ebur128=peak=true",
        forecast: Some(Forecast { preview: "aresample=ochl=mono:rematrix_maxval=1.0,volume=31dB,alimiter=limit=0.794328:level=disabled,aresample=44100" }),
        fix: Some(Fix { measured: true, encode: "aformat=channel_layouts=mono,volume=31dB,alimiter=limit=0.794328:level=disabled" }),
    },
    ChainCase {
        name: "hot-in-window",
        ext: "mp3",
        leading: Some(0.4179591836734694),
        trailing: Some(0.4411791383219956),
        duration: 3.0,
        edges_after_gain: None,
        codec: "mp3",
        rate: 44100,
        channels: "mono",
        lufs: -13.0,
        peak: 1.5,
        forced: None,
        diagnostic: "atrim=start=0.397959,asetpts=PTS-STARTPTS,areverse,atrim=start=0.421179,asetpts=PTS-STARTPTS,areverse,asetpts=PTS-STARTPTS,aresample=ochl=mono:rematrix_maxval=1.0,ebur128=peak=true",
        forecast: None,
        fix: None,
    },
    ChainCase {
        name: "optional-long-edges",
        ext: "mp3",
        leading: Some(2.020136054421769),
        trailing: Some(1.5092970521541957),
        duration: 10.0,
        edges_after_gain: None,
        codec: "mp3",
        rate: 44100,
        channels: "mono",
        lufs: -14.0,
        peak: -3.0,
        forced: Some((true, true, false)),
        diagnostic: "atrim=start=2.000136,asetpts=PTS-STARTPTS,areverse,atrim=start=1.489297,asetpts=PTS-STARTPTS,areverse,asetpts=PTS-STARTPTS,aresample=ochl=mono:rematrix_maxval=1.0,ebur128=peak=true",
        forecast: None,
        fix: Some(Fix { measured: false, encode: "atrim=start=2.000136,asetpts=PTS-STARTPTS,areverse,atrim=start=1.489297,asetpts=PTS-STARTPTS,areverse,asetpts=PTS-STARTPTS,aformat=channel_layouts=mono,adelay=400,apad=pad_dur=0.4" }),
    },
    ChainCase {
        name: "forced-gain-with-edges",
        ext: "mp3",
        leading: Some(2.020136054421769),
        trailing: Some(1.5092970521541957),
        duration: 10.0,
        edges_after_gain: Some((2.020136054421769, 1.5092970521541957)),
        codec: "mp3",
        rate: 44100,
        channels: "mono",
        lufs: -25.0,
        peak: -10.0,
        forced: Some((true, false, true)),
        diagnostic: "atrim=start=2.000136,asetpts=PTS-STARTPTS,areverse,atrim=start=1.489297,asetpts=PTS-STARTPTS,areverse,asetpts=PTS-STARTPTS,aresample=ochl=mono:rematrix_maxval=1.0,ebur128=peak=true",
        forecast: Some(Forecast { preview: "aresample=ochl=mono:rematrix_maxval=1.0,volume=11dB,alimiter=limit=0.794328:level=disabled,aresample=44100" }),
        fix: Some(Fix { measured: true, encode: "atrim=start=2.000136,asetpts=PTS-STARTPTS,aformat=channel_layouts=mono,volume=11dB,alimiter=limit=0.794328:level=disabled,adelay=400" }),
    },
    ]
}

fn probe_of(case: &ChainCase) -> AudioProbe {
    AudioProbe {
        duration_secs: Some(case.duration),
        codec: Some(case.codec.to_string()),
        sample_rate: Some(case.rate),
        channels: Some(case.channels.to_string()),
        leading_silence_secs: case.leading,
        trailing_silence_secs: case.trailing,
        integrated_lufs: Some(case.lufs),
        true_peak_db: Some(case.peak),
        edges_after_gain: case.edges_after_gain,
        ..AudioProbe::default()
    }
}

fn ebur(filters: &[String]) -> String {
    format!("{},ebur128=peak=true", filters.join(","))
}

#[test]
fn the_filter_chains_match_the_values_read_on_the_code_before_the_analysis() {
    for case in chain_cases() {
        let name = case.name;
        let probe = probe_of(&case);
        assert_eq!(
            ebur(&diagnostic_loudness_filters(&probe)),
            case.diagnostic,
            "{name} : chaîne du diagnostic"
        );

        if let Some(forecast) = &case.forecast {
            // Q2 : la prévision décide son gain sur la mesure du diagnostic, jamais sur une
            // chaîne qui porte des silences ajoutés ; l'aperçu, lui, est la sortie réelle.
            let edges = forecast_edges(&probe);
            let action = plan_loudness_fix(case.lufs, case.peak);
            assert_eq!(
                correction_chain(&edges, Some(&action), DownmixLaw::Ordinary)
                    .preview
                    .join(","),
                forecast.preview,
                "{name} : aperçu"
            );
        }

        let (item, issues) =
            analyze_audio_probe(probe, &format!("{name}.{}", case.ext), "L", "story");
        let mut plan = automatic_fix_plan(&item, &issues);
        if let Some((leading, trailing, gain)) = case.forced {
            plan.rebuild_leading_silence |= leading;
            plan.rebuild_trailing_silence |= trailing;
            plan.fix_loudness |= gain;
        }
        match (&case.fix, plan.has_operations()) {
            (None, false) => {}
            (Some(fix), true) => {
                let edges = fix_edges(&item, plan);
                let action =
                    if plan.fix_loudness {
                        assert!(fix.measured, "{name} : le plan mesure le gain");
                        // Q2 : la chaîne mesurée pour le gain est celle du diagnostic, sans
                        // silence ajouté (ni `adelay` ni `apad`), égale à celle de la sonde.
                        let measure = diagnostic_filters(
                            item.leading_silence_secs,
                            item.trailing_silence_secs,
                            item.duration_secs,
                            item.downmix,
                        );
                        assert_eq!(ebur(&measure), case.diagnostic, "{name} : mesure du gain");
                        assert!(
                            measure.iter().all(|filter| !filter.starts_with("adelay")
                                && !filter.starts_with("apad")),
                            "{name} : silence ajouté dans la mesure du gain"
                        );
                        Some(plan_loudness_fix(case.lufs, case.peak))
                    } else {
                        assert!(!fix.measured, "{name} : pas de mesure sans gain");
                        item.true_peak_db
                            .map(|peak| plan_loudness_fix(TARGET_LUFS, peak))
                    };
                assert_eq!(
                    correction_chain(&edges, action.as_ref(), item.downmix)
                        .encode
                        .join(","),
                    fix.encode,
                    "{name} : encodage"
                );
            }
            (expected, has) => panic!(
                "{name} : correction attendue {} / plan {has}",
                expected.is_some()
            ),
        }
    }
}
