//! File bornée préallouée entre le producteur (fil dédié) et le rappel audio.
//!
//! Un seul producteur, un seul consommateur, uniquement des opérations atomiques
//! (aucun verrou, aucune allocation après la construction, aucun `unsafe`). Chaque
//! échantillon porte la génération qui l'a produit : le consommateur ne livre
//! jamais une trame d'une génération périmée, même si le producteur n'a pas encore
//! réagi à l'invalidation. Le `plancher` posé par le producteur sert seulement à
//! vider vite ce qui est périmé (vivacité) ; la garantie, elle, vient de l'étiquette.

use std::sync::atomic::{AtomicU64, Ordering};

pub(super) struct FrameRing {
    /// 32 bits hauts : génération ; 32 bits bas : bits du `f32`.
    slots: Box<[AtomicU64]>,
    channels: usize,
    /// Nombre total d'échantillons écrits (croît sans fin, jamais remis à zéro).
    head: AtomicU64,
    /// Nombre total d'échantillons lus ou ignorés.
    tail: AtomicU64,
    /// Tout ce qui précède est périmé, quelle que soit son étiquette.
    floor: AtomicU64,
}

/// Résultat de la lecture d'une trame.
#[derive(Debug, PartialEq, Eq)]
pub(super) enum Pop {
    Frame,
    Empty,
}

impl FrameRing {
    /// `frames` trames de `channels` échantillons, au moins une.
    pub(super) fn new(frames: usize, channels: usize) -> Self {
        let channels = channels.max(1);
        let slots = frames.max(1) * channels;
        Self {
            slots: (0..slots).map(|_| AtomicU64::new(0)).collect(),
            channels,
            head: AtomicU64::new(0),
            tail: AtomicU64::new(0),
            floor: AtomicU64::new(0),
        }
    }

    fn effective_tail(&self) -> u64 {
        self.tail
            .load(Ordering::Acquire)
            .max(self.floor.load(Ordering::Acquire))
    }

    /// Trames libres (producteur).
    pub(super) fn free_frames(&self) -> usize {
        let used = self.head.load(Ordering::Relaxed) - self.effective_tail();
        self.slots.len().saturating_sub(used as usize) / self.channels
    }

    /// Producteur : écrit des trames entières de la génération donnée. Rend le nombre
    /// de trames écrites (au plus `free_frames`), sans jamais attendre.
    pub(super) fn push(&self, generation: u32, samples: &[f32]) -> usize {
        let frames = (samples.len() / self.channels).min(self.free_frames());
        let head = self.head.load(Ordering::Relaxed);
        let tag = u64::from(generation) << 32;
        let count = frames * self.channels;
        for (offset, sample) in samples[..count].iter().enumerate() {
            let index = (head + offset as u64) as usize % self.slots.len();
            self.slots[index].store(tag | u64::from(sample.to_bits()), Ordering::SeqCst);
        }
        self.head.store(head + count as u64, Ordering::Release);
        frames
    }

    /// Tout ce qui est déjà publié devient périmé. Une invalidation peut avancer
    /// le plancher pendant que le producteur finit de publier un ancien morceau.
    pub(super) fn discard_written(&self) {
        self.floor
            .fetch_max(self.head.load(Ordering::Acquire), Ordering::SeqCst);
    }

    /// Consommateur : lit une trame de la génération courante dans `out` (longueur =
    /// nombre de canaux). Les échantillons d'une autre génération sont sautés. Le coût
    /// est borné par la capacité de la file, et par quelques trames quand le producteur
    /// a posé le plancher.
    pub(super) fn pop_frame(&self, generation: u32, out: &mut [f32]) -> Pop {
        self.pop_with(generation, out, || {})
    }

    fn pop_with(&self, generation: u32, out: &mut [f32], mut after_first: impl FnMut()) -> Pop {
        let channels = self.channels;
        debug_assert_eq!(out.len(), channels);
        let mut tail = self.effective_tail();
        let head = self.head.load(Ordering::Acquire);
        let wanted = u64::from(generation);
        loop {
            if head.saturating_sub(tail) < channels as u64 {
                self.tail.store(tail, Ordering::Release);
                return Pop::Empty;
            }
            let first = self.slots[tail as usize % self.slots.len()].load(Ordering::SeqCst);
            if first >> 32 != wanted {
                // Une génération plus récente appartient au prochain rappel.
                if ((first >> 32) as u32).wrapping_sub(generation) < (1 << 31)
                    || self.floor.load(Ordering::SeqCst) > tail
                {
                    self.tail.store(tail, Ordering::Release);
                    return Pop::Empty;
                }
                // Une trame périmée occupe `channels` échantillons consécutifs.
                tail += channels as u64;
                continue;
            }
            out[0] = f32::from_bits(first as u32);
            after_first();
            for (offset, slot) in out.iter_mut().enumerate().skip(1) {
                let value =
                    self.slots[(tail as usize + offset) % self.slots.len()].load(Ordering::SeqCst);
                *slot = f32::from_bits(value as u32);
            }
            // Le plancher précède toute réécriture anticipée dans l'ordre
            // SeqCst. Si une case a été réutilisée, la copie entière est rejetée.
            if self.floor.load(Ordering::SeqCst) > tail {
                return Pop::Empty;
            }
            self.tail.store(tail + channels as u64, Ordering::Release);
            return Pop::Frame;
        }
    }

