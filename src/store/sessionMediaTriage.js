// Tri des médias de session à la promotion « Enregistrer comme projet ».
//
// À la promotion d'une session éphémère, les médias référencés par le projet
// et ses recettes sont transférés vers le workspace (`transferProjectFilesToProject`).
// Les fichiers de session présents seulement dans la bibliothèque ou les tags
// passent par le tri avant le nettoyage du dossier. Ce module (logique pure, testée dans
// scripts/sessionMediaTriage.test.mjs) détecte ces orphelins et applique le
// choix de l'utilisateur ; la copie disque reste côté appelant.

import { basename, isPathInside, pathKey } from '../utils/fileUtils.js';
import { audioRecipePaths, audioRecipeProductPaths, dropAudioRecipes, hasOpaqueAudioRecipes, mapAudioRecipePaths, recipeProtectedSources } from './audioRecipes.js';
import { walkProjectMediaReferences } from './projectModel/index.js';

/**
 * Liste les médias qui vivent dans le dossier de session sans être référencés
 * par un nœud du projet (après transfert éventuel). Candidats : entrées de la
 * bibliothèque ET clés de tags. `excludeKeys` (Map/Set de pathKey) écarte les
 * chemins déjà copiés par le transfert : ils ne sont pas orphelins, seulement
 * à re-pointer. Retourne des `{ path, filename }` dédupliqués.
 */
export function collectSessionOnlyMedia({ project, mediaLibraryPaths, mediaTags = null, audioRecipes, sessionDir, excludeKeys = null }) {
  if (!pathKey(sessionDir) || hasOpaqueAudioRecipes(audioRecipes)) return [];

  const referenced = new Set();
  for (const ref of walkProjectMediaReferences(project)) {
    referenced.add(pathKey(ref.path));
  }
  // Un produit de montage appartient à sa recette : jamais présenté au tri, donc
  // « Tout abandonner » ne peut pas le retirer de la bibliothèque ni du disque.
  for (const product of audioRecipeProductPaths(audioRecipes)) referenced.add(pathKey(product));
  for (const source of recipeProtectedSources(audioRecipes, audioRecipeProductPaths(audioRecipes))) {
    referenced.add(pathKey(source));
  }

  const seen = new Set();
  const orphans = [];
  const candidates = [...(mediaLibraryPaths ?? []), ...Object.keys(mediaTags ?? {})];
  for (const path of candidates) {
    if (typeof path !== 'string' || !path.trim()) continue;
    const key = pathKey(path);
    if (seen.has(key)) continue;
    seen.add(key);
    if (!isPathInside(path, sessionDir)) continue;
    if (referenced.has(key)) continue;
    if (excludeKeys?.has(key)) continue;
    orphans.push({ path, filename: basename(path) || path });
  }
  return orphans;
}

/**
 * Références médias du projet qui pointent **encore** dans le dossier de
 * session. Ce sont les dépendances qu'un nettoyage emporterait : tant qu'il en
 * reste une, le projet enregistré n'est pas autonome et la session ne peut pas
 * être supprimée. La traversée est celle de tous les consommateurs, donc une
 * liaison média du mode Avancé y figure au même titre qu'une référence d'arbre.
 * L'existence sur disque est vérifiée par l'appelant : ce module reste pur.
 */
export function collectSessionBoundReferences({ project, sessionDir, audioRecipes }) {
  if (!pathKey(sessionDir)) return [];
  const seen = new Set();
  const bound = [];
  const recipeRefs = audioRecipePaths(audioRecipes).map((path) => ({ path, label: basename(path) }));
  for (const ref of [...walkProjectMediaReferences(project), ...recipeRefs]) {
    const key = pathKey(ref.path);
    if (seen.has(key)) continue;
    seen.add(key);
    if (!isPathInside(ref.path, sessionDir)) continue;
    bound.push({ path: ref.path, label: ref.label });
  }
  return bound;
}

/**
 * Applique le résultat du tri à la bibliothèque et aux tags :
 * - `replacements` : Map clé normalisée (pathKey) → nouveau chemin copié ;
 * - `droppedPaths` : chemins abandonnés (retirés de la bibliothèque, tags perdus).
 * Les entrées non concernées sont conservées telles quelles.
 */
export function applySessionMediaTriage({ mediaLibraryPaths, mediaTags, audioRecipes, replacements, droppedPaths }) {
  const dropped = new Set((droppedPaths ?? []).map((path) => pathKey(path)));
  const replaceByKey = replacements instanceof Map ? replacements : new Map();

  const nextPaths = [];
  const seen = new Set();
  for (const path of mediaLibraryPaths ?? []) {
    if (typeof path !== 'string' || !path.trim()) continue;
    const key = pathKey(path);
    if (dropped.has(key)) continue;
    const nextPath = replaceByKey.get(key) ?? path;
    const nextKey = pathKey(nextPath);
    if (seen.has(nextKey)) continue;
    seen.add(nextKey);
    nextPaths.push(nextPath);
  }

  const nextTags = {};
  for (const [path, tagList] of Object.entries(mediaTags ?? {})) {
    if (!Array.isArray(tagList) || tagList.length === 0) continue;
    const key = pathKey(path);
    if (dropped.has(key)) continue;
    const nextPath = replaceByKey.get(key) ?? path;
    const nextKey = pathKey(nextPath);
    nextTags[nextPath] = tagList;
    if (replaceByKey.has(key) && !seen.has(nextKey)) {
      seen.add(nextKey);
      nextPaths.push(nextPath);
    }
  }

  const nextRecipes = mapAudioRecipePaths(
    dropAudioRecipes(audioRecipes, dropped),
    (path) => replaceByKey.get(pathKey(path)) ?? path,
  );
  return { mediaLibraryPaths: nextPaths, mediaTags: nextTags, audioRecipes: nextRecipes };
}
