// Atelier audio dans un projet graphe (Avancé) : « Associer à… », « Mettre à jour les N endroits » et la liste de ces
// endroits. Mêmes gestes que l'espace graphe, donc même historique : `set-stage-media` (`planStageMediaAssignment`,
// le dépôt d'un média sur un Écran) pour un seul Écran, `repoint-media` (le geste de la reliaison) pour tous les
// Écrans d'une référence. JavaScript n'ouvre pas le payload : les Écrans viennent de la vue (liste remontée par
// l'espace graphe), les chemins des liaisons du projet.

import { createExampleHistory } from '../advancedExamples/exampleHistory.js';
import { HISTORY_TYPE } from '../historyActions.js';
import { pathKey } from '../../utils/fileUtils.js';
import { advancedGestures } from '../projectModel/advancedGestures.js';
import { readMediaBindings } from '../projectModel/mediaBindings.js';
import { GESTURE_APPLIED, GESTURE_BUSY } from './authoringSession.js';
import { planStageMediaAssignment } from './mediaDrop.js';

/** Champ « audio d'un Écran » dans les cibles de « Associer à… » (le Libre a `recit` et `selection`). */
export const STAGE_AUDIO_FIELD = 'stage';
// Les essais d'un geste refusé parce qu'un autre est en vol : assez pour une génération groupée qui rend ses audios
// en rafale, borné pour qu'un verrou qui ne se lève pas ne fasse pas tourner la boucle sans fin.
const BUSY_RETRY_LIMIT = 50;

