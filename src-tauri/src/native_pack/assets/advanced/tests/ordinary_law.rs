//! Loi `Ordinary` : même chaîne de filtres et même clé de tâche qu'avant l'analyse unique d'un son.
//! Valeurs relevées une fois sur le code de `995bd18f` (fonctions non modifiées depuis :
//! `audio_filter_chain_for`, `build_edge_silence_filters_with_targets`,
//! `ConversionPlan::encode`) et recalculées hors du code pour les clés (SHA-256 de
//! « story-studio/advanced-conversion/v1\0<instantané>\0<plan> »). Jamais recalculées
//! par le code testé.

use crate::domain::project::SilenceMode;
use crate::native_pack::assets::advanced::plan::{ConversionPlan, ConversionTask};
use crate::native_pack::assets::audio::audio_filter_chain_for;
use crate::support::audio_norm::{build_edge_silence_filters_with_targets, LoudnessAction};

const SNAPSHOT: &str = "00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff";

/// (nom, silences, action de niveau, bords mesurés, cible de début, cible de fin)
type Case = (
    &'static str,
    SilenceMode,
    LoudnessAction,
    Option<(f64, f64)>,
    f64,
    f64,
);

fn cases() -> Vec<Case> {
    let gain = LoudnessAction::Gain { gain_db: 3.5 };
    let limit = LoudnessAction::GainLimit {
        gain_db: 12.0,
        expected_limiting_db: 8.0,
    };
    vec![
        (
            "off-none",
            SilenceMode::Off,
            LoudnessAction::None,
            None,
            0.4,
            0.4,
        ),
        (
            "off-gain",
            SilenceMode::Off,
            gain.clone(),
            Some((0.1, 0.9)),
            0.4,
            0.4,
        ),
        (
            "off-limit",
            SilenceMode::Off,
            limit.clone(),
            Some((0.0, 0.0)),
            0.4,
            0.4,
        ),
        (
            "add-none",
            SilenceMode::Add,
            LoudnessAction::None,
            None,
            0.4,
            0.4,
        ),
        (
            "add-gain",
            SilenceMode::Add,
            gain.clone(),
            Some((0.1, 0.9)),
            0.2,
            0.0,
        ),
        ("add-limit", SilenceMode::Add, limit.clone(), None, 0.6, 0.6),
        (
            "norm-none-edges",
            SilenceMode::Normalize,
            LoudnessAction::None,
            Some((0.1, 0.9)),
            0.4,
            0.4,
        ),
        (
            "norm-gain-edges",
            SilenceMode::Normalize,
            gain,
            Some((0.8, 0.05)),
            0.4,
            0.4,
        ),
        (
            "norm-limit-short",
            SilenceMode::Normalize,
            limit,
            Some((0.0, 0.0)),
            0.2,
            0.0,
        ),
        (
            "norm-none-unreadable",
            SilenceMode::Normalize,
            LoudnessAction::None,
            None,
            0.4,
            0.4,
        ),
    ]
}

const EXPECTED: [(&str, &str, &str); 10] = [
    ("off-none", "aformat=channel_layouts=mono", "90546611b4c72a73293c9a756415bde559155f863aee2fc9329a1ab1c0d89c74"),
    ("off-gain", "aformat=channel_layouts=mono,volume=3.5dB", "fb88c44f9b3a8704dcda22c552ee6406cfb8075e905ef04dbe3623fe861a4635"),
    ("off-limit", "aformat=channel_layouts=mono,volume=12dB,alimiter=limit=0.794328:level=disabled", "be18909abc6a61234df3ffe8542efc8553f3b16bc62faad627da34ded865adab"),
    ("add-none", "aformat=channel_layouts=mono,adelay=400,apad=pad_dur=0.4", "e631646f35d47aeb4c87eaedd99be700215506efbe1856edaca281217a9f8f3f"),
    ("add-gain", "aformat=channel_layouts=mono,volume=3.5dB,adelay=200", "2ff0774e5ff1df7e3a07cd5bf39a32f869922c3a1e8db64507076395c51d8229"),
    ("add-limit", "aformat=channel_layouts=mono,volume=12dB,alimiter=limit=0.794328:level=disabled,adelay=600,apad=pad_dur=0.6", "be165960e07bcc5635d5927180d24506eddceea88cd57b563c556a70ad204f90"),
    ("norm-none-edges", "atrim=start=0.08,asetpts=PTS-STARTPTS,areverse,atrim=start=0.88,asetpts=PTS-STARTPTS,areverse,asetpts=PTS-STARTPTS,aformat=channel_layouts=mono,adelay=400,apad=pad_dur=0.4", "1345253f66ae4989840244f1c3f393fd0bf7ae67b1fecb3576e642dd8f41d0db"),
    ("norm-gain-edges", "atrim=start=0.78,asetpts=PTS-STARTPTS,areverse,atrim=start=0.03,asetpts=PTS-STARTPTS,areverse,asetpts=PTS-STARTPTS,aformat=channel_layouts=mono,volume=3.5dB,adelay=400,apad=pad_dur=0.4", "7dda05b5fa45213991b61cc54d5511ebda883a255ef235fe04dd6f8735015183"),
    ("norm-limit-short", "aformat=channel_layouts=mono,volume=12dB,alimiter=limit=0.794328:level=disabled,adelay=200", "0167d8ebd1ab8926248417d1ff73c6744ecff5b3bdab7e32180383d65eefec2a"),
    ("norm-none-unreadable", "aformat=channel_layouts=mono,adelay=400,apad=pad_dur=0.4", "e631646f35d47aeb4c87eaedd99be700215506efbe1856edaca281217a9f8f3f"),
];

#[test]
fn the_ordinary_law_keeps_todays_filter_chain_and_task_key() {
    for ((name, mode, action, edges, lead, trail), (wanted_name, chain, key)) in
        cases().into_iter().zip(EXPECTED)
    {
        assert_eq!(name, wanted_name);
        let targets =
            edges.map(|(l, t)| build_edge_silence_filters_with_targets(l, t, lead, trail));
        let built = audio_filter_chain_for(
            mode,
            lead,
            trail,
            &action,
            targets.as_ref(),
            crate::support::audio_norm::analysis::DownmixLaw::Ordinary,
        );
        assert_eq!(built, chain, "{name} : chaîne de filtres");
        let task = ConversionTask::new(
            SNAPSHOT.to_string(),
            ConversionPlan::AudioEncode {
                mono: crate::support::audio_norm::mono_compat::MonoVerdict::Unknown,
                downmix: crate::support::audio_norm::analysis::DownmixLaw::Ordinary,
                silent: false,
                filters: built,
                applied: Vec::new(),
                notice: None,
            },
        );
        assert_eq!(task.task_key(), key, "{name} : clé de tâche");
    }
}
