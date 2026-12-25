//! Pause d'une prise : le flux du micro reste ouvert, le fil d'écriture jette ce qui
//! arrive entre « Pause » et « Reprendre ».
//!
//! Chaque geste note la position de l'anneau où il tombe : même si le fil d'écriture a du
//! retard (barrière `fsync`), ce qui a été dit avant la pause est gardé et ce qui a été dit
//! pendant ne l'est pas. Le flux ouvert laisse le débranchement, la perte de signal et la
//! veille détectés comme pendant l'enregistrement. Le rappel audio ne prend jamais ce verrou.
use super::ring::SampleRing;
use std::collections::VecDeque;
use std::sync::{Arc, Mutex, MutexGuard};

#[derive(Default)]
struct Marks {
    /// Dernier geste demandé.
    requested: bool,
    /// État du son à la position de lecture.
    reading_paused: bool,
    /// Positions de l'anneau où l'état bascule, pas encore atteintes par la lecture.
    flips: VecDeque<usize>,
}

pub(crate) struct PauseGate {
    ring: Arc<SampleRing>,
    marks: Mutex<Marks>,
}

impl PauseGate {
    pub(crate) fn new(ring: Arc<SampleRing>) -> Arc<Self> {
        Arc::new(Self {
            ring,
            marks: Mutex::default(),
        })
    }

    fn lock(&self) -> MutexGuard<'_, Marks> {
        self.marks
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// Met en pause ou reprend à partir du son qui arrive maintenant ; sans effet si c'est
    /// déjà l'état demandé.
    pub(crate) fn set_paused(&self, paused: bool) {
        let mut marks = self.lock();
        if marks.requested != paused {
            marks.requested = paused;
            marks.flips.push_back(self.ring.written());
        }
    }

    /// Fil d'écriture : lit la suite de l'anneau sans franchir un geste. Renvoie le nombre
    /// d'échantillons lus (nul seulement si l'anneau est vide) et s'ils sont à jeter.
    pub(crate) fn pop_captured(
        &self,
        out: &mut [i16],
        mut on_clipped: impl FnMut(bool),
    ) -> (usize, bool) {
        // Verrou tenu pendant la lecture : un geste ne peut pas tomber derrière elle.
        let mut marks = self.lock();
        let position = self.ring.consumed();
        while marks.flips.front() == Some(&position) {
            marks.flips.pop_front();
            marks.reading_paused = !marks.reading_paused;
        }
        let paused = marks.reading_paused;
        let limit = marks
            .flips
            .front()
            .map_or(out.len(), |flip| flip.wrapping_sub(position).min(out.len()));
        let count = self.ring.pop_captured(&mut out[..limit], |clipped| {
            if !paused {
                on_clipped(clipped);
            }
        });
        (count, paused)
    }

    pub(crate) fn overflowed(&self) -> bool {
        self.ring.overflowed()
    }
}

/// Raccord entre deux morceaux gardés : l'écart de niveau à la reprise s'efface en 5 ms, sans
/// claquement et sans changer la durée.
pub(crate) struct Splice {
    ramp: usize,
    left: usize,
    gap: f32,
    last: Option<i16>,
    cut: bool,
}

impl Splice {
    pub(crate) fn new(sample_rate: u32) -> Self {
        Self {
            ramp: (sample_rate as usize / 200).max(1),
            left: 0,
            gap: 0.0,
            last: None,
            cut: false,
        }
    }

    /// Du son vient d'être jeté. Vrai au début de la coupure.
    pub(crate) fn skipped(&mut self) -> bool {
        !std::mem::replace(&mut self.cut, true)
    }

    /// Adoucit le début du son gardé après une coupure ; le reste passe inchangé.
    pub(crate) fn kept(&mut self, block: &mut [i16]) {
        let Some(&first) = block.first() else { return };
        if std::mem::take(&mut self.cut) {
            if let Some(last) = self.last {
                self.gap = f32::from(last) - f32::from(first);
                self.left = self.ramp;
            }
        }
        for sample in block.iter_mut().take(self.left) {
            let offset = self.gap * self.left as f32 / self.ramp as f32;
            // La conversion de f32 vers i16 borne d'elle-même.
            *sample = (f32::from(*sample) + offset).round() as i16;
            self.left -= 1;
        }
        self.last = block.last().copied();
    }
}
