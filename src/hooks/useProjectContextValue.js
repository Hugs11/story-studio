// Construit la valeur de ProjectContext.Provider : le
// contexte consommé par les éditeurs (import/copie projet, audio/image, génération
// SD/XTTS, sauvegarde). RECONSTRUIT À CHAQUE RENDU : plusieurs sources — project,
// jobs des stores — changent par rendu ; un useMemo les figerait sans warning.
// Les stores SD/XTTS sont passés entiers : le hook en dérive
// sdSettings/sdJobs/xttsJobs/onRemoveSdResult.
import { collectMediaLibrary } from '../store/mediaLibrary.js';
import { pathKey } from '../utils/fileUtils.js';
import { isAdvancedProject } from '../store/projectModel/envelope.js';
import { audioFieldTargets, audioPlacesOf } from '../store/audioProjectActions.js';
import {
  advancedAudioFieldTargets, advancedAudioPlacesOf, commitAdvancedAssignAudio, commitAdvancedReplaceEverywhere,
} from '../store/advancedAuthoring/advancedAudioActions.js';
import { dropAudioRecipes } from '../store/audioRecipes.js';
import { readPathExistence } from '../store/fileMetadataCache.js';
import { mediaFieldTargets, suggestMediaTarget, assignMediaTarget } from '../store/mediaFieldTargets.js';

export function useProjectContextValue({
  onImportMedia,
  onImportMediaFolder,
  mediaStorage,
  savePath,
  projectName,
  workspaceDir,
  project,
  advancedMediaUsages = null,
  // Projet graphe : session d'édition (gestes et historique du graphe) et Écrans de la vue (`{ uuid, label, audioRef }`).
  advancedAuthoring = null,
  advancedStages = null,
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
  return {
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
    // Recette du fichier produit par l'atelier, hors historique (jamais retirée par Annuler).
    addAudioRecipe: (productPath, recipe) => {
      const others = dropAudioRecipes(readAudioRecipes(), new Set([pathKey(productPath)]));
      setAudioRecipes({ ...others, [productPath]: recipe });
    },
  };
}
