import { basename, joinPath, pathKey } from '../utils/fileUtils.js';
import { invoke } from '@tauri-apps/api/core';
import { audioRecipePaths, mapAudioRecipePaths, recipeSourceIdentities } from './audioRecipes.js';
import { getIntlLocale } from '../i18n/language.js';
import { walkProjectMediaReferences } from './projectModel/index.js';
import { readMediaBindings } from './projectModel/mediaBindings.js';
import { MANAGED_PROJECT_DIRS } from './workspaceDirs.js';
import { isAudioExtension } from '../utils/mediaFormats.js';

function hasPath(path) {
  return typeof path === 'string' && path.trim().length > 0;
}

function replacementForPath(path, replacements) {
  if (!hasPath(path)) return null;
  const key = pathKey(path);
  return replacements.get(key) ?? null;
}

export function mediaKindFromPath(path) {
  const ext = String(path || '').toLowerCase().replace(/^.*\./, '');
  if (isAudioExtension(ext)) return 'audio';
  if (['png', 'jpg', 'jpeg', 'webp', 'bmp', 'gif'].includes(ext)) return 'image';
  if (['zip', '7z'].includes(ext)) return 'archive';
  return 'media';
}

// L'atelier fournit le Set des références citées par sa vue du document.
// Ce filtre ne concerne que les liaisons graphe, jamais les médias des menus.
export function collectMissingMedia(project, statusByPath = {}, referencedAssetRefs = null, audioRecipes) {
  const byPath = new Map();
  for (const ref of walkProjectMediaReferences(project)) {
    if (ref.scope === 'advanced-asset' && referencedAssetRefs && !referencedAssetRefs.has(ref.obj.assetRef)) continue;
    if (statusByPath?.[ref.path] !== false) continue;
    const key = pathKey(ref.path);
    const current = byPath.get(key) ?? {
      path: ref.path,
      fileName: basename(ref.path) || ref.path,
      kind: mediaKindFromPath(ref.path),
      labels: [],
      count: 0,
    };
    current.count += 1;
    if (ref.label && !current.labels.includes(ref.label)) current.labels.push(ref.label);
    byPath.set(key, current);
  }
  for (const path of audioRecipePaths(audioRecipes)) {
    if (statusByPath?.[path] !== false || byPath.has(pathKey(path))) continue;
    byPath.set(pathKey(path), {
      path, fileName: basename(path) || path, kind: mediaKindFromPath(path), labels: [], count: 1,
    });
  }
  const identities = recipeSourceIdentities(audioRecipes);
  for (const [key, row] of byPath) {
    if (identities.has(key)) row.fingerprints = [...identities.get(key).values()];
  }
  return [...byPath.values()].sort((a, b) => a.fileName.localeCompare(b.fileName, getIntlLocale()));
}

export async function readRelinkFingerprints(paths, fingerprints) {
  const sizes = [...new Set(fingerprints.map(({ size }) => size))];
  if (paths.length === 0 || sizes.length === 0) return {};
  return invoke('audio_workshop_relink_fingerprints', { paths: [...new Set(paths)], sizes });
}

export function matchingRecipeCandidates(fingerprints, candidates) {
  return Object.entries(candidates)
    .filter(([, hash]) => fingerprints.every(({ sha256 }) => sha256 === hash))
    .map(([path]) => path);
}

export async function verifyRecipeRelinks(audioRecipes, replacements) {
  const map = normalizeReplacementMap(replacements);
  const identities = recipeSourceIdentities(audioRecipes);
  const toCheck = [...map].filter(([previous]) => identities.has(previous));
  if (toCheck.length === 0) return replacements;
  const candidates = await readRelinkFingerprints(
    toCheck.map(([, path]) => path),
    toCheck.flatMap(([previous]) => [...identities.get(previous).values()]),
  );
  for (const [previous, path] of toCheck) {
    if (matchingRecipeCandidates([...identities.get(previous).values()], { [path]: candidates[path] }).length === 0) {
      map.delete(previous);
    }
  }
  return map;
}

function normalizeReplacementMap(replacements = {}) {
  if (replacements instanceof Map) {
    return new Map(
      [...replacements.entries()]
        .filter(([, next]) => hasPath(next))
        .map(([previous, next]) => [pathKey(previous), next]),
    );
  }
  return new Map(
    Object.entries(replacements)
      .filter(([, next]) => hasPath(next))
      .map(([previous, next]) => [pathKey(previous), next]),
  );
}

export function relinkProjectMedia(project, replacements = {}) {
  const map = normalizeReplacementMap(replacements);
  if (map.size === 0) return project;
  const next = structuredClone(project);
  let changed = false;
  for (const ref of walkProjectMediaReferences(next)) {
    const replacement = replacementForPath(ref.path, map);
    if (!replacement || replacement === ref.path) continue;
    ref.obj[ref.key] = replacement;
    changed = true;
  }
  return changed ? next : project;
}

