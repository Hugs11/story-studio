// Libellé d'une étape d'historique du projet : « ce que Annuler / Rétablir défait ».
//
// L'historique (`projectWorkState.js`) ne porte que des projets entiers. Le
// geste qui a produit chaque étape est noté à part, par `createHistoryLabels`,
// sous la forme `{ type, params }` : un type fermé et des paramètres (nom,
// nombre). Aucun texte n'est stocké : la phrase est produite à l'affichage par
// `translateHistoryStep`, dans la langue du moment.
//
// Les clés sont écrites en clair dans la table (pas de clé construite à
// l'exécution). Une étape sans type connu rend le libellé générique : jamais
// rien d'incorrect. `scripts/historyActions.test.mjs` échoue si un point qui
// empile une étape arrive sans type.

import { translateGraph } from '../i18n/graphPresentation.js';
import { translateTree as t } from '../i18n/treePresentation.js';

export const GENERIC_HISTORY_TYPE = 'generic';
const MAX_NAME_LENGTH = 40;

// `plural` : le libellé porte `{{count}}` et exige un nombre >= 1.
export const HISTORY_ACTION_TYPES = Object.freeze({
  [GENERIC_HISTORY_TYPE]: { undo: 'tree:history.generic.undone', redo: 'tree:history.generic.redone' },
  // --- Arbre : projet et racine
  'project-rename': { undo: 'tree:history.projectRename.undone', redo: 'tree:history.projectRename.redone' },
  'root-rename': { undo: 'tree:history.rootRename.undone', redo: 'tree:history.rootRename.redone' },
  'end-rename': { undo: 'tree:history.endRename.undone', redo: 'tree:history.endRename.redone' },
  'project-update': { undo: 'tree:history.projectUpdate.undone', redo: 'tree:history.projectUpdate.redone' },
  'pack-metadata': { undo: 'tree:history.packMetadata.undone', redo: 'tree:history.packMetadata.redone' },
  'story-audio': { undo: 'tree:history.storyAudio.undone', redo: 'tree:history.storyAudio.redone' },
  'root-media': { undo: 'tree:history.rootMedia.undone', redo: 'tree:history.rootMedia.redone' },
  'global-option': { undo: 'tree:history.globalOption.undone', redo: 'tree:history.globalOption.redone' },
  'end-message-edit': { undo: 'tree:history.endMessageEdit.undone', redo: 'tree:history.endMessageEdit.redone' },
  'end-message-playback': { undo: 'tree:history.endMessagePlayback.undone', redo: 'tree:history.endMessagePlayback.redone' },
  'end-message-add': { undo: 'tree:history.endMessageAdd.undone', redo: 'tree:history.endMessageAdd.redone' },
  'end-message-attach': { undo: 'tree:history.endMessageAttach.undone', redo: 'tree:history.endMessageAttach.redone' },
  'end-message-remove': { undo: 'tree:history.endMessageRemove.undone', redo: 'tree:history.endMessageRemove.redone' },
  'pack-sheet': { undo: 'tree:history.packSheet.undone', redo: 'tree:history.packSheet.redone' },
  // --- Arbre : dossiers et éléments
  'menu-add': { undo: 'tree:history.menuAdd.undone', redo: 'tree:history.menuAdd.redone' },
  'entry-rename': { undo: 'tree:history.entryRename.undone', redo: 'tree:history.entryRename.redone' },
  'menu-update': { undo: 'tree:history.menuUpdate.undone', redo: 'tree:history.menuUpdate.redone' },
  'item-update': { undo: 'tree:history.itemUpdate.undone', redo: 'tree:history.itemUpdate.redone' },
  'menu-delete': { undo: 'tree:history.menuDelete.undone', redo: 'tree:history.menuDelete.redone' },
  'entry-delete': { undo: 'tree:history.entryDelete.undone', redo: 'tree:history.entryDelete.redone' },
  'menu-promote': { undo: 'tree:history.menuPromote.undone', redo: 'tree:history.menuPromote.redone' },
  'root-demote': { undo: 'tree:history.rootDemote.undone', redo: 'tree:history.rootDemote.redone' },
  'story-add': { undo: 'tree:history.storyAdd.undone', redo: 'tree:history.storyAdd.redone' },
  'zip-add': { undo: 'tree:history.zipAdd.undone', redo: 'tree:history.zipAdd.redone' },
  'items-update': { undo: 'tree:history.itemsUpdate.undone', redo: 'tree:history.itemsUpdate.redone', plural: true },
  'entries-delete': { undo: 'tree:history.entriesDelete.undone', redo: 'tree:history.entriesDelete.redone', plural: true },
  'stories-assemble': { undo: 'tree:history.storiesAssemble.undone', redo: 'tree:history.storiesAssemble.redone' },
  'zip-extract': { undo: 'tree:history.zipExtract.undone', redo: 'tree:history.zipExtract.redone' },
  'entries-paste': { undo: 'tree:history.entriesPaste.undone', redo: 'tree:history.entriesPaste.redone', plural: true },
  'entries-move': { undo: 'tree:history.entriesMove.undone', redo: 'tree:history.entriesMove.redone', plural: true },
  'entry-duplicate': { undo: 'tree:history.entryDuplicate.undone', redo: 'tree:history.entryDuplicate.redone' },
  'entries-reorder': { undo: 'tree:history.entriesReorder.undone', redo: 'tree:history.entriesReorder.redone' },
  'media-unlink': { undo: 'tree:history.mediaUnlink.undone', redo: 'tree:history.mediaUnlink.redone' },
  'media-relink': { undo: 'tree:history.mediaRelink.undone', redo: 'tree:history.mediaRelink.redone' },
  'media-move': { undo: 'tree:history.mediaMove.undone', redo: 'tree:history.mediaMove.redone' },
  'media-list-import': { undo: 'tree:history.mediaListImport.undone', redo: 'tree:history.mediaListImport.redone' },
  'media-follow': { undo: 'tree:history.mediaFollow.undone', redo: 'tree:history.mediaFollow.redone' },
  'pack-import': { undo: 'tree:history.packImport.undone', redo: 'tree:history.packImport.redone' },
  // --- Atelier audio : « remplacer ce son partout » (nombre d'endroits) et « Associer à… » (nom de l'histoire)
  'audio-trim': { undo: 'tree:history.audioTrim.undone', redo: 'tree:history.audioTrim.redone' },
  'audio-replace-all': { undo: 'tree:history.audioReplaceAll.undone', redo: 'tree:history.audioReplaceAll.redone', plural: true },
  'audio-assign-recit': { undo: 'tree:history.audioAssignRecit.undone', redo: 'tree:history.audioAssignRecit.redone' },
  // Valider dans l'atelier : le son produit remplace celui du champ (récit ou audio de sélection d'une histoire).
  'audio-replace-recit': { undo: 'tree:history.audioReplaceRecit.undone', redo: 'tree:history.audioReplaceRecit.redone' },
  'audio-replace-selection': { undo: 'tree:history.audioReplaceSelection.undone', redo: 'tree:history.audioReplaceSelection.redone' },
  'audio-assign-selection': { undo: 'tree:history.audioAssignSelection.undone', redo: 'tree:history.audioAssignSelection.redone' },
  // --- Graphe : un type par geste d'auteur (ADVANCED_GESTURE_NAMES) et ses variantes
  'set-stage-controls': { undo: 'graph:history.setStageControls.undone', redo: 'graph:history.setStageControls.redone' },
  'set-stages-controls': { undo: 'graph:history.setStagesControls.undone', redo: 'graph:history.setStagesControls.redone', plural: true },
  'set-stage-transition': { undo: 'graph:history.setStageTransition.undone', redo: 'graph:history.setStageTransition.redone' },
  'connect-stage-to-empty-action': { undo: 'graph:history.connectStageToEmptyAction.undone', redo: 'graph:history.connectStageToEmptyAction.redone' },
  'insert-action-option': { undo: 'graph:history.insertActionOption.undone', redo: 'graph:history.insertActionOption.redone' },
  'set-action-option-target': { undo: 'graph:history.setActionOptionTarget.undone', redo: 'graph:history.setActionOptionTarget.redone' },
  'reorder-action-options': { undo: 'graph:history.reorderActionOptions.undone', redo: 'graph:history.reorderActionOptions.redone' },
  'remove-action-option': { undo: 'graph:history.removeActionOption.undone', redo: 'graph:history.removeActionOption.redone' },
  'repoint-media': { undo: 'graph:history.repointMedia.undone', redo: 'graph:history.repointMedia.redone' },
  'set-stage-media': { undo: 'graph:history.setStageMedia.undone', redo: 'graph:history.setStageMedia.redone' },
  // Lot de pictogrammes : plusieurs `set-stage-media` fondus en une étape, donc un libellé sans nombre.
  'stage-pictograms': { undo: 'graph:history.stagePictograms.undone', redo: 'graph:history.stagePictograms.redone' },
  'create-stage': { undo: 'graph:history.createStage.undone', redo: 'graph:history.createStage.redone' },
  'create-action': { undo: 'graph:history.createAction.undone', redo: 'graph:history.createAction.redone' },
  'create-construction': { undo: 'graph:history.createConstruction.undone', redo: 'graph:history.createConstruction.redone' },
  'create-linked-node': { undo: 'graph:history.createLinkedNode.undone', redo: 'graph:history.createLinkedNode.redone' },
  'paste-subgraph': { undo: 'graph:history.pasteSubgraph.undone', redo: 'graph:history.pasteSubgraph.redone', plural: true },
  'delete-stage': { undo: 'graph:history.deleteStage.undone', redo: 'graph:history.deleteStage.redone' },
  'delete-action': { undo: 'graph:history.deleteAction.undone', redo: 'graph:history.deleteAction.redone' },
  'delete-subgraph': { undo: 'graph:history.deleteSubgraph.undone', redo: 'graph:history.deleteSubgraph.redone', plural: true },
  'set-document-metadata': { undo: 'graph:history.setDocumentMetadata.undone', redo: 'graph:history.setDocumentMetadata.redone' },
  'set-node-name': { undo: 'graph:history.setNodeName.undone', redo: 'graph:history.setNodeName.redone' },
  'clear-node-name': { undo: 'graph:history.clearNodeName.undone', redo: 'graph:history.clearNodeName.redone' },
  'set-node-color': { undo: 'graph:history.setNodeColor.undone', redo: 'graph:history.setNodeColor.redone', plural: true },
  'set-square-one': { undo: 'graph:history.setSquareOne.undone', redo: 'graph:history.setSquareOne.redone' },
  'set-authored-position': { undo: 'graph:history.setAuthoredPosition.undone', redo: 'graph:history.setAuthoredPosition.redone' },
  'set-authored-positions': { undo: 'graph:history.setAuthoredPositions.undone', redo: 'graph:history.setAuthoredPositions.redone', plural: true },
  'apply-view-layout': { undo: 'graph:history.applyViewLayout.undone', redo: 'graph:history.applyViewLayout.redone' },
  'apply-layout-to-authoring': { undo: 'graph:history.applyLayoutToAuthoring.undone', redo: 'graph:history.applyLayoutToAuthoring.redone' },
  'set-position-export-disposition': { undo: 'graph:history.setPositionExportDisposition.undone', redo: 'graph:history.setPositionExportDisposition.redone' },
  'set-opaque-export-disposition': { undo: 'graph:history.setOpaqueExportDisposition.undone', redo: 'graph:history.setOpaqueExportDisposition.redone' },
  'flatten-known-group': { undo: 'graph:history.flattenKnownGroup.undone', redo: 'graph:history.flattenKnownGroup.redone' },
  'insert-example': { undo: 'graph:history.insertExample.undone', redo: 'graph:history.insertExample.redone' },
});

