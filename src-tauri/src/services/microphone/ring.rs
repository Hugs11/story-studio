//! Tampon borné entre le rappel audio (producteur) et le fil d'écriture (consommateur).
//!
//! Le rappel audio tourne sur un fil temps réel : il ne doit ni allouer, ni attendre un
//! verrou, ni toucher au disque. Ce tampon est donc un anneau d'échantillons préalloué,
//! à un seul producteur et un seul consommateur, écrit et lu par des opérations
//! atomiques seulement (aucun code `unsafe`). Quand il est plein, le producteur
//! abandonne le bloc entrant et lève un drapeau : le consommateur vide ce qui reste puis
//! arrête la prise, sans jamais bloquer le rappel.
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicUsize, Ordering};
use std::sync::Arc;

#[derive(Clone, Copy, Default)]
pub(crate) struct CapturedFrame {
    pub pcm: i16,
    pub clipped: bool,
}

pub(crate) struct SampleRing {
    // Les 16 bits bas portent le PCM, le bit suivant indique une crête de capture.
    slots: Box<[AtomicU32]>,
    /// Nombre total d'échantillons écrits (compteur croissant, jamais remis à zéro).
    head: AtomicUsize,
    /// Nombre total d'échantillons lus.
    tail: AtomicUsize,
    overflowed: AtomicBool,
}

impl SampleRing {
    pub(crate) fn new(capacity: usize) -> Arc<Self> {
        let capacity = capacity.max(1);
        Arc::new(Self {
            slots: (0..capacity).map(|_| AtomicU32::new(0)).collect(),
            head: AtomicUsize::new(0),
            tail: AtomicUsize::new(0),
            overflowed: AtomicBool::new(false),
        })
    }

    /// Producteur : copie les trames à la suite. Faux, sans rien écrire, si le tampon est
    /// plein (le débordement est alors mémorisé).
    pub(crate) fn push_captured(
        &self,
        frames: impl ExactSizeIterator<Item = CapturedFrame>,
    ) -> bool {
        // Après un débordement, plus rien n'entre : accepter la suite laisserait un trou
        // silencieux au milieu de la prise.
        if self.overflowed.load(Ordering::Acquire) {
            return false;
        }
        let head = self.head.load(Ordering::Relaxed);
        let tail = self.tail.load(Ordering::Acquire);
        let free = self.slots.len() - head.wrapping_sub(tail);
        let count = frames.len();
        if count > free {
            self.overflowed.store(true, Ordering::Release);
            return false;
        }
        for (offset, frame) in frames.enumerate() {
            let packed = u32::from(frame.pcm as u16) | (u32::from(frame.clipped) << 16);
            self.slots[head.wrapping_add(offset) % self.slots.len()]
                .store(packed, Ordering::Relaxed);
        }
        self.head.store(head.wrapping_add(count), Ordering::Release);
        true
    }

    /// Consommateur : copie le PCM et transmet l'indicateur de chaque trame lue.
    pub(crate) fn pop_captured(&self, out: &mut [i16], mut on_clipped: impl FnMut(bool)) -> usize {
        let tail = self.tail.load(Ordering::Relaxed);
        let head = self.head.load(Ordering::Acquire);
        let count = head.wrapping_sub(tail).min(out.len());
        for (offset, slot) in out.iter_mut().take(count).enumerate() {
            let packed =
                self.slots[tail.wrapping_add(offset) % self.slots.len()].load(Ordering::Relaxed);
            *slot = packed as i16;
            on_clipped(packed >> 16 != 0);
        }
        self.tail.store(tail.wrapping_add(count), Ordering::Release);
        count
    }

    #[cfg(test)]
    pub(crate) fn push(&self, samples: &[i16]) -> bool {
        self.push_captured(samples.iter().map(|&pcm| CapturedFrame {
            pcm,
            clipped: false,
        }))
    }

    #[cfg(test)]
    pub(crate) fn pop_into(&self, out: &mut [i16]) -> usize {
        self.pop_captured(out, |_| {})
    }

    /// Position d'écriture : nombre total d'échantillons reçus.
    pub(crate) fn written(&self) -> usize {
        self.head.load(Ordering::Acquire)
    }

    /// Position de lecture : nombre total d'échantillons lus.
    pub(crate) fn consumed(&self) -> usize {
        self.tail.load(Ordering::Acquire)
    }

    pub(crate) fn overflowed(&self) -> bool {
        self.overflowed.load(Ordering::Acquire)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn samples_come_out_in_order_across_the_wrap() {
        let ring = SampleRing::new(5);
        let mut out = [0_i16; 8];
        assert!(ring.push(&[1, 2, 3]));
        assert_eq!(ring.pop_into(&mut out[..2]), 2);
        assert_eq!(&out[..2], &[1, 2]);
        assert!(ring.push(&[4, 5, 6, 7]));
        assert_eq!(ring.pop_into(&mut out), 5);
        assert_eq!(&out[..5], &[3, 4, 5, 6, 7]);
        assert_eq!(ring.pop_into(&mut out), 0);
        assert!(!ring.overflowed());
    }

    #[test]
    fn a_full_ring_drops_the_incoming_block_and_remembers_it() {
        let ring = SampleRing::new(4);
        assert!(ring.push(&[1, 2, 3]));
        assert!(!ring.push(&[4, 5]));
        assert!(ring.overflowed());
        let mut out = [0_i16; 8];
        // Ce qui était déjà dans le tampon reste lisible, sans trou ni mélange.
        assert_eq!(ring.pop_into(&mut out), 3);
        assert_eq!(&out[..3], &[1, 2, 3]);
        // Même une fois la place libérée, la suite est refusée : pas de trou silencieux.
        assert!(!ring.push(&[9]));
        assert_eq!(ring.pop_into(&mut out), 0);
    }

    #[test]
    fn a_producer_and_a_consumer_on_two_threads_lose_nothing() {
        let ring = SampleRing::new(32_768);
        let producer = ring.clone();
        let total = 20_000_i32;
        let handle = std::thread::spawn(move || {
            let mut next = 0_i32;
            while next < total {
                let block: Vec<i16> = (next..(next + 7).min(total)).map(|v| v as i16).collect();
                assert!(producer.push(&block), "le tampon ne doit pas déborder");
                next += block.len() as i32;
            }
        });
        let mut seen = Vec::new();
        let mut out = [0_i16; 32];
        while seen.len() < total as usize {
            let count = ring.pop_into(&mut out);
            seen.extend_from_slice(&out[..count]);
        }
        handle.join().unwrap();
        let expected: Vec<i16> = (0..total).map(|v| v as i16).collect();
        assert_eq!(seen, expected);
    }
}
