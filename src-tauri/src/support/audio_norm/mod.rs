pub(crate) mod analysis;
mod device_profile;
mod filters;
mod level;
pub(crate) mod level_sessions;
mod loudness;
pub(crate) mod mono_compat;
mod silence;
mod types;

#[cfg(test)]
pub(crate) use device_profile::DEVICE_DOWNMIX_S16_FILTER;
pub(crate) use device_profile::{
    DEVICE_DOWNMIX_FILTER, DEVICE_ENCODE_DOWNMIX_FILTER, DEVICE_ENCODE_SWR_ARGS,
};
pub(crate) use filters::build_loudness_filters;
#[cfg(test)]
pub(crate) use loudness::measure_loudness_for_generation;
pub(crate) use loudness::{
    harmonization_notice, loudness_in_validation_window, plan_loudness_fix, HarmonizationNotice,
    NOTICE_NEAR_MUTE_BOOST,
};
// Les mesures de référence des tests de parité : plus aucun appelant de production
// (le plan lit les faits de l'analyse).
#[cfg(test)]
pub(crate) use loudness::{
    ebur128_args, measure_loudness_ebur128, parse_summary, refine_short_signal,
};
pub(crate) use silence::{
    build_edge_silence_filters, build_edge_silence_filters_with_targets,
    build_selected_edge_silence_filters, edges_after_gain, edges_from_envelope, parse_rms_envelope,
    EdgeMeasure, EdgeSilenceFilters, EdgeSilenceSelection,
};
#[cfg(test)]
pub(crate) use silence::{edge_envelope_args, measure_edge_envelope};
pub(crate) use types::{
    LoudnessAction, EDGE_SILENCE_SEC, EXPECTED_FINAL_TRUE_PEAK_DBTP, MAX_LIMITING_DB,
    NEAR_MUTE_LUFS, TARGET_LUFS, VALIDATION_WINDOW_LUFS,
};

#[cfg(test)]
pub(crate) use silence::measure_edge_silence;

#[cfg(test)]
pub(crate) use level::measure_audio_level;
pub(crate) use level::{measure_audio_level_cancellable, AudioLevelReport};

#[cfg(test)]
pub(crate) use types::LoudnessMeasure;
