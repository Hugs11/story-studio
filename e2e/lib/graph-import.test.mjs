import assert from 'node:assert/strict';
import test from 'node:test';
import { waitGraphImportSettled } from './graph-import.mjs';

const gesture = (at, name) => ({ at, cmd: 'apply_advanced_gesture', body: { gesture: { gesture: name } } });
const read = at => ({ at, cmd: 'read_advanced_graph_view' });

function simulation(t, entries, { visibleAt = 0, enabledAt = 0 } = {}) {
  let now = 0;
  t.mock.method(Date, 'now', () => now);
  const button = { isVisible: async () => now >= visibleAt, isDisabled: async () => now < enabledAt };
  return {
    page: { getByRole: () => ({ first: () => button }), waitForTimeout: async ms => { now += ms; } },
    events: { ipc: () => entries.filter(entry => entry.at <= now) },
    now: () => now,
  };
}

test('import graphe : chronologie des deux rangements puis lecture, bouton activé et silence', async t => {
  const s = simulation(t, [gesture(0, 'apply-view-layout'), gesture(250, 'apply-layout-to-authoring'), read(500)], { visibleAt: 500, enabledAt: 750 });
  await waitGraphImportSettled(s.page, s.events);
  assert.equal(s.now(), 1250);
});

test('import graphe : tout nouveau geste relance la seconde et exige une nouvelle lecture', async t => {
  const s = simulation(t, [gesture(0, 'apply-view-layout'), gesture(250, 'apply-layout-to-authoring'), read(500), gesture(1000, 'create-stage'), read(2250)]);
  await waitGraphImportSettled(s.page, s.events);
  assert.equal(s.now(), 2250);
});

for (const [label, entries, options] of [
  ['rangement final absent', [gesture(0, 'apply-view-layout'), read(250)], {}],
  ['lecture seulement antérieure', [read(0), gesture(250, 'apply-view-layout'), gesture(500, 'apply-layout-to-authoring')], {}],
  ['bouton désactivé', [gesture(0, 'apply-view-layout'), gesture(250, 'apply-layout-to-authoring'), read(500)], { enabledAt: Infinity }],
  ['bouton absent', [], { visibleAt: Infinity }],
]) {
  test(`import graphe : borne explicite de 30 s si ${label}`, async t => {
    const s = simulation(t, entries, options);
    await assert.rejects(waitGraphImportSettled(s.page, s.events), /Import graphe non stabilisé après 30 s/);
    assert.equal(s.now(), 30_000);
  });
}
