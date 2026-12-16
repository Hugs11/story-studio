//! Les faits d'un son, établis une fois pour les chaînes de génération.
//!
//! Un seul module demande les mesures à l'analyse d'un son (`support::audio_norm::
//! analysis`) : la passe A (validation, écrêtage, enveloppe des bords) puis, si
//! l'harmonisation est demandée, la passe B (niveau EBU R128). Il en tire des
//! **faits** que les plans lisent sans processus. La loi de rabattement est
//! sélectionnée avant ces mesures ; ni refus, ni gain, ni copie ne se décident ici.
//!
//! La passe A demande d'emblée le jeu de mesures dont le plan aura besoin : sans
//! cela, la validation de l'inventaire puis le plan lanceraient deux décodages.

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};

use crate::support::audio_norm::analysis::{
    analyze_for_plan, loudness, AnalysisContext, AnalysisError, AnalysisRequest, Decodability,
    DownmixLaw, LoudnessMeasure, LoudnessMode, LoudnessOutcome, MeasureSet, Sharing, SoundAnalysis,
};
use crate::support::audio_norm::EdgeMeasure;

use super::audio::loudness_measure_filters;

/// Nombre de lancements d'outil que le délai d'outil couvre pour une passe : la
/// passe A est stricte puis permissive. Le délai absolu d'une demande d'analyse
/// vaut ce nombre de délais d'outil : aucun délai réel n'est réduit par rapport à
/// un délai par lancement.
pub(crate) const PASS_TOOL_LAUNCHES: u32 = 2;

/// Échéance absolue d'une demande d'analyse (passe A ou passe B), à partir de
/// maintenant. Un délai démesuré n'est jamais un dépassement de l'horloge.
pub(crate) fn pass_deadline(tool_deadline: Duration) -> Instant {
    let now = Instant::now();
    let span = tool_deadline.saturating_mul(PASS_TOOL_LAUNCHES);
    now.checked_add(span)
        .unwrap_or_else(|| now + Duration::from_secs(60 * 60 * 24 * 365))
}

/// Ce que le plan veut savoir du son.
#[derive(Debug, Clone, Copy, PartialEq)]
pub(crate) struct MeasureNeeds {
    /// Les bords servent à la sortie (mode `Normalize`).
    pub(crate) normalize_edges: bool,
    pub(crate) harmonize_loudness: bool,
    pub(crate) leading_silence_sec: f64,
    pub(crate) trailing_silence_sec: f64,
}

impl MeasureNeeds {
    /// Les bords servent à la sortie en `Normalize`, et à la mesure de volume dès
    /// que l'harmonisation est demandée, quel que soit le mode.
    pub(crate) fn needs_edges(&self) -> bool {
        self.normalize_edges || self.harmonize_loudness
    }

    pub(crate) fn measures(&self) -> MeasureSet {
        if self.needs_edges() {
            MeasureSet::WITH_ENVELOPE
        } else {
            MeasureSet::BASE
        }
    }
}

/// Issue de la passe B, telle que le plan la lit.
#[derive(Debug, Clone, PartialEq)]
pub(crate) enum LevelFact {
    /// Pas d'harmonisation demandée : rien n'a été mesuré.
    NotRequested,
    /// Une mesure lue. Elle peut être un silence numérique (`is_silent`) ou
    /// contenir une valeur non finie : le plan en décide.
    Measured(LoudnessMeasure),
    /// L'outil a réussi mais n'a pas écrit de résumé lisible.
    SummaryMissing,
    /// L'outil est sorti en échec ; dernières lignes de `stderr`.
    ToolFailed(String),
}

/// Les faits d'un instantané audio.
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct AudioFacts {
    /// Loi sous laquelle les bords et le niveau ont réellement été mesurés.
    pub(crate) downmix: DownmixLaw,
    /// L'instantané analysé : la décision de copie relit ses trames.
    pub(crate) snapshot: PathBuf,
    pub(crate) mono: crate::support::audio_norm::mono_compat::MonoVerdict,
    pub(crate) decodability: Decodability,
    /// `Unreadable` quand les bords n'ont pas été demandés.
    pub(crate) edges: EdgeMeasure,
    pub(crate) level: LevelFact,
    /// L'instantané porte un en-tête de trame MPEG.
    pub(crate) has_mpeg_header: bool,
}

