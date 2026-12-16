import { existsSync } from 'node:fs';
import { pathKey } from '../../src/utils/fileUtils.js';
import { readMbahProject } from './c4-helpers.mjs';
import { mediaFile } from './c10-helpers.mjs';

// Liste exhaustive des retraits, uniquement à ces chemins :
// audioRecipes[produit].sources[].identity.quickKey.modifiedMs
// audioRecipes[produit].sources[].identity.quickKey.createdMs
// Schéma : src/store/audioRecipes.js (V1_KEYS.quickKey) ; écriture dans le
// .mbah : src/store/projectModel/codec.js (withFreeMediaFields/encodeProjectFile),
// via src/store/projectIO.js (recipeFileField). Les valeurs sont produites
// par src-tauri/src/services/audio_workshop/source.rs (quick_key).
// updatedAt de src/store/projectIO.js appartient aux récents, pas au .mbah.
export function readMbah(path) {
  const project = readMbahProject(path);
  for (const recipe of Object.values(project.audioRecipes ?? {})) {
    for (const source of recipe?.sources ?? []) {
      const quickKey = source.identity?.quickKey;
      if (quickKey) {
        delete quickKey.modifiedMs;
        delete quickKey.createdMs;
      }
    }
  }
  return sorted(project);
}

function sorted(value) {
  if (Array.isArray(value)) return value.map(sorted);
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(Object.keys(value).sort().map(key => [key, sorted(value[key])]));
}

// Le payload reste une chaîne opaque : comparaison de ses octets UTF-8,
// sans parsing ni réécriture. Pour l'égalité sémantique du graphe, voir
// c4-helpers.mjs::sameDocument avec les vues de readGraphView (demande la page).
// differences contient des JSONPath, avec clés entre crochets JSON.
export function sameProject(a, b) {
  const differences = [];
  function compare(left, right, path) {
    if (typeof left === 'string' && typeof right === 'string') {
      if (!Buffer.from(left).equals(Buffer.from(right))) differences.push(path);
      return;
    }
    if (Object.is(left, right)) return;
    if (left === null || right === null || typeof left !== 'object' || typeof right !== 'object'
      || Array.isArray(left) !== Array.isArray(right)) {
      differences.push(path);
      return;
    }
    const keys = [...new Set([...Object.keys(left), ...Object.keys(right)])].sort();
    for (const key of keys) {
      const next = Array.isArray(left) ? `${path}[${key}]` : `${path}[${JSON.stringify(key)}]`;
      if (!Object.hasOwn(left, key) || !Object.hasOwn(right, key)) differences.push(next);
      else compare(left[key], right[key], next);
    }
  }
  compare(a, b, '$');
  return { same: differences.length === 0, differences };
}

function namedError(name, message) {
  return Object.assign(new Error(message), { name });
}

function uniqueNamed(matches, name) {
  if (matches.length === 0) throw namedError('ProjectTargetNotFoundError', `Cible absente : ${name}`);
  if (matches.length > 1) throw namedError('ProjectTargetAmbiguousError', `Cible ambiguë : ${name}`);
  return matches[0];
}

export function fieldAudio(project, mbahPath, target, { view = null } = {}) {
  if (Object.hasOwn(target, 'story')) {
    const matches = [];
    function visit(entries) {
      for (const entry of entries) {
        if (entry.type === 'story' && entry.name === target.story) matches.push(entry);
        visit(entry.children ?? []);
      }
    }
    visit(project.rootEntries ?? []);
    const ref = uniqueNamed(matches, target.story).audio;
    return ref ? mediaFile(mbahPath, ref) : null;
  }
  if (!view) throw namedError('ProjectGraphViewRequiredError', 'fieldAudio : vue readGraphView obligatoire');
  const stage = uniqueNamed(view.stages.filter(stage => stage.name?.value === target.stage), target.stage);
  const ref = stage.audio?.assetRef;
  if (!ref) return null;
  const binding = project.authoring.mediaBindings.find(binding => binding.assetRef === ref);
  if (!binding?.path) throw namedError('ProjectMediaBindingNotFoundError', `Liaison absente : ${ref}`);
  return mediaFile(mbahPath, binding.path);
}

// src/store/projectIO.js::recipeFileField et readProjectFromPath appliquent
// mapAudioRecipePaths (src/store/audioRecipes.js) à la clé produit ET aux sources.
// src/store/projectMediaPaths.js::fromProjectRelativeMediaPath ne résout que
// ./ et ../ contre le dossier du .mbah ; un absolu reste intact.
function recipePath(mbahPath, path) {
  return path.startsWith('./') || path.startsWith('../') ? mediaFile(mbahPath, path) : path;
}

export function storyAudios(project, mbahPath) {
  const stories = [];
  function visit(entries) {
    for (const entry of entries) {
      if (entry.type === 'story') stories.push({
        id: entry.id, name: entry.name, path: entry.audio ? mediaFile(mbahPath, entry.audio) : null,
      });
      visit(entry.children ?? []);
    }
  }
  visit(project.rootEntries ?? []);
  return stories;
}

export function recipeProducts(project, mbahPath) {
  return Object.keys(project.audioRecipes ?? {}).map(path => recipePath(mbahPath, path));
}

// src/store/projectIO.js::saveProjectInner et saveProjectAs relativisent ces
// chemins avec toProjectRelativeMediaPath ; même résolution que recipePath.
export function libraryPaths(project, mbahPath) {
  return (project.mediaLibraryPaths ?? []).map(path => recipePath(mbahPath, path));
}

export function isUnder(path, dir) {
  const parent = pathKey(dir).replace(/\/+$/, '');
  return pathKey(path).startsWith(`${parent}/`);
}

// Positions et durées : { frames, seconds }, avec timelineRate de la recette.
// Les valeurs optionnelles absentes restent absentes (pas de défaut inventé).
export function recipeOf(project, mbahPath, productPath) {
  const key = pathKey(recipePath(mbahPath, productPath));
  const entry = Object.entries(project.audioRecipes ?? {})
    .find(([product]) => pathKey(recipePath(mbahPath, product)) === key);
  if (!entry) return null;
  const recipe = entry[1];
  const sources = (recipe.sources ?? []).map(({ id, path }) => {
    const resolved = recipePath(mbahPath, path);
    return { id, path: resolved, exists: existsSync(resolved) };
  });
  const tracks = recipe.tracks ?? [];
  const position = frames => frames === undefined ? undefined : { frames, seconds: frames / recipe.timelineRate };
  const blocks = tracks.flatMap(track => (track.blocks ?? []).map(block => ({
    track: track.id,
    sourceId: block.sourceId,
    sourcePath: sources.find(source => source.id === block.sourceId)?.path,
    in: position(block.in), out: position(block.out), at: position(block.at),
    gainDb: block.gainDb,
    fadeIn: position(block.fadeIn), fadeOut: position(block.fadeOut), crossfadeIn: position(block.crossfadeIn),
  })));
  return { recipe, tracks, blocks, sources };
}
