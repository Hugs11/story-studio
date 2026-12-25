import test from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';
import { runner } from './reactHookDriver.mjs';
import { dropElementAt } from '../src/utils/osDropTarget.js';
register('./nodeSourceResolver.mjs', import.meta.url);
const { sortDrop, useCatalogueDrops } = await import('../src/hooks/useCatalogueDrops.js');
const { useCatalogueLanding } = await import('../src/hooks/useCatalogueLanding.js');

const card = id => ({ id, displayTitle: `Titre ${id}` });
const settle = async () => { for (let i = 0; i < 10; i += 1) await new Promise(resolve => setImmediate(resolve)); };
const surface = data => ({ closest: selector => (data && !selector.includes('aria-modal') ? { dataset: data } : null) });

function screen({ answers = {}, kinds = null, element = surface(null), device = { id: 'd', state: 'ready', stories: [{ key: 'a' }, { key: 'b' }], totalBytes: 100, freeBytes: 40 } } = {}) {
  const calls = { add: [], folders: [], notices: [], errors: [], sent: [], selected: [], refreshed: 0, subscriptions: 0 };
  const state = { cards: [], revision: 1, element, loadError: null };
  let emit;
  const options = {
    api: { addPack: async args => {
      calls.add.push(args);
      const answer = answers[args.path];
      if (answer instanceof Error || answer?.code) throw answer;
      return answer;
    } },
    workspace: async () => '/work',
    refresh: () => { calls.refreshed += 1; },
    addFolders: paths => calls.folders.push(paths),
    onNotice: notice => calls.notices.push(notice), onError: error => calls.errors.push(error),
    lunii: { luniiDevices: [device], store: { selectDevice: id => calls.selected.push(id) }, send: { sendCards: (id, ids, at) => calls.sent.push([id, ids, at(device)]) } },
    kindsOf: async paths => kinds ?? new Map(paths.map(path => [path, 'file'])),
    elementAt: () => state.element,
    subscribe: async (drop, hover) => { calls.subscriptions += 1; emit = { drop, hover }; return () => { calls.subscriptions -= 1; }; },
  };
  const app = runner(() => useCatalogueDrops({ ...options, cards: state.cards, revision: state.revision, loadError: state.loadError }));
  const paint = () => { app.render(); app.flush(); return app.render(); };
  paint();
  return { app, calls, state, paint, drop: (paths, point = { x: 1, y: 1 }) => emit.drop(paths, point), hover: (...args) => emit.hover(...args) };
}
const added = (id, revision = 2, alreadyPresent = false) => ({ ficheIds: [].concat(id), alreadyPresent, catalogueRevision: revision });

test('the engine type decides between folder, pack and other file', () => {
  const paths = ['/a/Pack.ZIP', '/a/b.7z', '/a/dossier.zip', '/a/p.mbah', '/a/dossier'];
  const kinds = new Map([['/a/Pack.ZIP', 'file'], ['/a/b.7z', 'file'], ['/a/dossier.zip', 'folder'], ['/a/p.mbah', 'file'], ['/a/dossier', 'folder']]);
  assert.deepEqual(sortDrop(paths, kinds), { folders: ['/a/dossier.zip', '/a/dossier'], packs: ['/a/Pack.ZIP', '/a/b.7z'], others: ['/a/p.mbah'] });
  assert.deepEqual(sortDrop(['/a/b.zip', '/a/c'], null), { folders: ['/a/c'], packs: ['/a/b.zip'], others: [] });
});

