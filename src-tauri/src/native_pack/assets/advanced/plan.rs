//! Descripteur immuable d'une conversion, et sa clé.
//!
//! La garantie 1 repose sur un point précis : une conversion est décrite par un
//! unique `ConversionTask { snapshotSha256, plan }`, construit une fois depuis
//! l'inventaire et **jamais modifié**, dont `taskKey = H(snapshotSha256, plan)`
//! est une fonction pure. Les champs sont donc privés et il n'existe aucun
//! mutateur : un descripteur ne se recompose pas après coup.
//!
//! **Le plan est arrêté avant l'exécution, paramètres compris.** C'est la raison
//! pour laquelle les mesures — bords et niveau — vivent ici, dans la
//! planification, et non dans l'exécuteur : ce qu'elles produisent entre dans la
//! clé. Deux transformations différentes ne peuvent donc pas partager une
//! adresse de sortie, y compris quand elles ne diffèrent que par une durée de
//! bord (T5b) ou par le seul limiteur (T4).

use sha2::{Digest, Sha256};

use crate::domain::project::SilenceMode;
use crate::support::audio_norm::analysis::{Decodability, DownmixLaw, RawIssue};
use crate::support::audio_norm::{
    build_edge_silence_filters_with_targets, harmonization_notice, plan_loudness_fix, EdgeMeasure,
    EdgeSilenceFilters, HarmonizationNotice, LoudnessAction, EDGE_SILENCE_SEC,
};
use crate::support::tool_run::ToolOutcome;

use super::super::audio::{audio_can_copy_verbatim, audio_filter_chain_for};
use super::super::sound_facts::{AudioFacts, FactsError, LevelFact};
use super::probe::{classify, InvocationOutcome, ToolOperation};
use super::MediaCause;

/// Options d'harmonisation et de silences, reçues en **paramètres d'appel**.
///
/// Le projet avancé ne porte pas les `globalOptions` du mode Libre : ces choix
/// appartiennent à l'auteur et l'export les reçoit. Sans paramètre, il ne transforme rien.
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct AdvancedAudioOptions {
    pub(crate) silence_mode: SilenceMode,
    pub(crate) harmonize_loudness: bool,
    pub(crate) leading_silence_sec: f64,
    pub(crate) trailing_silence_sec: f64,
}

impl Default for AdvancedAudioOptions {
    fn default() -> Self {
        Self {
            silence_mode: SilenceMode::Off,
            harmonize_loudness: false,
            leading_silence_sec: EDGE_SILENCE_SEC,
            trailing_silence_sec: EDGE_SILENCE_SEC,
        }
    }
}

/// Les transformations réellement appliquées, dans l'ordre de la chaîne.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum PlanStep {
    /// T1 — rognage des silences de bord mesurés.
    EdgeTrim,
    /// T2 — mixage descendant mono, non conservatif si les canaux diffèrent.
    MonoDownmix,
    /// T3 — gain scalaire.
    Gain,
    /// T4 — limiteur, non linéaire.
    Limiter,
    /// T5a — allongement aux extrémités.
    SilencePad,
    /// T5b — bords reposés à leur durée cible.
    EdgeRepad,
    /// T6 — encodage MP3, avec perte.
    Mp3Encode,
    Resize320x240,
    PngEncode,
    BmpRle4Encode,
}

impl PlanStep {
    pub(crate) fn label(self) -> &'static str {
        match self {
            PlanStep::EdgeTrim => "edge-trim",
            PlanStep::MonoDownmix => "mono-downmix",
            PlanStep::Gain => "gain",
            PlanStep::Limiter => "limiter",
            PlanStep::SilencePad => "silence-pad",
            PlanStep::EdgeRepad => "edge-repad",
            PlanStep::Mp3Encode => "mp3-encode",
            PlanStep::Resize320x240 => "resize-320x240",
            PlanStep::PngEncode => "png-encode",
            PlanStep::BmpRle4Encode => "bmp-rle4-gray16-encode",
        }
    }
}

