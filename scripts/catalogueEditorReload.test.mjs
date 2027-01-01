import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { runner } from './reactHookDriver.mjs';
const { useCatalogueOpen } = await import('../src/hooks/useCatalogueOpen.js');
const { useCatalogueEntries } = await import('../src/hooks/useCatalogueEntries.js');
const { createReloadScheduler } = await import('../src/store/catalogue/entriesState.js');

const settle = async () => { for (let i = 0; i < 40; i++) await Promise.resolve(); };
const exemplar = id => ({ id, format: 'project', available: true, state: 'available' });

/** The editor opening wired to the real list, over an engine that refuses any revision but its own. */
async function bench(ids, { prepare = null, onWarning = async () => null } = {}) {
  const engine = { revision: 1, ids, held: null, reads: 0, notify: null };
  const requests = [], opened = [], errors = [];
  const listApi = {
    subscribeChanges: callback => { engine.notify = () => callback({ revision: engine.revision }); return () => {}; },
    // The revision is read when the load starts, the answer may come later.
    listAllEntries: async () => {
      engine.reads += 1;
      const answer = { revision: engine.revision, cards: [{ id: 'c', exemplars: engine.ids.map(exemplar) }] };
      if (engine.held) await engine.held.promise;
      return answer;
    },
  };
  const openApi = { prepareEditorEntry: async args => {
    requests.push([args.exemplarId, args.expectedRevision]);
    await prepare?.(engine, requests.length, args);
    if (args.expectedRevision !== engine.revision) throw { code: 'CATALOG_TARGET_REVISION_CHANGED' };
    return { kind: 'project', path: `/${args.exemplarId}.mbah` };
  } };
  let hook, entries;
  const app = runner(() => {
    entries = useCatalogueEntries({ api: listApi });
    hook = useCatalogueOpen({ api: openApi, cardsById: new Map(entries.cards.map(card => [card.id, card])), revision: entries.revision,
      onOpen: async target => opened.push(target.path), onError: error => errors.push(error.code), onWarning, onRefresh: entries.refresh });
  });
  const render = () => { app.render(); app.flush(); };
  render(); await settle(); render();
  return { engine, requests, opened, errors, render,
    get choice() { return hook.choice; },
    get entries() { return entries; },
    hold() { let release; const promise = new Promise(resolve => { release = resolve; }); engine.held = { promise }; return () => { engine.held = null; release(); }; },
    click(target) { hook.edit({ card: entries.cards[0], exemplar: target && entries.cards[0].exemplars.find(item => item.id === target), revision: entries.revision }); },
    async done() { await settle(); render(); render(); },
    unmount: () => app.unmount() };
}

test('a single file clicked while the list is reloading opens at the revision read afterwards', async () => {
  const b = await bench(['a']);
  const release = b.hold();
  b.engine.revision = 2;
  void b.entries.refresh();
  b.click(); await b.done();
  release(); await b.done();
  assert.equal(b.choice.state.open, false);
  assert.deepEqual(b.errors, []);
  assert.deepEqual(b.opened, ['/a.mbah']);
  assert.deepEqual(b.requests, [['a', 1], ['a', 2]]);
  b.unmount();
});

test('a load begun before the change is not trusted: the list is read again after it', async () => {
  const b = await bench(['a']);
  const release = b.hold();
  void b.entries.refresh();
  b.engine.revision = 2;
  b.click(); await b.done();
  release(); await b.done();
  assert.equal(b.choice.state.open, false);
  assert.deepEqual(b.opened, ['/a.mbah']);
  assert.equal(b.engine.reads, 3);
  b.unmount();
});

test('a single file is retried when the engine moves again between the reload and the retry', async () => {
  const b = await bench(['a'], { prepare: (engine, call) => { if (call <= 2) engine.revision += 1; } });
  b.click(); await b.done();
  assert.equal(b.choice.state.open, false);
  assert.deepEqual(b.errors, []);
  assert.deepEqual(b.requests, [['a', 1], ['a', 2], ['a', 3]]);
  assert.deepEqual(b.opened, ['/a.mbah']);
  b.unmount();
});

test('a catalogue that never settles ends with one error, without a choice, and the button works again', async () => {
  let moving = true;
  const b = await bench(['a'], { prepare: engine => { if (moving) engine.revision += 1; } });
  b.click(); await b.done();
  assert.equal(b.requests.length, 4);
  assert.deepEqual(b.errors, ['CATALOG_TARGET_REVISION_CHANGED']);
  assert.equal(b.choice.state.open, false);
  assert.deepEqual(b.opened, []);
  moving = false;
  b.click(); await b.done();
  assert.deepEqual(b.opened, ['/a.mbah']);
  b.unmount();
});

test('a reload that does not answer gives up with the error and frees the button', async () => {
  const b = await bench(['a']);
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const release = b.hold();
    b.engine.revision = 2;
    b.click(); await b.done();
    assert.deepEqual(b.errors, []);
    mock.timers.tick(5000); await b.done();
    assert.deepEqual(b.errors, ['CATALOG_TARGET_REVISION_CHANGED']);
    assert.equal(b.choice.state.open, false);
    b.click(); await b.done();
    assert.equal(b.requests.length, 2, 'the button works before the late answer');
    release(); await b.done();
    assert.deepEqual(b.opened, ['/a.mbah']);
  } finally { mock.timers.reset(); b.unmount(); }
});

