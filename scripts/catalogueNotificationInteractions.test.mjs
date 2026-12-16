import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { transformSync } from 'rolldown/experimental';
import { runner } from './reactHookDriver.mjs';
import './tauriDiskHarness.mjs';
registerHooks({ load(url, context, next) {
  if (url.endsWith('.css')) return { format: 'module', source: '', shortCircuit: true };
  if (url.endsWith('.jsx')) return { format: 'module', source: `import * as InteractionReact from '${new URL('../node_modules/react/index.js', import.meta.url).href}';\n` + transformSync(fileURLToPath(url), readFileSync(fileURLToPath(url), 'utf8'), { jsx: { runtime: 'classic', pragma: 'InteractionReact.createElement', pragmaFrag: 'InteractionReact.Fragment' } }).code, shortCircuit: true };
  return next(url, context);
} });
const { useCatalogueActions } = await import('../src/hooks/useCatalogueActions.js');
const { CatalogueMenuItem, CatalogueMenuPanel } = await import('../src/components/Catalogue/menus/CatalogueMenu.jsx');
const { CLOSED_MENU } = await import('../src/store/catalogue/menuState.js');
const { activityItems, CatalogueActivity } = await import('../src/components/Catalogue/activity/CatalogueActivity.jsx');
const { LuniiRepairNotice } = await import('../src/components/Catalogue/lunii/LuniiRepairNotice.jsx');
const { ficheActionHandlers } = await import('../src/store/catalogue/ficheActionHandlers.js');
const { createLuniiDevices } = await import('../src/store/catalogue/luniiDevices.js');
const { queueReports } = await import('../src/store/catalogue/luniiQueueView.js');
const { presentCatalogueError } = await import('../src/store/catalogue/catalogueApi.js');
const { ErrorDialogProvider } = await import('../src/components/common/Dialog.jsx');
const { useCatalogueRemoval } = await import('../src/hooks/useCatalogueRemoval.js');
const { card } = await import('./catalogueFixtures.mjs');
const elements = node => !node || typeof node !== 'object' ? [] : Array.isArray(node) ? node.flatMap(elements) : [node, ...elements(node.props?.children)];
const find = (tree, predicate) => { const found = elements(tree).find(predicate); assert.ok(found); return found; };

test('adding a source leaves no duplicate activity entry; source refusals remain available', () => {
  const line = notice => notice.key;
  assert.deepEqual(activityItems(line, line, { sourceNotice: { key: 'catalogue:sources.added.message' } }), []);
  for (const key of ['catalogue:sources.duplicate.message', 'catalogue:sources.nested.message']) {
    assert.equal(activityItems(line, line, { sourceNotice: { key } })[0].label, key);
  }
});

test('trash and exemplar removal refresh both fiche surfaces without an activity announcement', () => {
  const calls = [];
  for (const selectionTargets of [false, true]) {
    const handlers = ficheActionHandlers({ card: { id: 'a' }, data: {}, selectionTargets,
      onTrashSettled: () => calls.push('settled'), onRefresh: () => calls.push('refresh'),
      onAnnounce: () => assert.fail('visible removal needs no second confirmation') });
    for (const key of ['catalogue:trash.trashed', 'catalogue:trash.deleted', 'catalogue:fiche.copies.remove.done']) handlers.onTrashDone({ key });
  }
  assert.deepEqual(calls, Array(6).fill(['settled', 'refresh']).flat());
});

test('confirmed catalogue removal refreshes the visible list silently; cancellation removes nothing', async () => {
  const provider = runner(() => ErrorDialogProvider({}));
  const context = provider.render().type;
  const previous = context._currentValue;
  const calls = [];
  let confirmed = false;
  context._currentValue = { showChoiceDialog: async () => confirmed };
  const hook = runner(() => useCatalogueRemoval({
    api: { previewRemoveCards: async ids => ({ ficheIds: ids, count: ids.length, catalogueRevision: 7 }),
      removeCards: async (...args) => calls.push(args) },
    onRemoved: () => calls.push('refresh'), onAnnounce: () => assert.fail('visible removal stays silent'),
    onError: error => { throw error; },
  }));
  try {
    assert.equal(await hook.render()([{ id: 'a' }]), false);
    assert.deepEqual(calls, []);
    confirmed = true;
    assert.equal(await hook.render()([{ id: 'a' }]), true);
    assert.deepEqual(calls, [[['a'], 7], 'refresh']);
  } finally { hook.unmount(); provider.unmount(); context._currentValue = previous; }
});

