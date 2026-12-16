import { invokeAudioSource } from './audioSourceRequest.js';
import { pathKey } from '../utils/fileUtils.js';
import { invoke } from '@tauri-apps/api/core';

export const AUDIO_RECIPE_VERSION = 1;

// Champs du format v1. Une version publiée garde son propre lecteur.
const V1_KEYS = {
  recipe: ['version', 'timelineRate', 'renderProfile', 'length', 'sources', 'backups', 'tracks', 'markers'],
  source: ['id', 'path', 'stream', 'nativeRate', 'channels', 'nativeLength', 'length', 'identity', 'decode'],
  identity: ['sha256', 'quickKey'],
  quickKey: ['size', 'modifiedMs', 'createdMs', 'edgesSha256'],
  decode: ['ffmpeg', 'decoder', 'profile', 'positionMarkers'],
  ffmpeg: ['version', 'sha256'],
  track: ['id', 'gainDb', 'followTime', 'blocks'],
  block: ['id', 'sourceId', 'in', 'out', 'at', 'gainDb', 'fadeIn', 'fadeOut', 'fadeInSkip', 'fadeOutSkip', 'crossfadeIn'],
};

export function isAudioRecipeTable(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function audioRecipeProductPaths(audioRecipes) {
  return isAudioRecipeTable(audioRecipes) ? Object.keys(audioRecipes) : [];
}

export function hasAudioRecipes(audioRecipes) {
  return isAudioRecipeTable(audioRecipes) ? Object.keys(audioRecipes).length > 0 : audioRecipes !== undefined;
}

function hasOnlyKeys(value, keys) {
  return isAudioRecipeTable(value) && Object.keys(value).every((key) => keys.includes(key));
}

const isUint = (value) => Number.isSafeInteger(value) && value >= 0;
const isText = (value) => typeof value === 'string';
const isSha = (value) => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
const isOptionalMs = (value) => value === null || value === undefined || Number.isSafeInteger(value);
const isOptionalGain = (value) => value === undefined || (typeof value === 'number' && value >= -120 && value <= 24);
const isOptionalUint = (value) => value === undefined || isUint(value);

function optionalList(value, test) {
  return value === undefined || (Array.isArray(value) && value.every(test));
}

// Même décision que `Recipe::from_json` côté Rust pour la forme : champs requis,
// types, aucun champ inconnu. Les règles de cohérence (chevauchements, bornes)
// restent vérifiées par Rust ; un cas qu'il refuse suspend de toute façon le nettoyage.
function isQuickKey(value) {
  return hasOnlyKeys(value, V1_KEYS.quickKey) && isUint(value.size) && isOptionalMs(value.modifiedMs)
    && isOptionalMs(value.createdMs) && isSha(value.edgesSha256);
}

function isDecode(value) {
  return hasOnlyKeys(value, V1_KEYS.decode) && hasOnlyKeys(value.ffmpeg, V1_KEYS.ffmpeg)
    && isText(value.ffmpeg.version) && isSha(value.ffmpeg.sha256)
    && isText(value.decoder) && isText(value.profile)
    && Array.isArray(value.positionMarkers) && value.positionMarkers.length === 4
    && value.positionMarkers.every((marker) => marker === null || isUint(marker));
}

function isSource(source) {
  return hasOnlyKeys(source, V1_KEYS.source) && isText(source.id) && isSourcePath(source.path)
    && isOptionalUint(source.stream) && isUint(source.nativeRate) && isUint(source.channels)
    && isUint(source.nativeLength) && isUint(source.length)
    && hasOnlyKeys(source.identity, V1_KEYS.identity) && isSha(source.identity.sha256)
    && isQuickKey(source.identity.quickKey) && isDecode(source.decode);
}

function validRamp(length = 0, skip, duration) {
  return skip === undefined ? length <= duration : isUint(skip) && skip < length;
}

function isBlock(block) {
  return hasOnlyKeys(block, V1_KEYS.block) && isText(block.id) && isText(block.sourceId)
    && isUint(block.in) && isUint(block.out) && isUint(block.at) && isOptionalGain(block.gainDb)
    && isOptionalUint(block.fadeIn) && isOptionalUint(block.fadeOut) && isOptionalUint(block.crossfadeIn)
    && validRamp(block.fadeIn, block.fadeInSkip, block.out - block.in)
    && validRamp(block.fadeOut, block.fadeOutSkip, block.out - block.in)
    && Math.min(block.out - block.in, (block.fadeIn ?? 0) - (block.fadeInSkip ?? 0))
      + Math.min(block.out - block.in, (block.fadeOut ?? 0) - (block.fadeOutSkip ?? 0)) <= block.out - block.in;
}

function isTrack(track) {
  return hasOnlyKeys(track, V1_KEYS.track) && isText(track.id) && isOptionalGain(track.gainDb)
    && (track.followTime === undefined || typeof track.followTime === 'boolean')
    && optionalList(track.blocks, isBlock);
}

function migrateV1(recipe) {
  const supported = hasOnlyKeys(recipe, V1_KEYS.recipe)
    && recipe.timelineRate === 44100
    && recipe.renderProfile === 'v1'
    && isUint(recipe.length)
    && optionalList(recipe.backups, isSourcePath)
    && optionalList(recipe.sources, isSource)
    && optionalList(recipe.tracks, isTrack)
    && optionalList(recipe.markers, isUint)
    && (recipe.markers ?? []).every((marker, index, all) => index === 0 || marker > all[index - 1]);
  return supported ? recipe : null;
}

export function readAudioRecipe(recipe) {
  switch (recipe?.version) {
    case AUDIO_RECIPE_VERSION: return migrateV1(recipe);
    default: return null;
  }
}

export function hasOpaqueAudioRecipes(audioRecipes) {
  return isAudioRecipeTable(audioRecipes)
    ? Object.values(audioRecipes).some((recipe) => !readAudioRecipe(recipe))
    : audioRecipes !== undefined;
}

function recipeDependencies(recipe) {
  const known = readAudioRecipe(recipe);
  return [...(known?.sources ?? []).map((source) => source.path), ...(known?.backups ?? [])]
    .filter(isSourcePath);
}

export function recipeSourceIdentities(audioRecipes) {
  const identities = new Map();
  for (const recipe of Object.values(isAudioRecipeTable(audioRecipes) ? audioRecipes : {})) {
    for (const { path, identity } of readAudioRecipe(recipe)?.sources ?? []) {
      if (!isSourcePath(path) || !/^[0-9a-f]{64}$/.test(identity?.sha256) || !Number.isSafeInteger(identity.quickKey?.size)) continue;
      const key = pathKey(path);
      const byHash = identities.get(key) ?? new Map();
      byHash.set(identity.sha256, { sha256: identity.sha256, size: identity.quickKey.size });
      identities.set(key, byHash);
    }
  }
  return identities;
}

export function inspectAudioRecipeSource(id, path, stream = 0, options = {}) {
  return options.signal
    ? invokeAudioSource(invoke, 'audio_workshop_inspect_source', { id, path, stream }, options)
    : invoke('audio_workshop_inspect_source', { id, path, stream });
}

export function checkAudioRecipeSource(source, options = {}) {
  return options.signal
    ? invokeAudioSource(invoke, 'audio_workshop_check_source', { source }, options)
    : invoke('audio_workshop_check_source', { source });
}

function isSourcePath(path) {
  return typeof path === 'string' && path.trim().length > 0;
}

// Tous les montages connus protègent leurs sources, même sans emploi dans un
// champ. Les produits permettent aussi au dialogue d'expliquer cette protection.
export function recipeSourceProducts(audioRecipes, liveProductPaths = audioRecipeProductPaths(audioRecipes)) {
  const sources = new Map();
  if (!isAudioRecipeTable(audioRecipes)) return sources;
  const live = new Set([...liveProductPaths].map(pathKey));
  for (const [product, recipe] of Object.entries(audioRecipes)) {
    if (!live.has(pathKey(product))) continue;
    for (const path of recipeDependencies(recipe)) {
      const key = pathKey(path);
      const entry = sources.get(key) ?? { path, products: [] };
      if (!entry.products.includes(product)) entry.products.push(product);
      sources.set(key, entry);
    }
  }
  return sources;
}

export function recipeProtectedSources(audioRecipes, liveProductPaths = audioRecipeProductPaths(audioRecipes)) {
  return new Set([...recipeSourceProducts(audioRecipes, liveProductPaths).values()].map(({ path }) => path));
}

export function audioRecipePaths(audioRecipes) {
  const products = audioRecipeProductPaths(audioRecipes).filter(isSourcePath);
  return [...new Set([...products, ...recipeProtectedSources(audioRecipes, products)])];
}

const mappedRecipeTables = new WeakMap();

export function audioRecipePathMapping(table) {
  return mappedRecipeTables.get(table);
}

export function mapAudioRecipePaths(audioRecipes = {}, mapPath) {
  if (!isAudioRecipeTable(audioRecipes)) return audioRecipes;
  const entries = Object.entries(audioRecipes);
  const destinations = new Map(entries.map(([path]) => [path, mapPath(path)]));
  // Les clés déjà en place ont priorité. Un retour à l'ancienne clé peut à
  // son tour bloquer un déplacement, d'où la vérification jusqu'à stabilité.
  let collision;
  do {
    collision = false;
    const occupied = new Set(entries.filter(([path]) => destinations.get(path) === path).map(([path]) => pathKey(path)));
    for (const [path, destination] of destinations) {
      if (path === destination) continue;
      const key = pathKey(destination);
      if (occupied.has(key)) {
        destinations.set(path, path);
        collision = true;
      } else {
        occupied.add(key);
      }
    }
  } while (collision);

  let changed = false;
  const mapped = entries.map(([path, recipe]) => {
    const destination = destinations.get(path);
    const known = readAudioRecipe(recipe);
    const sources = known?.sources ?? [];
    const nextSources = sources.map((source) => {
      if (!isSourcePath(source?.path)) return source;
      const nextPath = mapPath(source.path);
      return nextPath === source.path ? source : { ...source, path: nextPath };
    });
    const sourcesChanged = nextSources.some((source, index) => source !== sources[index]);
    const backups = known?.backups ?? [];
    const nextBackups = backups.map(mapPath);
    const backupsChanged = nextBackups.some((backup, index) => backup !== backups[index]);
    changed ||= sourcesChanged || backupsChanged || destination !== path;
    return [destination, sourcesChanged || backupsChanged ? {
      ...recipe,
      ...(sourcesChanged ? { sources: nextSources } : {}),
      ...(backupsChanged ? { backups: nextBackups } : {}),
    } : recipe];
  });
  if (!changed) return audioRecipes;
  const table = Object.fromEntries(mapped);
  mappedRecipeTables.set(table, {
    source: audioRecipes,
    sourcePaths: new Map([...destinations].map(([path, destination]) => [destination, path])),
  });
  return table;
}

export function dropAudioRecipes(audioRecipes = {}, droppedKeys) {
  if (!isAudioRecipeTable(audioRecipes)) return audioRecipes;
  const entries = Object.entries(audioRecipes);
  const kept = entries.filter(([path, recipe]) => !droppedKeys.has(pathKey(path)) || !readAudioRecipe(recipe));
  if (kept.length === entries.length) return audioRecipes;
  const table = Object.fromEntries(kept);
  mappedRecipeTables.set(table, { source: audioRecipes });
  return table;
}