/// Ce que l'exécuteur fera de l'instantané, entièrement arrêté.
#[derive(Debug, Clone, PartialEq)]
pub(crate) enum ConversionPlan {
    /// Trames audio conservées ; seuls les tags ID3 sont retirés.
    AudioVerbatim {
        silent: bool,
    },
    AudioEncode {
        mono: crate::support::audio_norm::mono_compat::MonoVerdict,
        downmix: DownmixLaw,
        silent: bool,
        filters: String,
        applied: Vec<PlanStep>,
        /// Ce que l'harmonisation a coûté, à dire à l'auteur. Il n'entre pas
        /// dans la clé de tâche : il se déduit de la mesure, que les filtres
        /// portent déjà.
        notice: Option<HarmonizationNotice>,
    },
    /// Octets conservés, dans un format de la liste fermée des extensions que
    /// STUdio sait lire.
    ImageVerbatim {
        extension: &'static str,
    },
    ImageResizePng,
    ImageBmpRle4,
}

impl ConversionPlan {
    /// Extension du format **réellement établi** dans les octets finaux.
    pub(crate) fn output_extension(&self) -> &'static str {
        match self {
            ConversionPlan::AudioVerbatim { .. } | ConversionPlan::AudioEncode { .. } => "mp3",
            ConversionPlan::ImageVerbatim { extension } => extension,
            ConversionPlan::ImageResizePng => "png",
            ConversionPlan::ImageBmpRle4 => "bmp",
        }
    }

    pub(crate) fn applied(&self) -> Vec<PlanStep> {
        match self {
            ConversionPlan::AudioVerbatim { .. } | ConversionPlan::ImageVerbatim { .. } => {
                Vec::new()
            }
            ConversionPlan::AudioEncode { applied, .. } => applied.clone(),
            ConversionPlan::ImageBmpRle4 => vec![PlanStep::Resize320x240, PlanStep::BmpRle4Encode],
            ConversionPlan::ImageResizePng => {
                vec![PlanStep::Resize320x240, PlanStep::PngEncode]
            }
        }
    }

    /// Encodage canonique du plan, tel qu'il entre dans la clé de tâche.
    ///
    /// Il porte les **arguments réels** de la transformation : pour un encodage
    /// audio, la chaîne de filtres entière, qui contient chaque durée, chaque
    /// gain et le limiteur s'il s'applique. Deux transformations distinctes ne
    /// peuvent donc pas produire le même encodage.
    pub(super) fn encode(&self) -> String {
        match self {
            ConversionPlan::AudioVerbatim { .. } => "audio:verbatim-without-id3-v1".to_string(),
            ConversionPlan::AudioEncode {
                filters, downmix, ..
            } => {
                let law = match downmix {
                    DownmixLaw::Ordinary => "",
                    DownmixLaw::PolarityFold => ":law=polarity-fold",
                };
                format!("audio:mp3-mono-44100-q5:af={filters}{law}")
            }
            ConversionPlan::ImageVerbatim { extension } => {
                format!("image:verbatim:{extension}")
            }
            ConversionPlan::ImageResizePng => "image:resize-320x240-lanczos3:png".to_string(),
            ConversionPlan::ImageBmpRle4 => {
                "image:resize-320x240-lanczos3:luma-optimal16:rle4-v1".to_string()
            }
        }
    }
}

/// Descripteur immuable d'une conversion.
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct ConversionTask {
    snapshot_sha256: String,
    plan: ConversionPlan,
}

impl ConversionTask {
    pub(crate) fn new(snapshot_sha256: String, plan: ConversionPlan) -> Self {
        Self {
            snapshot_sha256,
            plan,
        }
    }

    pub(crate) fn snapshot_sha256(&self) -> &str {
        &self.snapshot_sha256
    }

    pub(crate) fn plan(&self) -> &ConversionPlan {
        &self.plan
    }

