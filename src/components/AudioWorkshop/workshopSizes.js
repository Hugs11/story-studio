// Tailles réglables de l'atelier (« Tailles réglables ») : hauteur de la forme d'onde de la source
// et hauteur de chaque piste du montage. Préférences d'affichage retenues d'une ouverture à l'autre, comme une app qui
// s'en souvient : elles ne touchent ni la recette, ni le fichier produit, ni l'historique (Ctrl+Z).
import { windowLayout } from '../common/useWindowSizes.js';
import { KEYS, read, write } from '../../store/persistentSettings.js';
import { LANE_HEIGHT, MAX_TRACKS, boundTrackHeight, clampTrackHeight } from './workshopTimeline.js';

/** Forme d'onde de la source (px) : compacte par défaut, poignée entre SOURCE et MONTAGE de 40 à 260 px. */
export const SOURCE_HEIGHT_DEFAULT = 72;
export const SOURCE_HEIGHT_MIN = 40;
export const SOURCE_HEIGHT_MAX = 260;

export const DEFAULT_SIZES = Object.freeze({ source: SOURCE_HEIGHT_DEFAULT, tracks: Object.freeze([]) });

/** Hauteur tirée au geste, bornée à 40..260 px : tirer au-delà d'un bout s'arrête à ce bout. */
export function boundSourceHeight(height) {
  const value = Number(height);
  if (!Number.isFinite(value)) return SOURCE_HEIGHT_DEFAULT;
  return Math.min(SOURCE_HEIGHT_MAX, Math.max(SOURCE_HEIGHT_MIN, Math.round(value)));
}

/** Hauteur relue de la mémoire : une valeur absente ou illisible rend le défaut (72), sinon bornée. */
export function clampSourceHeight(height) {
  const value = Number(height);
  if (!Number.isFinite(value) || value <= 0) return SOURCE_HEIGHT_DEFAULT;
  return boundSourceHeight(value);
}

/** Tailles relues : bornées, une valeur illisible revient au défaut (jamais d'exception). */
export function decodeSizes(raw) {
  let saved = null;
  try { saved = typeof raw === 'string' ? JSON.parse(raw) : raw; } catch { saved = null; }
  if (!saved || typeof saved !== 'object') return DEFAULT_SIZES;
  const tracks = Array.isArray(saved.tracks) ? saved.tracks.slice(0, MAX_TRACKS).map(clampTrackHeight) : [];
  const sizes = { source: clampSourceHeight(saved.source), tracks };
  for (const key of ['width', 'height', 'media']) {
    if (Number.isFinite(saved[key]) && saved[key] > 0) sizes[key] = saved[key];
  }
  return sizes;
}

export function readWorkshopSizes() {
  return decodeSizes(read(KEYS.AUDIO_WORKSHOP_SIZES));
}

export function saveWorkshopSizes(sizes) {
  return write(KEYS.AUDIO_WORKSHOP_SIZES, JSON.stringify(decodeSizes(sizes)));
}

/** Hauteur de la piste de rang `index` (rang = numéro de piste − 1, comme la maquette `UI.tH[i]`). */
export const trackHeightAt = (sizes, index) => clampTrackHeight(sizes?.tracks?.[index]);

/** Hauteurs retenues après qu'on a tiré le bord de la piste `index` jusqu'à `height` (les autres ne bougent pas). */
export function withTrackHeight(heights, index, height) {
  const next = [...(heights ?? [])];
  while (next.length < index) next.push(LANE_HEIGHT);
  next[index] = boundTrackHeight(height);
  return next;
}

// Fenêtre minimale de l'app (700 × 500), moins les deux marges de 8 px.
// La colonne du montage garde la largeur intérieure minimale, hors bordures.
export const MEDIA_MIN = 420;
const MONTAGE_MIN = 682;
const fit = (value, min, max) => Math.min(max, Math.max(min, Math.round(value)));

export function workshopLayout(sizes, viewport) {
  // Sans taille choisie par l'utilisateur, l'atelier prend toute la largeur de la fenêtre (grands écrans compris).
  const { width, height } = windowLayout({
    width: sizes.width ?? viewport.width, height: sizes.height ?? viewport.height,
  }, viewport, 684, 484);
  const mediaMax = width - 2 - MONTAGE_MIN;
  const media = fit(sizes.media ?? MEDIA_MIN, MEDIA_MIN, Math.max(MEDIA_MIN, mediaMax));
  return { width, height, media, mediaMax };
}