// Identifiants de types pour les appelants : `HISTORY_TYPE.ENTRY_RENAME`, sans littéral.
export const HISTORY_TYPE = Object.freeze(Object.fromEntries(
  Object.keys(HISTORY_ACTION_TYPES).map((type) => [type.toUpperCase().replaceAll('-', '_'), type]),
));

function cleanName(value) {
  if (typeof value !== 'string') return '';
  const flat = value.replace(/\s+/g, ' ').trim();
  return flat.length > MAX_NAME_LENGTH ? `${flat.slice(0, MAX_NAME_LENGTH - 1)}…` : flat;
}

function cleanCount(value) {
  const count = Number(value);
  return Number.isFinite(count) && count >= 1 ? Math.floor(count) : null;
}

// Un type inconnu devient le type générique : l'étape reste annulable et
// affiche un libellé juste, sans texte inventé.
export function historyAction(type, params = {}) {
  const known = Object.hasOwn(HISTORY_ACTION_TYPES, type) ? type : GENERIC_HISTORY_TYPE;
  const clean = {};
  if ('name' in params) clean.name = cleanName(params.name);
  if ('count' in params) clean.count = cleanCount(params.count);
  return Object.freeze({ type: known, params: Object.freeze(clean) });
}

// `{ key, params }` d'une étape, sans rien résoudre. Pur : testable table en main.
export function describeHistoryStep(action, direction) {
  const side = direction === 'redo' ? 'redo' : 'undo';
  const entry = action && HISTORY_ACTION_TYPES[action.type];
  if (!entry || action.type === GENERIC_HISTORY_TYPE) return { key: HISTORY_ACTION_TYPES[GENERIC_HISTORY_TYPE][side], params: {} };
  if (entry.plural && cleanCount(action.params?.count) === null) {
    return { key: HISTORY_ACTION_TYPES[GENERIC_HISTORY_TYPE][side], params: {} };
  }
  const params = {};
  if (action.params && 'name' in action.params) params.name = action.params.name;
  if (entry.plural) params.count = action.params.count;
  return { key: entry[side], params };
}

