//! Horloge commune du banc, de la capture et des sondes acoustiques (QPC sous Windows).

/// Horloge de la capture : QPC en unités de 100 ns (celle de `loopback.cs`).
#[cfg(windows)]
pub(crate) fn qpc_100ns() -> u64 {
    use windows_sys::Win32::System::Performance::QueryPerformanceCounter;
    let mut counter = 0;
    unsafe { QueryPerformanceCounter(&mut counter) };
    counter_100ns(counter as u64)
}

#[cfg(windows)]
pub(crate) fn counter_100ns(counter: u64) -> u64 {
    use windows_sys::Win32::System::Performance::QueryPerformanceFrequency;
    let mut frequency = 0_i64;
    // SAFETY: deux entiers locaux valides ; ces appels ne peuvent pas échouer.
    unsafe {
        QueryPerformanceFrequency(&mut frequency);
    }
    (counter as u128 * 10_000_000 / frequency as u128) as u64
}

/// Hors Windows : horloge continue du système (`CLOCK_BOOTTIME`, `CLOCK_MONOTONIC_RAW`), commune au banc
/// et à la capture native, qui sont deux processus. Elle avance pendant la veille : le trou d'une veille
/// est visible dans la capture, comme avec le QPC de Windows.
#[cfg(not(windows))]
pub(crate) fn qpc_100ns() -> u64 {
    let elapsed = super::sleep_clock::read_elapsed().expect("horloge continue du système");
    (elapsed.as_nanos() / 100) as u64
}
