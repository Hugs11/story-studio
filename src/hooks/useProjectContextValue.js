// Construit la valeur de ProjectContext.Provider : le
// contexte consommé par les éditeurs (import/copie projet, audio/image, génération
// SD/XTTS, sauvegarde). RECONSTRUIT À CHAQUE RENDU : plusieurs sources — project,
// jobs des stores — changent par rendu ; un useMemo les figerait sans warning.
// Les stores SD/XTTS sont passés entiers : le hook en dérive
// sdSettings/sdJobs/xttsJobs/onRemoveSdResult.
import { checkAudioTarget, applyGeneratedAudioToTarget } from '../store/generatedAudioTarget.js';
import { collectMediaLibrary } from '../store/mediaLibrary.js';
import { pathKey } from '../utils/fileUtils.js';
import { isAdvancedProject } from '../store/projectModel/envelope.js';
import { audioFieldTargets, audioPlacesOf } from '../store/audioProjectActions.js';
import {
  advancedAudioFieldTargets, advancedAudioPlacesOf, commitAdvancedAssignAudio, commitAdvancedReplaceEverywhere,
  runStageMediaAssignment, replaceAdvancedTrimmedSounds,
} from '../store/advancedAuthoring/advancedAudioActions.js';
import { GESTURE_APPLIED } from '../store/advancedAuthoring/authoringSession.js';
import { mediaBindingsByAssetRef } from '../store/projectModel/mediaBindings.js';
import { importPresentationError } from '../i18n/importPresentation.js';
import { dropAudioRecipes } from '../store/audioRecipes.js';
import { readPathExistence } from '../store/fileMetadataCache.js';
import { mediaFieldTargets, suggestMediaTarget, assignMediaTarget } from '../store/mediaFieldTargets.js';
import { capturePictogramTarget, capturePictogramWork } from '../pictograms/pictogramAssignment.js';
import { writeAdvancedStagePictograms } from '../pictograms/advancedStageBatch.js';

