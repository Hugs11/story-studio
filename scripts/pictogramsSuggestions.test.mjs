import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  createSeriesNeighbours, createSuggestionIndex, seriesPrefixLength, suggestionLanguage, suggestPictograms, titleLanguage, tokenizeTitle, wordVariants,
} from '../src/pictograms/suggestions.js';
import { pictogramSuggestionContext } from '../src/pictograms/suggestionContext.js';
import { buildPictogramEntries, LIBRARY_TABS, libraryView, PICTOGRAM_THEMES } from '../src/pictograms/library.js';
import { pictogramKeysForHash } from '../src/pictograms/catalog.js';

// Données réelles versionnées : manifeste, noms et mots-clés CLDR, règles relues du moteur.
// Les attentes ci-dessous sont écrites à la main :
// elles ne sont pas produites par le moteur qu'elles vérifient.
const read = (path) => JSON.parse(readFileSync(new URL(path, import.meta.url), 'utf8'));
const manifest = read('../src/pictograms/manifest.json');
const rules = read('../src/pictograms/suggestionRules.json');
const youngOrder = read('../src/pictograms/youngOrder.json');
const LANGUAGES = ['fr', 'en', 'it'];
const names = Object.fromEntries(LANGUAGES.map((language) => [language, read(`../src/locales/${language}/pictograms.json`)]));
const keywords = Object.fromEntries(LANGUAGES.map((language) => [language, read(`../src/pictograms/keywords/${language}.json`)]));
const indexes = Object.fromEntries(LANGUAGES.map((language) => [language, createSuggestionIndex({
  rules, manifest, names: names[language], keywords: keywords[language], language,
})]));

const LOUP = '1f43a';

for (const [language, query, expected] of [
  ['fr', 'château fort', 'château'], ['fr', 'la femme', 'femme'], ['it', 'la persona', 'persona'],
  ['it', 'la casa', 'casa'], ['fr', 'la lune', 'lune'], ['it', 'il mare', 'mare'],
]) {
  test(`library ranks ${query}`, () => {
    const entries = buildPictogramEntries({
      manifest, keywords: keywords[language], nameOf: key => names[language][`name.${key}`], leading: youngOrder.keys,
    });
    const results = libraryView(entries, { query, languageRules: rules.languages[language] });
    const [first] = results;
    if (expected === 'lune') {
      const names = results.map(entry => entry.name);
      assert.ok(names.includes('lunettes'));
      assert.ok(names.indexOf('lune croissante') >= 0 && names.indexOf('lune croissante') < names.indexOf('lunettes'));
    }
    if (expected === 'mare' || expected === 'lune') assert.ok(first.searchWords.includes(expected), first.name);
    else assert.equal(first?.name, expected);
  });
}

test('literal names precede names without articles and singular variants', () => {
  const entries = buildPictogramEntries({
    manifest: { pictogrammes: { chat: {}, chats: {}, 'les chats': {}, 'chats blancs': {} } },
    nameOf: key => key,
  });
  const results = libraryView(entries, { query: 'les chats', languageRules: rules.languages.fr });
  assert.deepEqual(results.map(e => e.key), ['les chats', 'chats', 'chats blancs', 'chat']);
});

for (const [language, phrase, singular] of [
  ['fr', 'le loup', 'loup'], ['fr', 'lapins', 'lapin'], ['fr', 'chats', 'chat'],
  ['en', 'the wolves', 'wolf'], ['it', 'i lupi', 'lupo'],
]) {
  test(`library finds ${singular} for ${phrase}`, () => {
    const entries = buildPictogramEntries({ manifest, keywords: keywords[language], nameOf: (key) => names[language][`name.${key}`] });
    const search = (query) => libraryView(entries, { query, languageRules: rules.languages[language] });
    const expected = search(singular);
    assert.ok(expected.length);
    const found = search(phrase);
    for (const entry of expected) assert.ok(found.includes(entry), entry.name);
  });
}

test('library keeps literal prefixes and ranks exact names before variants', () => {
  const entries = buildPictogramEntries({
    manifest: { pictogrammes: { chat: {}, chats: {}, chatsong: {}, lemon: {}, loup: {} } },
    nameOf: (key) => key,
  });
  const search = (query) => libraryView(entries, { query, languageRules: rules.languages.fr }).map(e => e.key);
  assert.deepEqual(search('le'), ['lemon']);
  assert.deepEqual(search('chats'), ['chats', 'chatsong', 'chat']);
  assert.deepEqual(search('le lou'), ['loup']);
});
const COCHON = '1f416';
const OURS = '1f43b';
const DRAGON = '1f409';
const ELFE = '1f9dd';
const SORCIERE = '1f9d9-200d-2640-fe0f';
const PRINCESSE = '1f478';
const HACHE = '1fa93';
const HARICOTS = '1fad8';
const LICORNE = '1f984';
const PELUCHE = '1f9f8';
const TRAIN = '1f686';
const PLAGE = '1f3d6-fe0f';
const LUNE = '1f319';
const CHATEAU = '1f3f0';
const FANTOME = '1f47b';
const DOIGT_HONNEUR = '1f595';
const TETE_DE_MORT = '2620-fe0f';
const VOMIT = '1f92e';

