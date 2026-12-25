// Favoris et récents de la bibliothèque de pictogrammes : listes locales à l'installation,
// communes à tous les projets, éditeurs et parcours, jamais écrites dans un projet.
// Elles ne gardent que des identifiants stables ; un dessin retiré du catalogue est
// simplement ignoré à l'affichage. Les récents ne reçoivent un dessin qu'après une
// affectation réussie : c'est à l'appelant de l'annoncer, une fois le champ modifié.
import { KEYS, read, write } from '../store/persistentSettings.js';
import { isPictogramKey } from './catalog.js';

export const MAX_PICTOGRAM_RECENTS = 30;
const listeners = new Set();

function parseKeys(value) {
  try {
    const list = JSON.parse(value);
    return Array.isArray(list) ? [...new Set(list.filter(isPictogramKey))] : [];
  } catch {
    return [];
  }
}

function readKeys(key) {
  return read(key, { defaultValue: [], parse: parseKeys });
}

function writeKeys(key, list) {
  const ok = write(key, list, { serialize: JSON.stringify });
  for (const listener of listeners) listener();
  return ok;
}

/** Favoris, du plus récemment ajouté au plus ancien. */
export function readPictogramFavorites() {
  return readKeys(KEYS.PICTOGRAM_FAVORITES);
}

/** Récents, du plus récemment affecté au plus ancien. */
export function readPictogramRecents() {
  // La borne vaut aussi pour une liste ancienne ou modifiée hors de l'app.
  return readKeys(KEYS.PICTOGRAM_RECENTS).slice(0, MAX_PICTOGRAM_RECENTS);
}

/** Ajoute ou retire un favori ; rend la nouvelle liste. */
export function togglePictogramFavorite(key) {
  if (!isPictogramKey(key)) return readPictogramFavorites();
  const current = readPictogramFavorites();
  const next = current.includes(key) ? current.filter((item) => item !== key) : [key, ...current];
  writeKeys(KEYS.PICTOGRAM_FAVORITES, next);
  return next;
}

/** À appeler seulement après une affectation réussie du dessin à son champ. */
export function recordPictogramUse(key) {
  if (!isPictogramKey(key)) return readPictogramRecents();
  const next = [key, ...readPictogramRecents().filter((item) => item !== key)].slice(0, MAX_PICTOGRAM_RECENTS);
  writeKeys(KEYS.PICTOGRAM_RECENTS, next);
  return next;
}

/** Prévenu à chaque changement fait par ce module ; rend la fonction de désabonnement. */
export function subscribePictogramPreferences(listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
