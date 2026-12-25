// Instances de l'application : catalogue (noms, mots-clés, manifeste chargés à la demande)
// et voie des fichiers de pictogrammes branchée sur Tauri. Ce module n'est importé que
// par la bibliothèque et l'affectation, elles-mêmes chargées à l'ouverture de la fenêtre.
import i18n from '../i18n/index.js';
import { createPictogramCatalog, isPictogramKey, pictogramKeysForHash, pictogramUrl } from './catalog.js';
import { importPresentationError } from '../i18n/importPresentation.js';
import { TEMP_IMAGES_DIR } from '../utils/tempDirs.js';
import { createProjectPictogramFiles, sha256Hex } from './projectPictogramFiles.js';
import { createSeriesNeighbours, createSuggestionIndex, suggestionLanguage, suggestPictograms, titleLanguage } from './suggestions.js';

const NO_SUGGESTION = Object.freeze({ candidates: Object.freeze([]), reliableKey: null });
const TITLES_PER_TURN = 40;

let catalog = null;
let files = null;
const suggestionIndexes = new Map();

export function appPictogramCatalog() {
  catalog ??= createPictogramCatalog({ i18n });
  return catalog;
}

async function pluginFs() {
  return import('@tauri-apps/plugin-fs');
}

// Index du moteur pour une langue de données, construit une fois à la première demande.
function suggestionIndex(language) {
  if (!suggestionIndexes.has(language)) {
    const source = appPictogramCatalog();
    const promise = Promise.all([
      source.ensureRules(), source.ensureManifest(), source.ensureNameData(language), source.ensureKeywords(language),
    ]).then(([rules, manifest, names, keywords]) => createSuggestionIndex({ rules, manifest, names, keywords, language }));
    promise.catch(() => { if (suggestionIndexes.get(language) === promise) suggestionIndexes.delete(language); });
    suggestionIndexes.set(language, promise);
  }
  return suggestionIndexes.get(language);
}

// Langue de lecture d'un titre : celle du pack si elle est déclarée, sinon celle du titre lui-même.
async function readingLanguage(title, packLanguage, language) {
  if (String(packLanguage ?? '').trim()) return language;
  return titleLanguage(await appPictogramCatalog().ensureRules(), title, language);
}

/**
 * Suggestions d'un titre (`{ title, neighbours, packLanguage }`) pour la langue de
 * l'interface `uiLanguage` : la langue du pack prime si elle est connue ; inconnue, rien. Sans
 * langue de pack, un titre manifestement écrit dans une autre langue se lit dans la sienne.
 */
export async function appPictogramSuggestions({ title, neighbours = [], packLanguage = '' } = {}, uiLanguage) {
  const language = suggestionLanguage({ packLanguage, uiLanguage });
  if (!language || !String(title ?? '').trim()) return { candidates: [], reliableKey: null };
  const index = await suggestionIndex(await readingLanguage(title, packLanguage, language));
  return suggestPictograms(index, { title, neighbours });
}

/**
 * Suggestions de toute une liste d'import, dans l'ordre de `titles`. `context` : titres chargés de
 * la source, figés, qui servent de voisins à chacun. La main est rendue régulièrement :
 * un flux de plusieurs centaines d'épisodes ne fige pas la fenêtre.
 */
export async function appPictogramListSuggestions({ titles, context = titles, packLanguage = '' }, uiLanguage) {
  const language = suggestionLanguage({ packLanguage, uiLanguage });
  if (!language) return titles.map(() => NO_SUGGESTION);
  const prepared = new Map();
  const results = [];
  for (const [position, title] of titles.entries()) {
    if (position > 0 && position % TITLES_PER_TURN === 0) await new Promise((resolve) => { setTimeout(resolve); });
    const reading = await readingLanguage(title, packLanguage, language);
    if (!prepared.has(reading)) {
      const index = await suggestionIndex(reading);
      prepared.set(reading, { index, neighbours: createSeriesNeighbours(index, context) });
    }
    const { index, neighbours } = prepared.get(reading);
    results.push(suggestPictograms(index, { title, neighbours }));
  }
  return results;
}

/**
 * Dessins du catalogue dont le PNG a exactement les octets du fichier donné (image actuelle
 * d'un champ) ; liste vide si le fichier est illisible, retouché ou étranger au catalogue.
 */
export async function appRecognizePictogram(path) {
  if (!path) return [];
  try {
    const bytes = await (await pluginFs()).readFile(path);
    const manifest = await appPictogramCatalog().ensureManifest();
    return pictogramKeysForHash(manifest, await sha256Hex(bytes));
  } catch {
    return [];
  }
}

async function expectedHash(key) {
  const manifest = await appPictogramCatalog().ensureManifest();
  return manifest?.pictogrammes?.[key]?.sha256 ?? null;
}

// Le PNG fini livré avec l'application, octet pour octet celui qui entre dans le projet.
async function loadCatalogBytes(key) {
  const response = await fetch(pictogramUrl(key));
  // eslint-disable-next-line i18next/no-literal-string -- diagnostic technique ; l'interface affiche media:pictograms.error.catalog.
  if (!response.ok) throw new Error(`pictogramme introuvable (${response.status})`);
  return new Uint8Array(await response.arrayBuffer());
}

/**
 * Jaquette du catalogue : le PNG vérifié du dessin est confié au moteur du catalogue
 * (`stageCover(path)`, le circuit du crayon), qui ne lit qu'un fichier. Une copie à nom unique
 * est écrite dans le cache des images temporaires puis retirée aussitôt lue : elle n'est
 * jamais montrée ni désignée par quoi que ce soit. Aucun projet n'est touché.
 */
export async function appStagePictogramCover(key, stageCover) {
  if (!isPictogramKey(key)) throw importPresentationError('media:pictograms.error.write');
  const [hash, bytes] = await Promise.all([expectedHash(key), loadCatalogBytes(key)]);
  if (!hash || (await sha256Hex(bytes)) !== hash) throw importPresentationError('media:pictograms.error.catalog');
  const fs = await pluginFs();
  const { appCacheDir, join } = await import('@tauri-apps/api/path');
  const directory = await join(await appCacheDir(), TEMP_IMAGES_DIR);
  await fs.mkdir(directory, { recursive: true });
  // eslint-disable-next-line i18next/no-literal-string -- nom de fichier technique, jamais affiché
  const path = await join(directory, `picto-cover-${key}-${crypto.randomUUID()}.png`);
  await fs.writeFile(path, bytes, { createNew: true });
  try {
    return await stageCover(path);
  } finally {
    await fs.remove(path).catch(() => {});
  }
}

export function appProjectPictogramFiles() {
  files ??= createProjectPictogramFiles({
    expectedHash,
    loadCatalogBytes,
    fs: {
      async join(...parts) { return (await import('@tauri-apps/api/path')).join(...parts); },
      async mkdir(path, options) { return (await pluginFs()).mkdir(path, options); },
      async writeFile(path, bytes, options) { return (await pluginFs()).writeFile(path, bytes, options); },
      async readFile(path) { return (await pluginFs()).readFile(path); },
      async remove(path) { return (await pluginFs()).remove(path); },
    },
  });
  return files;
}
