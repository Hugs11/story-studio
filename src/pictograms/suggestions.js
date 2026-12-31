// Moteur de suggestion de pictogrammes à partir d'un titre : local, pur et déterministe.
//
// Deux niveaux, distingués partout :
// - une **correspondance fiable** autorise une proposition (présélection sur champ vide) :
//   expression du lexique relu (`suggestionRules.json`), nom complet d'un dessin, ou mot-clé
//   CLDR qui ne désigne qu'un seul dessin concret ;
// - une **piste** reste une simple suggestion manuelle : mot-clé partagé par plusieurs dessins,
//   nom d'un symbole ou d'un drapeau, sujet issu du seul préfixe de série (une seule idée).
// Un mot banal isolé (« tête », « doigt », « visage »…) ne donne rien, pas même une piste.
// Mots entiers seulement (un fragment utile en recherche libre ne propose rien), accents,
// ligatures, apostrophes et pluriels FR/EN/IT ramenés à une forme commune. Les numéros et
// suffixes d'épisode (« Pt.1 », « épisode 3 ») sont ignorés ; un adjectif vague ne compte pas.
// Une formule de présentation (« conte pour enfants », « dessin animé »…) ne propose rien et ne
// fait pas partie du titre quand elle le termine ; la mention d'une chaîne (« @nom ») non plus.
// À poids égal, le premier sujet du titre l'emporte.

