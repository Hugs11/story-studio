//! Types publics de l'analyse d'un son : demande, résultat, erreurs.

use std::path::Path;
use std::time::Instant;

use crate::support::audio_norm::{edges_from_envelope, EdgeMeasure};
use crate::support::tool_run::ToolOutcome;

pub(crate) use super::super::types::LoudnessMeasure;

use super::envelope::CompactEnvelope;

/// Version de l'analyse : à incrémenter quand la commande, la lecture ou la
/// représentation d'un résultat changent, pour qu'aucune entrée gardée sous
/// l'ancienne version ne soit servie.
pub(crate) const ANALYSIS_VERSION: u32 = 6;

/// Loi de rabattement mono appliquée avant les mesures.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Default)]
pub(crate) enum DownmixLaw {
    /// Celle du profil appareil (`DEVICE_DOWNMIX_FILTER`).
    #[default]
    Ordinary,
    /// Même contenu en polarité opposée : (G − D) / 2.
    PolarityFold,
}

impl DownmixLaw {
    pub(crate) fn for_verdict(verdict: super::super::mono_compat::MonoVerdict) -> Self {
        if verdict == super::super::mono_compat::MonoVerdict::Fold {
            Self::PolarityFold
        } else {
            Self::Ordinary
        }
    }

    pub(crate) fn filter(self) -> &'static str {
        match self {
            Self::Ordinary => super::super::DEVICE_DOWNMIX_FILTER,
            Self::PolarityFold => "pan=mono|c0=0.5*c0-0.5*c1",
        }
    }

    pub(crate) fn encode_filter(self) -> &'static str {
        match self {
            Self::Ordinary => super::super::DEVICE_ENCODE_DOWNMIX_FILTER,
            Self::PolarityFold => self.filter(),
        }
    }
}

/// Les mesures demandées en plus de ce qui est toujours produit (validation,
/// écrêtage global, informations de flux).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Default)]
pub(crate) struct MeasureSet {
    /// Enveloppe RMS par fenêtres de 1024 échantillons (bords de silence).
    pub(crate) envelope: bool,
    /// Sommes mono de la branche PCM native.
    pub(crate) mono_sums: bool,
}

impl MeasureSet {
    pub(crate) const BASE: Self = Self {
        envelope: false,
        mono_sums: false,
    };
    pub(crate) const WITH_ENVELOPE: Self = Self {
        envelope: true,
        mono_sums: false,
    };

    pub(crate) fn covers(self, other: Self) -> bool {
        (self.envelope || !other.envelope) && (self.mono_sums || !other.mono_sums)
    }