for (const orphans of [[], [{ key: 'orphan' }]]) test(`Lunii repair with ${orphans.length} orphan: one common notice and no activity opening`, async () => {
  const device = { id: 'd', state: 'ready', stories: [], orphans, banner: [] };
  const store = createLuniiDevices({ inspect: async () => device,
    repair: async () => ({ device, outcomes: [{ status: 'repaired', kept: 3, removed: ['bad'], truncated: true }] }),
  }, { read() {}, write() {} });
  store.reconcile([{ id: 'd', state: 'detected' }]);
  await store.inspect('d');
  await store.mutate('d', 'repair', []);
  const notice = store.getSnapshot().notice;
  assert.deepEqual(notice, { key: 'catalogue:lunii.repairResult', params: { kept: 3, removed: 2, orphans: orphans.length } });
  const view = runner(() => LuniiRepairNotice({ notice: store.getSnapshot().notice, onClose: store.dismissNotice }));
  const tree = view.render();
  assert.equal(tree.props.severity, orphans.length ? 'warning' : 'success');
  assert.equal(tree.props.autoCloseMs, undefined, 'durée et pauses du composant commun');
  assert.match(tree.props.title, /3.*2/);
  // The screen gives the repair only to the card, never to browserNotice.
  const screen = readFileSync(new URL('../src/components/Catalogue/CatalogueScreen.jsx', import.meta.url), 'utf8');
  assert.match(screen, /<LuniiRepairNotice notice=\{lunii.notice\}/);
  assert.doesNotMatch(screen, /browserNotice: lunii.notice/);
  const activity = runner(() => CatalogueActivity({}));
  assert.equal(activity.render(), null);
  activity.flush();
  assert.equal(activity.render(), null);
  tree.props.onClose();
  assert.equal(view.render(), null);
  view.unmount(); activity.unmount();
});

for (const orphans of [[], [{ key: 'orphan' }]]) test(`non-durable Lunii repair with ${orphans.length} orphan: only the write error is visible`, async () => {
  const device = { id: 'd', state: 'ready', stories: [], orphans, banner: [] };
  const store = createLuniiDevices({ inspect: async () => device,
    repair: async () => ({ device, outcomes: [{ status: 'repairedNotDurable', kept: 3, removed: ['bad'], empty: false, truncated: true }] }),
  }, { read() {}, write() {} });
  store.reconcile([{ id: 'd', state: 'detected' }]);
  await store.inspect('d');
  const notices = [];
  const unsubscribe = store.subscribe(() => { if (store.getSnapshot().notice) notices.push(store.getSnapshot().notice); });
  try {
    await store.mutate('d', 'repair', []);
    const state = store.getSnapshot();
    assert.deepEqual(notices, [], 'no repair success is published, even transiently');
    assert.equal(state.notice, null);
    assert.equal(state.error, null, 'the queue report carries the error without a duplicate entry');
    const view = runner(() => LuniiRepairNotice({ notice: state.notice, onClose: store.dismissNotice }));
    try { assert.equal(view.render(), null); } finally { view.unmount(); }
    const line = notice => notice.key;
    const reports = queueReports(state.luniiQueue);
    const items = activityItems(line, line, {
      errors: state.error ? [{ error: state.error, onDismiss: store.dismissError }] : [],
      luniiQueue: { entries: state.luniiQueue, reports, onDismiss: store.dismissQueueReport },
    });
    assert.equal(items.length, 1);
    assert.equal(items[0].kind, 'summary');
    assert.equal(items[0].tone, 'issue');
    assert.equal(reports[0].failed.length, 1);
    assert.equal(reports[0].failed[0].reason.code, 'STORYTELLER_DEVICE_WRITE_FAILED');
    assert.match(presentCatalogueError(reports[0].failed[0].reason).message, /Réessaie/);
  } finally { unsubscribe(); }
});

test('copies and successful reveals stay silent; fallback and failures are still reported', async () => {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const notices = [], errors = [], writes = [];
  let failCopy = false, failReveal = false, fallback = false, actions;
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { clipboard: { writeText: async text => { if (failCopy) throw new Error('clipboard unavailable'); writes.push(text); } } } });
  const c = card({ title: 'Lune', exemplars: [{ id: 'copy', path: '/Packs/a.zip', uuid: 'uuid' }] });
  const app = runner(() => { actions = useCatalogueActions({ api: { revealExemplar: async () => { if (failReveal) throw new Error('reveal failed'); return { fallbackParentOpened: fallback }; } }, onAnnounce: item => notices.push(item), onError: error => errors.push(error) }); });
  try {
    app.render();
    for (const command of ['copyUuid', 'copyTitle']) assert.equal(await actions.copy(command, c, c.exemplars[0]), true);
    assert.deepEqual(writes, ['uuid', 'Lune']); assert.deepEqual(notices, []);
    await actions.reveal({ card: c, exemplars: c.exemplars, revision: 1 }, c.exemplars[0]);
    assert.deepEqual(notices, []);
    fallback = true;
    await actions.reveal({ card: c, exemplars: c.exemplars, revision: 1 }, c.exemplars[0]);
    assert.equal(notices.length, 1); assert.equal(notices[0].key, 'catalogue:actions.reveal.fallback');
    failCopy = true; assert.equal(await actions.copy('copyUuid', c), false);
    failReveal = true; await actions.reveal({ card: c, exemplars: c.exemplars, revision: 1 }, c.exemplars[0]);
    assert.equal(errors.length, 2); assert.equal(notices.length, 1);
  } finally { app.unmount(); if (original) Object.defineProperty(globalThis, 'navigator', original); else delete globalThis.navigator; }
});

