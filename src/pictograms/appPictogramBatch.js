// Lot de pictogrammes branché sur l'application : suggestions et images reconnues pour bâtir le
// brouillon (`batchDraft.js`), puis application (`pictogramBatchAssignment.js`). Chargé avec la
// fenêtre de relecture, à son ouverture.
import { readPathSnapshot } from '../store/fileMetadataCache.js';
import { pathKey } from '../utils/fileUtils.js';
import {
  appPictogramCatalog, appPictogramSuggestions, appProjectPictogramFiles, appRecognizePictogram,
} from './appPictograms.js';
import { BATCH_RESULT, createBatchDraft } from './batchDraft.js';
import { sharedDrawingAliases } from './catalog.js';
import { PICTOGRAM_ASSIGNMENT } from './pictogramAssignment.js';
import { applyPictogramBatch } from './pictogramBatchAssignment.js';
import { recordPictogramUse } from './preferences.js';

// Les PNG du catalogue pèsent 12 ko au plus : un fichier plus gros n'en est pas un, il n'est pas lu.
const MAX_PICTOGRAM_BYTES = 32 * 1024;
const TITLES_PER_TURN = 20;

const nextTurn = () => new Promise((resolve) => { setTimeout(resolve); });

async function recognize(path) {
  const snapshot = await readPathSnapshot(path).catch(() => null);
  if (!snapshot?.exists || snapshot.size > MAX_PICTOGRAM_BYTES) return [];
  return appRecognizePictogram(path);
}

/**
 * Brouillon d'un lot. `targets` : `[{ id, target, name, observed, suggestion }]`, `suggestion`
 * étant le contexte de la fiche ; `suggestions`, facultatif, évite de recalculer un résultat du
 * moteur déjà connu (import). La main est rendue régulièrement : un grand lot ne fige pas l'écran.
 */
export async function prepareAppPictogramBatch(targets, language) {
  const [manifest] = await Promise.all([appPictogramCatalog().ensureManifest(), appPictogramCatalog().ensureNames(language)]);
  const recognized = new Map();
  for (const { observed } of targets) {
    if (observed && !recognized.has(pathKey(observed))) recognized.set(pathKey(observed), recognize(observed));
  }
  const items = [];
  for (const [index, item] of targets.entries()) {
    if (index > 0 && index % TITLES_PER_TURN === 0) await nextTurn();
    items.push({
      ...item,
      suggestions: item.suggestions ?? await appPictogramSuggestions(item.suggestion, language),
      currentKeys: item.observed ? await recognized.get(pathKey(item.observed)) : [],
    });
  }
  return createBatchDraft(items, { aliases: sharedDrawingAliases(manifest) });
}

const RESULT_OF = Object.freeze({
  [PICTOGRAM_ASSIGNMENT.ASSIGNED]: BATCH_RESULT.APPLIED,
  // Le dessin est arrivé dans le champ entre-temps : rien à refaire.
  [PICTOGRAM_ASSIGNMENT.UNCHANGED]: BATCH_RESULT.APPLIED,
  [PICTOGRAM_ASSIGNMENT.CONFLICT]: BATCH_RESULT.CONFLICT,
  [PICTOGRAM_ASSIGNMENT.MISSING]: BATCH_RESULT.MISSING,
});

/**
 * Applique les changements d'un brouillon. Rend `{ stale, applied, results }`, `results` au format
 * d'`applyBatchResults` et `applied` le nombre d'images réellement écrites.
 */
export async function applyAppPictogramBatch({ work, changes, host, write }) {
  const outcome = await applyPictogramBatch({
    work, changes, host, write, files: appProjectPictogramFiles(), onAssigned: recordPictogramUse,
  });
  const results = new Map();
  let applied = 0;
  for (const [id, result] of outcome.results) {
    if (result.status === PICTOGRAM_ASSIGNMENT.ASSIGNED) applied += 1;
    const status = RESULT_OF[result.status] ?? BATCH_RESULT.FAILED;
    const keys = status === BATCH_RESULT.CONFLICT && result.value ? await recognize(result.value) : [];
    results.set(id, { ...result, status, keys });
  }
  return { stale: outcome.stale, applied, results };
}
