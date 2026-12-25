import test from 'node:test';
import assert from 'node:assert/strict';

// Stockage local en mémoire, partagé comme celui d'une installation ; « redémarrer » revient à
// relire le même stockage depuis un module neuf.
const store = new Map();
globalThis.localStorage = {
  getItem: (key) => (store.has(key) ? store.get(key) : null),
  setItem: (key, value) => store.set(key, String(value)),
  removeItem: (key) => store.delete(key),
};

const { KEYS } = await import('../src/store/persistentSettings.js');
const preferences = await import('../src/pictograms/preferences.js');
const {
  MAX_PICTOGRAM_RECENTS, readPictogramFavorites, readPictogramRecents, recordPictogramUse, subscribePictogramPreferences, togglePictogramFavorite,
} = preferences;

test.beforeEach(() => store.clear());

test('favoris : ajout, retrait, plus récent d’abord, retrouvés après redémarrage', async () => {
  assert.deepEqual(readPictogramFavorites(), []);
  togglePictogramFavorite('1f984');
  togglePictogramFavorite('1f43a');
  assert.deepEqual(readPictogramFavorites(), ['1f43a', '1f984']);
  const restarted = await import(`../src/pictograms/preferences.js?restart=${Date.now()}`);
  assert.deepEqual(restarted.readPictogramFavorites(), ['1f43a', '1f984']);
  togglePictogramFavorite('1f984');
  assert.deepEqual(restarted.readPictogramFavorites(), ['1f43a']);
  assert.equal(store.get(KEYS.PICTOGRAM_FAVORITES), '["1f43a"]');
});

test('récents : dédoublonnés, plus récent d’abord, bornés, indépendants des favoris', () => {
  togglePictogramFavorite('1f409');
  recordPictogramUse('1f984');
  recordPictogramUse('1f43a');
  recordPictogramUse('1f984');
  assert.deepEqual(readPictogramRecents(), ['1f984', '1f43a']);
  for (let i = 0; i < MAX_PICTOGRAM_RECENTS + 5; i += 1) recordPictogramUse((0x1f400 + i).toString(16));
  assert.equal(readPictogramRecents().length, MAX_PICTOGRAM_RECENTS);
  assert.equal(readPictogramRecents()[0], (0x1f400 + MAX_PICTOGRAM_RECENTS + 4).toString(16));
  assert.deepEqual(readPictogramFavorites(), ['1f409']);
});

test('valeurs illisibles ou clés invalides : ignorées sans bloquer le chargement', () => {
  store.set(KEYS.PICTOGRAM_FAVORITES, '{pas du json');
  assert.deepEqual(readPictogramFavorites(), []);
  store.set(KEYS.PICTOGRAM_FAVORITES, JSON.stringify(['1f984', '../x', 42, '1f984', 'ffff']));
  assert.deepEqual(readPictogramFavorites(), ['1f984', 'ffff']);
  recordPictogramUse('pas-une-cle');
  assert.deepEqual(readPictogramRecents(), []);
});

test('lecture : récents bornés même si la liste stockée est trop longue ; compteur sur les dessins présents', async () => {
  const stored = Array.from({ length: MAX_PICTOGRAM_RECENTS + 10 }, (_, i) => (0x1f400 + i).toString(16));
  store.set(KEYS.PICTOGRAM_RECENTS, JSON.stringify(stored));
  assert.deepEqual(readPictogramRecents(), stored.slice(0, MAX_PICTOGRAM_RECENTS));
  const { presentPictogramCount } = await import('../src/pictograms/library.js');
  const entries = [{ key: '1f984' }, { key: '1f43a' }];
  assert.equal(presentPictogramCount(entries, ['1f984', 'ffff', '1f43a', '1f984']), 2, 'dessin retiré du catalogue non compté');
  assert.equal(presentPictogramCount(null, ['1f984']), 0, 'catalogue pas encore chargé');
});

test('les abonnés sont prévenus des changements', () => {
  let calls = 0;
  const stop = subscribePictogramPreferences(() => { calls += 1; });
  togglePictogramFavorite('1f984');
  recordPictogramUse('1f984');
  stop();
  togglePictogramFavorite('1f984');
  assert.equal(calls, 2);
});