const MAX_SPAN = 5;
const MAX_CANDIDATES = 12;
const MAX_KEYS_PER_WORD = 4;
const EMPTY_INDEX = new Map();
// Clé des noms dans l'espace i18n `pictograms` (`name.<clé>`).
const NAME_PREFIX = 'name.';
// Repli des données comme `fallbackLng` de l'interface.
const FALLBACK_LANGUAGE = 'en';
// Mention d'une chaîne : un mot en tête de titre, sinon jusqu'à la ponctuation suivante
// (« avec @Les P'tits z'Amis | … »).
const CHANNEL_MENTION = /^\s*@\S+|@[^,;:|·–—/!?()[\]«»"“”+]*/gu;
const SEPARATORS = /([,;:|·–—/.!?()[\]«»"“”]+)/u;
const SEPARATOR_ONLY = /^[,;:|·–—/.!?()[\]«»"“”]+$/u;

export function normalizeSearchText(text) {
  return String(text ?? '')
    .toLowerCase()
    .replaceAll('œ', 'oe')
    .replaceAll('æ', 'ae')
    .normalize('NFD')
    .replace(/\p{M}+/gu, '')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

export function splitWords(text) {
  const normalized = normalizeSearchText(text);
  return normalized ? normalized.split(' ') : [];
}

// Formes singulières plausibles d'un mot normalisé (sans accents), le mot lui-même en tête.
// `singular` : règles de la langue (`suggestionRules.json`) : pluriels irréguliers, puis
// suffixes `[pluriel, singulier, terminaison exclue]`, appliqués aux mots assez longs.
export function wordVariants(word, singular) {
  const forms = [word];
  const add = (form) => { if (form.length >= 2 && !forms.includes(form)) forms.push(form); };
  if (!singular || word.length < (singular.minLength ?? 4)) return forms;
  const irregular = singular.irregular?.[word];
  if (irregular) add(irregular);
  for (const [plural, single, except] of singular.suffixes ?? []) {
    if (word.endsWith(plural) && !(except && word.endsWith(except))) add(word.slice(0, word.length - plural.length) + single);
  }
  return forms;
}

// Toutes les formes d'une suite de mots (produit des variantes, borné par la longueur des suites).
function phraseForms(words, singular) {
  let forms = [''];
  for (const word of words) {
    const variants = wordVariants(word, singular);
    forms = forms.flatMap((prefix) => variants.map((variant) => (prefix ? `${prefix} ${variant}` : variant)));
  }
  return forms;
}

function indexPhrase(index, text, value, singular) {
  const words = splitWords(text);
  if (words.length === 0 || words.length > MAX_SPAN) return;
  const exact = words.join(' ');
  for (const form of phraseForms(words, singular)) {
    let slot = index.get(form);
    if (!slot) { slot = { exact: new Set(), variant: new Set() }; index.set(form, slot); }
    (form === exact ? slot.exact : slot.variant).add(value);
  }
}

// Clés trouvées pour une suite de mots : la forme exacte prime sur une forme ramenée au singulier.
function lookup(index, words, singular) {
  const exact = index.get(words.join(' '));
  if (exact?.exact.size) return [...exact.exact];
  const found = new Set();
  for (const form of phraseForms(words, singular)) {
    const slot = index.get(form);
    if (!slot) continue;
    for (const value of slot.exact) found.add(value);
    for (const value of slot.variant) found.add(value);
  }
  return [...found];
}

// Titre découpé en mots normalisés ; `boundary` marque un mot précédé d'une ponctuation
// de découpage (virgule, deux-points, tiret isolé…), utile au préfixe de série ; `group`
// réunit les mots d'un composé à trait d'union (« pique-nique »), qui ne se lit qu'entier.
export function tokenizeTitle(title) {
  const text = String(title ?? '').replace(/\s[-–—]+\s/gu, ' | ').replace(CHANNEL_MENTION, ' ');
  const tokens = [];
  let boundary = false;
  let group = 0;
  for (const part of text.split(SEPARATORS)) {
    if (SEPARATOR_ONLY.test(part)) { boundary = true; continue; }
    for (const piece of part.split(/[\s'’ʼ`]+/u)) {
      const words = splitWords(piece);
      if (words.length === 0) continue;
      group += 1;
      for (const word of words) {
        tokens.push({ word, boundary, group });
        boundary = false;
      }
    }
  }
  return tokens;
}

export function normalizedSet(list) {
  return new Set((list ?? []).flatMap((item) => {
    const words = splitWords(item);
    return words.length === 1 ? words : [];
  }));
}

/**
 * Règles d'une langue prêtes à l'emploi. `rules` : `suggestionRules.json` ;
 * `manifest` : manifeste des dessins (groupes) ; `names` : `{ 'name.<clé>': nom }` de la langue ;
 * `keywords` : `{ <clé>: [mots-clés] }` de la langue. Rend `null` si la langue n'a pas de règles.
 */
export function createSuggestionIndex({ rules, manifest, names, keywords, language }) {
  const languageRules = rules?.languages?.[language];
  if (!languageRules) return null;
  const pictograms = manifest?.pictogrammes ?? {};
  const keys = Object.keys(pictograms).sort();
  const order = new Map(keys.map((key, index) => [key, index]));
  const group = (key) => pictograms[key]?.groupe ?? null;
  const subjectGroups = new Set(rules.subjectGroups ?? []);
  const keywordGroups = new Set(rules.keywordGroups ?? []);
  const singular = languageRules.singular ?? null;

  const nameIndex = new Map();
  const nameWordIndex = new Map();
  const keywordIndex = new Map();
  const phraseIndex = new Map();
  const formulaIndex = new Map();
  for (const key of keys) {
    const name = names?.[NAME_PREFIX + key];
    if (typeof name === 'string') {
      indexPhrase(nameIndex, name, key, singular);
      // Suites de mots contenues dans le nom, pour vérifier qu'un mot-clé y figure.
      const words = splitWords(name);
      const parts = new Map();
      for (let start = 0; start < words.length; start += 1) {
        for (let end = start + 1; end <= Math.min(words.length, start + MAX_SPAN); end += 1) {
          indexPhrase(parts, words.slice(start, end).join(' '), key, singular);
        }
      }
      nameWordIndex.set(key, parts);
    }
    for (const keyword of keywords?.[key] ?? []) indexPhrase(keywordIndex, keyword, key, singular);
  }
  // Expressions relues : une clé propose ce dessin, `null` neutralise l'expression.
  // Une liste de clés va du dessin proposé aux suivants (« loup et les chevreaux » : loup, puis chèvre).
  for (const [phrase, value] of Object.entries(languageRules.phrases ?? {})) {
    for (const key of [value].flat()) {
      if (key === null || Object.hasOwn(pictograms, key)) indexPhrase(phraseIndex, phrase, key ?? '', singular);
    }
  }
  for (const phrase of [...(languageRules.stopwords ?? []), ...(languageRules.vague ?? [])]) {
    if (splitWords(phrase).length > 1) indexPhrase(phraseIndex, phrase, '', singular);
  }

  for (const formula of languageRules.formulas ?? []) indexPhrase(formulaIndex, formula, formula, singular);

  return Object.freeze({
    language,
    singular,
    order,
    group,
    isSubject: (key) => subjectGroups.has(group(key)),
    isKeywordGroup: (key) => keywordGroups.has(group(key)),
    stopwords: normalizedSet(languageRules.stopwords),
    noise: normalizedSet(languageRules.noise),
    vague: normalizedSet(languageRules.vague),
    banal: normalizedSet(languageRules.banal),
    nameIndex,
    nameWordIndex,
    keywordIndex,
    phraseIndex,
    formulaIndex,
  });
}

// Marque les mots des formules de présentation, les plus longues d'abord.
function markFormulas(index, tokens) {
  for (let size = Math.min(MAX_SPAN, tokens.length); size >= 1; size -= 1) {
    for (let start = 0; start + size <= tokens.length; start += 1) {
      const span = tokens.slice(start, start + size);
      if (span.some((token) => token.formula) || span.slice(1).some((token) => token.boundary)) continue;
      if (lookup(index.formulaIndex, span.map((token) => token.word), index.singular).length === 0) continue;
      for (const token of span) token.formula = true;
    }
  }
  return tokens;
}

// Titre sans la présentation qui le termine (« … | Conte | Dessin animé ») : des formules, des mots
// vides ou vagues seulement, à partir d'une ponctuation ou d'une formule. Des mots vagues sans
// aucune formule (« Léo la licorne, Magique ! ») restent une suite de série. Un titre fait de
// présentation seulement est rendu entier.
function withoutPresentation(index, tokens) {
  let end = tokens.length;
  let hasFormula = false;
  for (let from = tokens.length - 1; from >= 0; from -= 1) {
    if (isContentToken(index, tokens[from])) return tokens.slice(0, end);
    hasFormula ||= tokens[from].formula;
    if (hasFormula && (tokens[from].formula || tokens[from].boundary)) end = from;
  }
  return tokens;
}

// Un lot relit tous les voisins à chaque titre : la lecture d'un titre est gardée, en nombre borné.
const MAX_REMEMBERED_TITLES = 2000;
const rememberedTitles = new WeakMap();

// Mots utiles d'un titre : numéros et suffixes d'épisode retirés, la ponctuation qui les
// suivait reportée sur le mot suivant ; formules marquées.
function markedTokens(index, title) {
  let remembered = rememberedTitles.get(index);
  if (!remembered) { remembered = new Map(); rememberedTitles.set(index, remembered); }
  const known = remembered.get(title);
  if (known) return known;
  const tokens = [];
  let carry = false;
  for (const token of tokenizeTitle(title)) {
    if (/^\p{N}+$/u.test(token.word) || index.noise.has(token.word)) { carry ||= token.boundary; continue; }
    tokens.push({ ...token, boundary: token.boundary || carry, formula: false });
    carry = false;
  }
  const marked = markFormulas(index, tokens);
  if (remembered.size >= MAX_REMEMBERED_TITLES) remembered.clear();
  remembered.set(title, marked);
  return marked;
}

function contentTokens(index, title) {
  return withoutPresentation(index, markedTokens(index, title));
}

// Un mot appartient à une liste (mots vides, adjectifs vagues, mots banals) sous l'une de ses formes.
function inList(index, list, word) {
  return wordVariants(word, index.singular).some((form) => list.has(form));
}

function isContentWord(index, word) {
  return word.length >= 2 && !index.stopwords.has(word) && !inList(index, index.vague, word);
}

function isContentToken(index, token) {
  return !token.formula && isContentWord(index, token.word);
}

const wordsText = (tokens) => tokens.map((token) => token.word).join(' ');

/**
 * Titres voisins préparés une fois pour toute une liste (import de plusieurs centaines
 * d'épisodes) : `starts` et `ends` comptent, pour chaque début et chaque fin, les textes distincts
 * qui les prolongent ; `presented` retient les titres suivis d'une présentation.
 * S'utilise partout où une liste de voisins est attendue ; le titre étudié peut en faire partie.
 */
export function createSeriesNeighbours(index, titles = []) {
  const texts = new Set();
  const presented = new Set();
  for (const title of titles) {
    const marked = markedTokens(index, title);
    const tokens = withoutPresentation(index, marked);
    if (tokens.length === 0) continue;
    texts.add(wordsText(tokens));
    if (tokens.length < marked.length) presented.add(wordsText(tokens));
  }
  const starts = new Map();
  const ends = new Map();
  for (const text of texts) {
    for (let space = text.indexOf(' '); space > 0; space = text.indexOf(' ', space + 1)) {
      const start = text.slice(0, space);
      const end = text.slice(space + 1);
      starts.set(start, (starts.get(start) ?? 0) + 1);
      ends.set(end, (ends.get(end) ?? 0) + 1);
    }
  }
  return { texts, presented, starts, ends };
}

// Titre lu parmi ses voisins : une fin ponctuée qui commence par une formule et revient ailleurs
// (« … | Dessin animé avec les Amis ») est aussi de la présentation.
function titleTokens(index, title, { texts, ends }) {
  const tokens = contentTokens(index, title);
  const itself = texts.has(wordsText(tokens)) ? 1 : 0;
  for (let from = tokens.findIndex((token) => isContentToken(index, token)) + 1; from > 0 && from < tokens.length; from += 1) {
    if (!tokens[from].boundary || !tokens[from].formula) continue;
    if ((ends.get(wordsText(tokens.slice(from))) ?? 0) > itself) return tokens.slice(0, from);
  }
  return tokens;
}

const prepareNeighbours = (index, neighbours) => (Array.isArray(neighbours) ? createSeriesNeighbours(index, neighbours) : neighbours);

// Vrai si couper là séparerait une expression relue (« princesse | au petit pois »).
function cutsPhrase(index, words, length) {
  for (let start = Math.max(0, length - MAX_SPAN + 1); start < length; start += 1) {
    for (let end = length + 1; end <= Math.min(words.length, start + MAX_SPAN); end += 1) {
      if (lookup(index.phraseIndex, words.slice(start, end), index.singular).length) return true;
    }
  }
  return false;
}

/**
 * Préfixe de série du titre parmi ses voisins (même Dossier, liste d'import figée) : nombre
 * de mots utiles du préfixe, ou 0. Il faut une récurrence avec des suites distinctes et un
 * découpage crédible : après une ponctuation, un seul autre titre suffit ; sans ponctuation,
 * il en faut deux. Deux titres identiques ou un titre isolé ne font pas une série, et un
 * titre réduit au préfixe (« Petit Ours ») reste autonome.
 */
export function seriesPrefixLength(index, title, neighbours = []) {
  const series = prepareNeighbours(index, neighbours);
  const own = titleTokens(index, title, series);
  if (own.length < 2) return 0;
  const { texts, presented, starts } = series;
  // Un titre identique au sien n'est pas un voisin ; un titre qui le prolonge en entier
  // (« La Reine des neiges | L'étoile ») ne s'en écarte pas : il n'en fait pas une suite de série.
  const same = (texts.has(wordsText(own)) ? 1 : 0) + (starts.get(wordsText(own)) ?? 0);
  const words = own.map((token) => token.word);
  let best = null;
  for (let length = own.length - 1; length >= 1; length -= 1) {
    const prefix = own.slice(0, length);
    if (!prefix.some((token) => isContentToken(index, token))) continue;
    const punctuated = own[length].boundary;
    // Une frontière ponctuée vaut même si la suite n'a que des mots vagues (« Magique ! ») :
    // sinon un préfixe plus court ferait du sujet de série une proposition fiable.
    if (!punctuated && !own.slice(length).some((token) => isContentToken(index, token))) continue;
    if (!punctuated && cutsPhrase(index, words, length)) continue;
    // « La Petite Sirène | Conte » annonce aussi la série de « La Petite Sirène | La perle perdue ».
    const alone = punctuated && presented.has(wordsText(prefix)) ? 1 : 0;
    const count = (starts.get(wordsText(prefix)) ?? 0) - same + alone;
    if (!(count >= 2 || (punctuated && count >= 1))) continue;
    const candidate = { length, count, punctuated };
    if (!best
      || (candidate.punctuated && !best.punctuated)
      || (candidate.punctuated === best.punctuated && candidate.count > best.count)) best = candidate;
  }
  return best?.length ?? 0;
}

/**
 * Fin commune à plusieurs titres, après une ponctuation (« … - Conte pour enfants ») : nombre de
 * mots utiles, ou 0. Sans ponctuation, la fin porte souvent le sujet (« Le Père Noël » parmi
 * « … de Noël ») : elle n'est jamais retirée. La plus longue l'emporte, et il reste toujours un mot
 * du titre après le début de série (`prefixLength`).
 */
export function seriesSuffixLength(index, title, neighbours = [], prefixLength = 0) {
  const series = prepareNeighbours(index, neighbours);
  const own = titleTokens(index, title, series);
  const { texts, ends } = series;
  const itself = texts.has(wordsText(own)) ? 1 : 0;
  for (let from = prefixLength + 1; from < own.length; from += 1) {
    const suffix = own.slice(from);
    if (!suffix[0].boundary || !suffix.some((token) => isContentToken(index, token))) continue;
    if ((ends.get(wordsText(suffix)) ?? 0) > itself) return own.length - from;
  }
  return 0;
}

// Correspondances d'une suite de mots, des plus longues aux plus courtes, de gauche à droite.
// Le lexique et les noms consomment leurs mots ; un mot-clé ne fait qu'ajouter une piste.
function matchTokens(index, tokens) {
  const words = tokens.map((token) => token.word);
  const used = tokens.map((token) => token.formula);
  const hits = [];
  for (let size = Math.min(MAX_SPAN, words.length); size >= 1; size -= 1) {
    for (let start = 0; start + size <= words.length; start += 1) {
      const span = words.slice(start, start + size);
      if (used.slice(start, start + size).some(Boolean)) continue;
      // Un composé à trait d'union se lit entier : ni « pique » seul dans « pique-nique ».
      if (start > 0 && tokens[start - 1].group === tokens[start].group) continue;
      if (start + size < tokens.length && tokens[start + size].group === tokens[start + size - 1].group) continue;
      if (index.stopwords.has(span[0]) || index.stopwords.has(span[size - 1])) continue;
      if (size === 1 && !isContentWord(index, span[0])) continue;
      const consume = () => { for (let i = start; i < start + size; i += 1) used[i] = true; };
      const phrase = lookup(index.phraseIndex, span, index.singular);
      if (phrase.length) {
        consume();
        phrase.filter(Boolean).forEach((key, order) => hits.push({ key, position: start + order, kind: 'phrase', size }));
        continue;
      }
      // Un mot banal isolé n'ouvre aucune piste, ni par nom ni par mot-clé (« doigt » ne
      // mène pas aux mains) ; seuls une expression relue ou un nom complet plus long le lisent.
      if (size === 1 && inList(index, index.banal, span[0])) continue;
      const named = lookup(index.nameIndex, span, index.singular);
      if (named.length) {
        consume();
        for (const key of named) hits.push({ key, position: start, kind: 'name', size, shared: named.length > 1 });
        continue;
      }
      const keyed = lookup(index.keywordIndex, span, index.singular);
      if (keyed.length) {
        // Fiable seulement si le mot-clé ne désigne qu'un dessin et figure dans son nom
        // (« lion » → « tête de lion ») : « jack » ne mène pas à la citrouille.
        const unique = keyed.length === 1 && lookup(index.nameWordIndex.get(keyed[0]) ?? EMPTY_INDEX, span, index.singular).length > 0;
        for (const key of keyed) hits.push({ key, position: start, kind: unique ? 'keyword' : 'weak', size, shared: keyed.length });
      }
    }
  }
  return hits;
}

function isReliable(index, hit) {
  if (hit.kind === 'phrase') return true;
  if (hit.kind === 'name') return !hit.shared && index.isSubject(hit.key);
  if (hit.kind === 'keyword') return index.isKeywordGroup(hit.key);
  return false;
}

/**
 * Suggestions pour un titre. `neighbours` : titres voisins pour le début et la fin de série, en liste
 * ou préparés par `createSeriesNeighbours`.
 * Rend `{ candidates: [{ key, reliable, fromSeries }], reliableKey }`. Un titre vide, ou un
 * index absent (langue explicite inconnue), ne propose rien.
 */
export function suggestPictograms(index, { title, neighbours = [] } = {}) {
  const empty = { candidates: [], reliableKey: null };
  if (!index || !String(title ?? '').trim()) return empty;
  const series = prepareNeighbours(index, neighbours);
  const tokens = titleTokens(index, title, series);
  const prefixLength = seriesPrefixLength(index, title, series);
  const end = tokens.length - seriesSuffixLength(index, title, series, prefixLength);
  const own = matchTokens(index, tokens.slice(prefixLength, end)).map((hit) => ({ ...hit, position: hit.position + prefixLength }));
  const fromSeries = [tokens.slice(0, prefixLength), tokens.slice(end)].map((part) => matchTokens(index, part));
  const rank = (key) => index.order.get(key) ?? Number.MAX_SAFE_INTEGER;
  const subject = (key) => (index.isSubject(key) ? 0 : 1);

  const reliable = own.filter((hit) => isReliable(index, hit))
    .sort((a, b) => subject(a.key) - subject(b.key) || a.position - b.position || rank(a.key) - rank(b.key));
  // Le début et la fin de série n'apportent qu'une idée : leur premier sujet.
  const seriesHits = fromSeries.flatMap((hits) => hits.filter((hit) => hit.kind !== 'weak')
    .sort((a, b) => a.position - b.position || rank(a.key) - rank(b.key)))
    .slice(0, 1);
  // Pistes : quelques dessins par mot, les sujets concrets d'abord.
  const weakByWord = new Map();
  for (const hit of own.filter((item) => !isReliable(index, item))) {
    const list = weakByWord.get(hit.position) ?? [];
    list.push(hit);
    weakByWord.set(hit.position, list);
  }
  const weak = [...weakByWord.entries()].sort((a, b) => a[0] - b[0]).flatMap(([, list]) => list
    .sort((a, b) => subject(a.key) - subject(b.key) || rank(a.key) - rank(b.key))
    .slice(0, MAX_KEYS_PER_WORD));

  const candidates = [];
  const seen = new Set();
  const push = (hit, isReliableHit, isSeries) => {
    if (seen.has(hit.key) || candidates.length >= MAX_CANDIDATES) return;
    seen.add(hit.key);
    candidates.push(Object.freeze({ key: hit.key, reliable: isReliableHit, fromSeries: isSeries }));
  };
  for (const hit of reliable) push(hit, true, false);
  for (const hit of seriesHits) push(hit, false, true);
  for (const hit of weak) push(hit, false, false);
  return { candidates, reliableKey: candidates.find((candidate) => candidate.reliable)?.key ?? null };
}

// Mots d'un titre brut, accents conservés : « the » n'est pas « thé ».
function rawWords(text) {
  return String(text ?? '').normalize('NFC').toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((word) => word.length > 1);
}

/**
 * Langue dans laquelle lire un titre quand le pack n'en déclare pas : celle dont les mots vides
 * sont nettement plus présents (plus du double de ceux de l'interface, et plus que toute autre),
 * sinon l'interface. Un mot courant dans une autre langue (`ambiguousWords` : « or », « non »…)
 * ne compte pas. `rules` : `suggestionRules.json` ; `uiLanguage` : langue déjà résolue.
 */
export function titleLanguage(rules, title, uiLanguage) {
  if (!rules?.languages?.[uiLanguage]) return uiLanguage;
  const ambiguous = new Set(rules?.ambiguousWords ?? []);
  const words = [...new Set(rawWords(title))].filter((word) => !ambiguous.has(word));
  const scores = Object.entries(rules?.languages ?? {}).map(([language, { stopwords = [] }]) => (
    { language, score: words.filter((word) => stopwords.includes(word)).length }
  )).sort((a, b) => b.score - a.score);
  const [best, next] = scores;
  if (!best || best.language === uiLanguage || best.score === next?.score) return uiLanguage;
  // Les mots communs aux deux langues (« il », « la ») ne départagent pas.
  const only = (language, other) => words.filter((word) => (
    rules.languages[language].stopwords.includes(word) && !rules.languages[other]?.stopwords.includes(word))).length;
  return only(best.language, uiLanguage) > 2 * only(uiLanguage, best.language) ? best.language : uiLanguage;
}

/**
 * Langue des suggestions : celle du pack si elle est renseignée et prise en charge, sinon
 * l'interface. Une langue de pack explicite mais inconnue rend `null` : pas de rapprochement
 * arbitraire, le choix reste manuel.
 */
export function suggestionLanguage({ packLanguage, uiLanguage, supported = ['fr', 'en', 'it'] } = {}) {
  const explicit = String(packLanguage ?? '').trim();
  if (explicit) {
    const code = explicit.toLowerCase().match(/^[a-z]{2,3}(?=$|[-_])/)?.[0] ?? null;
    return code && supported.includes(code) ? code : null;
  }
  const ui = uiLanguage === 'pseudo' ? 'fr' : String(uiLanguage ?? '').toLowerCase().slice(0, 2);
  return supported.includes(ui) ? ui : FALLBACK_LANGUAGE;
}