/// Ce qui empêche d'établir les faits (jamais un fait sur le média).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum FactsError {
    Cancelled,
    /// L'outil n'a pas pu être lancé.
    NotLaunched,
    /// Échéance dépassée ou processus interrompu.
    Interrupted,
    /// Sortie démesurée, panne interne ou mesure inconnue.
    Internal,
}

impl From<AnalysisError> for FactsError {
    fn from(error: AnalysisError) -> Self {
        match error {
            AnalysisError::Cancelled => Self::Cancelled,
            AnalysisError::NotLaunched => Self::NotLaunched,
            AnalysisError::TimedOut | AnalysisError::Interrupted => Self::Interrupted,
            AnalysisError::OutputLimit | AnalysisError::Internal | AnalysisError::SourceGone => {
                Self::Internal
            }
        }
    }
}

/// Les réglages d'une préparation : le contexte d'analyse (cache, compteur),
/// ce que les plans mesureront, la loi de rabattement et le délai d'outil.
pub(crate) struct SoundSettings<'a> {
    pub(crate) ctx: &'a AnalysisContext,
    pub(crate) needs: MeasureNeeds,
    pub(crate) downmix: DownmixLaw,
    /// Délai d'outil : l'échéance de chaque demande en dérive.
    pub(crate) tool_deadline: Duration,
}

/// Un instantané à analyser.
pub(crate) struct SoundSource<'a> {
    pub(crate) settings: &'a SoundSettings<'a>,
    pub(crate) snapshot: &'a Path,
    /// Empreinte hexadécimale des octets de l'instantané.
    pub(crate) sha256_hex: &'a str,
}

impl SoundSource<'_> {
    fn request(&self, measures: MeasureSet) -> Option<AnalysisRequest<'_>> {
        Some(AnalysisRequest {
            source: self.snapshot,
            content_sha256: sha256_from_hex(self.sha256_hex)?,
            stream_rank: None,
            measures,
            downmix: self.settings.downmix,
            sharing: Sharing::Shared,
            deadline: pass_deadline(self.settings.tool_deadline),
        })
    }
}

fn sha256_from_hex(hex: &str) -> Option<[u8; 32]> {
    if hex.len() != 64 || !hex.is_ascii() {
        return None;
    }
    let mut out = [0_u8; 32];
    for (index, byte) in out.iter_mut().enumerate() {
        *byte = u8::from_str_radix(&hex[index * 2..index * 2 + 2], 16).ok()?;
    }
    Some(out)
}

/// Passe A, demandée une fois avec le jeu de mesures dont le plan aura besoin.
pub(crate) fn analyze_sound(
    source: &SoundSource<'_>,
    should_cancel: &(dyn Fn() -> bool + Sync),
) -> Result<Arc<SoundAnalysis>, FactsError> {
    let request = source
        .request(source.settings.needs.measures())
        .ok_or(FactsError::Internal)?;
    analyze_for_plan(source.settings.ctx, &request, should_cancel).map_err(FactsError::from)
}