test('a dropped pack is shown once its card is loaded, without any send', async () => {
  const view = screen({ answers: { '/dl/x.zip': added('x') } });
  assert.equal(view.calls.subscriptions, 1);
  view.drop(['/dl/x.zip']); await settle();
  assert.deepEqual(view.calls.add, [{ path: '/dl/x.zip', workspaceDir: '/work' }]);
  assert.deepEqual(view.paint().notice, { phase: 'adding', name: 'x.zip' });
  assert.equal(view.calls.refreshed, 1);
  assert.equal(view.paint().landing, null, 'the list still has the previous revision');
  view.state.cards = [card('x')]; view.state.revision = 2;
  const shown = view.paint();
  assert.deepEqual(shown.landing, { ids: ['x'] });
  assert.deepEqual(shown.notice, { phase: 'done', refused: [], added: ['Titre x'], present: [] });
  assert.deepEqual(view.calls.sent, []);
  view.app.unmount();
  assert.equal(view.calls.subscriptions, 0);
});

test('the managed folder is the configured one, even when new projects do not use it', async () => {
  const { managedWorkspace } = await import('../src/store/catalogue/managedWorkspace.js');
  assert.equal(await managedWorkspace(key => (key === 'storyStudioWorkspaceDir' ? '/work' : null)), '/work');
});

test('one refused file never stops the others, and known packs are announced as such', async () => {
  const view = screen({ answers: {
    '/dl/x.zip': added('x'), '/dl/bad.zip': { code: 'CATALOG_PACK_READ_FAILED' }, '/dl/y.7z': added('y', 2, true), '/dl/z.zip': { code: 'CATALOG_FILE_NO_SPACE' },
  } });
  view.drop(['/dl/bad.zip', '/dl/x.zip', '/dl/z.zip', '/dl/y.7z', '/dl/projet.mbah']); await settle();
  view.state.cards = [card('x'), card('y')]; view.state.revision = 2;
  view.paint();
  assert.deepEqual(view.paint().notice, { phase: 'done', refused: ['bad.zip'], added: ['Titre x'], present: ['Titre y'] });
  assert.deepEqual(view.calls.errors.map(error => error.code), ['CATALOG_FILE_NO_SPACE']);
  assert.deepEqual(view.calls.notices, [{ key: 'catalogue:drop.accepted.message', params: {} }]);
  view.app.unmount();
});

test('a drop on a Lunii row sends before that row, known packs included', async () => {
  const view = screen({ element: surface({ luniiDrop: 'row', deviceId: 'd', rowKey: 'b' }), answers: { '/dl/x.zip': added('x'), '/dl/y.zip': added('y', 2, true) } });
  view.drop(['/dl/x.zip', '/dl/y.zip']); await settle();
  view.state.cards = [card('x'), card('y')]; view.state.revision = 2;
  view.paint(); view.paint();
  assert.deepEqual(view.calls.sent, [['d', ['x', 'y'], 1]]);
  view.app.unmount();
});

test('two quick drops land one after the other', async () => {
  const view = screen({ element: surface({ luniiDrop: 'header', deviceId: 'd' }), answers: { '/dl/x.zip': added('x', 2), '/dl/y.zip': added('y', 3) } });
  view.drop(['/dl/x.zip']); view.drop(['/dl/y.zip']); await settle();
  assert.equal(view.calls.add.length, 1);
  view.state.cards = [card('x')]; view.state.revision = 2; view.paint(); await settle();
  assert.equal(view.calls.add.length, 2);
  view.paint();
  view.state.cards = [card('x'), card('y')]; view.state.revision = 3; view.paint();
  assert.deepEqual(view.calls.sent, [['d', ['x'], 2], ['d', ['y'], 2]]);
  view.app.unmount();
});

test('under a modal packs are ignored; folders keep their behaviour', async () => {
  const view = screen({ element: null, kinds: new Map([['/dl/x.zip', 'file'], ['/packs', 'folder'], ['/p.mbah', 'file']]) });
  view.drop(['/dl/x.zip', '/packs', '/p.mbah']); await settle();
  assert.deepEqual(view.calls.add, []);
  assert.deepEqual(view.calls.notices, []);
  assert.deepEqual(view.calls.folders, [['/packs']]);
  view.app.unmount();
});