const suggest = (language, title, neighbours) => suggestPictograms(indexes[language], { title, neighbours });
const reliable = (language, title, neighbours) => suggest(language, title, neighbours).reliableKey;
const keysOf = (result) => result.candidates.map((candidate) => candidate.key);

test('jeu minimal du moteur : sujets attendus en français', () => {
  const cases = [
    ['Le loup et les 7 chevreaux', LOUP],
    ['Les trois petits cochons', COCHON],
    ['Boucle d’or et les trois ours', OURS],
    ['Le dragon qui avait peur du noir', DRAGON],
    ['Le lutin aux cheveux de pierre', ELFE],
    ['La sorcière du lac', SORCIERE],
    ['Cendrillon la méchante fée', PRINCESSE],
    ['La hache magique', HACHE],
    ['Jack et le haricot magique', HARICOTS],
    ['Le fantôme', FANTOME],
  ];
  for (const [title, expected] of cases) assert.equal(reliable('fr', title), expected, title);
});

test('jeu minimal du moteur : anglais et italien, pluriels irréguliers et apostrophes', () => {
  assert.equal(reliable('en', 'The three little pigs'), COCHON);
  assert.equal(reliable('en', 'Goldilocks and the three bears'), OURS);
  assert.equal(reliable('en', 'Jack and the beanstalk'), HARICOTS, '« jack » ne mène pas à la citrouille');
  assert.equal(reliable('en', 'The witch of the lake'), SORCIERE);
  assert.equal(reliable('en', 'The elves and the shoemaker'), ELFE, 'pluriel irrégulier elves → elf');
  assert.equal(reliable('it', 'I tre porcellini'), COCHON);
  assert.equal(reliable('it', 'Riccioli d’oro e i tre orsi'), OURS);
  assert.equal(reliable('it', 'Il lupo e i sette capretti'), LOUP);
  assert.equal(reliable('it', 'La strega del lago'), SORCIERE);
  assert.equal(reliable('fr', 'L’ours'), OURS, 'apostrophe');
  assert.equal(reliable('fr', 'LE CHÂTEAU'), CHATEAU, 'casse et accents');
  assert.equal(reliable('fr', 'Le chateau'), CHATEAU, 'accent absent');
});

test('« magique » seul, un adjectif vague ou une suite de mots vides ne proposent rien', () => {
  for (const title of ['La magique', 'Magique !', 'Le petit', 'Une drôle de journée', 'Et puis', '']) {
    assert.deepEqual(suggest('fr', title), { candidates: [], reliableKey: null }, title);
  }
  assert.equal(reliable('fr', 'La bûche merveilleuse'), null, 'sujet incertain : aucune présélection');
});

test('un mot banal ne suffit jamais à une proposition fiable', () => {
  for (const [language, title] of [
    ['fr', 'La tête'], ['fr', 'Le doigt'], ['fr', 'Le visage'], ['fr', 'La main'], ['fr', 'Le doigt du chevalier'],
    ['en', 'The finger'], ['en', 'A face'], ['en', 'Heads up'], ['it', 'Il dito'], ['it', 'La testa'], ['it', 'La faccia'],
  ]) {
    const result = suggest(language, title);
    assert.equal(result.reliableKey, null, title);
  }
  // Seul le nom complet écrit par l'auteur désigne ce dessin, sans filtre.
  assert.equal(reliable('fr', 'Le doigt d’honneur'), DOIGT_HONNEUR);
  // Pas même une piste vers ces dessins depuis le mot banal seul.
  for (const title of ['Le doigt', 'La tête', 'Le visage']) {
    assert.deepEqual(keysOf(suggest('fr', title)).filter((key) => [DOIGT_HONNEUR, TETE_DE_MORT, VOMIT].includes(key)), [], title);
  }
  // Un mot banal à côté d'un vrai sujet laisse le sujet décider.
  assert.equal(reliable('fr', 'La tête dans les nuages'), '2601-fe0f');
});

test('un mot banal isolé ne donne aucun candidat, pas même une idée', () => {
  for (const [language, title] of [
    ['fr', 'Le pied'], ['fr', 'Le nez'], ['fr', 'La femme'], ['fr', 'La tête'], ['fr', 'Le doigt'],
    ['en', 'The foot'], ['en', 'The nose'], ['en', 'A woman'], ['en', 'The finger'],
    ['it', 'Il piede'], ['it', 'Il naso'], ['it', 'La donna'], ['it', 'Il dito'],
  ]) {
    assert.deepEqual(suggest(language, title), { candidates: [], reliableKey: null }, `${language} ${title}`);
  }
});