test('after the last refusal, a reload that does not answer does not hold the button', async () => {
  let release;
  const b = await bench(['a'], { prepare: (engine, call) => {
    if (call <= 4) engine.revision += 1;
    if (call === 4) release = b.hold();
  } });
  b.click(); await b.done();
  assert.deepEqual(b.errors, ['CATALOG_TARGET_REVISION_CHANGED']);
  b.click(); await b.done();
  assert.equal(b.requests.length, 5);
  release(); await b.done();
  assert.deepEqual(b.opened, ['/a.mbah']);
  b.unmount();
});

for (const [decision, kept, expected] of [['project', ['z', 'p'], '/p.mbah'], ['pack', ['z', 'p'], '/z.zip'], ['project', ['z'], null]]) {
  test(`the ${decision} chosen in the warning is kept by the retry${expected ? '' : ', never replaced once gone'}`, async () => {
    let warnings = 0;
    const requests = [], opened = [];
    let hook, moved = false;
    const card = { id: 'c', exemplars: [{ ...exemplar('z'), format: 'zip' }, exemplar('p')] };
    const app = runner(() => { hook = useCatalogueOpen({ cardsById: new Map([['c', card]]), revision: 1,
      api: { prepareEditorEntry: async ({ exemplarId, expectedRevision }) => {
        requests.push([exemplarId, expectedRevision]);
        const ids = moved ? kept : ['z', 'p'];
        if (expectedRevision !== (moved ? 2 : 1) || !ids.includes(exemplarId)) throw { code: 'CATALOG_TARGET_REVISION_CHANGED' };
        return exemplarId === 'p' ? { kind: 'project', path: '/p.mbah' }
          : { kind: 'pack', path: '/z.zip', existingProject: ids.includes('p') ? { exemplarId: 'p', path: '/p.mbah', modifiedAt: 1 } : null };
      } },
      onOpen: async target => opened.push(target.path ?? target.source.path), onError: () => {}, onRefresh: async () => 2,
      onWarning: async () => { warnings += 1; moved = true; return decision; } }); });
    app.render(); app.flush();
    hook.edit({ card, exemplar: card.exemplars[0], revision: 1 }); await settle(); app.render();
    const chosen = decision === 'project' ? 'p' : 'z';
    assert.deepEqual(requests, [['z', 1], [chosen, 1], [chosen, 2]]);
    assert.deepEqual(opened, expected ? [expected] : []);
    assert.equal(warnings, 1, 'the question is not asked twice');
    assert.equal(hook.choice.state.open, !expected);
    app.unmount();
  });
}

test('a single file gone during the update reports its own error and opens nothing', async () => {
  const b = await bench(['a'], { prepare: (engine, call) => {
    if (call === 1) engine.revision = 2;
    else throw { code: 'CATALOG_FILE_DISAPPEARED' };
  } });
  b.click(); await b.done();
  assert.deepEqual(b.errors, ['CATALOG_FILE_DISAPPEARED']);
  assert.equal(b.choice.state.open, false);
  assert.deepEqual(b.opened, []);
  b.unmount();
});

test('a file changed on disk but not indexed yet reports the error without a one-line choice', async () => {
  const b = await bench(['a'], { prepare: () => { throw { code: 'CATALOG_TARGET_REVISION_CHANGED' }; } });
  b.click(); await b.done();
  assert.deepEqual(b.requests, [['a', 1]]);
  assert.deepEqual(b.errors, ['CATALOG_TARGET_REVISION_CHANGED']);
  assert.equal(b.choice.state.open, false);
  b.unmount();
});

test('a named file among several is retried once, then the choice reopens', async () => {
  const b = await bench(['a', 'b'], { prepare: engine => { engine.revision += 1; } });
  b.click('b'); await b.done();
  assert.deepEqual(b.requests, [['b', 1], ['b', 2]]);
  assert.deepEqual(b.errors, ['CATALOG_TARGET_REVISION_CHANGED']);
  assert.equal(b.choice.state.open, true);
  assert.deepEqual(b.opened, []);
  b.unmount();
});

test('scheduler: waiting callers share one load begun after the running one, others are not held', async () => {
  const releases = []; const timers = [];
  const scheduler = createReloadScheduler({ run: () => new Promise(resolve => { releases.push(resolve); }),
    setTimer: fn => { timers.push(fn); return timers.length; }, clearTimer: id => { timers[id - 1] = null; } });
  const first = scheduler.now();
  const waiting = [scheduler.now({ afterRunning: true }), scheduler.now({ afterRunning: true })];
  assert.equal(await scheduler.now(), undefined);
  scheduler.request(2);
  releases[0](1); assert.equal(await first, 1);
  assert.equal(releases.length, 2, 'started at once, without the grouping delay');
  assert.ok(timers.every(fn => fn === null), 'the pending request is served by the same load');
  releases[1](2);
  assert.deepEqual(await Promise.all(waiting), [2, 2]);
  void scheduler.now();
  const abandoned = scheduler.now({ afterRunning: true });
  scheduler.dispose();
  assert.equal(await abandoned, undefined);
  releases[2](3); await settle();
  assert.equal(releases.length, 3);
});
