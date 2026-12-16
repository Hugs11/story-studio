//! Windows : réglage de confidentialité « accès au micro ».
//!
//! Contrainte native : quand le réglage (général, pour les applications de bureau, ou
//! propre à cette application) est sur « Refuser », WASAPI ouvre le flux et livre du
//! silence sans erreur. Le réglage vit dans le registre, sous `CapabilityAccessManager`.
//! Une clé absente ou illisible ne bloque rien : seul un « Deny » explicite refuse.
use super::super::failure::Failure;
use windows_sys::Win32::Foundation::ERROR_SUCCESS;
use windows_sys::Win32::System::Registry::{
    RegGetValueW, HKEY, HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE, RRF_RT_REG_SZ,
};

const STORE: &str =
    r"Software\Microsoft\Windows\CurrentVersion\CapabilityAccessManager\ConsentStore\microphone";

fn wide(text: &str) -> Vec<u16> {
    text.encode_utf16().chain(std::iter::once(0)).collect()
}

/// Valeur textuelle `Value` d'une clé, si elle existe.
fn consent_value(root: HKEY, subkey: &str) -> Option<String> {
    let subkey = wide(subkey);
    let name = wide("Value");
    let mut buffer = [0_u16; 32];
    let mut bytes = std::mem::size_of_val(&buffer) as u32;
    // SAFETY : tampon valide de `bytes` octets, chaînes terminées par zéro.
    let status = unsafe {
        RegGetValueW(
            root,
            subkey.as_ptr(),
            name.as_ptr(),
            RRF_RT_REG_SZ,
            std::ptr::null_mut(),
            buffer.as_mut_ptr().cast(),
            &mut bytes,
        )
    };
    if status != ERROR_SUCCESS {
        return None;
    }
    let length = (bytes as usize / 2).min(buffer.len());
    let text = String::from_utf16_lossy(&buffer[..length]);
    Some(text.trim_end_matches('\0').to_string())
}

fn denied(root: HKEY, subkey: &str) -> bool {
    consent_value(root, subkey).is_some_and(|value| value.eq_ignore_ascii_case("Deny"))
}

/// Clé propre à l'exécutable : le chemin avec `\` remplacé par `#`.
fn application_key() -> Option<String> {
    let exe = std::env::current_exe().ok()?;
    Some(format!(
        r"{STORE}\NonPackaged\{}",
        exe.to_string_lossy().replace('\\', "#")
    ))
}

pub(super) fn ensure_allowed() -> Result<(), Failure> {
    let non_packaged = format!(r"{STORE}\NonPackaged");
    let mut keys = vec![STORE.to_string(), non_packaged];
    keys.extend(application_key());
    for root in [HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE] {
        if keys.iter().any(|key| denied(root, key)) {
            return Err(Failure::PermissionDenied);
        }
    }
    Ok(())
}