test('titres de contes relus : pas de dessin trompeur tiré d’un mot du titre', () => {
  const BOIS = '1fab5';
  const FONTAINE = '26f2';
  const LUNETTES = '1f453';
  const CURLING = '1f94c';
  const ROCHER = '1faa8';
  assert.equal(keysOf(suggest('fr', 'La Belle au bois dormant')).includes(BOIS), false);
  assert.equal(reliable('fr', 'La Belle au bois dormant'), PRINCESSE, 'expression relue, comme Cendrillon');
  assert.equal(reliable('en', 'Sleeping Beauty'), PRINCESSE);
  assert.equal(reliable('it', 'La bella addormentata nel bosco'), PRINCESSE);
  assert.equal(keysOf(suggest('fr', 'Les Fables de La Fontaine')).includes(FONTAINE), false);
  assert.equal(keysOf(suggest('en', 'Through the Looking Glass')).includes(LUNETTES), false);
  assert.equal(keysOf(suggest('en', 'The glass slipper')).includes(LUNETTES), false);
  // Le singulier anglais ramène bien « glasses » à « glass » : l'écart vient du nom du dessin
  // (lunettes), neutralisé dans le lexique, pas de la règle.
  assert.ok(wordVariants('glasses', rules.languages.en.singular).includes('glass'));
  assert.deepEqual(wordVariants('glass', rules.languages.en.singular), ['glass']);
  const pierre = suggest('fr', 'Pierre et le loup');
  assert.equal(pierre.reliableKey, LOUP);
  assert.equal(keysOf(pierre).some((key) => [CURLING, ROCHER].includes(key)), false);
  // Prénom et mois : ni pantalon ni épi de maïs.
  assert.equal(reliable('fr', 'Jean et Jeannette, les deux menhirs du Manémeur'), null);
  assert.equal(reliable('fr', 'Jean et le haricot magique'), HARICOTS);
  assert.equal(reliable('fr', 'Au mois de mai'), null);
  // Un nom complet plus long reste lisible malgré l'expression neutralisée.
  assert.equal(reliable('en', 'A glass of milk'), '1f95b');
});

test('mots entiers : un fragment utile en recherche libre ne propose rien', () => {
  assert.equal(reliable('fr', 'La loupiote'), null);
  assert.equal(keysOf(suggest('fr', 'La loupiote')).includes(LOUP), false);
  assert.equal(reliable('fr', 'Le pique-nique'), null, 'un composé se lit entier : pas de pique');
  assert.equal(reliable('fr', 'Le loup-garou'), LOUP, 'expression relue');
});

test('numéros, « Pt.1 » et suffixes d’épisode ne comptent pas', () => {
  assert.equal(reliable('fr', '1. Le château, Pt.1'), CHATEAU);
  assert.equal(reliable('fr', 'Épisode 12 : le loup'), LOUP);
  assert.equal(reliable('en', 'Part 2 - The castle'), CHATEAU);
  assert.equal(reliable('it', 'Puntata 3: il castello'), CHATEAU);
  assert.deepEqual(suggest('fr', 'Partie 2'), { candidates: [], reliableKey: null });
});

test('à poids égal, le premier sujet du titre ; un symbole ne passe pas devant un sujet concret', () => {
  assert.deepEqual(keysOf(suggest('fr', 'Le château du dragon')).slice(0, 2), [CHATEAU, DRAGON]);
  assert.deepEqual(keysOf(suggest('fr', 'Le dragon du château')).slice(0, 2), [DRAGON, CHATEAU]);
  assert.equal(reliable('fr', 'Le lion et la souris'), '1f981', 'le lion animal, pas le signe du zodiaque');
  assert.equal(reliable('fr', 'Les poissons'), '1f41f');
  assert.equal(reliable('fr', 'La boucle'), null, 'un nom de symbole reste une piste');
});

test('plusieurs candidats quand cela aide, chacun marqué fiable ou piste', () => {
  const result = suggest('fr', 'Le loup et la lune');
  assert.deepEqual(result.candidates.filter((c) => c.reliable).map((c) => c.key), [LOUP, LUNE]);
  assert.ok(result.candidates.length <= 12);
  const weak = suggest('fr', 'Une surprise pour Léa');
  assert.equal(weak.reliableKey, null);
  assert.ok(weak.candidates.length > 0 && weak.candidates.every((c) => !c.reliable));
});