    /// Trames écrites et pas encore lues (diagnostic, tests).
    pub(super) fn queued_frames(&self) -> usize {
        self.queued_with(|| {})
    }

    fn queued_with(&self, after_head: impl FnOnce()) -> usize {
        let head = self.head.load(Ordering::Acquire);
        after_head();
        let tail = self.effective_tail();
        head.saturating_sub(tail).min(self.slots.len() as u64) as usize / self.channels
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_old_callback_does_not_consume_the_first_frame_of_the_new_generation() {
        use std::sync::Barrier;

        let ring = FrameRing::new(2, 2);
        assert_eq!(ring.push(1, &[1.0, -1.0, 2.0, -2.0]), 2);
        let snapshot = Barrier::new(2);
        let replaced = Barrier::new(2);
        std::thread::scope(|scope| {
            scope.spawn(|| {
                let generation = 1;
                snapshot.wait();
                replaced.wait();
                let mut out = [0.0; 2];
                assert_eq!(ring.pop_frame(generation, &mut out), Pop::Empty);
                assert_eq!(ring.queued_frames(), 2);
                assert_eq!(ring.pop_frame(2, &mut out), Pop::Frame);
                assert_eq!(out, [10.0, -11.0]);
            });
            snapshot.wait();
            ring.discard_written();
            assert_eq!(ring.push(2, &[10.0, -11.0, 20.0, -21.0]), 2);
            replaced.wait();
        });
    }

    #[test]
    fn recycling_between_channels_rejects_the_entire_frame() {
        use std::sync::Barrier;

        let ring = FrameRing::new(1, 2);
        assert_eq!(ring.push(1, &[1.0, -1.0]), 1);
        let first = Barrier::new(2);
        let recycled = Barrier::new(2);
        std::thread::scope(|scope| {
            scope.spawn(|| {
                let mut out = [0.0; 2];
                assert_eq!(
                    ring.pop_with(1, &mut out, || {
                        first.wait();
                        recycled.wait();
                    }),
                    Pop::Empty
                );
                assert_eq!(ring.queued_frames(), 1);
                assert_eq!(ring.pop_frame(2, &mut out), Pop::Frame);
                assert_eq!(out, [10.0, -11.0]);
                assert_eq!(ring.queued_frames(), 0);
            });
            first.wait();
            ring.discard_written();
            assert_eq!(ring.push(2, &[10.0, -11.0]), 1);
            recycled.wait();
        });
    }

    #[test]
    fn an_older_head_snapshot_does_not_underflow_when_tail_advances() {
        let ring = FrameRing::new(1, 2);
        ring.push(1, &[1.0, -1.0]);
        assert_eq!(
            ring.queued_with(|| {
                let mut out = [0.0; 2];
                assert_eq!(ring.pop_frame(1, &mut out), Pop::Frame);
                assert_eq!(ring.push(1, &[2.0, -2.0]), 1);
                assert_eq!(ring.pop_frame(1, &mut out), Pop::Frame);
            }),
            0
        );
    }

    #[test]
    fn frames_come_out_in_order_with_their_exact_bits() {
        let ring = FrameRing::new(4, 2);
        let samples = [0.5, -0.25, f32::MIN_POSITIVE, -0.0, 1.0, 0.1];
        assert_eq!(ring.push(7, &samples), 3);
        let mut out = [0.0; 2];
        for frame in samples.chunks(2) {
            assert_eq!(ring.pop_frame(7, &mut out), Pop::Frame);
            assert_eq!(out[0].to_bits(), frame[0].to_bits());
            assert_eq!(out[1].to_bits(), frame[1].to_bits());
        }
        assert_eq!(ring.pop_frame(7, &mut out), Pop::Empty);
    }

    #[test]
    fn a_full_ring_accepts_only_what_fits_and_wraps_around() {
        let ring = FrameRing::new(3, 1);
        assert_eq!(ring.push(1, &[1.0, 2.0, 3.0, 4.0]), 3);
        assert_eq!(ring.free_frames(), 0);
        let mut out = [0.0];
        assert_eq!(ring.pop_frame(1, &mut out), Pop::Frame);
        assert_eq!(out[0], 1.0);
        assert_eq!(ring.push(1, &[4.0, 5.0]), 1);
        for expected in [2.0, 3.0, 4.0] {
            assert_eq!(ring.pop_frame(1, &mut out), Pop::Frame);
            assert_eq!(out[0], expected);
        }
    }

    #[test]
    fn stale_generations_are_never_delivered() {
        let ring = FrameRing::new(8, 2);
        ring.push(1, &[1.0; 6]);
        ring.push(2, &[2.0, 3.0]);
        let mut out = [0.0; 2];
        assert_eq!(ring.pop_frame(2, &mut out), Pop::Frame);
        assert_eq!(out, [2.0, 3.0]);
        assert_eq!(ring.pop_frame(2, &mut out), Pop::Empty);
    }

    #[test]
    fn the_floor_drops_what_was_written_before_it_without_reading_it() {
        let ring = FrameRing::new(4, 1);
        ring.push(1, &[1.0, 2.0, 3.0, 4.0]);
        assert_eq!(ring.free_frames(), 0);
        ring.discard_written();
        assert_eq!(ring.free_frames(), 4);
        ring.push(1, &[9.0]);
        let mut out = [0.0];
        assert_eq!(ring.pop_frame(1, &mut out), Pop::Frame);
        assert_eq!(out[0], 9.0);
    }
}