export function translateHistoryStep(action, direction) {
  const { key, params } = describeHistoryStep(action, direction);
  const resolved = 'name' in params && !params.name ? { ...params, name: t('tree:history.unnamed') } : params;
  return key.startsWith('graph:') ? translateGraph(key, resolved) : t(key, resolved);
}

// ── Geste d'auteur du graphe → type d'étape ───────────────────────────────

const total = (...lists) => lists.reduce((sum, list) => sum + (Array.isArray(list) ? list.length : 0), 0);

// `intent.historyType` : l'étape porte un travail plus large que son premier geste (lot de pictogrammes).
export function graphHistoryAction(gesture, intent = null) {
  if (intent?.historyType) return historyAction(intent.historyType);
  const name = gesture?.gesture ?? (intent?.kind === 'insert-example' ? 'insert-example' : null);
  switch (name) {
    case 'set-stages-controls': return historyAction(name, { count: total(gesture.stageUuids) });
    case 'paste-subgraph':
    case 'delete-subgraph': return historyAction(name, { count: total(gesture.subgraph?.stages, gesture.subgraph?.actions) });
    case 'set-node-color': return historyAction(name, { count: total(gesture.paths) });
    case 'set-authored-positions': return historyAction(name, { count: total(gesture.positions) });
    case 'set-node-name': {
      const update = gesture.update;
      return update?.form === 'set' && typeof update.value === 'string' && update.value.trim()
        ? historyAction(name, { name: update.value })
        : historyAction('clear-node-name');
    }
    default: return historyAction(name);
  }
}

