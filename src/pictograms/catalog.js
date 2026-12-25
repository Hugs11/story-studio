// Catalogue des pictogrammes : chargé à la demande, jamais au démarrage.
//
// Les noms visibles vivent dans l'espace i18n `pictograms` (clés `name.<clé>`, une par dessin,
// générées depuis CLDR par scripts/pictograms/names.mjs). `src/i18n/index.js` ne les importe pas :
// la première demande (bibliothèque, lot ou import) charge la langue courante et l'ajoute à
// i18next. Les mots-clés de recherche et le manifeste (empreintes des PNG) sont des données,
// chargées de la même façon. Les PNG finis sont servis depuis `public/pictograms/`.
import { pseudoResources } from '../i18n/pseudo.js';

export const PICTOGRAM_NAMESPACE = 'pictograms';
export const PICTOGRAM_LANGUAGES = Object.freeze(['fr', 'en', 'it']);
const KEY_PATTERN = /^[0-9a-f]{4,6}(?:-[0-9a-f]{4,6})*$/;

export const DEFAULT_PICTOGRAM_LOADERS = Object.freeze({
  names: {
    fr: () => import('../locales/fr/pictograms.json'),
    en: () => import('../locales/en/pictograms.json'),
    it: () => import('../locales/it/pictograms.json'),
  },
  keywords: {
    fr: () => import('./keywords/fr.json'),
    en: () => import('./keywords/en.json'),
    it: () => import('./keywords/it.json'),
  },
  manifest: () => import('./manifest.json'),
  rules: () => import('./suggestionRules.json'),
  youngOrder: () => import('./youngOrder.json'),
});

export function isPictogramKey(key) {
  return typeof key === 'string' && KEY_PATTERN.test(key);
}

// Nom visible d'un dessin ; la famille `pictograms:name.` est déclarée par le registre généré.
export function pictogramName(t, key) {
  return t(`pictograms:name.${key}`);
}

// Fichier PNG fini, identique octet pour octet à celui qui sera copié dans un projet.
export function pictogramUrl(key) {
  if (!isPictogramKey(key)) throw new Error('clé de pictogramme invalide');
  return `/pictograms/picto-${key}.png`;
}

// Dessins dont le PNG fini a exactement cette empreinte. Plusieurs clés peuvent partager un
// rendu identique : la liste les rend toutes, sans inventer l'identité d'origine.
export function pictogramKeysForHash(manifest, hash) {
  if (!hash) return [];
  return Object.entries(manifest?.pictogrammes ?? {})
    .filter(([, item]) => item?.sha256 === hash)
    .map(([key]) => key)
    .sort();
}

// Clés de rendu identique ramenées à une clé de référence : deux d'entre elles montrent le même
// dessin (doublons d'un lot, image déjà en place).
export function sharedDrawingAliases(manifest) {
  const first = new Map();
  const aliases = {};
  for (const key of Object.keys(manifest?.pictogrammes ?? {}).sort()) {
    const hash = manifest.pictogrammes[key]?.sha256;
    if (!hash) continue;
    if (first.has(hash)) aliases[key] = first.get(hash);
    else first.set(hash, key);
  }
  return aliases;
}

function moduleValue(module) {
  return module?.default ?? module;
}

// Langue des données : la pseudo-langue de développement dérive du français, une langue
// inconnue retombe sur l'anglais comme `fallbackLng`.
export function pictogramDataLanguage(language) {
  if (language === 'pseudo') return 'fr';
  return PICTOGRAM_LANGUAGES.includes(language) ? language : 'en';
}

export function createPictogramCatalog({ i18n, loaders = DEFAULT_PICTOGRAM_LOADERS } = {}) {
  if (!i18n) throw new Error('instance i18n requise');
  const pending = {
    names: new Map(), nameData: new Map(), keywords: new Map(), manifest: new Map(), rules: new Map(),
  };

  // Une seule promesse par ressource ; un échec est oublié pour permettre une nouvelle tentative.
  function once(cache, id, load) {
    if (!cache.has(id)) {
      const promise = Promise.resolve().then(load);
      cache.set(id, promise);
      promise.catch(() => { if (cache.get(id) === promise) cache.delete(id); });
    }
    return cache.get(id);
  }

  // Noms bruts d'une langue de données (`{ 'name.<clé>': nom }`), pour la recherche ou le
  // moteur de suggestion, qui peut travailler dans la langue du pack plutôt que l'interface.
  function ensureNameData(language = i18n.language) {
    const dataLanguage = pictogramDataLanguage(language);
    return once(pending.nameData, dataLanguage, async () => moduleValue(await loaders.names[dataLanguage]()));
  }

  async function ensureNames(language = i18n.language) {
    if (i18n.hasResourceBundle(language, PICTOGRAM_NAMESPACE)) return;
    await once(pending.names, language, async () => {
      const source = await ensureNameData(language);
      const bundle = language === 'pseudo' ? pseudoResources(source) : source;
      if (!i18n.hasResourceBundle(language, PICTOGRAM_NAMESPACE)) {
        i18n.addResourceBundle(language, PICTOGRAM_NAMESPACE, bundle, false, false);
      }
    });
  }

  function ensureKeywords(language = i18n.language) {
    const dataLanguage = pictogramDataLanguage(language);
    return once(pending.keywords, dataLanguage, async () => moduleValue(await loaders.keywords[dataLanguage]()));
  }

  function ensureManifest() {
    return once(pending.manifest, 'manifest', async () => moduleValue(await loaders.manifest()));
  }

  // Règles du moteur de suggestion et ordre « jeune public » : données versionnées.
  function ensureRules() {
    return once(pending.rules, 'rules', async () => moduleValue(await loaders.rules()));
  }

  function ensureYoungOrder() {
    return once(pending.rules, 'youngOrder', async () => moduleValue(await loaders.youngOrder()));
  }

  return { ensureNames, ensureNameData, ensureKeywords, ensureManifest, ensureRules, ensureYoungOrder };
}