function hasPath(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function assetRefsBoundTo(project, path) {
  const wanted = pathKey(path);
  return [...new Set(readMediaBindings(project)
    .filter((binding) => typeof binding?.assetRef === 'string' && binding.assetRef
      && typeof binding.path === 'string' && pathKey(binding.path) === wanted)
    .map((binding) => binding.assetRef))];
}

/** Envoie un geste et le relance au repos tant que la session répond « occupée ». */
async function runUntilIdle(authoring, run) {
  let outcome = await run();
  for (let attempt = 0; outcome?.status === GESTURE_BUSY && attempt < BUSY_RETRY_LIMIT; attempt += 1) {
    await authoring.whenIdle?.();
    outcome = await run();
  }
  return outcome;
}

/**
 * Affecte un média à un Écran par `set-stage-media`, la demande étant assemblée au moment de l'envoi contre le
 * projet courant (une référence libre choisie au rendu pourrait avoir été liée entre-temps). `guard(current)` peut
 * lever pour refuser (projet changé). Une étape d'annulation du graphe, sauf `history` contraire. `onCommitted`
 * (facultatif) reçoit le repère du commit (`runGestureFor`) : un lot s'y ancre pour n'ouvrir qu'une étape,
 * que `historyType` (facultatif) nomme.
 */
export function runStageMediaAssignment(authoring, {
  stageUuid, kind, path, guard = null, history = true, onCommitted = null, historyType = null,
  silentRefusalCode,
}) {
  const build = (current) => {
    guard?.(current);
    const plan = planStageMediaAssignment({ project: current, stageUuid, kind, path });
    // Un plan refusé ne part pas en geste vide : il est levé dans le `try` de la session (notice de refus).
    if (!plan.ok) throw Object.assign(new Error(plan.reason), { code: plan.code });
    return plan.gesture;
  };
  return runUntilIdle(authoring, () => authoring.runGestureFor('set-stage-media', build, {
    ...(silentRefusalCode ? { silentRefusalCode } : {}),
    history, ...(onCommitted ? { onCommitted } : {}), ...(historyType ? { historyType } : {}),
  }));
}

/**
 * Endroits du graphe qui emploient `path` : les usages des références liées à ce fichier. C'est exactement ce que
 * `commitAdvancedReplaceEverywhere` re-pointe. `advancedUsages` nul (vue pas encore lue) : aucun endroit connu.
 * @returns {{ label: string, key: string, scope: string }[]}
 */
export function advancedAudioPlacesOf(project, advancedUsages, path) {
  if (!hasPath(path) || !Array.isArray(advancedUsages)) return [];
  const refs = new Set(assetRefsBoundTo(project, path));
  const places = [];
  for (const entry of advancedUsages) {
    if (!refs.has(entry?.assetRef)) continue;
    for (const usage of entry.usages ?? []) {
      places.push({ label: usage.label ?? usage.nodePath ?? '', key: usage.nodePath ?? '', scope: 'advanced' });
    }
  }
  return places;
}

/**
 * Écrans où l'on peut affecter `mediaPath`, dans l'ordre de la vue, suggestion en tête. Mêmes règles que le Libre
 * (`audioFieldTargets`) : l'Écran que l'atelier remplace (`replaced.stageId`) est interdit, celui qui porte déjà ce
 * son est grisé « déjà associé », la suggestion est le premier Écran sans son (un Écran n'a qu'un champ audio).
 * `stages` : `{ uuid, label, audioRef }[]` remontés par l'espace graphe ; nul tant que la vue n'est pas lue.
 */
export function advancedAudioFieldTargets(project, stages, { mediaPath, replaced = null, kind = 'audio' } = {}) {
  if (!Array.isArray(stages)) return [];
  const pathByRef = new Map(readMediaBindings(project)
    .filter((binding) => typeof binding?.assetRef === 'string')
    .map((binding) => [binding.assetRef, binding.path]));
  const targets = stages.filter((stage) => stage?.uuid).map((stage) => {
    const ref = kind === 'image' ? stage.imageRef : stage.audioRef;
    const current = ref ? pathByRef.get(ref) : null;
    return {
      entryId: stage.uuid, field: kind === 'image' ? 'stageImage' : STAGE_AUDIO_FIELD, storyName: stage.label ?? '',
      current: hasPath(current) ? current : null, disabled: null, suggested: false,
    };
  });
  for (const target of targets) {
    if (replaced?.stageId && target.entryId === replaced.stageId) target.disabled = 'replaced';
    else if (target.current && hasPath(mediaPath) && pathKey(target.current) === pathKey(mediaPath)) target.disabled = 'same';
  }
  const suggestion = targets.find((target) => !target.disabled && !target.current) ?? targets.find((target) => !target.disabled);
  if (suggestion) suggestion.suggested = true;
  return [...targets.filter((target) => target.suggested), ...targets.filter((target) => !target.suggested)];
}

/** « Associer à… » sur un Écran : vrai si le geste du graphe est appliqué. */
export async function commitAdvancedAssignAudio(authoring, target, path) {
  if (!authoring?.runGestureFor || ![STAGE_AUDIO_FIELD, 'stageImage'].includes(target?.field) || !target.entryId || !hasPath(path)) return false;
  const outcome = await runStageMediaAssignment(authoring, { stageUuid: target.entryId, kind: target.field === 'stageImage' ? 'image' : 'audio', path });
  return outcome?.status === GESTURE_APPLIED;
}

/**
 * « Mettre à jour les N endroits » : chaque référence liée à `fromPath` est re-pointée vers `toPath`, donc tous ses
 * Écrans suivent. Une référence = un geste = une étape d'annulation (le dépôt partage toujours la référence d'un
 * fichier déjà lié, il n'y en a donc qu'une, sauf projet ancien). Rend le nombre d'endroits mis à jour (0 = rien).
 * Un geste refusé après d'autres appliqués (projet ancien à plusieurs références) : ce qui est fait reste fait, et
 * `onPartial({ updated, total })` le signale pour que l'appelant ne l'annonce pas comme une réussite complète.
 */
export async function commitAdvancedReplaceEverywhere(authoring, { project, advancedUsages }, fromPath, toPath, { onPartial } = {}) {
  if (!authoring?.runGesture || !hasPath(fromPath) || !hasPath(toPath) || pathKey(fromPath) === pathKey(toPath)) return 0;
  const work = assetRefsBoundTo(project, fromPath)
    .map((assetRef) => ({ assetRef, places: (advancedUsages ?? []).find((entry) => entry?.assetRef === assetRef)?.usages?.length ?? 0 }))
    .filter((item) => item.places > 0);
  const total = work.reduce((sum, item) => sum + item.places, 0);
  let count = 0;
  for (const { assetRef, places } of work) {
    const outcome = await runUntilIdle(authoring,
      () => authoring.runGesture(advancedGestures.repointMedia(assetRef, { path: toPath, present: true })));
    if (outcome?.status !== GESTURE_APPLIED) break;
    count += places;
  }
  if (count > 0 && count < total) onPartial?.({ updated: count, total });
  return count;
}

// Même regroupement que les pictogrammes : une étape tant qu'aucune autre ne s'intercale.
export async function replaceAdvancedTrimmedSounds(authoring, readProject, advancedUsages, products, isLive) {
  const group = createExampleHistory();
  let anchor = null;
  const failed = new Set();
  for (const [from, to] of products) {
    if (!isLive()) {
      failed.add(from);
      continue;
    }
    const project = readProject();
    // Sans vue, seul un son sans liaison est certainement inutilisé.
    if (!advancedUsages) {
      if (assetRefsBoundTo(project, from).length) failed.add(from);
      continue;
    }
    const expected = advancedAudioPlacesOf(project, advancedUsages, from).length;
    const session = {
      whenIdle: authoring.whenIdle,
      runGesture: gesture => authoring.runGestureFor('repoint-media', current => {
        if (!isLive() || !assetRefsBoundTo(current, from).includes(gesture.assetRef)) {
          throw { key: 'workshop:trim.changed' };
        }
        return gesture;
      }, {
        history: group.historyFor(anchor), historyType: HISTORY_TYPE.AUDIO_TRIM,
        onCommitted: commit => { anchor = group.claim(commit); },
      }),
    };
    try {
      const updated = await commitAdvancedReplaceEverywhere(session, { project, advancedUsages }, from, to);
      if (updated !== expected) failed.add(from);
    } catch {
      failed.add(from);
    }
  }
  group.release();
  return failed;
}
