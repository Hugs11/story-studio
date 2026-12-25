// Actions de projet de l'atelier audio : « remplacer ce son partout » et « affecter un son à un champ ».
// Chacune est UNE étape d'historique de l'arbre (un Annuler les défait entièrement), avec son libellé.
// Les recettes d'atelier restent hors historique : ces actions ne les touchent pas.
//
// Logique pure : `store` n'a besoin que de `read()` et `setProject(next, { action })`, donc les tests rejouent
// l'historique réel (`pushWorkHistory`, `createHistoryLabels`) sans rendu React.

import { pathKey } from '../utils/fileUtils.js';
import { historyAction, HISTORY_TYPE } from './historyActions.js';
import { findEntryById, visitProjectEntries, walkProjectMediaReferences } from './projectModel/index.js';
import { updateEntry } from './projectModel/operations.js';
import { mapProjectMediaPaths } from './projectMediaPaths.js';
import { isAdvancedProject } from './projectModel/envelope.js';

/** Champs son d'une histoire : le récit (`audio`) et l'audio de sélection (`itemAudio`). */
export const AUDIO_FIELDS = Object.freeze(['recit', 'selection']);
const FIELD_KEY = Object.freeze({ recit: 'audio', selection: 'itemAudio' });

function hasPath(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

/**
 * Références du projet qui emploient `fromPath` : exactement celles que « remplacer partout » modifie (même parcours,
 * même comparaison de chemins), donc le N affiché et le nombre remplacé ne peuvent pas diverger. Ne compte ni les
 * résultats XTTS/ComfyUI ni la bibliothèque (rien n'y est remplacé). Un projet graphe (Avancé) n'en a aucune ici.
 * @returns {{ label: string, key: string, scope: string }[]}
 */
export function audioPlacesOf(project, fromPath) {
  if (isAdvancedProject(project) || !hasPath(fromPath)) return [];
  const from = pathKey(fromPath);
  const places = [];
  for (const ref of walkProjectMediaReferences(project, { includeRelativeZipCovers: true })) {
    if (hasPath(ref.path) && pathKey(ref.path) === from) places.push({ label: ref.label, key: ref.key, scope: ref.scope });
  }
  return places;
}

/**
 * Remplace chaque référence à `fromPath` par `toPath`. Rend le projet inchangé (même objet) si rien ne l'emploie.
 * Un projet graphe (Avancé) n'est jamais touché : son document vit dans le payload et ses liaisons ont leurs gestes.
 */
export function replaceAudioEverywhere(project, fromPath, toPath) {
  return replacePaths(project, [[fromPath, toPath]]);
}

function replacePaths(project, replacements) {
  if (isAdvancedProject(project)) return { project, count: 0 };
  const paths = new Map();
  for (const [from, to] of replacements) {
    if (hasPath(from) && hasPath(to) && pathKey(from) !== pathKey(to)) paths.set(pathKey(from), to);
  }
  let count = 0;
  const next = mapProjectMediaPaths(project, (path) => {
    const target = hasPath(path) && paths.get(pathKey(path));
    if (target) { count += 1; return target; }
    return path;
  });
  return count === 0 ? { project, count: 0 } : { project: next, count };
}

/** Affecte `path` au champ `field` de l'histoire `entryId`. L'audio de sélection sort du « titre silencieux ». */
export function assignAudioToField(project, { entryId, field }, path) {
  const key = FIELD_KEY[field];
  if (isAdvancedProject(project) || !key || !entryId || !hasPath(path) || findEntryById(project, entryId)?.type !== 'story') return project;
  const fields = field === 'selection' ? { itemAudio: path, silentTitleStage: false } : { audio: path };
  return updateEntry(project, entryId, fields);
}

/**
 * Champs où l'on peut affecter `mediaPath`, dans l'ordre de l'arbre ; la suggestion passe en tête.
 * `replaced` = `{ file, kind, name }` quand l'atelier édite un champ : le champ qu'il remplace est interdit, et
 * l'autre champ de la même histoire est suggéré. Sans lui, c'est le premier champ vide qui est suggéré.
 * @returns {{ entryId: string, field: string, storyName: string, current: string|null, disabled: 'replaced'|'same'|null,
 *   suggested: boolean }[]}
 */
export function audioFieldTargets(project, { mediaPath, replaced = null } = {}) {
  const targets = [];
  if (isAdvancedProject(project)) return targets;
  visitProjectEntries(project, (entry) => {
    if (entry.type !== 'story') return;
    for (const field of AUDIO_FIELDS) {
      const current = hasPath(entry[FIELD_KEY[field]]) ? entry[FIELD_KEY[field]] : null;
      targets.push({ entryId: entry.id, field, storyName: entry.name ?? '', current, disabled: null, suggested: false });
    }
  });
  const replacedTargets = replaced?.file && AUDIO_FIELDS.includes(replaced.kind)
    ? targets.filter((target) => target.field === replaced.kind && target.current && pathKey(target.current) === pathKey(replaced.file))
    : [];
  // Plusieurs champs au même fichier (son partagé) : l'histoire d'origine, repérée par son nom, tranche.
  const byName = replacedTargets.filter((target) => target.storyName === replaced.name);
  const forbidden = byName.length ? byName : replacedTargets;
  for (const target of targets) {
    if (forbidden.includes(target)) target.disabled = 'replaced';
    else if (target.current && pathKey(target.current) === pathKey(mediaPath)) target.disabled = 'same';
  }
  const origin = forbidden[0] ?? null;
  const sibling = origin
    ? targets.find((target) => target.entryId === origin.entryId && target.field !== origin.field && !target.disabled)
    : targets.find((target) => !target.disabled && !target.current) ?? targets.find((target) => !target.disabled);
  if (sibling) sibling.suggested = true;
  return [...targets.filter((target) => target.suggested), ...targets.filter((target) => !target.suggested)];
}

/** Remplacer partout : une étape, libellé avec le nombre d'endroits. Rend le nombre d'endroits changés. */
export function commitReplaceEverywhere(store, fromPath, toPath) {
  return commitAudioReplacements(store, [[fromPath, toPath]], HISTORY_TYPE.AUDIO_REPLACE_ALL);
}

export function commitAudioReplacements(store, replacements, type = HISTORY_TYPE.AUDIO_TRIM) {
  const outcome = replacePaths(store.read(), replacements);
  if (outcome.count === 0) return 0;
  store.setProject(outcome.project, { action: historyAction(type, { count: outcome.count }) });
  return outcome.count;
}

/**
 * Étape d'historique de « Valider » dans l'atelier ouvert depuis un champ d'histoire : « remplacement du récit de X »
 * ou « de l'audio de sélection de X ». `null` pour un autre champ : l'étape garde son libellé habituel.
 */
export function audioReplaceAction(field, name) {
  if (field === 'audio') return historyAction(HISTORY_TYPE.AUDIO_REPLACE_RECIT, { name });
  if (field === 'itemAudio') return historyAction(HISTORY_TYPE.AUDIO_REPLACE_SELECTION, { name });
  return null;
}

/** Affecter un son à un champ : une étape, libellé avec le nom de l'histoire. */
export function commitAssignAudio(store, target, path) {
  const current = store.read();
  const next = assignAudioToField(current, target, path);
  if (next === current) return false;
  const action = target.field === 'selection' ? HISTORY_TYPE.AUDIO_ASSIGN_SELECTION : HISTORY_TYPE.AUDIO_ASSIGN_RECIT;
  store.setProject(next, { action: historyAction(action, { name: target.storyName }) });
  return true;
}