// La même reliaison, côté projet graphe, **sous forme de plan et non de
// mutation**. `relinkProjectMedia` réécrit `binding.path` dans une copie du
// projet : c'est la mutation directe que le mouvement 1 interdit pour un
// document d'auteur, et elle n'entrerait dans aucun historique. Un plan se
// convertit en gestes `repoint-media`, qui sont annulables.
//
// La correspondance se fait par **chemin**, parce que c'est ce qu'un fichier
// déplacé change, et rend l'`assetRef`, parce que c'est par elle qu'une liaison
// est adressée. Une référence citée par le document mais sans liaison n'a pas
// de chemin manquant à relier : elle n'entre pas dans un plan.
//
// Un pas par liaison touchée : une même référence employée par plusieurs Écrans
// ne produit qu'un seul pas, puisque le geste repointe la référence entière.
// Le même Set que pour la boîte écarte les liaisons laissées par un remplacement.
export function planAdvancedRelink(project, replacements = {}, referencedAssetRefs = null) {
  const map = normalizeReplacementMap(replacements);
  if (map.size === 0) return [];
  const plan = [];
  const seen = new Set();
  for (const binding of readMediaBindings(project)) {
    const assetRef = binding?.assetRef;
    if (referencedAssetRefs && !referencedAssetRefs.has(assetRef)) continue;
    if (typeof assetRef !== 'string' || assetRef === '' || seen.has(assetRef)) continue;
    const replacement = replacementForPath(binding?.path, map);
    if (!replacement) continue;
    seen.add(assetRef);
    plan.push({ assetRef, path: replacement, previousPath: binding.path });
  }
  return plan;
}

export function relinkMediaTags(mediaTags = {}, replacements = {}) {
  const map = normalizeReplacementMap(replacements);
  if (map.size === 0 || !mediaTags || typeof mediaTags !== 'object') return mediaTags ?? {};
  const next = {};
  for (const [tagPath, tags] of Object.entries(mediaTags)) {
    const replacement = replacementForPath(tagPath, map);
    const nextPath = replacement ?? tagPath;
    next[nextPath] = [...new Set([...(next[nextPath] ?? []), ...tags])];
  }
  return next;
}

export function relinkAudioRecipes(audioRecipes, replacements) {
  const map = normalizeReplacementMap(replacements);
  return mapAudioRecipePaths(audioRecipes, (path) => replacementForPath(path, map) ?? path);
}

export function recipeOnlyRelinks(project, audioRecipes, replacements, referencedAssetRefs) {
  const bindingPaths = new Set(planAdvancedRelink(project, replacements, referencedAssetRefs).map(({ previousPath }) => pathKey(previousPath)));
  const recipePaths = new Set(audioRecipePaths(audioRecipes).map(pathKey));
  return new Map([...normalizeReplacementMap(replacements)].filter(([path]) => recipePaths.has(path) && !bindingPaths.has(path)));
}

export function relinkMediaLibraryPaths(paths = [], replacements = {}) {
  const map = normalizeReplacementMap(replacements);
  if (map.size === 0 || !Array.isArray(paths)) return paths ?? [];
  return paths.map((path) => replacementForPath(path, map) ?? path);
}

export function candidatePathsForRelinkRoot(missingPath, selectedRoot) {
  if (!hasPath(missingPath) || !hasPath(selectedRoot)) return [];
  const normalized = pathKey(missingPath);
  const candidates = [];
  for (const dirName of MANAGED_PROJECT_DIRS) {
    const marker = `/${dirName}/`;
    const markerIndex = normalized.lastIndexOf(marker);
    if (markerIndex >= 0) {
      candidates.push(joinPath(selectedRoot, normalized.slice(markerIndex + 1)));
    }
  }
  candidates.push(joinPath(selectedRoot, basename(missingPath)));
  const seen = new Set();
  return candidates.filter((candidate) => {
    const key = pathKey(candidate);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

// Lignes de la boîte « Médias introuvables » après un nouvel audit. Un fichier
// déjà relié, ou en attente d'un choix entre plusieurs correspondances, garde
// son état tant qu'il manque encore ; un fichier revenu à sa place quitte la
// liste, un fichier qui vient de disparaître y entre. Sans cela, chaque
// relecture du disque effaçait le travail de l'auteur dans la boîte.
export function refreshRelinkRows(rows = [], missingMedia = []) {
  const previousByPath = new Map(rows.map((row) => [pathKey(row.path), row]));
  return missingMedia.map((item) => {
    const previous = previousByPath.get(pathKey(item.path));
    return {
      ...item,
      status: previous?.status ?? 'missing',
      replacementPath: previous?.replacementPath ?? '',
      matches: previous?.matches ?? [],
    };
  });
}

// La règle d'ouverture de la proposition de relier, sortie du hook pour être
// éprouvable sans monter React.
//
// Elle ne demande pas d'arbre : `collectMissingMedia` parcourt aussi
// les liaisons d'un projet graphe : la proposition s'ouvre dès que la liste existe.
//
// Les trois autres conditions sont inchangées et ont chacune leur raison : sans
// chemin d'enregistrement, on n'a pas de dossier de référence pour proposer des
// candidats ; pendant un audit, la liste n'est pas encore stable ; et une liste
// déjà rejetée ne se represente pas tant qu'elle n'a pas changé.
//
// L'audit en cours ne retient que l'**ouverture** : une proposition déjà
// ouverte (`proposalOpen`) le reste pendant qu'un audit est relancé. Le retour
// d'une boîte native — choisir un dossier, un fichier — redonne le focus à la
// fenêtre, ce focus relance l'audit, et fermer alors la proposition démontait
// la boîte avec les fichiers que l'auteur venait de relier.
export function shouldProposeMissingMediaRelink({
  projectOpen = false,
  savePath = null,
  pathAuditPending = false,
  proposalOpen = false,
  missingMedia = [],
  missingMediaSignature = '',
  dismissedMissingMediaSignature = '',
} = {}) {
  return projectOpen
    && !!savePath
    && (!pathAuditPending || proposalOpen)
    && missingMedia.length > 0
    && missingMediaSignature !== dismissedMissingMediaSignature;
}

export function buildRelinkSignature(missingMedia = []) {
  return missingMedia.map((item) => pathKey(item.path)).sort().join('|');
}