test('déterministe : même entrée, même sortie ; l’ordre des voisins ne change rien', () => {
  const neighbours = ['Léo la licorne, La baleine', 'Léo la licorne, Le doudou', 'Léo la licorne, Les poux'];
  const first = suggest('fr', 'Léo la licorne, La balade en forêt', neighbours);
  assert.deepEqual(suggest('fr', 'Léo la licorne, La balade en forêt', neighbours), first);
  assert.deepEqual(suggest('fr', 'Léo la licorne, La balade en forêt', [...neighbours].reverse()), first);
  // Un second index construit des mêmes données répond pareil.
  const again = createSuggestionIndex({ rules, manifest, names: names.fr, keywords: keywords.fr, language: 'fr' });
  assert.deepEqual(suggestPictograms(again, { title: 'Le château du dragon' }), suggest('fr', 'Le château du dragon'));
});

// ── Contexte de série ────────────────────────────────────────────────────

const LEO = [
  'Léo la licorne, Le doudou', 'Léo la licorne, La baleine', 'Léo la licorne, La Chandeleur et les crêpes !',
  'Léo la licorne, La chasse aux œufs', 'Léo la licorne, Noël et les cadeaux', 'Léo la licorne, Les poux',
  'Léo la licorne, La balade en forêt',
];
const others = (list, title) => list.filter((item) => item !== title);

test('série Léo : le préfixe n’impose pas la licorne, la suite décide', () => {
  const expected = {
    'Léo la licorne, Le doudou': PELUCHE,
    'Léo la licorne, La baleine': '1f40b',
    'Léo la licorne, La Chandeleur et les crêpes !': '1f95e',
    'Léo la licorne, La chasse aux œufs': '1f95a',
    'Léo la licorne, Noël et les cadeaux': '1f381',
    'Léo la licorne, Les poux': null,
    'Léo la licorne, La balade en forêt': '1f332',
  };
  for (const title of LEO) {
    const result = suggest('fr', title, others(LEO, title));
    assert.equal(result.reliableKey, expected[title], title);
    const licorne = result.candidates.find((c) => c.key === LICORNE);
    assert.ok(licorne, `${title} : la licorne reste parmi les suggestions manuelles`);
    assert.equal(licorne.reliable, false, title);
    assert.equal(licorne.fromSeries, true, title);
  }
});

test('série sans ponctuation : « Petit Ours » sur trois titres ; « Petit Ours » seul reste exploitable', () => {
  const series = ['Petit Ours prend le train', 'Petit Ours à la plage', 'Petit Ours sur la Lune', 'Petit Ours'];
  assert.equal(reliable('fr', series[0], others(series, series[0])), TRAIN);
  assert.equal(reliable('fr', series[1], others(series, series[1])), PLAGE);
  assert.equal(reliable('fr', series[2], others(series, series[2])), LUNE);
  assert.equal(reliable('fr', 'Petit Ours', others(series, 'Petit Ours')), OURS);
  // Les trois suites donnent des dessins distincts.
  assert.equal(new Set(series.slice(0, 3).map((title) => reliable('fr', title, others(series, title)))).size, 3);
});

test('pas de série : titre isolé, titres identiques, récurrence sans ponctuation trop faible', () => {
  assert.equal(reliable('fr', 'Léo la licorne, Les poux'), LICORNE, 'sans contexte, le titre est autonome');
  assert.equal(reliable('fr', 'Léo la licorne, Les poux', ['Léo la licorne, Les poux']), LICORNE, 'deux titres identiques');
  assert.equal(reliable('fr', 'Petit Ours prend le train', ['Petit Ours à la plage']), OURS, 'une seule récurrence sans ponctuation');
  assert.equal(reliable('fr', 'Le loup et le renard', ['Le loup et les chevreaux', 'Le château du dragon']), LOUP);
  assert.equal(seriesPrefixLength(indexes.fr, 'Léo la licorne, Les poux', others(LEO, 'Léo la licorne, Les poux')), 3);
  assert.equal(seriesPrefixLength(indexes.fr, 'Petit Ours 2', ['Petit Ours 1', 'Petit Ours 3']), 0, 'suite réduite à un numéro');
});

test('série : une suite vague après la ponctuation garde la frontière, le sujet de série reste une idée', () => {
  const leo = suggest('fr', 'Léo la licorne, Magique !', ['Léo la licorne, La baleine', 'Léo la licorne, Le doudou']);
  assert.equal(leo.reliableKey, null);
  assert.deepEqual(leo.candidates, [{ key: LICORNE, reliable: false, fromSeries: true }]);
  const ours = suggest('fr', 'Petit Ours : rouge', ['Petit Ours : la plage']);
  assert.equal(ours.reliableKey, null);
  assert.deepEqual(ours.candidates, [{ key: OURS, reliable: false, fromSeries: true }]);
});