/// Les faits complets : passe A (servie par le cache si l'inventaire l'a déjà
/// demandée), puis passe B si l'harmonisation est demandée et que le son est décodable.
pub(crate) fn gather_audio_facts(
    source: &SoundSource<'_>,
    has_mpeg_header: bool,
    should_cancel: &(dyn Fn() -> bool + Sync),
) -> Result<AudioFacts, FactsError> {
    let needs = &source.settings.needs;
    let analysis = analyze_sound(source, should_cancel)?;
    let edges = if needs.needs_edges() {
        analysis.edges().unwrap_or(EdgeMeasure::Unreadable)
    } else {
        EdgeMeasure::Unreadable
    };
    let level = if needs.harmonize_loudness
        && !matches!(analysis.decodability, Decodability::Rejected { .. })
    {
        let measured_edges = match edges {
            EdgeMeasure::Measured { leading, trailing } => Some((leading, trailing)),
            EdgeMeasure::AllSilence | EdgeMeasure::Unreadable => None,
        };
        let filters = loudness_measure_filters(
            measured_edges,
            needs.leading_silence_sec,
            needs.trailing_silence_sec,
            analysis.downmix,
        );
        // Nouvelle demande, nouvelle échéance : la passe B ne mange pas celle de A.
        let request = source
            .request(MeasureSet::BASE)
            .ok_or(FactsError::Internal)?;
        match loudness(
            source.settings.ctx,
            &analysis,
            &request,
            &filters,
            LoudnessMode::Generation,
            should_cancel,
        ) {
            LoudnessOutcome::Measured(measure)
                if !needs.normalize_edges
                    && measured_edges.is_some()
                    && filters.iter().any(|filter| filter.starts_with("atrim=")) =>
            {
                LevelFact::Measured(peak_over_kept_signal(measure, &analysis))
            }
            LoudnessOutcome::Measured(measure) | LoudnessOutcome::Silent(measure) => {
                LevelFact::Measured(measure)
            }
            // Niveau non mesuré : son gardé sans gain, avec avis. Une reprise de son
            // court qui n'a pas abouti n'a pas de mesure exploitable non plus.
            LoudnessOutcome::SummaryMissing | LoudnessOutcome::ShortRetryFailed => {
                LevelFact::SummaryMissing
            }
            LoudnessOutcome::ToolFailed { tail } => LevelFact::ToolFailed(tail),
            LoudnessOutcome::Cancelled => return Err(FactsError::Cancelled),
            LoudnessOutcome::NotLaunched => return Err(FactsError::NotLaunched),
            LoudnessOutcome::TimedOut | LoudnessOutcome::Interrupted => {
                return Err(FactsError::Interrupted)
            }
            LoudnessOutcome::OutputLimit | LoudnessOutcome::Internal => {
                return Err(FactsError::Internal)
            }
        }
    } else {
        LevelFact::NotRequested
    };
    Ok(AudioFacts {
        downmix: analysis.downmix,
        snapshot: source.snapshot.to_path_buf(),
        mono: analysis.mono_assessment().verdict,
        decodability: analysis.decodability.clone(),
        edges,
        level,
        has_mpeg_header,
    })
}

/// Le volume se mesure sans les bords, mais la crête qui décide du limiteur doit
/// couvrir tout le signal gardé : hors `Normalize`, les bords restent dans le son
/// encodé. La crête du fichier entier (passe A, même rabattement) relève alors la
/// crête mesurée ; en `Normalize`, la mesure couvre déjà le signal après retrait.
fn peak_over_kept_signal(
    mut measure: LoudnessMeasure,
    analysis: &SoundAnalysis,
) -> LoudnessMeasure {
    // ebur128 arrondit au dixième de dB, astats à six décimales.
    if let Some(clip) = analysis.clip.filter(|clip| clip.peak_db.is_finite()) {
        if clip.peak_db > measure.true_peak_db + 0.05 {
            measure.true_peak_db = clip.peak_db;
        }
    }
    measure
}

/// Contexte des tests de `native_pack` (voir `AnalysisContext::for_tests`).
#[cfg(test)]
pub(crate) fn test_context() -> AnalysisContext {
    AnalysisContext::for_tests()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_hex_digest_round_trips_and_bad_input_is_refused() {
        let hex = "00ff".repeat(16);
        let bytes = sha256_from_hex(&hex).unwrap();
        assert_eq!(bytes[0], 0x00);
        assert_eq!(bytes[1], 0xff);
        assert_eq!(sha256_from_hex("abc"), None);
        assert_eq!(sha256_from_hex(&"zz".repeat(32)), None);
    }

    #[test]
    fn a_huge_tool_deadline_is_not_a_clock_overflow() {
        let far = pass_deadline(Duration::MAX);
        assert!(far > Instant::now() + Duration::from_secs(3600));
    }

    #[test]
    fn the_pass_budget_is_twice_the_tool_deadline() {
        let before = Instant::now();
        let deadline = pass_deadline(Duration::from_secs(600));
        let span = deadline.duration_since(before);
        assert!(span >= Duration::from_secs(1200));
        assert!(span < Duration::from_secs(1210));
    }
}
