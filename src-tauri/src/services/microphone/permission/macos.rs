//! macOS : état d'autorisation du micro par AVFoundation.
//!
//! Contrainte native : sans autorisation, CoreAudio ouvre le flux et livre du silence
//! sans erreur. À la première utilisation, la demande système apparaît ici (bloquante,
//! hors fil d'interface : l'appelant est un fil de travail).
use super::super::failure::Failure;
use block2::RcBlock;
use objc2::runtime::Bool;
use objc2_av_foundation::{AVAuthorizationStatus, AVCaptureDevice, AVMediaTypeAudio};
use std::sync::mpsc;
use std::time::Duration;

pub(super) fn ensure_allowed() -> Result<(), Failure> {
    // SAFETY : lecture d'une constante de framework et appel de méthode de classe sans
    // effet de bord ; `AVMediaTypeAudio` est l'un des deux types acceptés.
    let Some(media) = (unsafe { AVMediaTypeAudio }) else {
        return Ok(());
    };
    let status = unsafe { AVCaptureDevice::authorizationStatusForMediaType(media) };
    if status == AVAuthorizationStatus::Authorized {
        return Ok(());
    }
    if status != AVAuthorizationStatus::NotDetermined {
        // Refusé par l'utilisateur ou restreint par un profil de gestion.
        return Err(Failure::PermissionDenied);
    }
    let (sender, receiver) = mpsc::channel();
    let handler = RcBlock::new(move |granted: Bool| {
        let _ = sender.send(granted.as_bool());
    });
    // SAFETY : le bloc est copié par le système et vit jusqu'à son appel.
    unsafe { AVCaptureDevice::requestAccessForMediaType_completionHandler(media, &handler) };
    match receiver.recv_timeout(Duration::from_secs(300)) {
        Ok(true) => Ok(()),
        _ => Err(Failure::PermissionDenied),
    }
}
