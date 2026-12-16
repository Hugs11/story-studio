// Recette de l'atelier : fonctions pures (aucun appel IPC). Le moteur Rust reste l'autorité sur la
// recette ; ici on ne fabrique que la recette vide de départ et on convertit des secondes en trames.
import { TIMELINE_RATE } from '../../audio/positionClock.js';
import { AUDIO_RECIPE_VERSION } from '../../store/audioRecipes.js';

export const WORKSHOP_TRACK_ID = 'track-1';
export const WORKSHOP_EXTRACT_BLOCK_ID = 'extract-1';
export const WORKSHOP_RENDER_PROFILE = 'v1';

/** Nom proposé d'un montage sans source, en date et heure locales sûres pour un fichier. */
export function newMontageName(t, date = new Date()) {
  const pad = (value) => String(value).padStart(2, '0');
  const localDate = `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}h${pad(date.getMinutes())}`;
  return t('workshop:foot.name.newMontage', { date: localDate });
}

/**
 * Table des recettes du projet vue par l'atelier : l'état `audioRecipes` du contexte (nouvel objet à chaque ajout,
 * donc la puce Montages et ✎ se redessinent) ; `readAudioRecipes()` seulement pour un contexte qui ne l'expose pas.
 */
export function projectRecipeTable({ audioRecipes, readAudioRecipes } = {}) {
  return audioRecipes ?? readAudioRecipes?.() ?? {};
}

/** Recette vide valide : une piste, aucun bloc, longueur nulle. */
export function emptyWorkshopRecipe() {
  return {
    version: AUDIO_RECIPE_VERSION,
    timelineRate: TIMELINE_RATE,
    renderProfile: WORKSHOP_RENDER_PROFILE,
    length: 0,
    sources: [],
    backups: [],
    tracks: [{ id: WORKSHOP_TRACK_ID, gainDb: 0, followTime: true, blocks: [] }],
    markers: [],
  };
}

/** Secondes -> trames de la ligne de temps, bornées à `[0, length]`. */
export function secondsToFrames(seconds, length) {
  const frames = Math.round((Number(seconds) || 0) * TIMELINE_RATE);
  return Math.min(Math.max(0, frames), Math.max(0, length));
}

export function framesToSeconds(frames) {
  return frames / TIMELINE_RATE;
}

/**
 * Plage prise sur la source. Sans marque : le son entier ; une seule marque : l'autre borne est le
 * bord du son. Une sortie qui n'est pas après l'entrée est refusée ici, avant tout appel IPC.
 * @param {{ markIn: number|null, markOut: number|null, length: number }} range secondes, trames
 * @returns {{ ok: true, inFrame: number, outFrame: number, frames: number, whole: boolean }
 *   | { ok: false, reason: 'invalid' }}
 */
export function resolveSourceRange({ markIn = null, markOut = null, length }) {
  const inFrame = markIn == null ? 0 : secondsToFrames(markIn, length);
  const outFrame = markOut == null ? length : secondsToFrames(markOut, length);
  if (!(length > 0) || outFrame <= inFrame) return { ok: false, reason: 'invalid' };
  return { ok: true, inFrame, outFrame, frames: outFrame - inFrame, whole: inFrame === 0 && outFrame === length };
}
