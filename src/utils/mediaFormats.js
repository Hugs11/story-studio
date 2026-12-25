// Source unique des formats audio LUS par l'interface (dialogues, dépôt, médiathèque,
// réassociation, classement, lecture). Miroir de `src-tauri/src/support/media_formats.rs` :
// `scripts/mediaFormats.test.mjs` vérifie que les deux listes sont identiques.
//
// Ce n'est pas la liste des formats ÉCRITS (les sorties de travail restent décidées
// par le moteur) : un import est gardé tel quel, seule la lecture est annoncée ici.
//
// `ogg` couvre Vorbis et Opus en conteneur Ogg, `opus` est le suffixe d'un Opus en Ogg,
// `webm` porte de l'audio seul, `m4a` est de l'AAC en MP4, `aac` de l'AAC brut (ADTS).
// `mp4`, `mov` et `3gp` sont des vidéos : seule leur première piste son est lue.
export const AUDIO_EXTENSIONS = Object.freeze([
  'mp3', 'wav', 'flac', 'ogg', 'opus', 'm4a', 'aac', 'webm',
  'wma', 'm4b', 'mp4', 'mov', '3gp', 'amr', 'aiff', 'aif', 'oga',
]);
export const IMAGE_EXTENSIONS = Object.freeze(['png', 'jpg', 'jpeg', 'webp', 'bmp', 'gif']);
export const ARCHIVE_EXTENSIONS = Object.freeze(['zip', '7z']);

const AUDIO_SET = new Set(AUDIO_EXTENSIONS);

// Extension minuscule, sans point, d'un chemin ou d'un nom (vide si aucune).
export function fileExtension(path) {
  const name = String(path ?? '').split(/[\\/]/).pop() ?? '';
  const index = name.lastIndexOf('.');
  return index >= 0 ? name.slice(index + 1).toLowerCase() : '';
}

export function isAudioExtension(ext) {
  return AUDIO_SET.has(String(ext ?? '').trim().replace(/^\./, '').toLowerCase());
}

export function isAudioPath(path) {
  return isAudioExtension(fileExtension(path));
}

// Photo d'iPhone : non acceptée, mais le refus d'un dépôt dit alors quoi faire.
export function isHeicPath(path) {
  return ['heic', 'heif'].includes(fileExtension(path));
}

// Expression de retrait d'une extension audio dans un nom affiché ou un nom de sortie.
export const AUDIO_EXTENSION_SUFFIX = new RegExp(`\\.(${AUDIO_EXTENSIONS.join('|')})$`, 'i');

export function stripAudioExtension(name) {
  return String(name ?? '').replace(AUDIO_EXTENSION_SUFFIX, '');
}
