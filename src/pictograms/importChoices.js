// Pictogrammes d'un import de podcast ou de YouTube : modèle pur, sans React ni accès disque.
//
// Les choix sont rangés par identifiant d'épisode dans une source, jamais par position ni par
// titre. Un identifiant absent, ou porté par plusieurs lignes chargées, ne désigne pas un
// épisode : ces lignes gardent leur image d'origine. Une relecture validée enregistre l'état de
// ses lignes ; les autres suivent la suggestion fiable du moteur, ou gardent l'image d'origine.
import { PICTOGRAM_CHOICE } from './batchDraft.js';

// Image d'origine réellement prévue, dans l'ordre de l'import : adresse propre à l'épisode, sinon
// celle de la source, sinon image intégrée au fichier audio, inconnue avant le téléchargement.
export const IMPORT_IMAGE_ORIGIN = Object.freeze({ EPISODE: 'episode', SOURCE: 'source', EMBEDDED: 'embedded' });

export function importEpisodeId(item) {
  return typeof item?.id === 'string' ? item.id.trim() : '';
}

/** Lignes désignées par un identifiant présent et unique : `Map` identifiant → ligne. */
export function identifiedEpisodes(items) {
  const byId = new Map();
  const ambiguous = new Set();
  for (const item of items) {
    const id = importEpisodeId(item);
    if (!id) continue;
    if (byId.has(id)) ambiguous.add(id);
    else byId.set(id, item);
  }
  for (const id of ambiguous) byId.delete(id);
  return byId;
}

export function importImageOrigin(item, sourceImageUrl) {
  if (item?.imageUrl && item.imageUrl !== sourceImageUrl) return IMPORT_IMAGE_ORIGIN.EPISODE;
  return item?.imageUrl || sourceImageUrl ? IMPORT_IMAGE_ORIGIN.SOURCE : IMPORT_IMAGE_ORIGIN.EMBEDDED;
}

/** Dessin retenu pour un épisode, ou `null` : image d'origine. */
export function importPictogramKey(id, { choices, suggestions }) {
  const choice = choices.get(id);
  if (choice) return choice.checked ? choice.proposal : null;
  return suggestions.get(id)?.reliableKey ?? null;
}

/** Dessins des épisodes choisis (`Map` identifiant → clé), ceux que l'import doit poser. */
export function importPictogramKeys(items, identified, state) {
  const keys = new Map();
  for (const item of items) {
    const id = importEpisodeId(item);
    const key = identified.has(id) ? importPictogramKey(id, state) : null;
    if (key) keys.set(id, key);
  }
  return keys;
}

/** Reprend dans un brouillon neuf les choix d'une relecture précédente. */
export function restoreImportChoices(draft, choices) {
  return { ...draft, rows: draft.rows.map((row) => (choices.has(row.id) ? { ...row, ...choices.get(row.id) } : row)) };
}

/** Choix d'un brouillon validé, ajoutés à ceux des épisodes qu'il ne montrait pas. */
export function saveImportChoices(choices, draft) {
  const next = new Map(choices);
  for (const { id, proposal, source, checked, origin } of draft.rows) {
    // Ligne sans dessin : elle garde l'image d'origine, sans choix à retenir.
    if (!proposal && source === PICTOGRAM_CHOICE.NONE) next.delete(id);
    else next.set(id, { proposal, source, checked, origin });
  }
  return next;
}
