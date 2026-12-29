import { findEntryById } from './projectModel/index.js';
import { hasPath, missingTitleMedia } from './storyTitleStage.js';

// Une voix demandée pour les seuls titres manquants respecte ce qui a été rempli entre-temps.
function stillNeedsVoice(project, target) {
  if (!project?.projectType || project.authoringMode === 'advanced') return false;
  if (target.kind === 'root') return target.field === 'nightModeAudio'
    ? !hasPath(project.nightModeAudio)
    : missingTitleMedia(project, 'root').audio;
  const entry = project.projectType === 'pack' && findEntryById(project, target.entryId);
  return entry?.type === target.kind && missingTitleMedia(entry).audio;
}

export function checkAudioTarget(target, store, notify = true) {
  if (!target) return true;
  if (target.projectEpoch !== undefined && target.projectEpoch !== store.workEpochRef?.current) return false;
  const { kind, entryId, stepId, menuId } = target;
  const project = store.readProject?.();
  if (!project) return true;
  let valid = true;
  if (kind === 'advancedStage') valid = target.checkStage?.() ?? true;
  else if (kind === 'root' && target.field === 'nightModeAudio') {
    valid = project.globalOptions?.endNode !== false || project.nightModeAudio || project.globalOptions.nightMode;
  } else if (kind === 'newStory' && menuId) {
    valid = findEntryById(project, menuId)?.type === 'menu';
  } else if (kind === 'rootStory' && entryId) {
    valid = project.rootEntries?.[0]?.id === entryId;
  } else if (entryId) {
    const entry = findEntryById(project, entryId);
    if (kind === 'storySequence') valid = entry?.afterPlaybackSequence?.some(step => step.id === stepId);
    else if (kind === 'storyHomeStep') valid = entry?.afterPlaybackHomeStep && (!stepId || entry.afterPlaybackHomeStep.id === stepId);
    else valid = entry?.type === kind;
  }
  if (!valid && notify) store.reportMissingAudioTarget?.();
  return Boolean(valid);
}

// Dispatch pur de l'audio genere vers sa cible. Seul le message de fin global
// doit passer par la mutation de propagation, afin de garder ses projections
// liees synchronisees.
export function applyGeneratedAudioToTarget({
  target,
  path,
  job = null,
  store,
  getStoryName = () => '',
}) {
  if (!target || !path) return;
  // Garde d'époque commune à toutes les cibles : une voix demandée pour un
  // travail et arrivée après l'ouverture d'un autre ne modifie pas ce dernier.
  // Le fichier produit reste le résultat du job, dans la file et la médiathèque.
  if (!checkAudioTarget(target, store)) return;
  if (target.onlyMissing && !stillNeedsVoice(store.readProject(), target)) return;
  switch (target.kind) {
    case 'root':
      if (target.field === 'nightModeAudio') store.updateGlobalEndMessage({ nightModeAudio: path });
      else store.updateRootMedia(target.field, path);
      return;
    case 'rootStory':
      store.updateStoryAudio(path);
      return;
    case 'newStory': {
      const options = { name: getStoryName(job?.request?.text) };
      if (target.selectionRevision !== undefined) options.selectionRevision = target.selectionRevision;
      store.addStory(target.menuId ?? null, path, options);
      return;
    }
    case 'mediaLibrary':
      // Cote graphe. Le depot en bibliotheque est deja fait par la file
      // elle-meme : tout audio genere y entre par `onMediaCreated`. Ce cas
      // existe pour dire que **rien d'autre** n'est ecrit — aucun Ecran n'est
      // cree par le seul fait qu'une voix a ete produite. Une cible absente
      // aurait le meme effet, et n'aurait pas la meme intention.
      return;
    case 'advancedStage':
      // La cible avancée conserve le geste du panneau qui l'a créée. La garde
      // d'époque empêche une génération terminée après un changement de
      // projet d'agir sur un autre document portant le même identifiant ;
      // sans époque, la cible ne peut pas prouver qu'elle vise ce document.
      if (target.projectEpoch !== store.workEpochRef?.current) return;
      return target.apply?.(path);
    case 'menu':
      store.updateMenu(target.entryId, { [target.field]: path });
      return;
    case 'story':
      store.updateItem(target.entryId, { [target.field]: path });
      return;
    // Le scénario de fin se relit au retour de la voix, pas au lancement : une
    // étape ajoutée, renommée ou réglée pendant la synthèse est gardée, seul le
    // son de l'étape visée est posé. Étape supprimée entre-temps : rien n'est
    // posé ni recréé ; le fichier reste le résultat du job.
    case 'storySequence': {
      const entry = findEntryById(store.readProject(), target.entryId);
      if (!entry?.afterPlaybackSequence?.some((step) => step.id === target.stepId)) return;
      store.updateItem(target.entryId, {
        afterPlaybackSequence: entry.afterPlaybackSequence.map((step) => (
          step.id === target.stepId ? { ...step, [target.field]: path } : step
        )),
      });
      return;
    }
    case 'storyHomeStep': {
      const entry = findEntryById(store.readProject(), target.entryId);
      const homeStep = entry?.afterPlaybackHomeStep;
      // Réaction retirée puis recréée pendant la synthèse : nouvel identifiant,
      // son choisi depuis ; la voix ne l'écrase pas.
      if (!homeStep || (target.stepId && homeStep.id !== target.stepId)) return;
      store.updateItem(target.entryId, {
        afterPlaybackHomeStep: { ...homeStep, [target.field]: path },
      });
      return;
    }
    default:
      return;
  }
}