test('fin commune à plusieurs titres : le sujet vient du reste du titre', () => {
  const videos = ['Hansel et Gretel - Conte pour enfants', 'Boucle d’or - Conte pour enfants', 'Le vilain petit canard - Conte pour enfants'];
  assert.equal(reliable('fr', videos[0], []), null, 'seul, « pour enfants » présente le conte et ne propose rien');
  assert.equal(reliable('fr', videos[0], others(videos, videos[0])), null);
  assert.equal(reliable('fr', videos[2], others(videos, videos[2])), '1f986');
  assert.deepEqual(suggest('fr', videos[0], createSeriesNeighbours(indexes.fr, videos)), suggest('fr', videos[0], others(videos, videos[0])));
  // Sans ponctuation, la fin est souvent le sujet lui-même : elle reste.
  const christmas = ['Le Père Noël', 'Le sapin de Noël', 'La nuit de Noël', 'Le lutin de Noël'];
  assert.equal(reliable('fr', christmas[0], others(christmas, christmas[0])), '1f385');
  const wolves = ['Pierre et le loup', 'L’agneau et le loup', 'La chèvre et le loup'];
  assert.equal(reliable('fr', wolves[0], others(wolves, wolves[0])), LOUP);
});

test('série : le préfixe n’apporte qu’une seule idée, son premier sujet', () => {
  const result = suggest('fr', 'Loup et Ours : les poux', ['Loup et Ours : le train']);
  assert.equal(result.reliableKey, null);
  assert.deepEqual(result.candidates.filter((c) => c.fromSeries).map((c) => c.key), [LOUP]);
});

test('préfixe de podcast numéroté : « 1. Titre, Pt.1 »', () => {
  const list = ['1. Les histoires de Pomme : le loup', '2. Les histoires de Pomme : la baleine', '3. Les histoires de Pomme : le train'];
  assert.equal(reliable('fr', list[0], others(list, list[0])), LOUP);
  assert.equal(reliable('fr', list[1], others(list, list[1])), '1f40b');
  assert.deepEqual(tokenizeTitle('Pt.1, la-bas').map((token) => token.word), ['pt', '1', 'la', 'bas']);
});

test('contexte de la fiche : voisins du même Dossier, sans la cible ni les noms vides', () => {
  const project = {
    packMetadata: { language: 'it' },
    rootEntries: [
      { id: 'r1', type: 'story', name: 'À la racine' },
      {
        id: 'm1', type: 'menu', name: 'Léo',
        children: [
          { id: 's1', type: 'story', name: 'Léo la licorne, Les poux' },
          { id: 's2', type: 'story', name: 'Léo la licorne, La baleine' },
          { id: 's3', type: 'story', name: '' },
          { id: 'z1', type: 'zip', name: 'Archive' },
        ],
      },
    ],
  };
  assert.deepEqual(pictogramSuggestionContext(project, 's1'), {
    title: 'Léo la licorne, Les poux', neighbours: ['Léo la licorne, La baleine'], packLanguage: 'it',
  });
  assert.deepEqual(pictogramSuggestionContext(project, 'r1').neighbours, ['Léo']);
  assert.deepEqual(pictogramSuggestionContext(project, 'absent'), { title: '', neighbours: [], packLanguage: '' });
  assert.deepEqual(pictogramSuggestionContext(null, 's1'), { title: '', neighbours: [], packLanguage: '' });
});

// ── Formules de présentation ──────────────────────────────────────────────────

test('une formule de présentation ne propose rien, dans les trois langues', () => {
  const empty = { candidates: [], reliableKey: null };
  for (const [language, titles] of Object.entries({
    fr: ['LE CHAUDRON MAGIQUE 🪄 | Conte Magique pour Enfants | Animation & Personnages Réels', 'Hansel et Gretel, conte de fées pour les enfants',
      'Hansel et Gretel | Nouvelle version | Film d’animation', 'Hansel et Gretel Dessin Animé 3D avec @lesptitszamis', 'Contes de fées | Dessins animés'],
    en: ['Hansel and Gretel | Fairy Tale for Kids | 3D Cartoon', 'Hansel and Gretel | Bedtime Stories for Children', 'Hansel and Gretel | New Version | Animated Film'],
    it: ['Hansel e Gretel | Fiaba per bambini | Cartone animato', 'Hansel e Gretel | Nuova versione | Personaggi reali'],
  })) for (const title of titles) assert.deepEqual(suggest(language, title), empty, title);
  // Le même mot reste un sujet hors de la formule.
  assert.equal(reliable('fr', 'L’enfant et le dragon | Conte pour enfants'), '1f9d2');
  assert.equal(reliable('fr', 'La fée du lac'), '1f9da-200d-2640-fe0f');
});

