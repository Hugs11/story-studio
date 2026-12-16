//! Écriture binaire d'une valeur gardée sur disque : petit-boutiste, nombres
//! flottants par leurs bits (aller-retour exact, −∞ et NaN compris), textes
//! préfixés de leur longueur. La lecture est stricte : un octet de trop, de
//! moins ou une étiquette inconnue rend `None`, jamais une valeur approchée.

use crate::support::tool_run::ToolOutcome;

use super::super::envelope::CompactEnvelope;
use super::super::tasks::TaskValue;
use super::super::types::{
    ClipStats, Decodability, DownmixLaw, LoudnessMeasure, LoudnessOutcome, MeasureSet, MonoSums,
    RawIssue, SoundAnalysis, StreamInfo,
};

#[derive(Default)]
pub(in super::super) struct Writer {
    bytes: Vec<u8>,
}

impl Writer {
    pub(in super::super) fn u8(&mut self, value: u8) {
        self.bytes.push(value);
    }

    pub(in super::super) fn u32(&mut self, value: u32) {
        self.bytes.extend_from_slice(&value.to_le_bytes());
    }

    pub(in super::super) fn i32(&mut self, value: i32) {
        self.bytes.extend_from_slice(&value.to_le_bytes());
    }

    pub(in super::super) fn u64(&mut self, value: u64) {
        self.bytes.extend_from_slice(&value.to_le_bytes());
    }

    pub(in super::super) fn i64(&mut self, value: i64) {
        self.bytes.extend_from_slice(&value.to_le_bytes());
    }

    pub(in super::super) fn f64(&mut self, value: f64) {
        self.u64(value.to_bits());
    }

    pub(in super::super) fn bool(&mut self, value: bool) {
        self.u8(u8::from(value));
    }

    /// Longueur sur 32 bits ; au-delà, l'entrée n'est pas écrivable.
    pub(in super::super) fn len(&mut self, len: usize) -> Option<()> {
        self.u32(u32::try_from(len).ok()?);
        Some(())
    }

    fn text(&mut self, value: &str) -> Option<()> {
        self.len(value.len())?;
        self.bytes.extend_from_slice(value.as_bytes());
        Some(())
    }

    fn option<T>(
        &mut self,
        value: Option<T>,
        write: impl FnOnce(&mut Self, T) -> Option<()>,
    ) -> Option<()> {
        match value {
            None => self.u8(0),
            Some(value) => {
                self.u8(1);
                write(self, value)?;
            }
        }
        Some(())
    }

    pub(in super::super) fn finish(self) -> Vec<u8> {
        self.bytes
    }
}

pub(in super::super) struct Reader<'a> {
    bytes: &'a [u8],
}

impl<'a> Reader<'a> {
    pub(in super::super) fn new(bytes: &'a [u8]) -> Self {
        Self { bytes }
    }

    fn take(&mut self, count: usize) -> Option<&'a [u8]> {
        if self.bytes.len() < count {
            return None;
        }
        let (head, tail) = self.bytes.split_at(count);
        self.bytes = tail;
        Some(head)
    }

    fn array<const N: usize>(&mut self) -> Option<[u8; N]> {
        self.take(N)?.try_into().ok()
    }

    pub(in super::super) fn u8(&mut self) -> Option<u8> {
        Some(self.array::<1>()?[0])
    }

    pub(in super::super) fn u32(&mut self) -> Option<u32> {
        Some(u32::from_le_bytes(self.array()?))
    }

    pub(in super::super) fn i32(&mut self) -> Option<i32> {
        Some(i32::from_le_bytes(self.array()?))
    }

    pub(in super::super) fn u64(&mut self) -> Option<u64> {
        Some(u64::from_le_bytes(self.array()?))
    }

    pub(in super::super) fn i64(&mut self) -> Option<i64> {
        Some(i64::from_le_bytes(self.array()?))
    }

    pub(in super::super) fn f64(&mut self) -> Option<f64> {
        Some(f64::from_bits(self.u64()?))
    }

    pub(in super::super) fn bool(&mut self) -> Option<bool> {
        match self.u8()? {
            0 => Some(false),
            1 => Some(true),
            _ => None,
        }
    }

    /// Une longueur d'éléments de `item_size` octets, qui tient dans ce qui reste
    /// (une longueur corrompue n'alloue jamais).
    pub(in super::super) fn len(&mut self, item_size: usize) -> Option<usize> {
        let len = usize::try_from(self.u32()?).ok()?;
        (len.checked_mul(item_size)? <= self.bytes.len()).then_some(len)
    }

    fn text(&mut self) -> Option<String> {
        let len = self.len(1)?;
        String::from_utf8(self.take(len)?.to_vec()).ok()
    }

    fn option<T>(&mut self, read: impl FnOnce(&mut Self) -> Option<T>) -> Option<Option<T>> {
        match self.u8()? {
            0 => Some(None),
            1 => read(self).map(Some),
            _ => None,
        }
    }

    pub(in super::super) fn is_empty(&self) -> bool {
        self.bytes.is_empty()
    }
}

