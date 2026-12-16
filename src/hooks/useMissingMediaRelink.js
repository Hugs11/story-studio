import i18next from 'i18next';
import { useMessageLanguage } from '../i18n/useMessageLanguage.js';
import { useState, useEffect, useMemo, useCallback } from 'react';
import {
  buildRelinkSignature,
  collectMissingMedia,
  planAdvancedRelink,
  recipeOnlyRelinks,
  relinkAudioRecipes,
  relinkMediaLibraryPaths,
  relinkMediaTags,
  relinkProjectMedia,
  verifyRecipeRelinks,
} from '../store/missingMediaRelink';
import { GESTURE_APPLIED } from '../store/advancedAuthoring/authoringSession';
import { advancedGestures } from '../store/projectModel/advancedGestures';
import { readMediaBindings } from '../store/projectModel/mediaBindings';
import { createMediaTagLookup, withMediaTag } from '../store/mediaTags';
import { isAdvancedProject } from '../store/projectWorkState';
import { pathKey } from '../utils/fileUtils';
import { logger } from '../utils/logger';
import { HISTORY_TYPE, historyAction } from '../store/historyActions.js';

// Grappe « média manquant » extraite d'AppContent. Détecte les médias introuvables
// (dérivés mémoïsés du projet + audit disque),
// calcule une signature de déduplication et applique le relink (projet + tags +
// chemins de bibliothèque), avec sauvegarde optionnelle.
//
// La signature `dismissed*` évite de re-proposer le même relink après un rejet :
// on masque le prompt tant que la liste de manquants (donc la signature) est
// identique à celle rejetée, et on la ré-arme dès qu'elle change. Le reset sur
// changement de `store.savePath` accompagne le changement de projet courant.
//
// Fournisseurs en amont : handleSaveProject (useSaveProgress) pour `saveAfter` —
// ce hook doit donc être appelé APRÈS useSaveProgress ; pathAudit vient de
// useProjectFileAudit ; mediaLibraryPathsRef/setMediaLibraryPaths de
// useMediaLibraryPaths.
//
// HORS de ce hook (restent dans App.jsx) : le calcul de `showMissingMediaRelink`
// (mêle projectType/savePath/pathAuditPending, propres à l'hôte) et le rendu de
// MissingMediaRelinkModal.
// Côté graphe, relier un fichier déplacé est un **geste d'auteur** : il part par
// `repoint-media`, il entre dans l'historique, et il est annulable. Rien n'est
// réécrit dans le document par JavaScript, qui ne l'ouvre pas.
//
// Les gestes partent **un par un et dans l'ordre** : la session n'en accepte
// qu'un en vol et refuserait les suivants par `busy`. Un pas refusé arrête la
// série — les pas déjà appliqués restent, chacun avec son pas d'annulation, et
// l'auteur voit le refus par la notice de l'espace graphe.
//
// Conséquence assumée, faute de geste groupé dans le dialecte : **relier N
// fichiers produit N pas d'annulation**, pas un seul.
async function applyAdvancedRelink(project, replacements, advancedAuthoring, referencedAssetRefs) {
  const plan = planAdvancedRelink(project, replacements, referencedAssetRefs);
  const appliedReplacements = new Map();
  if (plan.length === 0) return { applied: 0, replacements: appliedReplacements, project: null, refusal: null };
  let latest = null;
  let applied = 0;
  for (const step of plan) {
    // `present: true` : le modal ne propose que des fichiers qu'il a vus sur le
    // disque, et c'est cette présence qui rend la liaison `resolved` plutôt que
    // `missing`.
    const gesture = advancedGestures.repointMedia(step.assetRef, { path: step.path, present: true });
    const outcome = await advancedAuthoring.runGesture(gesture);
    if (outcome?.status !== GESTURE_APPLIED) {
      logger.warn(`relink:advanced-stopped assetRef=${step.assetRef} status=${outcome?.status ?? 'inconnu'}`);
      return { applied, replacements: appliedReplacements, project: latest, refusal: outcome ?? null };
    }
    latest = outcome.project;
    applied += 1;
    appliedReplacements.set(step.previousPath, step.path);
  }
  return { applied, replacements: appliedReplacements, project: latest, refusal: null };
}

function normalizeRelinkKeys(replacements) {
  const keys = replacements instanceof Map ? [...replacements.keys()] : Object.keys(replacements ?? {});
  return keys.map(pathKey);
}