test('un titre suivi de sa seule présentation garde son sujet, même répété dans la liste', () => {
  const list = [
    '8 Histoires de Méchant Loup | Conte | Dessin Animé avec @lesptitszamis', '7 Histoires de Méchant Loup | Conte | Dessin Animé avec @lesptitszamis',
    '5 histoires de Méchant Loup | Contes | Dessin Animé avec @lesptitszamis',
    'La Petite Sirène | Conte 3D | Dessin Animé avec @Les P\'tits z\'Amis', 'La Petite Sirène | Conte | 3D | Dessin Animé avec @lesptitszamis',
    'La Petite Sirène | Série | épisode 13 | La Perle Perdue | Dessin animé avec @lesptitszamis',
    'La Girafe | Comptine originale avec les P\'tits z\'Amis', 'La Girafe | Comptine originale avec @lesptitszamis', 'Le Lapin | Comptine originale avec les P\'tits z\'Amis',
  ];
  for (const title of list.slice(0, 3)) assert.equal(reliable('fr', title, others(list, title)), LOUP, title);
  for (const title of list.slice(3, 5)) assert.equal(reliable('fr', title, others(list, title)), '1f9dc-200d-2640-fe0f', title);
  for (const title of list.slice(6, 8)) assert.equal(reliable('fr', title, others(list, title)), '1f992', title);
  assert.equal(reliable('fr', list[5], others(list, list[5])), null, 'un vrai épisode : la sirène reste une idée');
  // Même règle quand la présentation suit un épisode.
  const leo = LEO.map((title) => `${title} | Conte pour enfants`);
  const poux = suggest('fr', 'Léo la licorne, Les poux | Conte pour enfants', others(leo, 'Léo la licorne, Les poux | Conte pour enfants'));
  assert.deepEqual(poux, { candidates: [{ key: LICORNE, reliable: false, fromSeries: true }], reliableKey: null });
});

test('un titre prolongé en entier par ses voisins n’est pas coupé, ni une expression relue', () => {
  const queen = ['La Reine des Neiges | Conte', 'La Reine des Neiges | L’étoile', 'La Reine des Neiges | Le Prince Courageux'];
  assert.equal(reliable('fr', queen[0], others(queen, queen[0])), '2744-fe0f');
  const princesses = ['La Princesse au Petit Pois', 'La Princesse Rose', 'La Princesse de la Terre'];
  assert.equal(reliable('fr', princesses[0], others(princesses, princesses[0])), PRINCESSE);
});

// ── Lexique des contes ────────────────────────────────────────────────────────

test('Halloween et grands contes : le dessin évident, dans les trois langues', () => {
  const CITROUILLE = '1f383';
  for (const [language, title, expected] of [
    ['fr', 'Halloween', CITROUILLE], ['fr', 'Des Bonbons ou un Sort !', CITROUILLE], ['en', 'Trick or Treat!', CITROUILLE], ['it', 'Dolcetto o scherzetto', CITROUILLE],
    ['fr', 'Le Petit Chaperon Rouge', LOUP], ['en', 'Little Red Riding Hood', LOUP], ['it', 'Cappuccetto Rosso', LOUP], ['en', 'The Big Bad Wolf', LOUP],
    ['fr', 'La Reine des Neiges', '2744-fe0f'], ['en', 'The Snow Queen', '2744-fe0f'], ['it', 'La regina delle nevi', '2744-fe0f'],
    ['en', 'The Ugly Duckling', '1f986'], ['it', 'Il brutto anatroccolo', '1f986'], ['it', 'La sirenetta', '1f9dc-200d-2640-fe0f'],
    ['fr', 'Les Chaussons Rouges', '1fa70'], ['fr', 'Aladin et la lampe magique', '1f9de'],
    ['fr', 'Le Chaudron Magique', null], ['fr', 'Le Livre de la Jungle', null], ['en', 'The Jungle Book', null],
  ]) assert.equal(reliable(language, title), expected, title);
});

// ── Langue du contenu ─────────────────────────────────────────────────────────

test('langue des suggestions : pack connu, sinon interface ; pack inconnu, aucun rapprochement', () => {
  assert.equal(suggestionLanguage({ packLanguage: 'en', uiLanguage: 'fr' }), 'en');
  assert.equal(suggestionLanguage({ packLanguage: 'fr_FR', uiLanguage: 'it' }), 'fr');
  assert.equal(suggestionLanguage({ packLanguage: 'it-IT', uiLanguage: 'en' }), 'it');
  assert.equal(suggestionLanguage({ packLanguage: 'de', uiLanguage: 'fr' }), null);
  assert.equal(suggestionLanguage({ packLanguage: 'Deutsch', uiLanguage: 'fr' }), null);
  assert.equal(suggestionLanguage({ packLanguage: '', uiLanguage: 'it' }), 'it');
  assert.equal(suggestionLanguage({ uiLanguage: 'pseudo' }), 'fr');
  assert.equal(suggestionLanguage({ uiLanguage: 'es' }), 'en');
  assert.deepEqual(suggestPictograms(null, { title: 'Le loup' }), { candidates: [], reliableKey: null });
  // Langue du projet différente de l'interface : le titre anglais se lit en anglais.
  assert.equal(reliable('fr', 'The wolf'), null);
  assert.equal(reliable('en', 'The wolf'), LOUP);
});

