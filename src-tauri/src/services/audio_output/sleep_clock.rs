//! Détecteur de veille commun aux trois systèmes, sans notification d'alimentation.
//!
//! Contrainte native : une veille ne se signale pas de la même façon partout (notification
//! Windows, logind sous Linux, IOKit sous macOS). Une seule observation vaut pour les trois :
//! une horloge qui s'arrête pendant la veille, comparée à une horloge qui continue. Échantillonnées
//! par le fil de garde, leur écart ne grandit que si le système a dormi. Un processus gelé (débogueur,
//! SIGSTOP) laisse les deux horloges avancer ensemble : aucun faux positif.
//!
//! - Linux : `CLOCK_MONOTONIC` (arrêtée) contre `CLOCK_BOOTTIME` (continue) ;
//! - macOS : `CLOCK_UPTIME_RAW` (`mach_absolute_time`, arrêtée) contre `CLOCK_MONOTONIC_RAW`
//!   (`mach_continuous_time`, continue) ;
//! - Windows : `QueryUnbiasedInterruptTime` (arrêtée) contre `QueryInterruptTime` (continue).
//!
//! Le cœur de décision est pur ; seul `read` touche le système.

use std::time::Duration;

/// Écart supplémentaire entre les deux horloges, d'un échantillon au suivant, qui vaut veille.
pub(super) const THRESHOLD: Duration = Duration::from_secs(1);

/// Deux lectures simultanées : l'horloge qui s'arrête pendant la veille, et celle qui continue.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) struct Clocks {
    pub running: Duration,
    pub elapsed: Duration,
}

/// Mémoire du dernier échantillon.
#[derive(Default)]
pub(super) struct SleepDetector {
    last: Option<(Clocks, u32)>,
}

impl SleepDetector {
    /// Vrai si le système a dormi depuis l'échantillon précédent. `epoch` est l'époque de veille
    /// du moteur : si elle a changé entre deux échantillons, une notification native a déjà
    /// invalidé la lecture et l'écart n'est pas compté une seconde fois.
    pub(super) fn observe(&mut self, now: Clocks, epoch: u32) -> bool {
        let Some((before, before_epoch)) = self.last.replace((now, epoch)) else {
            return false;
        };
        if epoch != before_epoch {
            return false;
        }
        let running = now.running.saturating_sub(before.running);
        let elapsed = now.elapsed.saturating_sub(before.elapsed);
        elapsed.saturating_sub(running) > THRESHOLD
    }
}

#[cfg(unix)]
fn clock(id: libc::clockid_t) -> Option<Duration> {
    let mut time = libc::timespec {
        tv_sec: 0,
        tv_nsec: 0,
    };
    // SAFETY: `time` est une structure locale valide et l'identifiant est une constante du système.
    if unsafe { libc::clock_gettime(id, &mut time) } != 0 {
        return None;
    }
    Some(Duration::new(
        u64::try_from(time.tv_sec).ok()?,
        u32::try_from(time.tv_nsec).ok()?,
    ))
}

/// Encadre la lecture continue par l'horloge qui s'arrête en veille. Une
/// préemption en temps éveillé fausserait l'écart entre les deux horloges.
#[cfg(any(windows, target_os = "linux", target_os = "macos"))]
fn read_pair(
    mut running: impl FnMut() -> Option<Duration>,
    elapsed: impl FnOnce() -> Option<Duration>,
) -> Option<Clocks> {
    let before = running()?;
    let elapsed = elapsed()?;
    let span = running()?.checked_sub(before)?;
    (span <= Duration::from_millis(20)).then_some(Clocks {
        running: before + span / 2,
        elapsed,
    })
}

/// Lit un couple assez rapproché pour détecter la veille.
#[cfg(target_os = "linux")]
pub(super) fn read() -> Option<Clocks> {
    read_pair(|| clock(libc::CLOCK_MONOTONIC), read_elapsed)
}

#[cfg(target_os = "linux")]
pub(super) fn read_elapsed() -> Option<Duration> {
    clock(libc::CLOCK_BOOTTIME)
}

#[cfg(target_os = "macos")]
pub(super) fn read() -> Option<Clocks> {
    read_pair(|| clock(libc::CLOCK_UPTIME_RAW), read_elapsed)
}

#[cfg(target_os = "macos")]
pub(super) fn read_elapsed() -> Option<Duration> {
    clock(libc::CLOCK_MONOTONIC_RAW)
}