export function useMissingMediaRelink({
  store,
  advancedAuthoring,
  advancedMediaUsages,
  mediaLibraryPathsRef,
  setMediaLibraryPaths,
  pathAudit,
  handleSaveProject,
}) {
  useMessageLanguage();
  const language = i18next.resolvedLanguage ?? 'fr';
  const [dismissedMissingMediaSignature, setDismissedMissingMediaSignature] = useState('');

  useEffect(() => {
    setDismissedMissingMediaSignature('');
  }, [store.savePath]);

  // Avant la lecture de la vue, aucune liaison graphe n'est encore proposée.
  const referencedAssetRefs = useMemo(
    () => new Set((advancedMediaUsages ?? []).map((media) => media.assetRef)),
    [advancedMediaUsages],
  );
  const missingMedia = useMemo(
    () => collectMissingMedia(store.project, pathAudit, referencedAssetRefs, store.audioRecipes),
    [store.project, store.audioRecipes, pathAudit, referencedAssetRefs, language],
  );
  const missingMediaSignature = useMemo(
    () => buildRelinkSignature(missingMedia),
    [missingMedia],
  );

  const handleApplyMissingMediaRelinks = useCallback(async (replacements, { saveAfter = false } = {}) => {
    const advanced = isAdvancedProject(store.project);
    const epoch = store.workEpochRef?.current;
    const audioRecipes = store.readAudioRecipes();
    const verified = await verifyRecipeRelinks(audioRecipes, replacements);
    if (store.workEpochRef?.current !== epoch || store.readAudioRecipes() !== audioRecipes) return;
    // Un candidat dont l'empreinte a changé depuis la recherche est refusé : la
    // ligne revient en échec dans la fenêtre au lieu de rester affichée « reliée ».
    const verifiedKeys = new Set([...normalizeRelinkKeys(verified)]);
    const rejected = normalizeRelinkKeys(replacements).filter((key) => !verifiedKeys.has(key));
    if (verified instanceof Map && verified.size === 0) return { rejected };
    let nextProject;
    let appliedReplacements = verified;
    let partiallyApplied = false;
    if (advanced) {
      const outcome = await applyAdvancedRelink(store.project, verified, advancedAuthoring, referencedAssetRefs);
      // Les gestes appliqués ont déjà installé le projet. Les sources propres
      // aux recettes peuvent être reliées indépendamment des gestes graphe.
      if (store.workEpochRef?.current !== epoch) return;
      const recipeRelinks = recipeOnlyRelinks(store.project, audioRecipes, verified, referencedAssetRefs);
      if (outcome.applied === 0 && recipeRelinks.size === 0) return;
      nextProject = outcome.project ?? store.project;
      appliedReplacements = new Map([...recipeRelinks, ...outcome.replacements]);
      partiallyApplied = outcome.refusal !== null;
    } else {
      nextProject = relinkProjectMedia(store.project, verified);
      if (nextProject !== store.project) store.setProject(nextProject, { action: historyAction(HISTORY_TYPE.MEDIA_RELINK) });
    }

    // Étiquettes et catalogue suivent uniquement les fichiers effectivement
    // reliés. Une liaison refusée peut encore utiliser le même ancien fichier.
    let nextMediaTags = relinkMediaTags(store.mediaTags, appliedReplacements);
    const nextMediaLibraryPaths = relinkMediaLibraryPaths(mediaLibraryPathsRef.current, appliedReplacements);
    if (advanced && partiallyApplied) {
      const remainingBindings = readMediaBindings(nextProject);
      const remainingPaths = new Set(remainingBindings.map((binding) => pathKey(binding.path)));
      const originalTagsFor = createMediaTagLookup(store.mediaTags);
      for (const { path } of remainingBindings) {
        for (const tag of originalTagsFor(path)) nextMediaTags = withMediaTag(nextMediaTags, path, tag);
      }
      const libraryKeys = new Set(nextMediaLibraryPaths.map(pathKey));
      for (const path of mediaLibraryPathsRef.current) {
        if (remainingPaths.has(pathKey(path)) && !libraryKeys.has(pathKey(path))) {
          nextMediaLibraryPaths.push(path);
          libraryKeys.add(pathKey(path));
        }
      }
    }
    const nextAudioRecipes = relinkAudioRecipes(store.readAudioRecipes(), appliedReplacements);
    store.setAudioRecipes(nextAudioRecipes);
    store.setMediaTags(nextMediaTags);
    setMediaLibraryPaths(nextMediaLibraryPaths);
    mediaLibraryPathsRef.current = nextMediaLibraryPaths;
    setDismissedMissingMediaSignature(partiallyApplied ? '' : buildRelinkSignature(collectMissingMedia(nextProject, pathAudit, referencedAssetRefs, nextAudioRecipes)));
    if (saveAfter) {
      await handleSaveProject({
        projectOverride: nextProject,
        mediaTagsOverride: nextMediaTags,
        mediaLibraryPathsOverride: nextMediaLibraryPaths,
      });
    }
    return { rejected };
  }, [
    advancedAuthoring,
    handleSaveProject,
    mediaLibraryPathsRef,
    pathAudit,
    referencedAssetRefs,
    setMediaLibraryPaths,
    store,
  ]);

  return {
    missingMedia,
    missingMediaSignature,
    dismissedMissingMediaSignature,
    setDismissedMissingMediaSignature,
    handleApplyMissingMediaRelinks,
  };
}