test('langue d’un titre : ses mots vides, accents compris, sinon l’interface', () => {
  const read = (title, ui = 'fr') => titleLanguage(rules, title, ui);
  assert.equal(read('2 PRINCESS TALES The Snow Queen + Cinderella 3D Cartoon with @lesptitszamis'), 'en');
  assert.equal(read('🎃 Halloween: Trick or Treat! 👻 | Bedtime Story for Kids | 3D Cartoon'), 'en');
  assert.equal(read('The wolf'), 'en');
  assert.equal(read('Il lupo e i sette capretti'), 'it');
  assert.equal(read('Le loup et la forêt', 'en'), 'fr');
  assert.equal(read('Le thé de la reine'), 'fr');
  // Sans indice net, à égalité ou avec un mot courant dans les deux langues : l'interface.
  for (const title of ['', 'Halloween', 'Cendrillon', 'Or noir', 'Non !', 'La Bouillie Sucrée (The Sweet Porridge)']) assert.equal(read(title), 'fr', title);
  assert.equal(read('Cinderella and Le Prince', 'en'), 'en');
});

test('pluriels FR/EN/IT ramenés au singulier par les règles de la langue', () => {
  assert.ok(wordVariants('chevaux', rules.languages.fr.singular).includes('cheval'));
  assert.ok(wordVariants('oiseaux', rules.languages.fr.singular).includes('oiseau'));
  assert.ok(wordVariants('wolves', rules.languages.en.singular).includes('wolf'));
  assert.ok(wordVariants('mice', rules.languages.en.singular).includes('mouse'));
  assert.equal(wordVariants('glass', rules.languages.en.singular).includes('glas'), false);
  assert.ok(wordVariants('porcellini', rules.languages.it.singular).includes('porcellino'));
  assert.ok(wordVariants('uova', rules.languages.it.singular).includes('uovo'));
  assert.equal(reliable('fr', 'Les chevaux'), '1f40e');
  assert.equal(reliable('en', 'Three mice'), '1f401');
});

// ── Données versionnées ───────────────────────────────────────────────────────

test('règles du moteur : clés existantes, groupes connus, expressions sans doublon', () => {
  const groups = new Set(Object.values(manifest.pictogrammes).map((item) => item.groupe));
  for (const group of [...rules.subjectGroups, ...rules.keywordGroups]) assert.ok(groups.has(group), group);
  assert.deepEqual(Object.keys(rules.languages).sort(), [...LANGUAGES].sort());
  for (const language of LANGUAGES) {
    const languageRules = rules.languages[language];
    for (const list of ['stopwords', 'noise', 'vague', 'banal', 'formulas']) {
      assert.ok(Array.isArray(languageRules[list]), `${language} ${list}`);
      assert.equal(new Set(languageRules[list]).size, languageRules[list].length, `${language} ${list} sans doublon`);
    }
    for (const [phrase, value] of Object.entries(languageRules.phrases)) {
      assert.ok(phrase.trim(), language);
      // Une liste : au moins deux dessins distincts, jamais `null`.
      if (Array.isArray(value)) assert.ok(value.length > 1 && new Set(value).size === value.length && !value.includes(null), phrase);
      for (const key of [value].flat()) assert.ok(key === null || Object.hasOwn(manifest.pictogrammes, key), `${language} ${phrase} → ${key}`);
    }
  }
  // Les mots banals attendus sont bien déclarés.
  assert.ok(['tête', 'doigt', 'visage'].every((word) => rules.languages.fr.banal.includes(word)));
});

test('ordre « jeune public » : clés valides et uniques, première page d’animaux familiers', () => {
  assert.equal(youngOrder.format, 1);
  assert.equal(new Set(youngOrder.keys).size, youngOrder.keys.length);
  assert.ok(youngOrder.keys.length >= 90);
  for (const key of youngOrder.keys) assert.ok(Object.hasOwn(manifest.pictogrammes, key), key);
  const firstPage = youngOrder.keys.slice(0, 15);
  assert.ok(firstPage.every((key) => manifest.pictogrammes[key].groupe === 'animals-nature' || key === PELUCHE));
  const excluded = new Set(['symbols', 'flags', 'smileys-emotion']);
  assert.ok(youngOrder.keys.slice(0, 90).every((key) => !excluded.has(manifest.pictogrammes[key].groupe) || key === FANTOME));
  const entries = buildPictogramEntries({ manifest, nameOf: (key) => names.fr[`name.${key}`], leading: youngOrder.keys });
  assert.equal(entries.length, 1595);
  assert.deepEqual(entries.slice(0, youngOrder.keys.length).map((entry) => entry.key), youngOrder.keys);
  assert.equal(new Set(entries.map((entry) => entry.key)).size, 1595);
});

