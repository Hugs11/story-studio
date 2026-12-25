// Application d'un lot de pictogrammes relu (`batchDraft.js`).
//
// Les PNG sont d'abord trouvés ou créés, un par dessin, par la voie commune des fichiers. Puis,
// dans un même tour et sur le projet vivant, le travail est recontrôlé comme pour une fiche et
// `write` revalide chaque cible avant d'écrire les seules lignes valides. Un travail changé
// n'écrit rien. Un PNG créé dont aucune ligne ne se sert est retiré.
//
// `write` peut aussi être long (Écrans du graphe, un geste après l'autre : `advancedStageBatch.js`).
// Il recontrôle alors lui-même le travail avant chaque écriture. Les PNG restent tenus jusqu'à son
// retour, et un travail changé pendant l'écriture rend le lot périmé, succès déjà acquis compris.
import { createEntryMediaUpdate, createRootMediaUpdate } from '../store/mediaFieldUpdates.js';
import {
  isPictogramPathReferenced, isPictogramWorkLive, liveEntryField, PICTOGRAM_ASSIGNMENT, samePictogramValue,
} from './pictogramAssignment.js';

/**
 * `changes` : `[{ id, target, observed, key }]`. `write(items)` reçoit les lignes dont le PNG est
 * prêt (avec `path`) et rend, ou promet, une `Map` identifiant → `{ status, value, error }`
 * (`assigned`, `unchanged`, `conflict`, `missing`, `stale` ou `failed`). `onAssigned(key)` : une fois par dessin
 * réellement affecté (récents), le premier du lot en dernier.
 * Rend `{ stale, results }`, `results` étant une `Map` identifiant → `{ status, path, value, error }`.
 */
export async function applyPictogramBatch({ work, changes, host, files, write, onAssigned = null }) {
  const isLive = () => isPictogramWorkLive(work, host);
  const handles = new Map();
  const results = new Map();
  let live = isLive();
  for (const key of live ? new Set(changes.map((change) => change.key)) : []) {
    try {
      handles.set(key, await files.ensure({ key, mediaStorage: host.readMediaStorage(), knownPaths: host.readMediaPaths() }));
    } catch (error) {
      for (const change of changes) if (change.key === key) results.set(change.id, { status: PICTOGRAM_ASSIGNMENT.FAILED, error });
    }
    live = isLive();
    if (!live) break;
  }
  const items = live
    ? changes.filter((change) => handles.has(change.key)).map((change) => ({ ...change, path: handles.get(change.key).path }))
    : [];
  if (items.length > 0) {
    let outcomes = null;
    let failure = null;
    // Aucune attente entre le contrôle du travail et la première mutation.
    try { outcomes = await write(items); } catch (error) { failure = error; }
    live = isLive();
    for (const item of items) {
      const outcome = outcomes?.get(item.id) ?? { status: PICTOGRAM_ASSIGNMENT.FAILED, error: failure };
      results.set(item.id, { ...outcome, path: item.path });
    }
  }
  const usedKeys = new Set();
  const assignedKeys = new Set();
  for (const change of changes) {
    const status = results.get(change.id)?.status;
    if (status === PICTOGRAM_ASSIGNMENT.ASSIGNED) assignedKeys.add(change.key);
    if (status === PICTOGRAM_ASSIGNMENT.ASSIGNED || status === PICTOGRAM_ASSIGNMENT.UNCHANGED) usedKeys.add(change.key);
  }
  const isReferenced = (path) => isPictogramPathReferenced(host, path);
  for (const [key, handle] of handles) await handle.settle({ assigned: usedKeys.has(key), isReferenced });
  for (const key of [...assignedKeys].reverse()) onAssigned?.(key);
  return { stale: !live, results };
}

/**
 * Écriture du Menu racine, des Histoires et des Dossiers par `updateValidItems` (store) : une étape d'historique
 * pour toutes les lignes valides, aucune si toutes sont refusées.
 */
export function writeEntryPictograms(items, updateValidItems) {
  const byEntry = new Map(items.map((item) => [item.target.entryId, item]));
  const outcomes = new Map(items.map((item) => [item.id, { status: PICTOGRAM_ASSIGNMENT.MISSING }]));
  const written = new Set(updateValidItems([...byEntry.keys()], (entry) => {
    const item = byEntry.get(entry.id);
    const field = liveEntryField(entry, item.target);
    if (!field) return null;
    if (!samePictogramValue(field.value, item.observed)) {
      outcomes.set(item.id, { status: PICTOGRAM_ASSIGNMENT.CONFLICT, value: field.value });
      return null;
    }
    if (samePictogramValue(field.value, item.path)) {
      outcomes.set(item.id, { status: PICTOGRAM_ASSIGNMENT.UNCHANGED });
      return null;
    }
    outcomes.set(item.id, { status: PICTOGRAM_ASSIGNMENT.ASSIGNED });
    return item.target.nodeType === 'root'
      ? createRootMediaUpdate(entry, item.target.field, item.path) : createEntryMediaUpdate(item.target.field, item.path);
  }));
  for (const item of items) {
    // Garde-fou du modèle (arbre refusé en bloc) : rien n'a été écrit.
    if (outcomes.get(item.id).status === PICTOGRAM_ASSIGNMENT.ASSIGNED && !written.has(item.target.entryId)) {
      outcomes.set(item.id, { status: PICTOGRAM_ASSIGNMENT.FAILED });
    }
  }
  return outcomes;
}
