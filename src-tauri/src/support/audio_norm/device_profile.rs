//! Profil appareil : ce que la Lunii reçoit, quelle que soit la destination.
//!
//! Un seul endroit décide de la loi de rabattement mono. Le pack Libre, le pack
//! Avancé, l'envoi d'un catalogue (qui passent tous par `native_pack::assets`),
//! le vérificateur de packs communautaires et les mesures de niveau et de
//! silences s'en servent : un même son sort au même niveau partout, et ce que
//! l'on mesure est ce que l'on encode.
//!
//! Ordre des traitements, identique partout :
//! rabattement mono -> mesure (volume, silences de bord) -> gain -> limiteur ->
//! silences de bord -> 44,1 kHz (`-ar` à l'encodage) -> MP3 mono.
//!
//! Loi de rabattement, indépendante du format de l'échantillon (entier ou
//! flottant), du codec et du format négocié par ffmpeg :
//! - mono : inchangé ;
//! - stéréo : `(L + R) / 2` ;
//! - plus de deux canaux : matrice normalisée de swr (somme des coefficients
//!   ramenée à 1, donc aucun dépassement possible), LFE exclu. La voix portée par
//!   le canal central d'un 5.1 reste audible mais à -10,65 dB du canal source :
//!   l'harmonisation (mesure faite après le rabattement) la ramène à la cible.
//!   C'est la loi de l'atelier audio (`audio_workshop::profile`).
//!
//! La normalisation est demandée explicitement (`rematrix_maxval=1.0`). Sans
//! elle, swr normalise pour une sortie entière mais pas pour une sortie
//! flottante : la même stéréo sortait à `(L + R) / 2` ou à `(L + R) / racine(2)`
//! selon le format décodé et selon la présence d'un filtre `volume`.

/// Filtre ffmpeg de rabattement mono du profil appareil. Un filtre `pan`
/// à coefficients fixes ne convient pas : il nomme les canaux d'entrée et
/// échouerait sur une source mono ou multicanal. Ici la loi dépend seulement du
/// nombre de canaux, jamais du format.
pub(crate) const DEVICE_DOWNMIX_FILTER: &str = "aresample=ochl=mono:rematrix_maxval=1.0";

/// Même rabattement, suivi de la conversion en échantillons 16 bits utilisée pour
/// compter les échantillons écrêtés comme la conteuse les décode.
#[cfg(test)]
pub(crate) const DEVICE_DOWNMIX_S16_FILTER: &str =
    "aresample=ochl=mono:rematrix_maxval=1.0,aformat=sample_fmts=s16";

/// Rabattement de l'**encodage** : le même, appliqué par le rééchantillonneur que FFmpeg insère
/// lui-même (`-rematrix_maxval 1.0`, voir [`DEVICE_ENCODE_SWR_ARGS`]) au lieu d'un
/// `aresample` explicite. Un `aresample` dans la chaîne reçoit la fréquence de sortie
/// demandée (`-ar 44100`) et rééchantillonne donc **avant** le gain ; avec `aformat`, le
/// rééchantillonnage reste en fin de chaîne comme avant le profil appareil, et un son mono
/// sort au bit près comme auparavant. La loi de rabattement est celle de
/// [`DEVICE_DOWNMIX_FILTER`] (mesures de niveau et de silences).
pub(crate) const DEVICE_ENCODE_DOWNMIX_FILTER: &str = "aformat=channel_layouts=mono";

/// Options de sortie FFmpeg qui accompagnent [`DEVICE_ENCODE_DOWNMIX_FILTER`].
pub(crate) const DEVICE_ENCODE_SWR_ARGS: [&str; 2] = ["-rematrix_maxval", "1.0"];