    /// `taskKey = H(snapshotSha256, plan)`, fonction pure du descripteur.
    ///
    /// Elle est recalculée à chaque appel plutôt que mémorisée : une clé
    /// conservée pourrait diverger de ce qu'elle décrit, une clé dérivée non.
    pub(crate) fn task_key(&self) -> String {
        let mut hasher = Sha256::new();
        hasher.update(b"story-studio/advanced-conversion/v1\0");
        hasher.update(self.snapshot_sha256.as_bytes());
        hasher.update(b"\0");
        hasher.update(self.plan.encode().as_bytes());
        format!("{:x}", hasher.finalize())
    }
}

/// Ce qui empêche d'arrêter un plan : toujours une cause typée.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct PlanFailure {
    pub(crate) cause: MediaCause,
    pub(crate) detail: String,
}

/// Les options d'un plan audio : celles de l'auteur, et la loi de rabattement.
///
/// La loi est un champ du plan (jamais une donnée de l'interface) : elle entre
/// dans la demande d'analyse et dans sa clé. La passe native choisit ensuite le
/// repli avant les mesures de bords et de niveau ; le plan pur reprend ce choix.
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct AudioPlanOptions {
    pub(crate) audio: AdvancedAudioOptions,
    pub(crate) downmix: DownmixLaw,
}

impl AudioPlanOptions {
    pub(crate) fn ordinary(audio: &AdvancedAudioOptions) -> Self {
        Self {
            audio: audio.clone(),
            downmix: DownmixLaw::Ordinary,
        }
    }
}

/// Un plan audio et ce qu'il faut dire à l'auteur en plus de lui.
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct PlannedAudio {
    pub(crate) plan: ConversionPlan,
    /// Volume non mesurable (résumé absent, niveau non fini) : son gardé sans
    /// gain, et avis jaune au bilan. N'entre pas dans la clé de tâche.
    pub(crate) level_unmeasured: bool,
}

/// L'issue permissive d'une validation, lue comme `classify` la lit.
fn invocation_of(outcome: ToolOutcome) -> InvocationOutcome {
    match outcome {
        ToolOutcome::Succeeded => InvocationOutcome::Succeeded,
        ToolOutcome::NotLaunched => InvocationOutcome::NotLaunched,
        ToolOutcome::Interrupted => InvocationOutcome::Interrupted,
        // `Failed`, et les issues que l'analyse range en erreur avant d'arriver ici.
        _ => InvocationOutcome::Failed,
    }
}

/// Le refus d'un son que l'analyse rejette : la cause qu'aurait rendue sa
/// validation (`classify`), et ce que l'outil a dit comme donnée.
pub(crate) fn rejection(permissive: &RawIssue) -> PlanFailure {
    let cause = classify(
        ToolOperation::Validation,
        &invocation_of(permissive.outcome),
        permissive.produced_data,
    )
    .unwrap_or(MediaCause::Undecodable);
    PlanFailure {
        cause,
        detail: permissive.detail.clone(),
    }
}

/// Le refus quand les faits n'ont pas pu être établis : même cause que les
/// issues d'outil d'aujourd'hui. `None` : l'export est annulé.
pub(crate) fn facts_failure(error: FactsError) -> Option<PlanFailure> {
    let (cause, detail) = match error {
        FactsError::Cancelled => return None,
        FactsError::NotLaunched => (MediaCause::ToolUnavailable, "tool not launched"),
        FactsError::Interrupted => (MediaCause::ToolInterrupted, "tool interrupted or timed out"),
        FactsError::Internal => (MediaCause::ProcessingFailed, "internal analysis error"),
    };
    Some(PlanFailure {
        cause,
        detail: detail.to_string(),
    })
}