    pub(crate) fn union(self, other: Self) -> Self {
        Self {
            envelope: self.envelope || other.envelope,
            mono_sums: self.mono_sums || other.mono_sums,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Sharing {
    /// Instantané immuable déjà haché par l'appelant ; le résultat entre
    /// dans le cache de session. La preuve mono peut le lire en place.
    Shared,
    /// Source potentiellement vivante, clé éventuellement synthétique :
    /// conserve la branche PCM native. Peut lire le cache, jamais l'écrire.
    LocalOnly,
}

pub(crate) struct AnalysisRequest<'a> {
    /// Shared : doit désigner les octets dont `content_sha256` est l'empreinte, sans
    /// changer pendant l'analyse : un fichier modifié entre le hachage et la
    /// passe A entrerait au cache sous l'ancienne empreinte (l'appelant garde
    /// un instantané immuable). LocalOnly accepte la source vivante de la pastille.
    pub(crate) source: &'a Path,
    /// Empreinte des **octets analysés**, fournie par l'appelant ; clé synthétique
    /// possible pour une source vivante LocalOnly.
    pub(crate) content_sha256: [u8; 32],
    /// Rang du flux parmi les flux audio ; `None` = le premier.
    pub(crate) stream_rank: Option<u32>,
    pub(crate) measures: MeasureSet,
    pub(crate) downmix: DownmixLaw,
    pub(crate) sharing: Sharing,
    /// Échéance **absolue** de la demande, passes A et B comprises : une seule
    /// horloge, comme la mesure de niveau d'aujourd'hui. Elle est propre au
    /// demandeur : celui qui rejoint une tâche déjà en cours la garde, et s'en
    /// détache en la dépassant (`TimedOut`) sans annuler la tâche des autres.
    pub(crate) deadline: Instant,
}

/// Ce que l'outil a dit d'une passe permissive : l'issue du lanceur et le fait
/// qu'il ait produit des échantillons. L'appelant en tire sa décision
/// (`probe::classify` pour la validation du graphe) ; l'analyse ne rend que des
/// faits.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct RawIssue {
    /// `Succeeded` ou `Failed` : les autres issues sont des erreurs d'analyse.
    pub(crate) outcome: ToolOutcome,
    pub(crate) produced_data: bool,
    /// Queue de `stderr` (2 Kio), donnée de diagnostic seulement.
    pub(crate) detail: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum Decodability {
    /// Décodé jusqu'au bout sans erreur (`-xerror`), avec des échantillons :
    /// décodable **et** copiable.
    Clean,
    /// Strict en échec ; la passe permissive réussit avec des échantillons :
    /// décodable, non copiable.
    Recovered { permissive: RawIssue },
    /// Ni l'une ni l'autre ne donne un son entier.
    Rejected { permissive: RawIssue },
}

#[derive(Debug, Clone, PartialEq)]
pub(crate) struct StreamInfo {
    pub(crate) codec: Option<String>,
    pub(crate) sample_rate: Option<u32>,
    /// Nom tel que le vérificateur le lit (`mono`, `stereo`, `dual channel`).
    pub(crate) channel_name: Option<String>,
    pub(crate) channel_count: Option<u32>,
    pub(crate) duration_secs: Option<f64>,
}

/// Écrêtage mesuré après décodage 16 bits, rabattement mono compris.
#[derive(Debug, Clone, Copy, PartialEq)]
pub(crate) struct ClipStats {
    pub(crate) peak_db: f64,
    pub(crate) peak_count: Option<u64>,
    pub(crate) samples: u64,
}

impl ClipStats {
    /// Échantillons au plein-échelle 16 bits : le compte au pic seulement si le
    /// pic du fichier est à moins de 0,01 dB du plein-échelle.
    pub(crate) fn clipped_samples(&self) -> Option<u64> {
        if self.peak_db >= -0.01 {
            self.peak_count
        } else {
            Some(0)
        }
    }
}

/// Sommes des canaux G/D (projection normalisée pour le multicanal), et
/// fenêtres natives de 400 ms. M et S sont accumulés directement pour éviter
/// la soustraction de puissances presque égales en opposition exacte.
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct MonoSums {
    pub(crate) channels: u32,
    pub(crate) sample_rate: u32,
    pub(crate) left_squared: f64,
    pub(crate) right_squared: f64,
    pub(crate) left_right: f64,
    pub(crate) windows: Vec<super::super::mono_compat::WindowStats>,
}

#[derive(Debug, Clone, PartialEq)]
pub(crate) struct SoundAnalysis {
    pub(crate) decodability: Decodability,
    pub(crate) stream: Option<StreamInfo>,
    pub(crate) clip: Option<ClipStats>,
    pub(crate) envelope: Option<CompactEnvelope>,
    pub(crate) mono: Option<MonoSums>,
    pub(crate) measures: MeasureSet,
    pub(crate) downmix: DownmixLaw,
}

impl SoundAnalysis {
    pub(crate) fn mono_assessment(&self) -> super::super::mono_compat::MonoAssessment {
        use super::super::mono_compat::{decide, MonoAssessment};
        if matches!(self.decodability, Decodability::Rejected { .. }) {
            return MonoAssessment::UNKNOWN;
        }
        if self.stream.as_ref().and_then(|s| s.channel_count) == Some(1) {
            return MonoAssessment::UNAFFECTED;
        }
        self.mono.as_ref().map_or(MonoAssessment::UNKNOWN, |sums| {
            decide(&sums.windows, Some(sums.channels))
        })
    }

    /// Bords de silence tirés de l'enveloppe, sans nouvelle formule.
    pub(crate) fn edges(&self) -> Option<EdgeMeasure> {
        self.envelope
            .as_ref()
            .map(|envelope| edges_from_envelope(&envelope.pairs()))
    }

    /// Estimation de l'encombrement en mémoire, pour la borne du cache.
    pub(crate) fn weight(&self) -> usize {
        let text = |value: &Option<String>| value.as_ref().map_or(0, String::len);
        let issue = match &self.decodability {
            Decodability::Clean => 0,
            Decodability::Recovered { permissive } | Decodability::Rejected { permissive } => {
                permissive.detail.len()
            }
        };
        std::mem::size_of::<Self>()
            + issue
            + self.envelope.as_ref().map_or(0, CompactEnvelope::weight)
            + self.mono.as_ref().map_or(0, |sums| {
                sums.windows.len() * std::mem::size_of::<super::super::mono_compat::WindowStats>()
            })
            + self
                .stream
                .as_ref()
                .map_or(0, |stream| text(&stream.codec) + text(&stream.channel_name))
    }
}

/// Erreurs d'analyse : typées, sans texte traduit. Un média indécodable n'en
/// est pas une : c'est `Decodability::Rejected`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum AnalysisError {
    /// L'outil n'a pas pu être lancé.
    NotLaunched,
    /// Délai dépassé.
    TimedOut,
    /// Processus interrompu sans délai ni annulation : signal étranger, ou attente
    /// du processus en erreur. Distinct de `TimedOut` (échéance du demandeur).
    Interrupted,
    Cancelled,
    /// `stderr` au-delà de la borne de collecte.
    OutputLimit,
    /// Le fil de travail a paniqué.
    Internal,
    /// La source n'existait plus à la fin de la passe (instantané effacé par une autre
    /// opération) : le résultat n'est pas un fait sur le média. Jamais gardé au cache ;
    /// un demandeur qui a rejoint la tâche relance avec sa propre source.
    SourceGone,
}

/// Mode de la passe B (EBU R128), celui de l'appelant d'aujourd'hui.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub(crate) enum LoudnessMode {
    /// Génération : accepte le silence numérique.
    Generation,
    /// Vérificateur (et avis d'harmonisation) : le silence numérique n'est pas une mesure.
    Strict,
    /// Pastille : tolérance de la génération, échéance de l'appelant.
    Level,
}

/// Issue de la passe B. Les quatre cas d'une mesure (mesure, silence numérique,
/// résumé absent après succès, outil en échec) sont distincts, ainsi que le
/// lancement impossible, le délai et l'annulation.
#[derive(Debug, Clone, PartialEq)]
pub(crate) enum LoudnessOutcome {
    Measured(LoudnessMeasure),
    /// Une valeur non finie (−∞) : silence numérique.
    Silent(LoudnessMeasure),
    /// L'outil a réussi mais n'a pas écrit de résumé lisible.
    SummaryMissing,
    /// L'outil est sorti en échec ; `tail` : dernières lignes de `stderr`.
    ToolFailed {
        tail: String,
    },
    NotLaunched,
    TimedOut,
    /// Processus interrompu sans délai ni annulation (signal étranger, attente en erreur).
    Interrupted,
    Cancelled,
    OutputLimit,
    Internal,
    /// Son plus court qu'un bloc : la seconde passe nécessaire n'a pas abouti (échec,
    /// sortie démesurée, échéance). La première mesure est au plancher et ne vaut rien :
    /// niveau non mesuré, jamais gardé au cache.
    ShortRetryFailed,
}
