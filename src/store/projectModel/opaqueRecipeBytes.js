// JSON.parse perd la graphie des nombres et des chaînes des versions futures.
// La recette opaque garde sa valeur brute, même lorsque sa clé (le produit) bouge.
import { audioRecipePathMapping, hasOpaqueAudioRecipes, isAudioRecipeTable, readAudioRecipe } from '../audioRecipes.js';

const readTables = new WeakMap();
const readArrays = new WeakMap();
let activeEntries = new Map();
let activeTable;

let reportLoss = (path) => {
  import('../../utils/logger.js')
    .then(({ logger }) => logger.error('project:opaque-recipe-bytes-lost', path))
    .catch(() => {});
};

// Garde-fou : une entrée illisible dont les octets ne sont pas retrouvés est
// perdue. Journal d'erreur, jamais de refus d'écriture (il bloquerait l'enregistrement
// automatique). Les tests remplacent ce rapporteur pour échouer franchement.
export function setOpaqueRecipeLossReporter(reporter) {
  const previous = reportLoss;
  if (reporter) reportLoss = reporter;
  return previous;
}

function canonicalText(value) {
  const sorted = (item) => {
    if (Array.isArray(item)) return item.map(sorted);
    if (item === null || typeof item !== 'object') return item;
    return Object.fromEntries(Object.keys(item).sort().map((key) => [key, sorted(item[key])]));
  };
  return String(JSON.stringify(sorted(value)));
}

function jsonValueEnd(text, start) {
  const first = text[start];
  if (first === '{' || first === '[') {
    const token = /"(?:[^"\\]|\\[\s\S])*"|[{}\[\]]/g;
    token.lastIndex = start;
    let depth = 0;
    for (let match = token.exec(text); match; match = token.exec(text)) {
      if (match[0] === '{' || match[0] === '[') depth += 1;
      if (match[0] === '}' || match[0] === ']') depth -= 1;
      if (depth === 0) return token.lastIndex;
    }
  }
  const token = /"(?:[^"\\]|\\[\s\S])*"|[^\s,}\]]+/y;
  token.lastIndex = start;
  token.exec(text);
  return token.lastIndex;
}

function* objectFields(text, start) {
  const spaces = /\s*/y;
  function skipSpace(offset) {
    spaces.lastIndex = offset;
    spaces.exec(text);
    return spaces.lastIndex;
  }
  let keyStart = skipSpace(start + 1);
  while (text[keyStart] === '"') {
    const keyEnd = jsonValueEnd(text, keyStart);
    const valueStart = skipSpace(skipSpace(keyEnd) + 1);
    const valueEnd = jsonValueEnd(text, valueStart);
    yield [JSON.parse(text.slice(keyStart, keyEnd)), valueStart, valueEnd];
    keyStart = skipSpace(skipSpace(valueEnd) + 1);
  }
}

function tableSpan(text) {
  const root = text.search(/\S/);
  let span = null;
  for (const [key, start, end] of objectFields(text, root)) {
    if (key === 'audioRecipes') span = [start, end];
  }
  return span;
}

function recipeTableFields(text) {
  const span = tableSpan(text);
  return span && text[span[0]] === '{' ? objectFields(text, span[0]) : [];
}

/** Applies `mapText` to the JSON text of each recipe this version can read; every other byte is kept. */
export function mapKnownRecipeText(text, recipes, mapText) {
  if (!isAudioRecipeTable(recipes)) return text;
  let previous = 0;
  const chunks = [];
  for (const [path, start, end] of recipeTableFields(text)) {
    if (!readAudioRecipe(recipes[path])) continue;
    chunks.push(text.slice(previous, start), mapText(text.slice(start, end)));
    previous = end;
  }
  chunks.push(text.slice(previous));
  return chunks.join('');
}