/// Le plan d'un instantané, du début à la fin : faits (analyse du contexte neuf)
/// puis plan pur. Réservé aux tests, qui comparent des plans.
#[cfg(test)]
pub(crate) fn plan_snapshot(
    ffmpeg: &std::path::Path,
    snapshot: &std::path::Path,
    header: Option<super::format::MpegFrameHeader>,
    options: &AdvancedAudioOptions,
    deadline: std::time::Duration,
) -> Result<ConversionPlan, PlanFailure> {
    use super::super::sound_facts::gather_audio_facts;
    let ctx = crate::support::audio_norm::analysis::AnalysisContext::new(ffmpeg.to_path_buf());
    let plan_options = AudioPlanOptions::ordinary(options);
    let sound = super::sound_settings(&ctx, &plan_options, deadline);
    let sha = format!(
        "{:x}",
        Sha256::digest(std::fs::read(snapshot).unwrap_or_default())
    );
    let source = super::super::sound_facts::SoundSource {
        settings: &sound,
        snapshot,
        sha256_hex: &sha,
    };
    let facts = gather_audio_facts(&source, header.is_some(), &|| false)
        .map_err(|error| facts_failure(error).expect("une erreur d'outil a une cause"))?;
    plan_audio(&facts, &plan_options).map(|planned| planned.plan)
}

/// Arrête le plan audio d'un instantané **déjà analysé** : fonction pure des
/// faits, sans processus. Seule la décision de copie relit les trames de
/// l'instantané (`mpeg_audio_span`).
///
/// Un son que l'analyse rejette ne se planifie pas : il rend la cause qu'aurait
/// rendue sa validation.
pub(crate) fn plan_audio(
    facts: &AudioFacts,
    options: &AudioPlanOptions,
) -> Result<PlannedAudio, PlanFailure> {
    if let Decodability::Rejected { permissive } = &facts.decodability {
        return Err(rejection(permissive));
    }
    let downmix = facts.downmix;
    let options = &options.audio;

    // Les bords servent à la sortie en mode `Normalize`, et à la mesure de
    // volume dès que l'harmonisation est demandée, quel que soit le mode : la
    // décision de gain ne doit pas dépendre des silences de bord (même règle
    // que l'éditeur par menus, par la même fonction).
    let measured_edges =
        if matches!(options.silence_mode, SilenceMode::Normalize) || options.harmonize_loudness {
            match facts.edges {
                EdgeMeasure::Measured { leading, trailing } => Some((leading, trailing)),
                EdgeMeasure::AllSilence | EdgeMeasure::Unreadable => None,
            }
        } else {
            None
        };

    let output_filters: Option<EdgeSilenceFilters> =
        if matches!(options.silence_mode, SilenceMode::Normalize) {
            let (leading, trailing) = measured_edges.unwrap_or((0.0, 0.0));
            Some(build_edge_silence_filters_with_targets(
                leading,
                trailing,
                options.leading_silence_sec,
                options.trailing_silence_sec,
            ))
        } else {
            None
        };

    let level = if options.harmonize_loudness {
        plan_level(&facts.level)?
    } else {
        PlannedLevel::unchanged()
    };

    if downmix == DownmixLaw::Ordinary
        && facts.has_mpeg_header
        && audio_can_copy_verbatim(
            &facts.snapshot,
            &level.action,
            measured_edges,
            options.silence_mode,
            options.leading_silence_sec,
            options.trailing_silence_sec,
            || matches!(facts.decodability, Decodability::Clean),
        )
        .map_err(|error| PlanFailure {
            cause: MediaCause::ReadDenied,
            detail: error.to_string(),
        })?
    {
        return Ok(PlannedAudio {
            plan: ConversionPlan::AudioVerbatim {
                silent: level.silent,
            },
            level_unmeasured: level.unmeasured,
        });
    }

    let filters = audio_filter_chain_for(
        options.silence_mode,
        options.leading_silence_sec,
        options.trailing_silence_sec,
        &level.action,
        output_filters.as_ref(),
        downmix,
    );
    let applied =
        applied_audio_transformations(options, &level.action, output_filters.as_ref(), &filters);

    Ok(PlannedAudio {
        plan: ConversionPlan::AudioEncode {
            mono: facts.mono,
            downmix,
            silent: level.silent,
            filters,
            applied,
            notice: level.notice,
        },
        level_unmeasured: level.unmeasured,
    })
}

