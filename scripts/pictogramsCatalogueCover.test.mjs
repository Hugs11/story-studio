import test from 'node:test';
import assert from 'node:assert/strict';
import { applyPictogramCover, captureCatalogueCover, PICTOGRAM_COVER } from '../src/pictograms/catalogueCoverPictogram.js';

// Jaquette d'une fiche du catalogue depuis la bibliothèque.
// Moteur du catalogue factice ; attentes écrites à la main.
const KEY = '1f984';

// Forme de `catalogue_get_card` (`services/catalogue/data/card.rs`, `get_card`) : `fields` est une liste
// d'entrées `{ field, language, effective, … }` et ne décrit pas la jaquette ; la `coverSignature`
// n'existe que dans la liste (`grouping.rs`), donc dans la fiche affichée.
function detail(ficheRevision, catalogueRevision) {
  return {
    ficheId: 'f1', offlineReason: null, ficheRevision, catalogueRevision, sourcesRevision: 1, favorite: false,
    tagIds: [], tags: [], tagOrigins: {}, uuid: null, uuidProvenance: null, reference: null,
    fields: [{ field: 'producer', language: null, effective: { presence: 'value', value: 'Témoin' } }],
    provenance: [], exemplars: [],
  };
}

function setup({ stageFails = false, mutateFails = false } = {}) {
  const state = {
    card: detail(4, 10),
    shown: { ficheId: 'f1', coverSignature: 'sig-pack' },
    staged: new Set(),
    discarded: [],
    mutations: [],
    recents: [],
    active: true,
    log: [],
  };
  let counter = 0;
  const deps = {
    async stage(key) {
      state.log.push(`stage:${key}`);
      if (stageFails) throw new Error('illisible');
      const id = `s${++counter}`;
      state.staged.add(id);
      return { coverStagingId: id };
    },
    async discard(ids) { for (const id of ids) { state.staged.delete(id); state.discarded.push(id); } },
    async reload() { state.log.push('reload'); return structuredClone(state.card); },
    async mutate(mutation, revision) {
      state.log.push('mutate');
      if (mutateFails) throw Object.assign(new Error('révision'), { code: 'CATALOG_REVISION_CONFLICT' });
      state.mutations.push({ mutation, revision });
      state.staged.delete(mutation.changes[0].coverStagingId);
      state.card = detail(state.card.ficheRevision + 1, revision + 1);
      state.shown = { ficheId: 'f1', coverSignature: 'sig-picto' };
    },
    isActive: () => state.active,
    readShownCover: () => state.shown,
    requestKey: () => 'req-1',
  };
  return { state, deps, onAssigned: (key) => state.recents.push(key) };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

test('jaquette : préparée puis posée par setMetadataBatch avec la révision capturée ; récents après succès', async () => {
  const context = setup();
  const capture = captureCatalogueCover(context.state.card, context.state.shown);
  const result = await applyPictogramCover({ capture, key: KEY, deps: context.deps, onAssigned: context.onAssigned });
  assert.equal(result.status, PICTOGRAM_COVER.ASSIGNED);
  assert.deepEqual(context.state.mutations, [{
    mutation: {
      kind: 'setMetadataBatch', ficheId: 'f1', expectedFicheRevision: 4, requestKey: 'req-1',
      changes: [{ field: 'cover', state: 'defined', coverStagingId: 's1' }],
    },
    revision: 10,
  }]);
  assert.deepEqual(context.state.log, [`stage:${KEY}`, 'reload', 'mutate']);
  assert.deepEqual(context.state.discarded, []);
  await settle();
  assert.deepEqual(context.state.recents, [KEY]);
});

for (const [label, change] of [
  ['autre fiche', (state) => { state.card = { ...state.card, ficheId: 'f2' }; }],
  ['fiche modifiée', (state) => { state.card = { ...state.card, ficheRevision: 5 }; }],
  ['jaquette affichée changée, révision constante', (state) => { state.shown = { ...state.shown, coverSignature: 'sig-autre' }; }],
  ['autre fiche affichée', (state) => { state.shown = { ficheId: 'f2', coverSignature: 'sig-pack' }; }],
]) {
  test(`jaquette : ${label} pendant le choix → refus, préparation libérée, ni écriture ni récents`, async () => {
    const context = setup();
    const capture = captureCatalogueCover(context.state.card, context.state.shown);
    change(context.state);
    const result = await applyPictogramCover({ capture, key: KEY, deps: context.deps, onAssigned: context.onAssigned });
    assert.equal(result.status, PICTOGRAM_COVER.CONFLICT);
    assert.deepEqual(context.state.mutations, []);
    assert.deepEqual(context.state.discarded, ['s1']);
    assert.equal(context.state.staged.size, 0);
    await settle();
    assert.deepEqual(context.state.recents, []);
  });
}

test('jaquette : échec de la mutation → préparation libérée, erreur rendue, pas de récents', async () => {
  const context = setup({ mutateFails: true });
  const result = await applyPictogramCover({ capture: captureCatalogueCover(context.state.card, context.state.shown), key: KEY, deps: context.deps, onAssigned: context.onAssigned });
  assert.equal(result.status, PICTOGRAM_COVER.FAILED);
  assert.equal(result.error.code, 'CATALOG_REVISION_CONFLICT');
  assert.deepEqual(context.state.discarded, ['s1']);
  await settle();
  assert.deepEqual(context.state.recents, []);
});

test('jaquette : préparation impossible → échec, rien à libérer ni à écrire', async () => {
  const context = setup({ stageFails: true });
  const result = await applyPictogramCover({ capture: captureCatalogueCover(context.state.card, context.state.shown), key: KEY, deps: context.deps, onAssigned: context.onAssigned });
  assert.equal(result.status, PICTOGRAM_COVER.FAILED);
  assert.deepEqual(context.state.log, [`stage:${KEY}`]);
  assert.deepEqual(context.state.discarded, []);
});

test('jaquette : fiche fermée pendant la préparation → abandon, préparation libérée', async () => {
  const context = setup();
  const stage = context.deps.stage;
  context.deps.stage = async (key) => { const staged = await stage(key); context.state.active = false; return staged; };
  const result = await applyPictogramCover({ capture: captureCatalogueCover(context.state.card, context.state.shown), key: KEY, deps: context.deps, onAssigned: context.onAssigned });
  assert.equal(result.status, PICTOGRAM_COVER.STALE);
  assert.deepEqual(context.state.discarded, ['s1']);
  assert.deepEqual(context.state.mutations, []);
});

test('jaquette : fiche déjà fermée → rien n’est préparé', async () => {
  const context = setup();
  context.state.active = false;
  const result = await applyPictogramCover({ capture: captureCatalogueCover(context.state.card, context.state.shown), key: KEY, deps: context.deps });
  assert.equal(result.status, PICTOGRAM_COVER.STALE);
  assert.deepEqual(context.state.log, []);
});

test('jaquette : aucune dépendance de projet ni d’archive dans le module', async () => {
  const { readFileSync } = await import('node:fs');
  const source = readFileSync(new URL('../src/pictograms/catalogueCoverPictogram.js', import.meta.url), 'utf8');
  assert.equal(/^import /m.test(source), false);
});

test('jaquette : capture sans la jaquette de cette fiche (affichage d’une autre) → refus', async () => {
  const context = setup();
  const capture = captureCatalogueCover(context.state.card, { ficheId: 'f9', coverSignature: 'sig-pack' });
  const result = await applyPictogramCover({ capture, key: KEY, deps: context.deps });
  assert.equal(result.status, PICTOGRAM_COVER.CONFLICT);
  assert.deepEqual(context.state.mutations, []);
  assert.deepEqual(context.state.discarded, ['s1']);
});

test('jaquette : fiche sans jaquette affichée (signature nulle) → posée', async () => {
  const context = setup();
  context.state.shown = { ficheId: 'f1', coverSignature: null };
  const result = await applyPictogramCover({ capture: captureCatalogueCover(context.state.card, context.state.shown), key: KEY, deps: context.deps });
  assert.equal(result.status, PICTOGRAM_COVER.ASSIGNED);
});