// ── Notes d'étapes, hors de l'historique ──────────────────────────────────
//
// L'historique empile des projets (objets) : le geste qui a quitté un projet
// est noté sur lui, dans une table faible qui ne retient rien. Annuler lit
// l'étape dépilée ; le rétablissement lit la note posée sur l'état défait.
export function createHistoryLabels() {
  const left = new WeakMap();
  const undone = new WeakMap();
  return {
    // Le geste `action` vient de quitter `state`.
    left(state, action) { if (state && typeof state === 'object') left.set(state, action ?? historyAction(GENERIC_HISTORY_TYPE)); },
    // Annuler : `restored` revient, `undoneState` (le courant) part en rétablissement.
    undo(restored, undoneState) {
      const action = left.get(restored) ?? historyAction(GENERIC_HISTORY_TYPE);
      if (undoneState && typeof undoneState === 'object') undone.set(undoneState, action);
      return action;
    },
    // Rétablir : `redoneState` revient. Le projet quitté (`from`) garde sa note.
    redo(redoneState, from) {
      const action = undone.get(redoneState) ?? historyAction(GENERIC_HISTORY_TYPE);
      if (from && typeof from === 'object' && !left.has(from)) left.set(from, action);
      return action;
    },
    // Une relocalisation remplace des projets par leurs copies repointées.
    carry(from, to) {
      if (from === to || !to || typeof to !== 'object') return;
      if (left.has(from)) left.set(to, left.get(from));
      if (undone.has(from)) undone.set(to, undone.get(from));
    },
  };
}