/// Ce que le niveau lu décide : l'action, l'avis de gain, le silence, le volume
/// non mesurable.
struct PlannedLevel {
    action: LoudnessAction,
    notice: Option<HarmonizationNotice>,
    silent: bool,
    unmeasured: bool,
}

impl PlannedLevel {
    fn unchanged() -> Self {
        Self {
            action: LoudnessAction::None,
            notice: None,
            silent: false,
            unmeasured: false,
        }
    }
}

/// Le niveau lu, converti en action. L'outil en échec est un refus ; un résumé
/// absent après un succès et un niveau non fini gardent le son sans gain : inventer
/// un gain changerait le son livré sur une mesure qu'on n'a pas.
fn plan_level(level: &LevelFact) -> Result<PlannedLevel, PlanFailure> {
    match level {
        LevelFact::ToolFailed(tail) => Err(PlanFailure {
            cause: MediaCause::ProcessingFailed,
            detail: tail.clone(),
        }),
        LevelFact::NotRequested => Err(PlanFailure {
            cause: MediaCause::ProcessingFailed,
            detail: "level measure missing".to_string(),
        }),
        LevelFact::SummaryMissing => Ok(PlannedLevel {
            unmeasured: true,
            ..PlannedLevel::unchanged()
        }),
        LevelFact::Measured(measure) => {
            if measure.is_silent() {
                return Ok(PlannedLevel {
                    silent: true,
                    ..PlannedLevel::unchanged()
                });
            }
            let action = plan_loudness_fix(measure.integrated_lufs, measure.true_peak_db);
            if action.is_correctable() {
                let notice = harmonization_notice(measure.integrated_lufs, &action);
                Ok(PlannedLevel {
                    action,
                    notice,
                    silent: false,
                    unmeasured: false,
                })
            } else {
                Ok(PlannedLevel {
                    unmeasured: true,
                    ..PlannedLevel::unchanged()
                })
            }
        }
    }
}

/// Arrête le plan image d'un instantané déjà décodé.
///
/// La conformité exige **les deux** conditions : 320×240 **et** un format de la
/// liste fermée des extensions que STUdio sait lire. `ensure_image_320x240`
/// n'en teste que la première, ce qui laisse passer un `.webp` de 320×240 que
/// STUdio perdra en silence : le chemin avancé n'hérite pas de ce trou.
pub(crate) fn plan_image(
    width: u32,
    height: u32,
    extension: Option<&'static str>,
) -> ConversionPlan {
    match extension {
        Some(extension) if width == 320 && height == 240 => {
            ConversionPlan::ImageVerbatim { extension }
        }
        _ => ConversionPlan::ImageResizePng,
    }
}

fn applied_audio_transformations(
    options: &AdvancedAudioOptions,
    action: &LoudnessAction,
    output_filters: Option<&EdgeSilenceFilters>,
    filters: &str,
) -> Vec<PlanStep> {
    let mut applied = Vec::new();
    if matches!(options.silence_mode, SilenceMode::Normalize)
        && output_filters.is_some_and(|edges| !edges.pre_filters.is_empty())
    {
        applied.push(PlanStep::EdgeTrim);
    }
    applied.push(PlanStep::MonoDownmix);
    match action {
        LoudnessAction::Gain { .. } => applied.push(PlanStep::Gain),
        LoudnessAction::GainLimit { .. } => {
            applied.push(PlanStep::Gain);
            applied.push(PlanStep::Limiter);
        }
        LoudnessAction::None | LoudnessAction::Uncorrectable { .. } => {}
    }
    if matches!(options.silence_mode, SilenceMode::Add)
        && (filters.contains("adelay=") || filters.contains("apad="))
    {
        applied.push(PlanStep::SilencePad);
    }
    if matches!(options.silence_mode, SilenceMode::Normalize)
        && output_filters.is_some_and(|edges| !edges.post_filters.is_empty())
    {
        applied.push(PlanStep::EdgeRepad);
    }
    applied.push(PlanStep::Mp3Encode);
    applied
}