const VALUE_ANALYSIS: u8 = 1;
const VALUE_LOUDNESS: u8 = 2;

/// Les octets de la valeur, ou `None` si elle ne se garde pas sur disque
/// (issue de passe B qui n'est pas un résultat complet).
pub(in super::super) fn encode(value: &TaskValue) -> Option<Vec<u8>> {
    let mut out = Writer::default();
    match value {
        TaskValue::Analysis(analysis) => {
            out.u8(VALUE_ANALYSIS);
            encode_analysis(&mut out, analysis)?;
        }
        TaskValue::Loudness(outcome) => {
            out.u8(VALUE_LOUDNESS);
            encode_loudness(&mut out, outcome)?;
        }
    }
    Some(out.finish())
}

/// La valeur, si les octets en sont exactement une écriture.
pub(in super::super) fn decode(bytes: &[u8]) -> Option<TaskValue> {
    let mut input = Reader::new(bytes);
    let value = match input.u8()? {
        VALUE_ANALYSIS => TaskValue::Analysis(std::sync::Arc::new(decode_analysis(&mut input)?)),
        VALUE_LOUDNESS => TaskValue::Loudness(decode_loudness(&mut input)?),
        _ => return None,
    };
    input.is_empty().then_some(value)
}

fn encode_analysis(out: &mut Writer, analysis: &SoundAnalysis) -> Option<()> {
    match &analysis.decodability {
        Decodability::Clean => out.u8(0),
        Decodability::Recovered { permissive } => {
            out.u8(1);
            encode_issue(out, permissive)?;
        }
        Decodability::Rejected { permissive } => {
            out.u8(2);
            encode_issue(out, permissive)?;
        }
    }
    out.option(analysis.stream.as_ref(), encode_stream)?;
    out.option(analysis.clip.as_ref(), |out, clip| {
        out.f64(clip.peak_db);
        out.option(clip.peak_count, |out, count| {
            out.u64(count);
            Some(())
        })?;
        out.u64(clip.samples);
        Some(())
    })?;
    out.option(analysis.envelope.as_ref(), |out, envelope| {
        envelope.encode(out)
    })?;
    out.option(analysis.mono.as_ref(), |out, sums| {
        out.u32(sums.channels);
        out.u32(sums.sample_rate);
        out.f64(sums.left_squared);
        out.f64(sums.right_squared);
        out.f64(sums.left_right);
        out.len(sums.windows.len())?;
        for w in &sums.windows {
            for value in [
                w.seconds,
                w.p_g,
                w.p_d,
                w.p_m,
                w.p_s,
                w.peak_g_db,
                w.peak_d_db,
                w.peak_m_db,
            ] {
                out.f64(value);
            }
        }
        Some(())
    })?;
    out.bool(analysis.measures.envelope);
    out.bool(analysis.measures.mono_sums);
    out.u8(downmix_tag(analysis.downmix));
    Some(())
}

fn decode_analysis(input: &mut Reader<'_>) -> Option<SoundAnalysis> {
    let decodability = match input.u8()? {
        0 => Decodability::Clean,
        1 => Decodability::Recovered {
            permissive: decode_issue(input)?,
        },
        2 => Decodability::Rejected {
            permissive: decode_issue(input)?,
        },
        _ => return None,
    };
    let stream = input.option(decode_stream)?;
    let clip = input.option(|input| {
        Some(ClipStats {
            peak_db: input.f64()?,
            peak_count: input.option(Reader::u64)?,
            samples: input.u64()?,
        })
    })?;
    let envelope = input.option(CompactEnvelope::decode)?;
    let mono = input.option(|input| {
        let channels = input.u32()?;
        let sample_rate = input.u32()?;
        let left_squared = input.f64()?;
        let right_squared = input.f64()?;
        let left_right = input.f64()?;
        let count = input.len(8 * 8)?;
        let mut windows = Vec::with_capacity(count);
        for _ in 0..count {
            windows.push(super::super::super::mono_compat::WindowStats {
                seconds: input.f64()?,
                p_g: input.f64()?,
                p_d: input.f64()?,
                p_m: input.f64()?,
                p_s: input.f64()?,
                peak_g_db: input.f64()?,
                peak_d_db: input.f64()?,
                peak_m_db: input.f64()?,
            });
        }
        Some(MonoSums {
            channels,
            sample_rate,
            left_squared,
            right_squared,
            left_right,
            windows,
        })
    })?;
    let measures = MeasureSet {
        envelope: input.bool()?,
        mono_sums: input.bool()?,
    };
    let downmix = downmix_of(input.u8()?)?;
    Some(SoundAnalysis {
        decodability,
        stream,
        clip,
        envelope,
        mono,
        measures,
        downmix,
    })
}