export function useProjectContextValue({
  onImportMedia,
  onImportMediaFolder,
  mediaStorage,
  // Contexte des médias vivant (réf. de l'application), relu après une attente.
  readMediaStorage = null,
  savePath,
  projectName,
  workspaceDir,
  project,
  advancedMediaUsages = null,
  // Projet graphe : session d'édition (gestes et historique du graphe) et Écrans de la vue (`{ uuid, label, audioRef }`).
  advancedAuthoring = null,
  advancedStages = null,
  // Écrans de la vue vivante (réf. de l'application), relus au moment d'un geste qui a attendu le repos.
  readAdvancedStages = null,
  readAdvancedMediaUsages,
  xttsSettings,
  sdStore,
  xttsStore,
  pathAudit,
  maybeCopyToProject,
  keepFolderPack,
  extractAudioEmbeddedImage,
  handleSaveProject,
  handleOpenSDGenerate,
  handleUpdateXttsSettings,
  handleQueueXttsGenerate,
  handleMediaCreated,
  readAudioRecipes,
  audioRecipes,
  setAudioRecipes,
  replaceAudioEverywhere,
  replaceTrimmedSounds,
  assignAudioToField,
  mediaMutations,
  selectedId,
  mediaLibraryPaths = [],
  mediaTags = {},
  workEpochRef = null,
}) {
  const advanced = isAdvancedProject(project);
  // Un seul chemin d'import/affectation pour l'atelier et la médiathèque.
  // L'atelier garde ses libellés d'historique audio ; les champs généraux utilisent les mutations des éditeurs.
  const assignToField = async (target, path, workshop = false) => {
    const epoch = workEpochRef?.current;
    if (await readPathExistence(path) === false) return false;
    const imported = (await maybeCopyToProject?.(path)) || path;
    if (epoch !== workEpochRef?.current) return false;
    const ok = advanced ? await commitAdvancedAssignAudio(advancedAuthoring, target, imported)
      : workshop ? !!assignAudioToField?.(target, imported) : await assignMediaTarget({ ...mediaMutations, extractAudioEmbeddedImage }, target, imported);
    if (!workshop && ok && target.current && pathKey(target.current) !== pathKey(imported)) handleMediaCreated?.(target.current);
    return ok;
  };
  // Image vivante d'un Écran du graphe : sa référence vient de la vue, son chemin des liaisons du projet donné.
  // `null` si l'Écran n'est plus dans la vue (supprimé, autre projet, vue pas encore lue).
  const readAdvancedStageImage = (stageId, source = mediaMutations?.readProject?.() ?? project) => {
    const stage = pictogramHost.readAdvancedStages().find((item) => item?.uuid === stageId);
    if (!stage) return null;
    const value = stage.imageRef ? mediaBindingsByAssetRef(source).get(stage.imageRef)?.path ?? null : null;
    // `unboundRef` : l'Écran désigne une image dont le fichier n'est pas connu (pack incomplet).
    return { value, name: stage.name ?? '', ...(stage.imageRef && !value ? { unboundRef: stage.imageRef } : {}) };
  };
  // Pictogramme sur un Écran du graphe : `set-stage-media` (une étape d'annulation, référence partagée sans
  // chemin si le PNG est déjà lié, jamais re-pointée). Le geste part au repos, de façon asynchrone : l'image
  // observée est donc recontrôlée au moment où il est assemblé, contre le dernier projet accepté.
  const assignAdvancedStageImage = async (target, path, observed) => {
    const epoch = workEpochRef?.current;
    const guard = (current) => {
      const live = readAdvancedStageImage(target.stageId, current);
      const unchanged = live && pathKey(live.value ?? '') === pathKey(observed ?? '')
        && (target.stageName === undefined || live.name === target.stageName);
      if (epoch !== workEpochRef?.current || !unchanged) {
        throw importPresentationError('media:pictograms.error.conflict', {}, { code: 'PICTOGRAM_TARGET_CHANGED' });
      }
    };
    const outcome = await runStageMediaAssignment(advancedAuthoring, { stageUuid: target.stageId, kind: 'image', path, guard });
    return outcome?.status === GESTURE_APPLIED;
  };
  const readMediaPaths = () => collectMediaLibrary({
    project: mediaMutations?.readProject?.() ?? project, extraPaths: mediaLibraryPaths, advancedUsages: advancedMediaUsages,
  }).map((item) => item.path);
  const pictogramHost = {
    readWorkEpoch: () => workEpochRef?.current ?? null,
    readProject: mediaMutations?.readProject,
    readMediaStorage: () => readMediaStorage?.() ?? mediaStorage,
    readMediaPaths,
    readAdvancedStageImage,
    // Écrans de la vue du graphe, dans l'ordre du document.
    readAdvancedStages: () => (readAdvancedStages ? readAdvancedStages() : advancedStages) ?? [],
    // Voie des champs (`onPick`) : pour une image, la mutation a lieu pendant l'appel ; la
    // promesse rendue dit si elle a abouti (un rejet devient un échec, journalisé par la fiche).
    assign: (target, path, { observed = null } = {}) => {
      if (target.scope === 'advancedStage') return advanced ? assignAdvancedStageImage(target, path, observed) : false;
      if (advanced) return false;
      return assignMediaTarget(mediaMutations, target, path);
    },
  };
  const audioStore = { ...mediaMutations, workEpochRef };
  return {
    checkAudioTarget: (target, notify) => checkAudioTarget(target, audioStore, notify),
    checkAudioStage: stageId => pictogramHost.readAdvancedStages().some(stage => stage.uuid === stageId),
    keepUnassignedRecording: handleMediaCreated && ((path, target, outcome) => {
      if (target.projectEpoch !== workEpochRef?.current) return;
      handleMediaCreated(path, target);
      if (target.kind === 'advancedStage' && outcome?.status === 'refused' && outcome.error) advancedAuthoring?.clearRefusal?.();
      mediaMutations.reportMissingAudioTarget({ recordingKept: true });
    }),
    applyStepAudio: (target, path) => applyGeneratedAudioToTarget({ target, path, store: audioStore }),
    onImportMedia,
    onImportMediaFolder,
    mediaStorage,
    savePath,
    projectName,
    workspaceDir,
    // Époque du travail ouvert (garde des médias produits après un changement de projet), lue au geste.
    readWorkEpoch: () => workEpochRef?.current ?? null,
    isAudioShared: (path) => {
      const media = collectMediaLibrary({ project, advancedUsages: advancedMediaUsages })
        .find((item) => pathKey(item.path) === pathKey(path));
      return !!media && (media.projectUsedCount > 1 || !media.usageKnown);
    },
    globalOptions: project.globalOptions,
    xttsSettings,
    sdSettings: sdStore.sdSettings,
    sdJobs: sdStore.jobs,
    xttsJobs: xttsStore.jobs,
    pathAudit,
    onImportFile: maybeCopyToProject,
    // Réservation de la destination jusqu'à l'affectation de l'archive produite.
    onKeepFolderPack: keepFolderPack,
    onExtractAudioEmbeddedImage: extractAudioEmbeddedImage,
    onSave: handleSaveProject,
    onOpenSDGenerate: handleOpenSDGenerate,
    onRemoveSdResult: sdStore.removeResult,
    onUpdateXttsSettings: handleUpdateXttsSettings,
    onQueueXttsGenerate: handleQueueXttsGenerate,
    onMediaCreated: handleMediaCreated,
    readAudioRecipes,
    // Table des recettes (état) : change à chaque ajout, pour que les écrans qui la lisent se redessinent.
    audioRecipes,
    // Médiathèque du projet pour le panneau Médias de l'atelier audio (lue à la demande).
    readMediaLibrary: () => ({
      items: collectMediaLibrary({
        project, statusByPath: pathAudit, sdJobs: sdStore.jobs, xttsJobs: xttsStore.jobs,
        extraPaths: mediaLibraryPaths, advancedUsages: advancedMediaUsages,
        audioRecipes: readAudioRecipes(),
      }),
      mediaTags,
    }),
    // Actions de projet de l'atelier (une étape d'historique chacune : arbre, ou graphe par ses gestes) et champs où
    // affecter un son. Asynchrones : rendent le nombre d'endroits mis à jour / vrai si le champ a été affecté.
    // `options.onPartial` : graphe seulement (plusieurs gestes) ; l'arbre remplace tout en une étape ou rien.
    replaceTrimmedSounds: (products, isLive) => {
      if (advanced) return replaceAdvancedTrimmedSounds(advancedAuthoring, mediaMutations.readProject,
        readAdvancedMediaUsages(), products, isLive);
      replaceTrimmedSounds(products);
      return new Set();
    },
    replaceAudioEverywhere: async (fromPath, toPath, options) => (advanced
      ? commitAdvancedReplaceEverywhere(advancedAuthoring, { project, advancedUsages: advancedMediaUsages }, fromPath, toPath, options)
      : (replaceAudioEverywhere?.(fromPath, toPath) ?? 0)),
    // « Associer à… » écrit ce qu'écrirait le champ lui-même (`AudioField.handlePicked`) : le fichier passe d'abord par
    // l'import du projet (copie dans le dossier de travail si la préférence le demande). Un fichier absent n'est jamais
    // écrit dans le projet (le champ ne peut pas le choisir, et l'audit le signalerait aussitôt introuvable).
    assignAudioToField: (target, path) => assignToField(target, path, true),
    // Endroits que « Mettre à jour les N endroits » remplace (même parcours que l'action, arbre ou liaisons du graphe ;
    // aucun tant que la vue du graphe n'est pas lue). `advanced` : informatif, l'action vaut pour les deux éditeurs.
    readAudioPlaces: (path) => ({
      places: advanced ? advancedAudioPlacesOf(project, advancedMediaUsages, path) : audioPlacesOf(project, path),
      advanced,
    }),
    readAudioFieldTargets: (options) => (advanced
      ? advancedAudioFieldTargets(project, advancedStages, options)
      : audioFieldTargets(project, options)),
    readMediaFieldTargets: (options) => (advanced
      ? suggestMediaTarget(advancedAudioFieldTargets(project, advancedStages, options), options.selectedId)
      : mediaFieldTargets(project, { selectedId, ...options })),
    assignMediaToField: assignToField,
    // Pictogrammes : cible capturée à l'ouverture de la bibliothèque, puis hôte de l'affectation
    // (`pictograms/pictogramAssignment.js`), qui relit le projet vivant au moment d'écrire.
    // Projet graphe : seuls les Écrans (`scope: 'advancedStage'`) passent par cette voie.
    pictograms: !mediaMutations?.readProject || (advanced && !advancedAuthoring?.runGestureFor) ? null : {
      capture: (target, observed) => capturePictogramTarget({
        target, observed, workEpoch: workEpochRef?.current ?? null, mediaStorage: readMediaStorage?.() ?? mediaStorage,
      }),
      captureWork: () => capturePictogramWork({
        workEpoch: workEpochRef?.current ?? null, mediaStorage: readMediaStorage?.() ?? mediaStorage,
      }),
      // Lot de l'éditeur par menus : entrées revalidées et écrites en une étape. Absent du graphe.
      updateValidItems: advanced ? null : mediaMutations.updateValidItems ?? null,
      // Lot de l'éditeur graphe : un geste par Écran, une seule étape d'annulation (`work` : `captureWork`).
      writeAdvancedStages: advanced
        ? (items, work) => writeAdvancedStagePictograms(items, { work, host: pictogramHost, authoring: advancedAuthoring }) : null,
      host: pictogramHost,
    },
    // Recette du fichier produit par l'atelier, hors historique (jamais retirée par Annuler).
    addAudioRecipe: (productPath, recipe) => {
      const others = dropAudioRecipes(readAudioRecipes(), new Set([pathKey(productPath)]));
      setAudioRecipes({ ...others, [productPath]: recipe });
    },
  };
}