test('vue de la bibliothèque : suggestions en tête de Tous, favoris et récents, thème, recherche', () => {
  const entries = buildPictogramEntries({ manifest, keywords: keywords.fr, nameOf: (key) => names.fr[`name.${key}`], leading: youngOrder.keys });
  const all = libraryView(entries, { suggestions: [LUNE, LOUP, 'ffff'] });
  assert.equal(all.length, 1595);
  assert.deepEqual(all.slice(0, 3).map((entry) => entry.key), [LUNE, LOUP, youngOrder.keys[0]]);
  assert.deepEqual(libraryView(entries, { tab: LIBRARY_TABS.FAVORITES, favorites: [CHATEAU, 'ffff', LOUP] }).map((e) => e.key), [CHATEAU, LOUP],
    'un favori retiré du catalogue est ignoré');
  assert.deepEqual(libraryView(entries, { tab: LIBRARY_TABS.RECENTS, recents: [LOUP, LOUP] }).map((e) => e.key), [LOUP]);
  const animals = libraryView(entries, { theme: 'animals-nature' });
  assert.ok(animals.length > 100 && animals.every((entry) => entry.group === 'animals-nature'));
  const castles = libraryView(entries, { query: 'chateau', suggestions: [LOUP] }).map((e) => e.key);
  assert.equal(castles[0], CHATEAU, 'le nom identique d’abord');
  assert.ok(castles.includes('1f3ef') && !castles.includes(LOUP));
  assert.equal(libraryView(entries, { query: 'lou' })[0].key, LOUP);
  assert.deepEqual(libraryView(entries, { tab: LIBRARY_TABS.FAVORITES }), []);
  assert.deepEqual([...PICTOGRAM_THEMES].sort(), [...new Set(Object.values(manifest.pictogrammes).map((item) => item.groupe))].sort());
});

test('recherche dans les trois langues : château, castle, castello', () => {
  for (const [language, query] of [['fr', 'château'], ['en', 'castle'], ['it', 'castello']]) {
    const entries = buildPictogramEntries({ manifest, keywords: keywords[language], nameOf: (key) => names[language][`name.${key}`] });
    assert.equal(libraryView(entries, { query })[0].key, CHATEAU, language);
  }
});

test('reconnaissance de l’image actuelle par empreinte ; rendus identiques tous rendus', () => {
  assert.deepEqual(pictogramKeysForHash(manifest, manifest.pictogrammes[LOUP].sha256), [LOUP]);
  assert.deepEqual(pictogramKeysForHash(manifest, 'f'.repeat(64)), []);
  assert.deepEqual(pictogramKeysForHash(manifest, null), []);
  const shared = Object.values(manifest.pictogrammes).map((item) => item.sha256)
    .find((hash, index, list) => list.indexOf(hash) !== index);
  assert.ok(shared, 'le catalogue contient des rendus identiques');
  assert.ok(pictogramKeysForHash(manifest, shared).length >= 2);
});

test('mesure : index construit et 1 595 titres suggérés sans lenteur', () => {
  const start = performance.now();
  const index = createSuggestionIndex({ rules, manifest, names: names.fr, keywords: keywords.fr, language: 'fr' });
  const built = performance.now() - start;
  const titles = Object.keys(manifest.pictogrammes).map((key) => `Le ${names.fr[`name.${key}`]} et la lune`);
  const loop = performance.now();
  for (const title of titles) suggestPictograms(index, { title });
  const each = (performance.now() - loop) / titles.length;
  assert.ok(built < 3000, `index ${built} ms`);
  assert.ok(each < 5, `${each} ms par titre`);
});

test('liste d’import préparée une fois : même préfixe de série, le titre étudié ne compte pas pour lui-même', () => {
  const prepared = createSeriesNeighbours(indexes.fr, LEO);
  assert.equal(seriesPrefixLength(indexes.fr, 'Léo la licorne, Les poux', prepared), 3);
  assert.equal(suggestPictograms(indexes.fr, { title: 'Léo la licorne, Les poux', neighbours: prepared }).reliableKey, null);
  const pair = createSeriesNeighbours(indexes.fr, ['Petit Ours à la plage', 'Petit Ours sur la Lune']);
  assert.equal(seriesPrefixLength(indexes.fr, 'Petit Ours à la plage', pair), 0, 'un seul autre titre, sans ponctuation : pas de série');
});