fn encode_issue(out: &mut Writer, issue: &RawIssue) -> Option<()> {
    out.u8(outcome_tag(&issue.outcome));
    out.bool(issue.produced_data);
    out.text(&issue.detail)
}

fn decode_issue(input: &mut Reader<'_>) -> Option<RawIssue> {
    Some(RawIssue {
        outcome: outcome_of(input.u8()?)?,
        produced_data: input.bool()?,
        detail: input.text()?,
    })
}

fn encode_stream(out: &mut Writer, stream: &StreamInfo) -> Option<()> {
    out.option(stream.codec.as_deref(), Writer::text)?;
    out.option(stream.sample_rate, |out, rate| {
        out.u32(rate);
        Some(())
    })?;
    out.option(stream.channel_name.as_deref(), Writer::text)?;
    out.option(stream.channel_count, |out, count| {
        out.u32(count);
        Some(())
    })?;
    out.option(stream.duration_secs, |out, duration| {
        out.f64(duration);
        Some(())
    })
}

fn decode_stream(input: &mut Reader<'_>) -> Option<StreamInfo> {
    Some(StreamInfo {
        codec: input.option(Reader::text)?,
        sample_rate: input.option(Reader::u32)?,
        channel_name: input.option(Reader::text)?,
        channel_count: input.option(Reader::u32)?,
        duration_secs: input.option(Reader::f64)?,
    })
}

fn encode_loudness(out: &mut Writer, outcome: &LoudnessOutcome) -> Option<()> {
    let measure = |out: &mut Writer, measure: &LoudnessMeasure| {
        out.f64(measure.integrated_lufs);
        out.f64(measure.true_peak_db);
        out.f64(measure.loudness_range_lu);
    };
    match outcome {
        LoudnessOutcome::Measured(value) => {
            out.u8(0);
            measure(out, value);
        }
        LoudnessOutcome::Silent(value) => {
            out.u8(1);
            measure(out, value);
        }
        LoudnessOutcome::SummaryMissing => out.u8(2),
        // Ni l'échec d'outil ni les issues d'exécution ne sont des résultats complets.
        LoudnessOutcome::ToolFailed { .. }
        | LoudnessOutcome::NotLaunched
        | LoudnessOutcome::TimedOut
        | LoudnessOutcome::Interrupted
        | LoudnessOutcome::Cancelled
        | LoudnessOutcome::OutputLimit
        | LoudnessOutcome::Internal
        | LoudnessOutcome::ShortRetryFailed => return None,
    }
    Some(())
}

fn decode_loudness(input: &mut Reader<'_>) -> Option<LoudnessOutcome> {
    let measure = |input: &mut Reader<'_>| {
        Some(LoudnessMeasure {
            integrated_lufs: input.f64()?,
            true_peak_db: input.f64()?,
            loudness_range_lu: input.f64()?,
        })
    };
    match input.u8()? {
        0 => Some(LoudnessOutcome::Measured(measure(input)?)),
        1 => Some(LoudnessOutcome::Silent(measure(input)?)),
        2 => Some(LoudnessOutcome::SummaryMissing),
        _ => None,
    }
}

pub(in super::super) fn downmix_tag(law: DownmixLaw) -> u8 {
    match law {
        DownmixLaw::Ordinary => 0,
        DownmixLaw::PolarityFold => 1,
    }
}

fn downmix_of(tag: u8) -> Option<DownmixLaw> {
    match tag {
        0 => Some(DownmixLaw::Ordinary),
        1 => Some(DownmixLaw::PolarityFold),
        _ => None,
    }
}

fn outcome_tag(outcome: &ToolOutcome) -> u8 {
    match outcome {
        ToolOutcome::NotLaunched => 0,
        ToolOutcome::Interrupted => 1,
        ToolOutcome::Cancelled => 2,
        ToolOutcome::OutputLimit => 3,
        ToolOutcome::Failed => 4,
        ToolOutcome::Succeeded => 5,
        ToolOutcome::Internal => 6,
    }
}

fn outcome_of(tag: u8) -> Option<ToolOutcome> {
    Some(match tag {
        0 => ToolOutcome::NotLaunched,
        1 => ToolOutcome::Interrupted,
        2 => ToolOutcome::Cancelled,
        3 => ToolOutcome::OutputLimit,
        4 => ToolOutcome::Failed,
        5 => ToolOutcome::Succeeded,
        6 => ToolOutcome::Internal,
        _ => return None,
    })
}
