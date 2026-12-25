// Écriture d'un lot de pictogrammes sur les Écrans de l'éditeur graphe (`write` d'`applyPictogramBatch`).
//
// Un geste `set-stage-media` par Écran, l'un après l'autre, par la voie commune des médias d'Écran
// (référence partagée jamais re-pointée). Le premier succès ouvre une étape d'historique et les
// suivants s'y fondent, selon la règle des médias d'un exemple (`advancedExamples/exampleHistory.js`).
// Une étape intercalée (audio en file, geste de l'auteur) n'est jamais absorbée : le succès suivant
// ouvre une nouvelle étape, qui devient l'ancrage.
import { runStageMediaAssignment } from '../store/advancedAuthoring/advancedAudioActions.js';
import { GESTURE_APPLIED } from '../store/advancedAuthoring/authoringSession.js';
import { createExampleHistory } from '../store/advancedExamples/exampleHistory.js';
import { HISTORY_TYPE } from '../store/historyActions.js';
import { importPresentationError } from '../i18n/importPresentation.js';
import { advancedStageImageValue } from './batchTargets.js';
import { isPictogramWorkLive, PICTOGRAM_ASSIGNMENT, samePictogramValue } from './pictogramAssignment.js';

/**
 * `items` : `[{ id, target: { stageId, stageName }, observed, path }]`, `path` étant une sortie durable.
 * `host.readAdvancedStageImage(stageId, project)` lit l'image et le nom de l'Écran contre le projet
 * donné ; une référence sans fichier connu (`unboundRef`) y compte comme une image. Rend une `Map` identifiant → `{ status, value, error }`.
 */
export async function writeAdvancedStagePictograms(items, { work, host, authoring }) {
  const outcomes = new Map();
  const group = createExampleHistory();
  let anchor = null;

  // Raison de ne pas écrire cette ligne dans `project`, ou `null`.
  const refusalFor = ({ target, observed, path }, project) => {
    if (!isPictogramWorkLive(work, host)) return { status: PICTOGRAM_ASSIGNMENT.STALE };
    const live = host.readAdvancedStageImage(target.stageId, project);
    if (!live) return { status: PICTOGRAM_ASSIGNMENT.MISSING };
    const value = advancedStageImageValue(live);
    const renamed = target.stageName !== undefined && live.name !== target.stageName;
    if (renamed || !samePictogramValue(value, observed)) return { status: PICTOGRAM_ASSIGNMENT.CONFLICT, value };
    return samePictogramValue(value, path) ? { status: PICTOGRAM_ASSIGNMENT.UNCHANGED } : null;
  };

  async function writeOne(item) {
    // Un refus déjà connu n'envoie aucun geste.
    let refusal = refusalFor(item, host.readProject());
    if (refusal) return refusal;
    // Rejouée à chaque envoi, contre le dernier projet accepté : la session a pu attendre le repos.
    const guard = (current) => {
      refusal = refusalFor(item, current);
      if (refusal) throw importPresentationError('media:pictograms.error.conflict', {}, { code: 'PICTOGRAM_TARGET_CHANGED' });
    };
    let outcome = null;
    try {
      outcome = await runStageMediaAssignment(authoring, {
        stageUuid: item.target.stageId, kind: 'image', path: item.path, guard,
        history: group.historyFor(anchor), historyType: HISTORY_TYPE.STAGE_PICTOGRAMS,
        onCommitted: (commit) => { anchor = group.claim(commit); },
      });
    } catch (error) {
      return { status: PICTOGRAM_ASSIGNMENT.FAILED, error };
    }
    if (outcome?.status === GESTURE_APPLIED) return { status: PICTOGRAM_ASSIGNMENT.ASSIGNED };
    if (refusal) return refusal;
    if (!isPictogramWorkLive(work, host)) return { status: PICTOGRAM_ASSIGNMENT.STALE };
    return { status: PICTOGRAM_ASSIGNMENT.FAILED, ...(outcome?.error ? { error: outcome.error } : {}) };
  }

  try {
    for (const item of items) outcomes.set(item.id, await writeOne(item));
  } finally {
    group.release();
  }
  return outcomes;
}