for (const command of ['copyUuid']) test(`${command}: mouse and keyboard show local feedback only on success, then close`, async () => {
  const previous = { set: globalThis.setTimeout, clear: globalThis.clearTimeout };
  const timers = new Map(); let next = 0, copies = 0, closes = 0, success = true, item, activate;
  globalThis.setTimeout = (callback, delay) => { timers.set(++next, { callback, delay }); return next; };
  globalThis.clearTimeout = id => timers.delete(id);
  const entry = { key: command, action: { id: command, enabled: true, labelKey: 'catalogue:actions.copyUuid.label' } };
  const app = runner(() => CatalogueMenuItem({ entry, index: 0, active: true, onHover() {}, onActivate: async () => { copies++; return success; }, onCopied: () => { closes++; }, itemRef: element => { item = element; } }));
  const panel = runner(() => CatalogueMenuPanel({ menu: { ...CLOSED_MENU, open: true, activeIndex: 0 }, entries: [entry], dispatch() {}, onActivate() { assert.fail('keyboard must use the same local feedback path as click'); }, children: props => { activate = () => props(0).itemRef(item); return null; } }));
  const render = () => { const tree = app.render(); app.flush(); item = { click: () => tree.props.onClick({ stopPropagation() {} }) }; return tree; };
  try {
    let tree = render();
    tree.props.onClick({ stopPropagation() {} }); await Promise.resolve(); tree = render();
    assert.equal(find(tree, e => e.props?.className === 'catalogue-menu-item-label').props.children, 'Copié');
    assert.equal(closes, 0); assert.equal(timers.size, 1);
    const timer = [...timers.values()][0]; assert.equal(timer.delay, 1000); timers.clear(); timer.callback(); render();
    assert.equal(closes, 1);
    const panelTree = panel.render(); activate();
    panelTree.props.onKeyDown({ key: 'Enter', stopPropagation() {}, preventDefault() {} });
    await Promise.resolve(); tree = render();
    assert.equal(copies, 2); assert.equal(find(tree, e => e.props?.className === 'catalogue-menu-item-label').props.children, 'Copié');
    app.unmount(); assert.equal(timers.size, 0, 'closing a menu cancels its deferred close');
    success = false;
    const failed = runner(() => CatalogueMenuItem({ entry, index: 0, active: true, onHover() {}, onActivate: async () => false, onCopied: () => closes++ }));
    try { const failedTree = failed.render(); failed.flush(); failedTree.props.onClick({ stopPropagation() {} }); await Promise.resolve(); assert.notEqual(find(failed.render(), e => e.props?.className === 'catalogue-menu-item-label').props.children, 'Copié'); assert.equal(timers.size, 0); } finally { failed.unmount(); }
  } finally { app.unmount(); panel.unmount(); globalThis.setTimeout = previous.set; globalThis.clearTimeout = previous.clear; }
});

test('a clipboard reply after closing its menu cannot display feedback or close another menu', async () => {
  const previous = globalThis.setTimeout;
  let finish, timers = 0, closes = 0;
  globalThis.setTimeout = () => { timers++; return 1; };
  const entry = { key: 'late-copy', action: { id: 'copyUuid', enabled: true, labelKey: 'catalogue:actions.copyUuid.label' } };
  const app = runner(() => CatalogueMenuItem({ entry, index: 0, active: true, onHover() {}, onActivate: () => new Promise(resolve => { finish = resolve; }), onCopied: () => closes++ }));
  try {
    const tree = app.render(); app.flush();
    tree.props.onClick({ stopPropagation() {} });
    app.unmount(); finish(true); await Promise.resolve();
    assert.equal(timers, 0); assert.equal(closes, 0);
  } finally { app.unmount(); globalThis.setTimeout = previous; }
});