export function rememberOpaqueRecipeBytes(text, recipes) {
  if (!hasOpaqueAudioRecipes(recipes)) return;
  if (!isAudioRecipeTable(recipes)) {
    const span = tableSpan(text);
    if (Array.isArray(recipes) && span) {
      const bytes = text.slice(...span);
      const fingerprint = canonicalText(recipes);
      if (matchesFingerprint(bytes, fingerprint)) readArrays.set(recipes, { bytes, fingerprint });
    }
    return;
  }
  const entries = new Map();
  for (const [path, start, end] of recipeTableFields(text)) {
    if (readAudioRecipe(recipes[path])) continue;
    // JSON.parse retient la dernière occurrence d'une clé, quelle que soit
    // la valeur ou l'égalité des empreintes.
    entries.set(path, text.slice(start, end));
  }
  for (const [path, bytes] of entries) {
    const fingerprint = canonicalText(recipes[path]);
    if (matchesFingerprint(bytes, fingerprint)) entries.set(path, { bytes, fingerprint });
    else entries.delete(path);
  }
  readTables.set(recipes, entries);
}

function matchesFingerprint(bytes, fingerprint) {
  try { return canonicalText(JSON.parse(bytes)) === fingerprint; } catch { return false; }
}

// Seule l'installation dans l'éditeur rend les octets disponibles aux clones.
export function prepareOpaqueRecipeActivation(text, fileRecipes, recipes) {
  const entries = readTables.get(fileRecipes);
  const mapping = audioRecipePathMapping(recipes);
  const resolved = entries ? new Map(Object.keys(recipes).flatMap((path) => {
    const entry = entries.get(mapping ? mapping.sourcePaths.get(path) : path);
    return entry ? [[path, entry]] : [];
  })) : new Map();
  const span = hasOpaqueAudioRecipes(recipes) && !isAudioRecipeTable(recipes) && tableSpan(text);
  const fingerprint = span && canonicalText(recipes);
  const bytes = span && text.slice(...span);
  const whole = span && matchesFingerprint(bytes, fingerprint) ? { bytes, fingerprint } : undefined;
  return () => {
    activeEntries = resolved;
    activeTable = whole;
  };
}

// Pour les tests : repart d'une table de contenu vide.
export function resetOpaqueRecipeContentForTests() {
  activeEntries = new Map();
  activeTable = undefined;
}

function bytesForEntry(table, path, recipe) {
  let mapping = audioRecipePathMapping(table);
  while (mapping) {
    path = mapping.sourcePaths ? mapping.sourcePaths.get(path) : path;
    table = mapping.source;
    mapping = audioRecipePathMapping(table);
  }
  const entries = readTables.get(table) ?? activeEntries;
  const entry = entries.get(path);
  return entry?.fingerprint === canonicalText(recipe) ? entry.bytes : undefined;
}

export function restoreOpaqueRecipeBytes(text, recipes) {
  if (recipes === undefined) return text;
  if (!isAudioRecipeTable(recipes)) {
    const entry = readArrays.get(recipes) ?? activeTable;
    const bytes = entry?.fingerprint === canonicalText(recipes) ? entry.bytes : undefined;
    const span = tableSpan(text);
    if (bytes === undefined || !span) {
      reportLoss('audioRecipes');
      return text;
    }
    return text.slice(0, span[0]) + bytes + text.slice(span[1]);
  }
  const raw = new Map();
  for (const [path, recipe] of Object.entries(recipes)) {
    if (readAudioRecipe(recipe)) continue;
    const bytes = bytesForEntry(recipes, path, recipe);
    if (bytes === undefined) reportLoss(path);
    else raw.set(path, bytes);
  }
  if (raw.size === 0) return text;
  let previous = 0;
  const chunks = [];
  for (const [path, start, end] of recipeTableFields(text)) {
    if (!raw.has(path)) continue;
    chunks.push(text.slice(previous, start), raw.get(path));
    previous = end;
  }
  chunks.push(text.slice(previous));
  return chunks.join('');
}
