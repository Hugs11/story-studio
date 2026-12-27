// Le rangement du graphe, partagé par le bouton de la colonne et par le
// clavier.
//
// Il vivait dans le bouton : le raccourci ne pouvait ni savoir qu'un rangement
// était déjà en cours. Ces essais tiennent l'état commun — un seul rangement à
// la fois, et rien quand l'édition est suspendue. Le refus est annoncé par la
// session d'édition.

import { runner } from './reactHookDriver.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';

import { sampleView } from './advancedViewFixtures.mjs';

const { buildGraphIndex } = await import('../src/store/advancedGraphView/graphViewModel.js');
const { useGraphArrangement } = await import('../src/components/AdvancedWorkspace/useGraphArrangement.js');

function mount(options) {
  const hook = runner(() => useGraphArrangement(options));
  return { render: () => hook.render() };
}

test('un rangement appliqué envoie les positions du parcours', async () => {
  const applied = [];
  const arrangement = mount({
    index: buildGraphIndex(sampleView()),
    applyLayout: async (entries) => { applied.push(entries); return true; },
  });
  assert.equal(await arrangement.render().arrange(), true);
  assert.equal(applied.length, 1);
  assert.ok(applied[0].length > 0);
  assert.ok(applied[0].every((entry) => typeof entry.path === 'string'
    && Number.isFinite(entry.x) && Number.isFinite(entry.y)));
  const after = arrangement.render();
  assert.equal(after.busy, false);
});

test('un seul rangement à la fois, quel que soit le déclencheur', async () => {
  let release;
  const calls = [];
  const arrangement = mount({
    index: buildGraphIndex(sampleView()),
    applyLayout: (entries) => {
      calls.push(entries);
      return new Promise((resolve) => { release = () => resolve(true); });
    },
  });
  const first = arrangement.render().arrange();
  // Le bouton et la touche arrivent dans le même tour : le second ne part pas.
  assert.equal(await arrangement.render().arrange(), false);
  assert.equal(calls.length, 1);
  assert.equal(arrangement.render().busy, true);
  release();
  assert.equal(await first, true);
  assert.equal(arrangement.render().busy, false);
});

test('un refus rend la main sans marquer le rangement comme fait', async () => {
  const arrangement = mount({
    index: buildGraphIndex(sampleView()),
    applyLayout: async () => false,
  });
  assert.equal(await arrangement.render().arrange(), false);
  assert.equal(arrangement.render().busy, false);
  assert.equal(arrangement.render().disabled, false);
});

test('pendant un geste en cours, ni le bouton ni la touche ne rangent', async () => {
  const calls = [];
  const arrangement = mount({
    index: buildGraphIndex(sampleView()),
    applyLayout: async (entries) => { calls.push(entries); return true; },
    disabled: true,
  });
  const state = arrangement.render();
  assert.equal(state.disabled, true);
  assert.equal(await state.arrange(), false);
  assert.deepEqual(calls, []);
});

test('a graph whose nodes all have a duplicate identifier cannot be arranged, and says so', async () => {
  const duplicate = (node) => ({ ...node, uniqueId: false });
  const view = sampleView();
  const calls = [];
  const options = (index) => ({ index, applyLayout: async (entries) => { calls.push(entries); return true; } });

  const blocked = mount(options(buildGraphIndex({
    ...view, stages: view.stages.map(duplicate), actions: view.actions.map(duplicate),
  })));
  const state = blocked.render();
  assert.equal(state.duplicatesOnly, true);
  assert.equal(state.disabled, true);
  assert.equal(await state.arrange(), false);
  assert.equal(blocked.render().busy, false);
  assert.deepEqual(calls, []);

  // One addressable node is enough: the others are skipped, as before.
  const partial = mount(options(buildGraphIndex({ ...view, stages: view.stages.map(duplicate) }))).render();
  assert.equal(partial.duplicatesOnly, false);
  assert.equal(partial.disabled, false);
  assert.equal(await partial.arrange(), true);
  assert.equal(calls.length, 1);

  const empty = mount(options(buildGraphIndex({ ...view, stages: [], actions: [], edges: [] }))).render();
  assert.equal(empty.duplicatesOnly, false, 'an empty graph has no duplicate to blame');
});
