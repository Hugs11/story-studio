import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import i18next from 'i18next';
import { checkCatalogues, checkPictogramRegistry, checkSource } from './check-i18n.mjs';
import {
  createPictogramCatalog, isPictogramKey, pictogramDataLanguage, pictogramName, pictogramUrl,
} from '../src/pictograms/catalog.js';

const read = (path) => JSON.parse(readFileSync(new URL(path, import.meta.url), 'utf8'));
const manifest = read('../src/pictograms/manifest.json');
const registry = read('../src/locales/_generated/pictograms.json');
const LANGUAGES = ['fr', 'en', 'it'];
const names = Object.fromEntries(LANGUAGES.map((language) => [language, read(`../src/locales/${language}/pictograms.json`)]));
const keywords = Object.fromEntries(LANGUAGES.map((language) => [language, read(`../src/pictograms/keywords/${language}.json`)]));
const meta = read('../src/locales/_meta/pictograms.json');

test('le registre suit exactement le manifeste des 1 595 dessins', () => {
  assert.equal(registry.format, 1);
  assert.equal(registry.family, 'pictograms:name.');
  assert.equal(registry.manifest.revision, manifest.source.revision);
  assert.deepEqual(registry.keys, Object.keys(manifest.pictogrammes).sort());
  assert.equal(new Set(registry.keys).size, 1595);
  const resources = Object.fromEntries(LANGUAGES.map((language) => [language, { pictograms: names[language] }]));
  assert.deepEqual(checkPictogramRegistry(resources, registry), []);
});

test('chaque dessin a un nom et des mots de recherche dans les trois langues', () => {
  for (const language of LANGUAGES) {
    assert.deepEqual(Object.keys(names[language]).sort(), registry.keys.map((key) => `name.${key}`).sort(), language);
    assert.deepEqual(Object.keys(keywords[language]).sort(), registry.keys, language);
    for (const key of registry.keys) {
      assert.ok(names[language][`name.${key}`].trim(), `${language} ${key}`);
      assert.ok(Array.isArray(keywords[language][key]) && keywords[language][key].every((word) => typeof word === 'string' && word.trim()), `${language} ${key}`);
    }
  }
  for (const key of registry.keys) {
    const entry = meta[`name.${key}`];
    assert.ok(entry?.context?.includes('CLDR'), key);
    for (const language of ['en', 'it']) assert.match(entry[language].sourceHash, /^[0-9a-f]{12}$/, key);
  }
});

// Attentes relues dans les fichiers CLDR 49 (annotations et annotationsDerived), indépendamment du
// générateur : dessins courants et cas composés.
test('échantillon relu des noms CLDR', () => {
  const expected = {
    '1f984': ['licorne', 'unicorn', 'unicorno'],
    '1f3f0': ['château', 'castle', 'castello'],
    '1f381': ['cadeau', 'wrapped gift', 'regalo'],
    '1f95a': ['œuf', 'egg', 'uovo'],
    '1f43a': ['loup', 'wolf', 'lupo'],
    '1f686': ['train', 'train', 'treno'],
    // CLDR français : espace fine insécable U+202F avant le deux-points.
    '1f469-200d-1f9bc-200d-27a1-fe0f': ['femme en fauteuil motorisé\u202f: vers la droite', 'woman in motorized wheelchair: facing right', 'donna su sedia a rotelle motorizzata: a destra'],
  };
  for (const [key, values] of Object.entries(expected)) {
    assert.deepEqual(LANGUAGES.map((language) => names[language][`name.${key}`]), values, key);
  }
  assert.equal(names.en['name.0035-fe0f-20e3'], 'keycap: 5');
  assert.equal(names.it['name.0035-fe0f-20e3'], 'tasto: 5');
  assert.ok(keywords.fr['1f3f0'].includes('château'));
});

