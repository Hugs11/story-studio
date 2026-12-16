//! Autorisation d'accès au micro, vérifiée avant d'ouvrir le flux.
//!
//! Le comportement visible est le même partout : un refus du système donne le
//! message « accès au micro refusé ». Seule la façon de le savoir diffère, parce
//! qu'aucune API commune n'existe :
//! - macOS : un refus donne un flux de silence sans erreur, il faut interroger
//!   AVFoundation (et déclencher l'invite à la première utilisation) ;
//! - Windows : le réglage de confidentialité « accès au micro » (registre) rend
//!   aussi du silence sans erreur pour une application de bureau ;
//! - Linux : aucune autorisation au niveau de l'application ; un refus du système
//!   (droits sur le périphérique) remonte comme erreur à l'ouverture.
use super::failure::Failure;

#[cfg(target_os = "macos")]
mod macos;
#[cfg(target_os = "macos")]
use macos as platform;
#[cfg(windows)]
mod windows;
#[cfg(windows)]
use windows as platform;
/// Linux : pas d'autorisation applicative à interroger.
#[cfg(not(any(target_os = "macos", windows)))]
mod platform {
    use super::Failure;

    pub(super) fn ensure_allowed() -> Result<(), Failure> {
        Ok(())
    }
}

pub(crate) fn ensure_allowed() -> Result<(), Failure> {
    platform::ensure_allowed()
}
