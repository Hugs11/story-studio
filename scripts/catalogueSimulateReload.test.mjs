import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { runner } from './reactHookDriver.mjs';
// Some modules are imported without their extension, as Vite allows.
registerHooks({ resolve: (specifier, context, next) => next(/^\.\.?\//.test(specifier) && !/\.\w+$/.test(specifier) ? `${specifier}.js` : specifier, context) });
const { useCatalogueOpenSimulation } = await import('../src/hooks/useCatalogueOpenSimulation.js');
const { useCatalogueConsultation } = await import('../src/hooks/useCatalogueConsultation.js');
const { useCatalogueEntries } = await import('../src/hooks/useCatalogueEntries.js');
const { useCatalogueMenus } = await import('../src/hooks/useCatalogueMenus.js');

const settle = async () => { for (let i = 0; i < 60; i++) await Promise.resolve(); };
const exemplar = id => ({ id, format: 'studioPack', path: `/${id}.zip`, available: true, state: 'available' });
const CHANGED = 'CATALOG_TARGET_REVISION_CHANGED';

/** The simulator wired to the real list, over an engine that refuses any revision but its own. */
async function bench(ids, { open = null } = {}) {
  const engine = { revision: 1, ids, reference: null, held: null, reads: 0, live: new Set() };
  const requests = [], closed = [];
  const listApi = {
    subscribeChanges: () => () => {},
    // The revision is read when the load starts, the answer may come later.
    listAllEntries: async () => {
      engine.reads += 1;
      const answer = { revision: engine.revision, cards: [{ id: 'c', referenceExemplarId: engine.reference, exemplars: engine.ids.map(exemplar) }] };
      if (engine.held) await engine.held.promise;
      return answer;
    },
  };
  const openApi = {
    openConsultation: async ({ consultationId, exemplarId, expectedRevision }) => {
      // Like the engine: a live token is refused, a failed preparation frees it.
      assert.equal(engine.live.has(consultationId), false);
      requests.push([exemplarId, expectedRevision]);
      await open?.(engine, requests.length);
      if (expectedRevision !== engine.revision) throw { code: CHANGED };
      engine.live.add(consultationId);
      return { kind: 'pack', graph: { stageNodes: [], actionNodes: [] }, mediaTypes: {}, exemplarId };
    },
    closeConsultation: async token => { closed.push(token); engine.live.delete(token); return { closed: true }; },
  };
  let hook, entries, ficheId = null, active = true;
  const app = runner(() => {
    entries = useCatalogueEntries({ api: listApi });
    const menus = useCatalogueMenus();
    hook = useCatalogueOpenSimulation({ api: openApi, active, cardsById: new Map(entries.cards.map(card => [card.id, card])), revision: entries.revision,
      ficheId, setFicheId: id => { ficheId = id; }, menus, onError: error => assert.fail(error.code), onRefresh: entries.refresh });
  });
  const render = () => { app.render(); app.flush(); };
  const done = async () => { await settle(); render(); render(); };
  render(); await done();
  return { engine, requests, closed, done,
    get state() { return hook.consultation.state; },
    get choice() { return hook.choice; },
    get hook() { return hook; },
    get entries() { return entries; },
    hold() { let release; const promise = new Promise(resolve => { release = resolve; }); engine.held = { promise }; return () => { engine.held = null; release(); }; },
    click(target) { hook.simulate({ card: entries.cards[0], exemplar: target && entries.cards[0].exemplars.find(item => item.id === target), revision: entries.revision, returnFocusId: 'card' }); },
    leave() { active = false; },
    unmount: () => app.unmount() };
}

test('a single file simulated while the list is reloading starts at the revision read afterwards', async () => {
  const b = await bench(['a']);
  const release = b.hold();
  b.engine.revision = 2;
  void b.entries.refresh();
  b.click(); await b.done();
  release(); await b.done();
  assert.equal(b.state.error, null);
  assert.equal(b.state.status, 'ready');
  assert.deepEqual(b.requests, [['a', 1], ['a', 2]]);
  b.unmount();
});

test('a single file is retried when the engine moves again, on the same consultation', async () => {
  const b = await bench(['a'], { open: (engine, call) => { if (call <= 2) engine.revision += 1; } });
  b.click(); await b.done();
  assert.equal(b.state.status, 'ready');
  assert.deepEqual(b.requests, [['a', 1], ['a', 2], ['a', 3]]);
  assert.deepEqual([...b.engine.live], [b.state.token]);
  b.hook.consultation.close({ restore: false }); await b.done();
  assert.equal(b.engine.live.size, 0);
  b.unmount();
});

test('a catalogue that never settles ends with the error, and its button relaunches without a choice', async () => {
  let moving = true;
  const b = await bench(['a'], { open: engine => { if (moving) engine.revision += 1; } });
  b.click(); await b.done();
  assert.equal(b.requests.length, 4);
  assert.equal(b.state.status, 'failed');
  assert.equal(b.state.error.code, CHANGED);
  assert.equal(b.state.retry, 'relaunch');
  moving = false;
  b.hook.consultation.relaunch(); await b.done();
  assert.equal(b.state.status, 'ready');
  assert.deepEqual(b.state.origin, { ficheId: null, focusId: 'card' });
  assert.equal(b.choice.state.open, false);
  b.unmount();
});

test('a file changed on disk but not indexed yet is not requested in a loop', async () => {
  const b = await bench(['a'], { open: () => { throw { code: CHANGED }; } });
  b.click(); await b.done();
  assert.deepEqual(b.requests, [['a', 1]]);
  assert.equal(b.state.retry, 'relaunch');
  b.unmount();
});

test('a reload that does not answer gives up with the error', async () => {
  const b = await bench(['a']);
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const release = b.hold();
    b.engine.revision = 2;
    b.click(); await b.done();
    assert.equal(b.state.status, 'preparing');
    mock.timers.tick(5000); await b.done();
    assert.equal(b.state.status, 'failed');
    assert.equal(b.state.retry, 'relaunch');
    release(); await b.done();
    assert.equal(b.state.status, 'failed', 'the late reload starts nothing');
    b.hook.consultation.relaunch(); await b.done();
    assert.equal(b.state.status, 'ready');
  } finally { mock.timers.reset(); b.unmount(); }
});

for (const [name, leave] of [
  ['closing the simulator', b => b.hook.consultation.close({ restore: false })],
  ['leaving the catalogue', b => b.leave()],
  ['unmounting', b => b.unmount()],
]) {
  test(`${name} during the reload opens nothing afterwards and leaves no live consultation`, async () => {
    const b = await bench(['a']);
    const release = b.hold();
    b.engine.revision = 2;
    b.click(); await b.done();
    const { token } = b.state;
    leave(b);
    if (name !== 'unmounting') await b.done();
    release(); await settle();
    if (name !== 'unmounting') { await b.done(); assert.equal(b.hook.consultation.visible, false); b.unmount(); }
    assert.deepEqual(b.requests, [['a', 1]]);
    assert.equal(b.engine.live.size, 0);
    assert.ok(b.closed.includes(token));
  });
}

test('closing during the retried preparation releases its late result', async () => {
  let answer;
  const b = await bench(['a'], { open: (engine, call) => {
    if (call === 1) engine.revision = 2;
    else return new Promise(resolve => { answer = resolve; });
  } });
  b.click(); await b.done();
  assert.equal(b.requests.length, 2);
  b.hook.consultation.close({ restore: false }); await b.done();
  answer(); await b.done();
  assert.equal(b.hook.consultation.visible, false);
  assert.equal(b.engine.live.size, 0);
  b.unmount();
});

test('a second launch during the reload replaces the first one', async () => {
  const b = await bench(['a']);
  const release = b.hold();
  b.engine.revision = 2;
  b.click(); await b.done();
  const first = b.state.token;
  b.click(); await b.done();
  release(); await b.done();
  assert.equal(b.state.status, 'ready');
  assert.notEqual(b.state.token, first);
  assert.deepEqual(b.requests, [['a', 1], ['a', 1], ['a', 2]]);
  assert.deepEqual([...b.engine.live], [b.state.token]);
  b.unmount();
});

test('with several files nothing is retried: the choice is offered again', async () => {
  const b = await bench(['a', 'b'], { open: (engine, call) => { if (call === 1) engine.revision = 2; } });
  b.click('b'); await b.done();
  assert.deepEqual(b.requests, [['b', 1]]);
  assert.equal(b.state.retry, 'choose');
  await b.entries.refresh(); await b.done();
  b.hook.chooseAgain(b.state); await b.done();
  assert.equal(b.choice.state.open, true);
  assert.equal(b.choice.items.length, 2);
  b.choice.choose(b.choice.items[1]); await b.done();
  assert.deepEqual(b.requests, [['b', 1], ['b', 2]]);
  assert.equal(b.state.status, 'ready');
  b.unmount();
});

test('a choice left open follows the catalogue when another card changes', async () => {
  const b = await bench(['a', 'b']);
  b.click(); await b.done();
  assert.equal(b.choice.state.open, true);
  b.choice.dispatch({ type: 'last' }); await b.done();
  b.engine.revision = 2;
  await b.entries.refresh(); await b.done();
  assert.equal(b.choice.state.activeIndex, 1, 'the active row is kept');
  b.choice.choose(b.choice.items[1]); await b.done();
  assert.deepEqual(b.requests, [['b', 2]]);
  assert.equal(b.state.status, 'ready');
  b.unmount();
});

test('a choice opened from an older display follows the list it shows and keeps the reference copy active', async () => {
  const b = await bench(['a', 'b']);
  b.engine.reference = 'b';
  await b.entries.refresh(); await b.done();
  const shown = { card: b.entries.cards[0], revision: b.entries.revision };
  b.engine.revision = 2;
  b.engine.ids = ['b', 'a'];
  await b.entries.refresh(); await b.done();
  b.hook.simulate(shown); await b.done();
  assert.deepEqual(b.choice.items.map(item => item.id), ['b', 'a']);
  assert.equal(b.choice.items[b.choice.state.activeIndex].id, 'b');
  b.choice.choose(b.choice.items[0]); await b.done();
  assert.deepEqual(b.requests, [['b', 2]]);
  assert.equal(b.state.status, 'ready');
  b.unmount();
});

test('a project saved meanwhile is read again before the retry', async () => {
  let revision = 2, saved = 'old', hook;
  const sent = [];
  const api = {
    openConsultation: async ({ expectedRevision, projectJson }) => {
      sent.push([expectedRevision, projectJson]);
      if (expectedRevision !== revision) throw { code: CHANGED };
      return { kind: 'pack', graph: { stageNodes: [], actionNodes: [] }, mediaTypes: {} };
    },
    closeConsultation: async () => ({ closed: true }),
  };
  const app = runner(() => { hook = useCatalogueConsultation({ api, readProject: async () => saved, onRefresh: async () => { saved = 'new'; return revision; } }); });
  app.render(); app.flush();
  await hook.launch({ exemplar: { id: 'p', format: 'project', path: '/p.mbah' }, expectedRevision: 1, onlyFile: true });
  app.render();
  assert.equal(hook.state.status, 'ready');
  assert.deepEqual(sent, [[1, 'old'], [2, 'new']]);
  app.unmount();
});