test('le contrôle i18n refuse registre absent, doublon, clé manquante ou hors registre', () => {
  const resources = { fr: { pictograms: { 'name.1f984': 'licorne' } }, en: { pictograms: { 'name.1f984': 'unicorn' } }, it: { pictograms: { 'name.1f984': 'unicorno' } } };
  const base = { format: 1, family: 'pictograms:name.', keys: ['1f984'], sameAsSource: { en: [], it: [] } };
  assert.deepEqual(checkPictogramRegistry(resources, base), []);
  assert.deepEqual(checkPictogramRegistry(resources, undefined), ['pictograms: registre obligatoire absent']);
  assert.ok(checkPictogramRegistry(resources, { ...base, keys: ['1f984', '1f984'] }).includes('pictograms: clé dupliquée 1f984'));
  assert.ok(checkPictogramRegistry(resources, { ...base, keys: ['1f984', '1f43a'] }).includes('it/pictograms:name.1f43a clé du registre absente'));
  const orphan = structuredClone(resources);
  orphan.en.pictograms['name.1f409'] = 'dragon';
  assert.ok(checkPictogramRegistry(orphan, base).includes('en/pictograms:name.1f409 clé hors registre'));
  assert.ok(checkPictogramRegistry(resources, { ...base, sameAsSource: { en: ['name.1f984'] } }).includes('en/pictograms:name.1f984 déclaré identique au français à tort'));
  assert.ok(checkPictogramRegistry(resources, { ...base, family: 'autre:' }).includes('pictograms: schéma du registre invalide'));
});

test('un nom identique au français n’est admis que s’il est déclaré par le registre', () => {
  const resources = { fr: { pictograms: { 'name.1f409': 'dragon' } }, en: { pictograms: { 'name.1f409': 'dragon' } }, it: { pictograms: { 'name.1f409': 'drago' } } };
  const metadata = { pictograms: { 'name.1f409': { context: 'Nom CLDR', en: { status: 'human', sourceHash: '000000000000' }, it: { status: 'human', sourceHash: '000000000000' } } } };
  const undeclared = checkCatalogues(resources, metadata, null, [], { publicLanguages: ['fr', 'en', 'it'], pictogramRegistry: { sameAsSource: { en: [], it: [] } } });
  assert.ok(undeclared.errors.includes('en/pictograms:name.1f409 règle d’or : texte français'));
  const declared = checkCatalogues(resources, metadata, null, [], { publicLanguages: ['fr', 'en', 'it'], pictogramRegistry: { sameAsSource: { en: ['name.1f409'], it: [] } } });
  assert.ok(!declared.errors.some((message) => message.includes('règle d’or')));
});

test('la famille dynamique des noms est résolue par le registre seulement', () => {
  const source = 'export const label = (t, key) => t(`pictograms:name.${key}`);\n';
  const resources = { fr: { pictograms: { 'name.1f984': 'licorne' } } };
  const resolved = checkSource(source, 'src/x.js', resources, [], { keys: ['1f984'] });
  assert.deepEqual(resolved.errors, []);
  assert.ok(resolved.used.has('pictograms:name.1f984'));
  const missing = checkSource(source, 'src/x.js', resources, [], { keys: ['1f984', '1f43a'] });
  assert.ok(missing.errors.some((message) => message.includes('clé FR absente pictograms:name.1f43a')));
  const without = checkSource(source, 'src/x.js', resources, []);
  assert.ok(without.errors.some((message) => message.includes('clé dynamique non déclarée')));
});

test('les noms ne sont pas importés au démarrage', () => {
  const startup = readFileSync(new URL('../src/i18n/index.js', import.meta.url), 'utf8');
  assert.doesNotMatch(startup, /pictograms/);
});

function fakeLoaders(counter, { failFirst = false } = {}) {
  let failed = !failFirst;
  const names = Object.fromEntries(LANGUAGES.map((language) => [language, async () => {
    counter[language] = (counter[language] ?? 0) + 1;
    if (!failed) { failed = true; throw new Error('lecture interrompue'); }
    return { default: { 'name.1f984': { fr: 'licorne', en: 'unicorn', it: 'unicorno' }[language] } };
  }]));
  const keywords = Object.fromEntries(LANGUAGES.map((language) => [language, async () => {
    counter[`k-${language}`] = (counter[`k-${language}`] ?? 0) + 1;
    return { default: { '1f984': [language] } };
  }]));
  return { names, keywords, manifest: async () => { counter.manifest = (counter.manifest ?? 0) + 1; return { default: { nombre: 1 } }; } };
}

