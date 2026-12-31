// Données de la bibliothèque : ordre d'affichage et recherche libre, sans état ni rendu.
//
// La recherche porte sur le nom visible et les mots-clés CLDR de la langue de
// l'interface ; elle ignore casse, accents et ligatures, et chaque mot saisi doit
// commencer un mot du dessin (« lou » retrouve le loup, « chateau » le château).
// C'est une recherche, pas une suggestion : elle ne présélectionne rien.

import { normalizedSet, splitWords as words, wordVariants } from './suggestions.js';

export { normalizeSearchText } from './suggestions.js';

// Ordre d'affichage sans recherche : d'abord l'ordre « jeune public » (`youngOrder.json`,
// ce qu'un enfant de 3 à 8 ans reconnaît), puis les autres dessins par famille, celles
// qui illustrent le plus souvent une histoire d'abord (animaux, nourriture, lieux,
// activités, objets), puis personnes, visages, symboles et drapeaux ; ordre des clés dans
// chaque famille. L'ordre CLDR, qui commence par les visages (crâne, ogre, diable…),
// donnait une première page peu parlante.
export const PICTOGRAM_GROUP_ORDER = Object.freeze([
  'animals-nature', 'food-drink', 'travel-places', 'activities', 'objects',
  'people-body', 'smileys-emotion', 'symbols', 'flags',
]);

// Familles proposées comme thèmes, dans l'ordre d'affichage.
export const PICTOGRAM_THEMES = Object.freeze([
  'animals-nature', 'people-body', 'smileys-emotion', 'food-drink', 'travel-places',
  'activities', 'objects', 'symbols', 'flags',
]);

/**
 * `manifest` : manifeste des dessins ; `keywords` : mots-clés de la langue ; `nameOf(key)` : nom
 * visible ; `leading` : clés à placer d'abord, dans cet ordre (ordre « jeune public »).
 */
export function buildPictogramEntries({ manifest, keywords = {}, nameOf, leading = [] }) {
  const rank = new Map(PICTOGRAM_GROUP_ORDER.map((group, index) => [group, index]));
  const lead = new Map();
  for (const key of leading) if (!lead.has(key)) lead.set(key, lead.size);
  const leadRank = (key) => lead.get(key) ?? Number.MAX_SAFE_INTEGER;
  return Object.entries(manifest?.pictogrammes ?? {})
    .map(([key, item]) => {
      const name = nameOf(key);
      return {
        key,
        group: item.groupe,
        name,
        nameWords: words(name),
        searchWords: [...new Set([...words(name), ...(keywords[key] ?? []).flatMap(words)])],
      };
    })
    .sort((a, b) => (leadRank(a.key) - leadRank(b.key))
      || ((rank.get(a.group) ?? rank.size) - (rank.get(b.group) ?? rank.size))
      || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
}

function matchesAll(tokens, list) {
  return tokens.every((token) => list.some((word) => word.startsWith(token)));
}

// Exact names lead, with and without stopwords. Keep the original order within each tier.
export function searchPictograms(entries, query, languageRules) {
  const tokens = words(query);
  if (tokens.length === 0) return entries;
  const joined = tokens.join(' ');
  const stopwords = normalizedSet(languageRules?.stopwords);
  const content = tokens.filter(token => !stopwords.has(token));
  const stripped = content.join(' ');
  const removedStopwords = content.length > 0 && content.length < tokens.length;
  const variants = content.map(token => wordVariants(token, languageRules?.singular));
  const expanded = removedStopwords || variants.some(forms => forms.length > 1);
  const matchesVariants = list => variants.every(forms => forms.some(form => list.some(word => word.startsWith(form))));
  const scored = [];
  for (const entry of entries) {
    const literal = matchesAll(tokens, entry.searchWords);
    if (!literal && !(expanded && matchesVariants(entry.searchWords))) continue;
    const name = entry.nameWords.join(' ');
    let score;
    if (literal) {
      if (name.startsWith(joined)) score = 1;
      else score = matchesAll(tokens, entry.nameWords) ? 2 : 3;
    } else {
      const exact = entry.nameWords.length === variants.length && variants.every((forms, i) => forms.includes(entry.nameWords[i]));
      score = exact ? 4 : matchesVariants(entry.nameWords) ? 5 : 6;
    }
    let tier = 2;
    if (name === joined) tier = 0;
    else if (removedStopwords) {
      if (name === stripped) tier = 1;
      else if (!matchesAll(content, entry.searchWords)) tier = 4;
      else if (!content.every(word => entry.searchWords.includes(word))) tier = 3;
    }
    scored.push({ entry, tier, score });
  }
  return scored.sort((a, b) => a.tier - b.tier || a.score - b.score).map(({ entry }) => entry);
}

export const LIBRARY_TABS = Object.freeze({ ALL: 'all', FAVORITES: 'favorites', RECENTS: 'recents' });

/**
 * Dessins affichés par la fenêtre, sans état ni rendu. Onglet Tous : suggestions du titre en
 * tête (dans leur ordre), puis l'ordre des entrées ; Favoris et Récents : leur propre ordre,
 * les dessins retirés du catalogue ignorés. Puis le thème, puis la recherche (ordre stable).
 */
export function libraryView(entries, {
  tab = LIBRARY_TABS.ALL, theme = null, query = '', languageRules, suggestions = [], favorites = [], recents = [],
} = {}) {
  const byKey = new Map(entries.map((entry) => [entry.key, entry]));
  const pick = (keys) => [...new Set(keys)].map((key) => byKey.get(key)).filter(Boolean);
  let pool;
  if (tab === LIBRARY_TABS.FAVORITES) pool = pick(favorites);
  else if (tab === LIBRARY_TABS.RECENTS) pool = pick(recents);
  else {
    const first = pick(suggestions);
    const lead = new Set(first.map((entry) => entry.key));
    pool = [...first, ...entries.filter((entry) => !lead.has(entry.key))];
  }
  if (theme) pool = pool.filter((entry) => entry.group === theme);
  return searchPictograms(pool, query, languageRules);
}

/** Nombre de clés (favoris…) qui désignent un dessin présent dans le catalogue chargé. */
export function presentPictogramCount(entries, keys) {
  if (!entries) return 0;
  const known = new Set(entries.map((entry) => entry.key));
  return new Set((keys ?? []).filter((key) => known.has(key))).size;
}
