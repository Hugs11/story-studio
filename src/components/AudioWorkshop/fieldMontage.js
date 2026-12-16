// Montage d'un champ son : fonctions pures. Le moteur Rust reste l'autorité sur la recette
// (`audio_workshop_apply_gesture`) ; ici on ne fabrique que les gestes, la réouverture d'une recette
// enregistrée et la forme d'onde de la ligne de temps.
import { TIMELINE_RATE } from '../../audio/positionClock.js';
import { readAudioRecipe } from '../../store/audioRecipes.js';
import { pathKey } from '../../utils/fileUtils.js';
import { WORKSHOP_TRACK_ID } from './workshopRecipe.js';

export const FIELD_BLOCK_ID = 'field-1';

/** Geste de départ : le son du champ posé à la suite sur la piste 1 (recette vide). */
export function fieldPlaceGesture(source) {
  return {
    kind: 'place',
    track: WORKSHOP_TRACK_ID,
    id: FIELD_BLOCK_ID,
    source,
    sourceIn: 0,
    sourceOut: source.length,
    placement: { kind: 'append' },
  };
}

/**
 * Geste de la plage entrée/sortie : `cut` = couper la plage (recolle), `keep` = rogner (garder la plage).
 * `null` si la plage est invalide (refusée avant tout appel au moteur).
 */
export function rangeGesture(kind, range, marks = null) {
  if (!range?.ok) return null;
  // Couper la plage et Rogner exigent les deux marques (comme la maquette) : une marque absente vaudrait le
  // bord du son, et sans marque la coupe viderait tout le montage.
  if (marks && (marks.markIn == null || marks.markOut == null)) return null;
  return { kind: kind === 'keep' ? 'extract' : 'cutRange', start: range.inFrame, stop: range.outFrame };
}

/**
 * Destination du montage, pour l'en-tête « Remplace … de « X » » : `recit`, `selection` ou `other` d'après
 * le libellé du champ (`labelRef.key`).
 */
export function fieldOriginKind(labelKey) {
  if (labelKey === 'tree:story.narrative.label') return 'recit';
  if (labelKey === 'tree:story.selection.audio') return 'selection';
  return 'other';
}

/**
 * Blocs de la ligne de temps, par piste, pour la gouttière et les bandeaux : rang de piste (1…), rang de bloc
 * dans la piste (1…), début et durée en secondes. Une piste vide est rendue (sans bloc).
 */
export function timelineLanes(recipe) {
  const rate = recipe?.timelineRate || TIMELINE_RATE;
  return (recipe?.tracks ?? []).map((track, trackIndex) => ({
    id: track.id,
    n: trackIndex + 1,
    followTime: track.followTime !== false,
    blocks: (track.blocks ?? [])
      .slice()
      .sort((a, b) => a.at - b.at)
      .map((block, blockIndex) => ({
        id: block.id,
        n: blockIndex + 1,
        sourceId: block.sourceId,
        sourceStart: block.in / rate,
        start: block.at / rate,
        duration: (block.out - block.in) / rate,
        // Niveaux (secondes et dB) pour le dessin : ligne de niveau, fondus, forme d'onde.
        gainDb: block.gainDb ?? 0,
        fadeIn: (block.fadeIn ?? 0) / rate,
        fadeOut: (block.fadeOut ?? 0) / rate,
        ...(block.fadeInSkip !== undefined && { fadeInSkip: block.fadeInSkip / rate }),
        ...(block.fadeOutSkip !== undefined && { fadeOutSkip: block.fadeOutSkip / rate }),
        crossfadeIn: (block.crossfadeIn ?? 0) / rate,
      })),
  }));
}

/** Recette enregistrée du son produit `file` (table `audioRecipes`, clé de chemin souple), ou `null`. */
export function findFieldRecipe(audioRecipes, file) {
  if (!file || audioRecipes === null || typeof audioRecipes !== 'object' || Array.isArray(audioRecipes)) return null;
  const wanted = pathKey(file);
  for (const [path, recipe] of Object.entries(audioRecipes)) {
    if (pathKey(path) === wanted) return readAudioRecipe(recipe) ?? null;
  }
  return null;
}

/** `{ <id de source>: <chemin> }` d'une recette, pour l'écoute et la publication. */
export function recipeSourceMap(recipe) {
  return Object.fromEntries((recipe?.sources ?? []).map((source) => [source.id, source.path]));
}

/**
 * Pics (min/max par fenêtre, même forme que `parseAudioPeaks`) de la ligne de temps : ceux des sources recollés
 * selon les blocs de toutes les pistes. Les gains et fondus ne sont pas dessinés (prototype). `null` sans
 * pics de source. `peaksBySource` : `{ <id de source>: pics }`.
 */
export function timelinePeaks(recipe, peaksBySource) {
  const blocks = (recipe?.tracks ?? []).flatMap((track) => track.blocks ?? []);
  const reference = Object.values(peaksBySource ?? {}).find((peaks) => peaks?.count > 0);
  if (!reference || !(recipe.length > 0)) return null;
  const windowSeconds = reference.windowSeconds;
  const rate = recipe.timelineRate || TIMELINE_RATE;
  const duration = recipe.length / rate;
  const count = Math.max(1, Math.ceil(duration / windowSeconds - 1e-9));
  const windows = new Int16Array(count * 2);
  let drawn = false;
  for (const block of blocks) {
    const peaks = peaksBySource[block.sourceId];
    if (!peaks?.count) continue;
    const blockStart = block.at / rate;
    const blockEnd = (block.at + block.out - block.in) / rate;
    const first = Math.max(0, Math.floor(blockStart / windowSeconds + 1e-9));
    const last = Math.min(count - 1, Math.ceil(blockEnd / windowSeconds - 1e-9) - 1);
    for (let index = first; index <= last; index += 1) {
      const from = Math.max(index * windowSeconds, blockStart);
      const to = Math.min((index + 1) * windowSeconds, blockEnd);
      if (to <= from) continue;
      const sourceFrom = block.in / rate + (from - blockStart);
      const sourceTo = block.in / rate + (to - blockStart);
      const low = Math.max(0, Math.floor(sourceFrom / peaks.windowSeconds + 1e-9));
      const high = Math.min(peaks.count - 1, Math.max(low, Math.ceil(sourceTo / peaks.windowSeconds - 1e-9) - 1));
      for (let source = low; source <= high; source += 1) {
        windows[index * 2] = Math.min(windows[index * 2], peaks.windows[source * 2]);
        windows[index * 2 + 1] = Math.max(windows[index * 2 + 1], peaks.windows[source * 2 + 1]);
      }
      drawn = true;
    }
  }
  return drawn ? { windowSeconds, count, windows, duration, sampleRate: reference.sampleRate } : null;
}