async function newI18n(language) {
  const instance = i18next.createInstance();
  await instance.init({ lng: language, fallbackLng: 'en', resources: { [language]: { common: {} } }, keySeparator: false, initAsync: false });
  return instance;
}

test('chargement à la demande : une seule lecture, langue courante, changement de langue', async () => {
  const i18n = await newI18n('it');
  const counter = {};
  const catalog = createPictogramCatalog({ i18n, loaders: fakeLoaders(counter) });
  assert.equal(pictogramName(i18n.t.bind(i18n), '1f984'), 'name.1f984');
  await Promise.all([catalog.ensureNames(), catalog.ensureNames()]);
  assert.deepEqual(counter, { it: 1 });
  assert.equal(pictogramName(i18n.t.bind(i18n), '1f984'), 'unicorno');
  await i18n.changeLanguage('fr');
  await catalog.ensureNames();
  assert.equal(pictogramName(i18n.t.bind(i18n), '1f984'), 'licorne');
  await catalog.ensureNames('it');
  assert.equal(counter.it, 1);
  assert.deepEqual(await catalog.ensureKeywords('pseudo'), { '1f984': ['fr'] });
  await catalog.ensureKeywords('fr');
  assert.equal(counter['k-fr'], 1);
  await Promise.all([catalog.ensureManifest(), catalog.ensureManifest()]);
  assert.equal(counter.manifest, 1);
});

test('pseudo-langue dérivée du français, langue inconnue en anglais, nouvel essai après échec', async () => {
  assert.equal(pictogramDataLanguage('pseudo'), 'fr');
  assert.equal(pictogramDataLanguage('de'), 'en');
  const pseudo = await newI18n('pseudo');
  const counter = {};
  await createPictogramCatalog({ i18n: pseudo, loaders: fakeLoaders(counter) }).ensureNames();
  assert.match(pseudo.t('pictograms:name.1f984'), /^\[lïcôrnë~+\]$/);
  const flaky = await newI18n('en');
  const catalog = createPictogramCatalog({ i18n: flaky, loaders: fakeLoaders({}, { failFirst: true }) });
  await assert.rejects(catalog.ensureNames(), /lecture interrompue/);
  await catalog.ensureNames();
  assert.equal(flaky.t('pictograms:name.1f984'), 'unicorn');
});

test('les notices livrées reproduisent les licences Fluent et Unicode en entier', () => {
  const notices = readFileSync(new URL('../THIRD_PARTY_NOTICES.md', import.meta.url), 'utf8');
  const flat = (text) => text.replace(/\s+/g, ' ').trim();
  const fluent = readFileSync(new URL('../public/licenses/Fluent-Emoji-MIT.txt', import.meta.url), 'utf8');
  assert.ok(flat(notices).includes(flat(fluent)), 'texte MIT de Fluent complet');
  assert.match(fluent, /Copyright \(c\) Microsoft Corporation\./);
  assert.ok(notices.includes(manifest.source.revision), 'révision Fluent du manifeste');
  const unicode = readFileSync(new URL('../public/licenses/Unicode-CLDR-LICENSE.txt', import.meta.url), 'utf8');
  const permission = unicode.slice(unicode.indexOf('NOTICE TO USER'), unicode.indexOf('SPDX-License-Identifier'));
  assert.ok(permission.length > 1500);
  assert.ok(flat(notices).includes(flat(permission)), 'texte de la licence Unicode v3 complet');
  assert.ok(notices.includes(`CLDR ${registry.source.version}`), 'version CLDR du registre');
});

test('URL du PNG fini et clés acceptées', () => {
  assert.equal(pictogramUrl('1f984'), '/pictograms/picto-1f984.png');
  assert.equal(pictogramUrl('0035-fe0f-20e3'), '/pictograms/picto-0035-fe0f-20e3.png');
  for (const key of ['', '1F984', '../x', '1f984.png', 'zz']) {
    assert.equal(isPictogramKey(key), false, key);
    assert.throws(() => pictogramUrl(key));
  }
  for (const key of registry.keys) assert.equal(isPictogramKey(key), true, key);
});
