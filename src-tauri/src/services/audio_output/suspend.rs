//! Surveillance de la sortie par défaut, notifications d'alimentation Windows et détecteur de
//! veille commun (`sleep_clock`).

use std::sync::Weak;
use std::time::Duration;

use super::sleep_clock::{self, SleepDetector};
use super::AudioOutput;

const TICK: Duration = Duration::from_millis(250);

pub(super) fn observe_sleep(
    output: &AudioOutput,
    detector: &mut SleepDetector,
    read: impl FnOnce() -> Option<sleep_clock::Clocks>,
) {
    use std::sync::atomic::Ordering::Acquire;
    let epoch = output.suspend_epoch();
    // Garder l'échantillon d'avant la notification jusqu'au réveil. Son époque
    // permet alors d'associer le saut d'horloge à l'invalidation déjà effectuée.
    if output.sleeping.load(Acquire) {
        return;
    }
    if let Some(clocks) = read() {
        if detector.observe(clocks, epoch) {
            output.on_detected_suspend(epoch);
        }
    }
}

pub(super) fn spawn_guard(output: Weak<AudioOutput>) {
    #[cfg(windows)]
    let (ready, registered) = std::sync::mpsc::sync_channel(0);
    let worker = std::thread::Builder::new()
        .name("audio-output-guard".into())
        .spawn(move || {
            #[cfg(windows)]
            let _power = {
                let power = windows::PowerRegistration::new(output.clone());
                if let Some(output) = output.upgrade() {
                    output
                        .power_ready
                        .store(power.is_ok(), std::sync::atomic::Ordering::Release);
                }
                let _ = ready.send(());
                power
            };
            let mut detector = SleepDetector::default();
            loop {
                std::thread::sleep(TICK);
                let Some(output) = output.upgrade() else {
                    return;
                };
                // Veille sans notification (Linux, macOS) ou manquée : même chemin que la notification.
                observe_sleep(&output, &mut detector, sleep_clock::read);
                output.poll_route();
                output.release_idle(std::time::Instant::now());
            }
        });
    #[cfg(windows)]
    if worker.is_ok() {
        let _ = registered.recv();
    }
    #[cfg(not(windows))]
    let _ = worker;
}

#[cfg(windows)]
mod windows {
    use super::AudioOutput;
    use std::ffi::c_void;
    use std::ptr::null_mut;
    use std::sync::Weak;
    use windows_sys::Win32::System::Performance::QueryPerformanceCounter;
    use windows_sys::Win32::System::Power::{
        PowerRegisterSuspendResumeNotification, PowerUnregisterSuspendResumeNotification,
        DEVICE_NOTIFY_SUBSCRIBE_PARAMETERS, HPOWERNOTIFY,
    };
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        DEVICE_NOTIFY_CALLBACK, PBT_APMRESUMEAUTOMATIC, PBT_APMSUSPEND,
    };

    pub(super) struct PowerRegistration {
        handle: HPOWERNOTIFY,
        context: *mut Weak<AudioOutput>,
    }

    impl PowerRegistration {
        pub(super) fn new(output: Weak<AudioOutput>) -> Result<Self, u32> {
            let context = Box::into_raw(Box::new(output));
            let mut parameters = DEVICE_NOTIFY_SUBSCRIBE_PARAMETERS {
                Callback: Some(power_event),
                Context: context.cast(),
            };
            let mut handle = null_mut();
            // Windows copies the subscription parameters and retains the context until unregistration.
            let status = unsafe {
                PowerRegisterSuspendResumeNotification(
                    DEVICE_NOTIFY_CALLBACK,
                    (&mut parameters as *mut DEVICE_NOTIFY_SUBSCRIBE_PARAMETERS).cast(),
                    &mut handle,
                )
            };
            if status == 0 {
                Ok(Self {
                    handle: handle as HPOWERNOTIFY,
                    context,
                })
            } else {
                drop(unsafe { Box::from_raw(context) });
                log::warn!(target: "audio_output", "power notifications unavailable: {status}");
                Err(status)
            }
        }
    }

    impl Drop for PowerRegistration {
        fn drop(&mut self) {
            // If Windows failed to unregister, it may still use the context.
            if unsafe { PowerUnregisterSuspendResumeNotification(self.handle) } == 0 {
                drop(unsafe { Box::from_raw(self.context) });
            }
        }
    }

    unsafe extern "system" fn power_event(
        context: *const c_void,
        event: u32,
        _: *const c_void,
    ) -> u32 {
        let output = unsafe { &*context.cast::<Weak<AudioOutput>>() };
        if let Some(output) = output.upgrade() {
            match event {
                PBT_APMSUSPEND => {
                    let mut counter = 0;
                    unsafe { QueryPerformanceCounter(&mut counter) };
                    output.native_suspend(counter as u64);
                }
                PBT_APMRESUMEAUTOMATIC => {
                    let mut counter = 0;
                    unsafe { QueryPerformanceCounter(&mut counter) };
                    output.native_resume(counter as u64);
                }
                _ => {}
            }
        }
        0
    }
}