#[cfg(windows)]
pub(super) fn read() -> Option<Clocks> {
    use windows_sys::Win32::System::WindowsProgramming::{
        QueryInterruptTime, QueryUnbiasedInterruptTime,
    };
    read_pair(
        || {
            let mut running = 0;
            // SAFETY: entier local valide, en unités de 100 ns.
            (unsafe { QueryUnbiasedInterruptTime(&mut running) } != 0)
                .then(|| Duration::from_nanos(running.saturating_mul(100)))
        },
        || {
            let mut elapsed = 0;
            // SAFETY: entier local valide, en unités de 100 ns.
            unsafe { QueryInterruptTime(&mut elapsed) };
            Some(Duration::from_nanos(elapsed.saturating_mul(100)))
        },
    )
}

#[cfg(not(any(windows, target_os = "linux", target_os = "macos")))]
pub(super) fn read() -> Option<Clocks> {
    None
}

#[cfg(all(test, not(any(windows, target_os = "linux", target_os = "macos"))))]
pub(super) fn read_elapsed() -> Option<Duration> {
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_two_second_preemption_between_clock_reads_is_discarded() {
        let mut ticks = [1_000, 3_000].into_iter();
        let sample = read_pair(
            || ticks.next().map(Duration::from_millis),
            || Some(Duration::from_millis(3_000)),
        );
        assert!(sample.is_none());
    }

    fn at(running: u64, elapsed: u64) -> Clocks {
        Clocks {
            running: Duration::from_millis(running),
            elapsed: Duration::from_millis(elapsed),
        }
    }

    #[test]
    fn the_first_sample_never_decides() {
        assert!(!SleepDetector::default().observe(at(0, 90_000), 0));
    }

    #[test]
    fn regular_ticks_are_not_a_sleep() {
        let mut detector = SleepDetector::default();
        detector.observe(at(1_000, 5_000), 0);
        assert!(!detector.observe(at(1_250, 5_250), 0));
        // Gigue d'ordonnancement : 400 ms pour un pas de 250 ms.
        assert!(!detector.observe(at(1_650, 5_650), 0));
    }

    #[test]
    fn a_stopped_process_is_not_a_sleep() {
        // Débogueur, SIGSTOP, fil gelé : les deux horloges avancent ensemble.
        let mut detector = SleepDetector::default();
        detector.observe(at(1_000, 1_000), 0);
        assert!(!detector.observe(at(601_000, 601_000), 0));
    }

    #[test]
    fn a_gap_growing_past_the_threshold_is_a_sleep() {
        let mut detector = SleepDetector::default();
        detector.observe(at(1_000, 1_000), 0);
        assert!(detector.observe(at(1_250, 61_250), 0));
        // Le réveil est consommé : l'échantillon suivant, sans nouvel écart, ne conclut plus.
        assert!(!detector.observe(at(1_500, 61_500), 0));
    }

    #[test]
    fn the_threshold_itself_is_not_a_sleep() {
        let mut detector = SleepDetector::default();
        detector.observe(at(0, 0), 0);
        assert!(!detector.observe(at(250, 250 + 1_000), 0));
        assert!(detector.observe(at(500, 500 + 1_000 + 1_000 + 1), 0));
    }

    #[test]
    fn a_sleep_already_handled_by_a_native_notification_is_not_counted_twice() {
        let mut detector = SleepDetector::default();
        detector.observe(at(1_000, 1_000), 3);
        assert!(!detector.observe(at(1_250, 61_250), 4));
        // L'écart passé ne se rejoue pas.
        assert!(!detector.observe(at(1_500, 61_500), 4));
    }

    #[test]
    fn clocks_that_go_backwards_never_conclude() {
        let mut detector = SleepDetector::default();
        detector.observe(at(10_000, 10_000), 0);
        assert!(!detector.observe(at(5_000, 3_000), 0));
    }

    #[test]
    fn the_system_clocks_are_readable_and_ordered() {
        let first = read().expect("horloges du système");
        assert!(first.elapsed >= first.running);
        std::thread::sleep(Duration::from_millis(20));
        let second = read().expect("horloges du système");
        assert!(second.running >= first.running + Duration::from_millis(15));
        assert!(second.elapsed >= first.elapsed + Duration::from_millis(15));
        // Sans veille entre les deux lectures, l'écart ne grandit pas d'un seuil.
        let drift = (second.elapsed - first.elapsed).saturating_sub(second.running - first.running);
        assert!(drift < THRESHOLD);
    }
}
