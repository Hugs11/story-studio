//! Host selection: only development binaries bearing the isolated E2E identity
//! accept SS_E2E_LUNII. Native discovery remains additive and unchanged.
use super::*;
use std::sync::Mutex;

static DISCOVERY: std::sync::OnceLock<Discovery> = std::sync::OnceLock::new();

/// Selected once before the watcher starts; environment changes cannot alter a
/// running app's volume identities or mount state.
pub(crate) fn initialize_discovery(identifier: &str, value: Option<&str>) {
    let _ = DISCOVERY.set(Discovery::select(identifier, value));
}

pub(crate) fn discover() -> Result<Vec<Volume>> {
    match DISCOVERY.get() {
        Some(discovery) => discovery.discover(),
        None => super::discover_native(),
    }
}

pub(crate) fn mount(volume: &Volume) -> Result<PathBuf> {
    match DISCOVERY.get() {
        Some(discovery) => discovery.mount(volume),
        None => super::mount_native(volume),
    }
}

pub(crate) fn eject(volume: &Volume) -> Result<()> {
    match DISCOVERY.get() {
        Some(discovery) => discovery.eject(volume),
        None => super::eject_native(volume),
    }
}

#[derive(serde::Deserialize)]
struct Simulated {
    root: PathBuf,
    #[serde(default)]
    detected: bool,
    #[serde(default, rename = "mountDelayMs")]
    mount_delay_ms: u64,
}

struct Discovery {
    simulated: Mutex<Vec<Simulated>>,
}

impl Discovery {
    pub(crate) fn select(identifier: &str, value: Option<&str>) -> Self {
        Self::select_build(identifier, value, cfg!(debug_assertions))
    }

    fn select_build(identifier: &str, value: Option<&str>, development: bool) -> Self {
        let simulated = if development && identifier.ends_with(".e2e") {
            value
                .and_then(|v| serde_json::from_str::<Vec<Simulated>>(v).ok())
                .unwrap_or_default()
                .into_iter()
                .filter(|v| safe(&v.root, true).is_ok())
                .collect()
        } else {
            Vec::new()
        };
        Self {
            simulated: Mutex::new(simulated),
        }
    }

    fn append(&self, mut native: Vec<Volume>) -> Result<Vec<Volume>> {
        for (index, device) in self
            .simulated
            .lock()
            .map_err(|_| Error::Io)?
            .iter()
            .enumerate()
        {
            native.push(Volume {
                native_id: format!("ss-e2e-lunii:{index}"),
                root: (!device.detected).then(|| device.root.clone()),
            });
        }
        Ok(native)
    }

    pub(crate) fn discover(&self) -> Result<Vec<Volume>> {
        self.append(super::discover_native()?)
    }

    pub(crate) fn mount(&self, volume: &Volume) -> Result<PathBuf> {
        self.mount_with(volume, super::mount_native)
    }

    fn mount_with(
        &self,
        volume: &Volume,
        native: impl FnOnce(&Volume) -> Result<PathBuf>,
    ) -> Result<PathBuf> {
        let mut devices = self.simulated.lock().map_err(|_| Error::Io)?;
        for (index, device) in devices.iter_mut().enumerate() {
            if volume.native_id == format!("ss-e2e-lunii:{index}") {
                safe(&device.root.join(".md"), false)?;
                let root = device.root.clone();
                let delay = device.mount_delay_ms;
                drop(devices);
                std::thread::sleep(std::time::Duration::from_millis(delay));
                let mut devices = self.simulated.lock().map_err(|_| Error::Io)?;
                devices[index].detected = false;
                return Ok(root);
            }
        }
        drop(devices);
        native(volume)
    }

    pub(crate) fn eject(&self, volume: &Volume) -> Result<()> {
        self.eject_with(volume, super::eject_native)
    }

    fn eject_with(
        &self,
        volume: &Volume,
        native: impl FnOnce(&Volume) -> Result<()>,
    ) -> Result<()> {
        let mut devices = self.simulated.lock().map_err(|_| Error::Io)?;
        for (index, device) in devices.iter_mut().enumerate() {
            if volume.native_id == format!("ss-e2e-lunii:{index}") {
                device.detected = true;
                return Ok(());
            }
        }
        drop(devices);
        native(volume)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::services::storyteller_device::tests::Fixture;

    #[test]
    fn native_operations_release_simulation_lock_before_calling_host() {
        let discovery = Discovery::select_build("production", None, false);
        let volume = Volume {
            native_id: "real".into(),
            root: None,
        };
        discovery
            .mount_with(&volume, |_| {
                assert!(discovery.simulated.try_lock().is_ok());
                assert!(discovery.append(vec![]).unwrap().is_empty());
                Ok(PathBuf::from("native"))
            })
            .unwrap();
        discovery
            .eject_with(&volume, |_| {
                assert!(discovery.simulated.try_lock().is_ok());
                assert!(discovery.append(vec![]).unwrap().is_empty());
                Ok(())
            })
            .unwrap();
    }

    #[test]
    fn simulated_mount_delay_keeps_device_detected_without_blocking_discovery() {
        let f = Fixture::new();
        let value = serde_json::json!([{ "root": f.root, "detected": true, "mountDelayMs": 150 }])
            .to_string();
        let discovery = Discovery::select_build("app.e2e", Some(&value), true);
        let volume = discovery.append(vec![]).unwrap().remove(0);
        let started = std::time::Instant::now();
        std::thread::scope(|scope| {
            let handle = scope.spawn(|| discovery.mount(&volume));
            // Read while mount is pending, as the real watcher does.
            assert_eq!(discovery.append(vec![]).unwrap()[0].root, None);
            assert_eq!(handle.join().unwrap().unwrap(), f.root);
        });
        assert!(started.elapsed() >= std::time::Duration::from_millis(150));
        assert_eq!(
            discovery.append(vec![]).unwrap()[0].root,
            Some(f.root.clone())
        );
    }

    #[test]
    fn selection_is_confined_to_development_e2e_and_requires_a_value() {
        let f = Fixture::new();
        let value = serde_json::json!([{ "root": f.root }]).to_string();
        for identifier in [
            "com.hugs11.story-studio",
            "com.hugs11.story-studio.e2e.bak",
            "e2e",
        ] {
            assert!(Discovery::select_build(identifier, Some(&value), true)
                .append(vec![])
                .unwrap()
                .is_empty());
        }
        for value in [None, Some("invalid")] {
            assert!(Discovery::select_build("app.e2e", value, true)
                .append(vec![])
                .unwrap()
                .is_empty());
        }
        assert!(Discovery::select_build("app.e2e", Some(&value), false)
            .append(vec![])
            .unwrap()
            .is_empty());
    }

    #[test]
    fn simulated_devices_are_added_and_mount_persists_without_native_commands() {
        let a = Fixture::new();
        let b = Fixture::new();
        let value = serde_json::json!([{ "root": a.root }, { "root": b.root, "detected": true }])
            .to_string();
        let discovery = Discovery::select_build("app.e2e", Some(&value), true);
        let native = Volume {
            native_id: "real".into(),
            root: None,
        };
        let devices = discovery.append(vec![native.clone()]).unwrap();
        assert_eq!(devices[0], native);
        assert_eq!(devices[1].root, Some(a.root.clone()));
        assert_eq!(devices[2].root, None);
        assert_eq!(discovery.mount(&devices[2]).unwrap(), b.root);
        assert_eq!(
            discovery.append(vec![]).unwrap()[1].root,
            Some(b.root.clone())
        );
        discovery.eject(&devices[2]).unwrap();
        assert!(discovery.append(vec![]).unwrap()[1].root.is_none());
    }
}