test('a pack dropped on an open modal is ignored', async () => {
  const modal = { closest: selector => (selector.includes('aria-modal') ? {} : null) };
  const view = screen({ element: modal, answers: { '/dl/x.zip': added('x') } });
  view.drop(['/dl/x.zip']); await settle();
  assert.deepEqual(view.calls.add, []);
  view.app.unmount();
});

test('leaving the catalogue still adds every dropped pack, without any send', async () => {
  const view = screen({ element: surface({ luniiDrop: 'header', deviceId: 'd' }), answers: { '/dl/x.zip': added('x'), '/dl/y.zip': added('y', 3), '/dl/z.zip': added('z', 4) } });
  view.drop(['/dl/x.zip', '/dl/y.zip']); view.drop(['/dl/z.zip']);
  await new Promise(resolve => setImmediate(resolve));
  view.app.unmount(); await settle();
  assert.deepEqual(view.calls.add.map(call => call.path), ['/dl/x.zip', '/dl/y.zip', '/dl/z.zip']);
  assert.deepEqual(view.calls.sent, []);
});

test('files held over a ready Lunii show the drop invitation, a refusing one does not', () => {
  const view = screen({ element: surface({ luniiDrop: 'scroll', deviceId: 'd' }) });
  view.hover({ x: 1, y: 1 }, ['/dl/x.zip', '/dl/y.7z', '/dl/z.txt']);
  const { over } = view.paint();
  assert.deepEqual([over.deviceId, over.index, over.rowKey, over.count, over.gauge.unknown], ['d', 2, null, 2, 2]);
  view.hover({ x: 2, y: 2 });
  assert.equal(view.paint().over, over, 'the same boundary renders nothing new');
  view.hover(null);
  assert.equal(view.paint().over, null);
  view.hover({ x: 1, y: 1 }, ['/dl/photo.png']);
  assert.equal(view.paint().over, null);
  view.app.unmount();
  const locked = screen({ element: surface({ luniiDrop: 'scroll', deviceId: 'd' }), device: { id: 'd', state: 'readOnly', stories: [] } });
  locked.hover({ x: 1, y: 1 }, ['/dl/x.zip']);
  assert.equal(locked.paint().over, null);
  locked.app.unmount();
});

test('the added card is selected with its panel, after clearing filters that hide it', async () => {
  const log = [];
  const view = { filtered: true, setQuery: value => log.push(['query', value]), dispatch: action => log.push([action.type]) };
  const props = { cardsById: new Map([['x', card('x')], ['y', card('y')]]), order: ['y'], view, abandonGuard: { current: null },
    selection: { restore: (...args) => log.push(['select', ...args]) }, openFiche: id => log.push(['open', id]) };
  const landing = { ids: ['x'] };
  globalThis.requestAnimationFrame ??= () => 0;
  const app = runner(() => useCatalogueLanding(landing, props));
  app.render(); app.flush();
  assert.deepEqual(log.splice(0), [['query', ''], ['reset']]);
  props.order = ['x', 'y']; view.filtered = false;
  app.render(); app.flush(); await settle();
  assert.deepEqual(log.splice(0), [['select', { ids: ['x'], anchor: 'x' }, 'x'], ['open', 'x']]);
  props.order = ['y', 'x']; app.render(); app.flush(); await settle();
  assert.deepEqual(log, [], 'a landing is applied once');
  app.unmount();
});

test('an element covered by a modal is no drop target', () => {
  const previous = globalThis.document;
  const inside = {}, modal = { contains: el => el === inside };
  inside.closest = () => modal;
  const outside = { closest: () => null };
  try {
    let top = outside, open = null;
    globalThis.document = { elementsFromPoint: () => [top], querySelector: () => open };
    assert.equal(dropElementAt({ x: 0, y: 0 }), outside);
    open = modal;
    assert.equal(dropElementAt({ x: 0, y: 0 }), null);
    top = inside;
    assert.equal(dropElementAt({ x: 0, y: 0 }), inside);
  } finally { globalThis.document = previous; }
});
