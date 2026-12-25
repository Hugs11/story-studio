// #22-B: « Envoyer sur la Lunii » from an editor takes the Catalogue's route (same queue
// entry, same command, same bilan and notifications), with an « open project » selection.
import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { transformSync } from 'rolldown/experimental';
import i18next from 'i18next';
import { runner } from './reactHookDriver.mjs';
import { createTestI18n } from './i18nTestSetup.mjs';
import { createLuniiDevices } from '../src/store/catalogue/luniiDevices.js';
import { luniiTransferCompletions, luniiTransferFailures } from '../src/store/catalogue/luniiTransferOutcome.js';
import { queueReports } from '../src/store/catalogue/luniiQueueView.js';
import { editorDestination, FOLDER, luniiDestinations, sendButtonMode, destinationChoice } from '../src/store/editorDestination.js';
import { onLuniiReportRequest, pendingLuniiReport, clearLuniiReport, requestLuniiReport } from '../src/store/catalogue/luniiReportRequest.js';

registerHooks({ resolve(specifier, context, next) {
  if (specifier.startsWith('.') && context.parentURL) for (const extension of ['.jsx', '.js']) {
    if (existsSync(new URL(specifier + extension, context.parentURL))) return next(specifier + extension, context);
  }
  return next(specifier, context);
}, load(url, context, next) {
  if (url.endsWith('.css')) return { format: 'module', source: '', shortCircuit: true };
  if (url.endsWith('.jsx')) return { format: 'module', source: `import * as InteractionReact from '${new URL('../node_modules/react/index.js', import.meta.url).href}';\n` + transformSync(fileURLToPath(url), readFileSync(fileURLToPath(url), 'utf8'), { jsx: { runtime: 'classic', pragma: 'InteractionReact.createElement', pragmaFrag: 'InteractionReact.Fragment' } }).code, shortCircuit: true };
  return next(url, context);
} });
const { useLuniiSend } = await import('../src/hooks/useLuniiSend.js');
const { useLuniiDevices } = await import('../src/hooks/useLuniiDevices.js');
const { useEditorLuniiSend, waitSavedLease } = await import('../src/hooks/useEditorLuniiSend.js');
const { LuniiTransferNotices } = await import('../src/components/Catalogue/activity/LuniiTransferNotices.jsx');
const { CatalogueActivity } = await import('../src/components/Catalogue/activity/CatalogueActivity.jsx');
const { ErrorDialogProvider } = await import('../src/components/common/Dialog.jsx');
const { EditorProduction } = await import('../src/components/layout/EditorProduction.jsx');
const { LuniiQuarantineLine } = await import('../src/components/Catalogue/lunii/LuniiQuarantineLine.jsx');
await i18next.init({ ...createTestI18n().options, initAsync: false });

const stories = [{ key: 'a', title: 'A', kind: 'creation' }];
const device = (props = {}) => ({ id: 'd', name: 'Salon', state: 'ready', busy: false, stories, orphans: [], banner: [], totalBytes: 1000, freeBytes: 400, ...props });
const card = id => ({ id, displayTitle: id.toUpperCase(), uuids: [], coverSignature: 's', referenceExemplarId: `${id}-x`, exemplars: [{ id: `${id}-x`, available: true, sizeBytes: 100 }] });
const tick = () => new Promise(resolve => setImmediate(resolve));
const settle = async (n = 6) => { for (let i = 0; i < n; i++) await tick(); };

test('quarantine line exists only for retained copies, is translated and blocks writes during sends or recovery', async () => {
  const empty = runner(() => LuniiQuarantineLine({ device: device(), gestures: {} }));
  assert.equal(empty.render(), null);
  empty.unmount();
  try {
    for (const language of ['fr', 'en', 'it']) {
      await i18next.changeLanguage(language);
      for (const blocked of [{}, { busy: true, queueActive: true }, { replacementPending: true }]) {
        const target = device({ quarantines: { count: 1, totalBytes: 12000000, releasable: { count: 1, totalBytes: 12000000 } }, ...blocked });
        const line = runner(() => LuniiQuarantineLine({ device: target, gestures: {} }));
        const tree = line.render();
        const [text, tooltip] = tree.props.children;
        assert.equal(text.props.children, i18next.t('catalogue:lunii.quarantine.space', { size: 12 }));
        assert.equal(tooltip.props.children.props.disabled, !!(blocked.busy || blocked.replacementPending));
        line.unmount();
      }
    }
  } finally { await i18next.changeLanguage('fr'); }
});

test('quarantine line has no action when every copy is retained', () => {
  const line = runner(() => LuniiQuarantineLine({ device: device({ quarantines: { count: 2, totalBytes: 1000000, releasable: { count: 0, totalBytes: 0 } } }), gestures: {} }));
  const tree = line.render();
  assert.equal(tree.props.children[1], false);
  assert.equal(tree.props.children[0].props.children, i18next.t('catalogue:lunii.quarantine.space', { size: 1 }));
  line.unmount();
});

/** A real device store and queue over a fake engine; `outcome(selection)` gives each item's end. */
function engine(outcome = () => ({ step: 'done' })) {
  const sent = [];
  const operations = new Map();
  const api = {
    list: async () => [{ id: 'd', state: 'ready', busy: false }],
    inspect: async () => device(),
    mirror: async () => ({ stories: [{ uuid: 'project-uuid', state: 'absent', expectedPayload: null }] }),
    send: async args => {
      sent.push(args);
      operations.set(args.requestId, { operationId: args.requestId, status: 'success', result: { stories: args.selection.map(s => ({ exemplarId: s.openProject ?? s.exemplarId, ...outcome(s) })) } });
      const snapshot = operations.get(args.requestId);
      if (snapshot.result.stories.some(s => !['done','updated'].includes(s.step))) snapshot.status = 'failed';
      return { operationId: args.requestId };
    },
    getOperation: async id => operations.get(id),
  };
  const store = createLuniiDevices(api, { read() {}, write() {} });
  return { api, store, sent };
}
async function ready(store) { store.reconcile([{ id: 'd', state: 'detected' }]); await store.inspect('d'); }
const savedProject = { dirty: false, hasSavePath: true, title: 'Mon conte' };
function editorHook({ api, store }, { project = savedProject, onSave = async () => '/p.mbah', selection = 'sel-1', sessionKey = {} } = {}) {
  const calls = { save: 0, select: 0 };
  const hook = runner(() => useEditorLuniiSend({
    lunii: { ...store.getSnapshot(), store }, project, api, sessionKey,
    confirmReplacement: async () => true,
    onSave: async () => { calls.save++; return onSave(); },
    waitSaved: async () => true,
    selectOpenProject: async () => { calls.select++; if (selection instanceof Error || selection?.code) throw selection; return selection; },
  }));
  return { hook, calls };
}

test('the editor and the Catalogue make the same api.send call and the same queue entry', async () => {
  const catalogue = engine();
  await ready(catalogue.store);
  const operations = { state: { items: {} }, ready: true, open: async () => {}, cancel: () => true, release() {}, retain() {}, sessionKey: {} };
  const app = runner(() => useLuniiSend({ lunii: { ...catalogue.store.getSnapshot(), store: catalogue.store }, operations, cards: [card('x')], revision: 1, api: catalogue.api }));
  app.render(); app.flush();
  await app.render().sendCards('d', ['x'], null);
  await settle();
  app.unmount();

  const editor = engine();
  await ready(editor.store);
  const { hook } = editorHook(editor);
  await hook.render().send(editor.store.getSnapshot().luniiDevices[0]);
  await settle();
  hook.unmount();

  const [fromCatalogue] = catalogue.sent, [fromEditor] = editor.sent;
  assert.deepEqual(Object.keys(fromEditor).sort(), Object.keys(fromCatalogue).sort());
  assert.deepEqual({ ...fromCatalogue, requestId: null, selection: null }, { ...fromEditor, requestId: null, selection: null });
  assert.deepEqual(fromEditor.selection, [{ openProject: 'sel-1' }], 'an opaque selection, never a path');
  const entryOf = ({ store }) => { const { run: _run, id: _id, ...entry } = store.getSnapshot().luniiQueue.d[0]; return entry; };
  const a = entryOf(catalogue), b = entryOf(editor);
  assert.deepEqual(Object.keys(b).sort(), Object.keys(a).sort());
  assert.equal(b.kind, 'send'); assert.equal(b.state, 'done'); assert.equal(a.state, 'done');
  assert.deepEqual(b.keys, ['sel-1']); assert.equal(b.title, 'Mon conte');
  assert.equal(b.transferCount, 1, 'the success is verified like a Catalogue send');
  assert.equal(b.deviceName, a.deviceName);
});

test('a send launched before any Catalogue visit gives one notification and one bilan, kept until the registry is read', async () => {
  const lunii = engine(() => ({ step: 'refused', reason: { code: 'STORYTELLER_STORY_DUPLICATE', params: { position: 1 } } }));
  await ready(lunii.store);
  const notices = runner(() => LuniiTransferNotices({ api: lunii.api }));
  notices.render(); notices.flush(); notices.replayEffects();
  const sessionKey = {};
  const { hook } = editorHook(lunii, { sessionKey });
  await hook.render().send(lunii.store.getSnapshot().luniiDevices[0]);
  await settle();
  // The user changed screen during the copy: the queue alone followed the send.
  const shown = notices.render();
  assert.equal(shown.length, 1, 'one notification');
  const [toast] = shown;
  assert.equal(toast.props.severity, 'warning');
  assert.equal(toast.props.title, i18next.t('catalogue:lunii.transferNotice.sendFailed', { title: 'Mon conte', name: 'Salon' }));
  assert.match(toast.props.detail, /position/i);
  assert.equal(toast.props.actionLabel, i18next.t('catalogue:lunii.transferNotice.report'));
  assert.equal(queueReports(lunii.store.getSnapshot().luniiQueue).length, 1, 'one bilan');
  let asked = 0;
  const stop = onLuniiReportRequest(() => { asked++; });
  toast.props.onAction();
  stop();
  assert.equal(asked, 1, '« Voir le bilan » opens the Catalogue');
  assert.equal(pendingLuniiReport(), lunii.store.getSnapshot().luniiQueue.d[0].run, 'the report request survives opening the Catalogue');
  clearLuniiReport(pendingLuniiReport());
  assert.equal(notices.render().length, 0);
  notices.unmount();

  // The Catalogue opens later: before its first registry read, the editor's context stays.
  let operations = { state: { items: {}, dismissed: {}, retained: {} }, ready: false, open: async () => {}, cancel: () => true, release() {}, retain() {}, sessionKey };
  const app = runner(() => useLuniiSend({ lunii: { ...lunii.store.getSnapshot(), store: lunii.store }, operations, cards: [], revision: 1, api: lunii.api }));
  app.render(); app.flush(); app.replayEffects(); app.flush();
  assert.equal(app.render().contexts.length, 1, 'not forgotten before the first read');
  const operationId = lunii.sent[0].requestId;
  operations = { ...operations, ready: true, state: { ...operations.state, items: { [operationId]: { operationId, status: 'failed' } } } };
  app.render(); app.flush(); app.replayEffects(); app.flush();
  assert.equal(app.render().contextFor(operationId).entries[0].title, 'Mon conte', 'the bilan names the project');
  app.unmount();
});

test('a successful send offers to eject, then says the Lunii can be unplugged; a refused eject is explained', async () => {
  const savedInterval = globalThis.setInterval;
  globalThis.setInterval = () => 1;
  try {
  for (const refused of [false, true]) {
    const lunii = engine();
    const ejected = [];
    Object.assign(lunii.api, { onDevicesChanged: async () => () => {}, onCatalogueChanged: async () => () => {},
      eject: async id => { ejected.push(id); if (refused) throw { code: 'STORYTELLER_EJECT_FAILED', params: {} }; } });
    const screen = runner(() => useLuniiDevices(lunii.api, { catalogue: false }));
    const { store } = screen.render(); screen.flush(); screen.replayEffects(); await settle();
    const notices = runner(() => LuniiTransferNotices({ api: lunii.api }));
    notices.render(); notices.flush(); notices.replayEffects();
    const { hook } = editorHook({ api: lunii.api, store });
    for (let copy = 0; copy < 2; copy++) { await hook.render().send(store.getSnapshot().luniiDevices[0]); await settle(); }
    const shown = notices.render(); notices.flush();
    assert.equal(shown.length, 1, 'one offer per Lunii');
    const [toast] = shown;
    assert.equal(toast.props.severity, 'success');
    assert.equal(toast.props.autoCloseMs, null, 'the offer waits for the user');
    assert.equal(toast.props.detail, i18next.t('catalogue:lunii.sendBilan.ejectHint'));
    assert.equal(toast.props.actionLabel, i18next.t('catalogue:lunii.sendBilan.eject'));
    await toast.props.onAction();
    assert.deepEqual(ejected, ['d']);
    const after = notices.render();
    assert.equal(after.length, 1, 'one message at a time');
    assert.equal(after[0].props.severity, refused ? 'warning' : 'success');
    if (!refused) assert.equal(after[0].props.title, i18next.t('catalogue:lunii.ejectedTitle'));
    hook.unmount(); notices.unmount(); screen.unmount();
  }
  } finally { globalThis.setInterval = savedInterval; }
});

test('a failed send removes the eject offer of the previous one', async () => {
  let outcome = { step: 'done' };
  const lunii = engine(() => outcome);
  await ready(lunii.store);
  const notices = runner(() => LuniiTransferNotices({ api: lunii.api }));
  notices.render(); notices.flush(); notices.replayEffects();
  const { hook } = editorHook(lunii);
  for (const next of [outcome, { step: 'refused', reason: { code: 'STORYTELLER_STORY_DUPLICATE', params: { position: 1 } } }]) {
    outcome = next;
    await hook.render().send(lunii.store.getSnapshot().luniiDevices[0]); await settle();
  }
  assert.deepEqual(notices.render().map(toast => toast.props.severity), ['warning']);
  hook.unmount(); notices.unmount();
});

test('the Catalogue in front: no second message, its journal tells the failure', async () => {
  const lunii = engine(() => ({ step: 'failed', reason: { code: 'STORYTELLER_WRITE_FAILED', params: {} } }));
  await ready(lunii.store);
  const before = { d: [{ run: 'r', kind: 'send', state: 'running', keys: ['k'] }] };
  const failed = { d: [{ run: 'r', kind: 'send', state: 'failed', keys: ['k'], title: 'T', deviceName: 'Salon', reason: { code: 'STORYTELLER_WRITE_FAILED', params: {} } }] };
  assert.equal(luniiTransferFailures(before, failed).length, 1);
  assert.deepEqual(luniiTransferCompletions(before, failed), [{ run: 'r', success: false, deviceName: 'Salon', sent: 0, repatriated: 0 }], 'unchanged completions');
  const cancelled = { d: [{ ...failed.d[0], reason: { code: 'STORYTELLER_SEND_CANCELLED', params: {} } }] };
  assert.deepEqual(luniiTransferFailures(before, cancelled), [], 'a cancellation is the user\'s gesture');
  assert.deepEqual(luniiTransferFailures(before, { d: [{ ...failed.d[0], state: 'cancelled' }] }), []);

  // The Catalogue screen holds the session: the failure of an editor send is not announced twice.
  const savedInterval = globalThis.setInterval;
  globalThis.setInterval = () => 1;
  Object.assign(lunii.api, { onDevicesChanged: async () => () => {}, onCatalogueChanged: async () => () => {} });
  const screen = runner(() => useLuniiDevices(lunii.api));
  try {
    const { store } = screen.render(); screen.flush(); screen.replayEffects(); await settle();
    assert.equal(store.isCatalogueActive(), true);
    const notices = runner(() => LuniiTransferNotices({ api: lunii.api }));
    notices.render(); notices.flush(); notices.replayEffects();
    const { hook } = editorHook({ api: lunii.api, store });
    await hook.render().send(store.getSnapshot().luniiDevices[0]);
    await settle();
    assert.equal(store.getSnapshot().luniiQueue.d.at(-1).state, 'failed');
    assert.equal(notices.render().length, 0);
    hook.unmount(); notices.unmount();
  } finally { screen.unmount(); globalThis.setInterval = savedInterval; }
});

test('Save and send: a new or modified project is saved first; a cancelled save sends nothing', async () => {
  for (const project of [{ dirty: true, hasSavePath: true, title: 'M' }, { dirty: false, hasSavePath: false, title: 'N' }]) {
    assert.equal(sendButtonMode(project, { state: 'absent' }), 'saveAndSend');
    const lunii = engine();
    await ready(lunii.store);
    const { hook, calls } = editorHook(lunii, { project });
    await hook.render().send(lunii.store.getSnapshot().luniiDevices[0]);
    await settle();
    assert.deepEqual(calls, { save: 1, select: 1 });
    assert.equal(lunii.sent.length, 1);
    hook.unmount();
  }
  assert.equal(sendButtonMode(savedProject, { state: 'absent' }), 'send');
  const lunii = engine();
  await ready(lunii.store);
  const { hook, calls } = editorHook(lunii, { project: { dirty: true, hasSavePath: false }, onSave: async () => null });
  assert.equal(await hook.render().send(lunii.store.getSnapshot().luniiDevices[0]), null);
  assert.deepEqual(calls, { save: 1, select: 0 });
  assert.equal(lunii.sent.length, 0);
  assert.equal(hook.render().refusal, null, 'a cancel is no refusal');
  hook.unmount();
});

test('a project outside the catalogue and a refused selection: clear refusals, nothing queued', async () => {
  // Outside the catalogue the selection is the same opaque id: nothing depends on a card.
  const lunii = engine();
  await ready(lunii.store);
  const { hook } = editorHook(lunii, { selection: 'outside-1' });
  await hook.render().send(lunii.store.getSnapshot().luniiDevices[0]);
  await settle();
  assert.deepEqual(lunii.sent[0].selection, [{ openProject: 'outside-1' }]);
  hook.unmount();

  const refused = engine();
  await ready(refused.store);
  const error = { code: 'STORYTELLER_PROJECT_SAVE_REQUIRED', params: {} };
  const editor = editorHook(refused, { selection: error });
  assert.equal(await editor.hook.render().send(refused.store.getSnapshot().luniiDevices[0]), null);
  assert.deepEqual(editor.hook.render().refusal, error);
  assert.equal(refused.sent.length, 0);
  assert.deepEqual(refused.store.getSnapshot().luniiQueue.d ?? [], []);
  const busy = await editor.hook.render().send(device({ busy: true }));
  assert.equal(busy, null);
  assert.equal(editor.hook.render().refusal.code, 'STORYTELLER_DEVICE_BUSY');
  editor.hook.unmount();
});

test('the save changed between queueing and processing: the engine refusal reaches the bilan and the notice', async () => {
  const lunii = engine(() => ({ step: 'refused', reason: { code: 'STORYTELLER_PROJECT_CHANGED', params: {} } }));
  await ready(lunii.store);
  const notices = runner(() => LuniiTransferNotices({ api: lunii.api }));
  notices.render(); notices.flush(); notices.replayEffects();
  const { hook } = editorHook(lunii);
  await hook.render().send(lunii.store.getSnapshot().luniiDevices[0]);
  await settle();
  const [toast] = notices.render();
  assert.equal(toast.props.detail, i18next.t('rust:STORYTELLER_PROJECT_CHANGED'));
  assert.equal(lunii.store.getSnapshot().luniiQueue.d[0].state, 'failed');
  hook.unmount(); notices.unmount();
});

test('the saved lease is awaited, bounded', async () => {
  let saved = false;
  setTimeout(() => { saved = true; }, 20);
  assert.equal(await waitSavedLease(() => saved, 1000, 5), true);
  assert.equal(await waitSavedLease(() => false, 20, 5), false);
});

test('a Lunii unplugged or occupied during Save as refuses visibly in the editor', async () => {
  for (const change of ['gone', 'reading']) {
    const lunii = engine();
    await ready(lunii.store);
    const original = lunii.store.getSnapshot().luniiDevices[0];
    let finishRead;
    const { hook } = editorHook(lunii, { project: { dirty: true, hasSavePath: false }, onSave: async () => {
      if (change === 'gone') lunii.store.reconcile([]);
      else {
        lunii.api.inspect = () => new Promise(resolve => { finishRead = resolve; });
        void lunii.store.inspect('d');
      }
      return '/saved.mbah';
    } });
    assert.equal(await hook.render().send(original), null);
    assert.equal(hook.render().refusal.code, change === 'gone' ? 'STORYTELLER_DEVICE_GONE' : 'STORYTELLER_DEVICE_BUSY');
    assert.equal(lunii.sent.length, 0);
    assert.deepEqual(lunii.store.getSnapshot().luniiQueue.d ?? [], []);
    finishRead?.(device());
    await settle();
    hook.unmount();
  }
});

test('the editor sends the Save as path to the native selection guard', async () => {
  const lunii = engine();
  await ready(lunii.store);
  const paths = [];
  const hook = runner(() => useEditorLuniiSend({ lunii: { ...lunii.store.getSnapshot(), store: lunii.store },
    confirmReplacement: async () => true,
    project: { dirty: true, hasSavePath: true, savePath: '/old.mbah' }, onSave: async () => '/new.mbah',
    waitSaved: async () => true, selectOpenProject: async path => { paths.push(path); return 'selection'; }, api: lunii.api }));
  await hook.render().send(lunii.store.getSnapshot().luniiDevices[0]);
  assert.deepEqual(paths, ['/new.mbah']);
  hook.unmount();
});

test('See report reopens a closed Activity journal on the requested queue report', () => {
  const run = 'editor-send-run';
  const activity = runner(() => CatalogueActivity({ luniiQueue: { entries: {}, reports: [{ run, deviceId: 'd', deviceName: 'Salon' }] } }));
  activity.render(); activity.flush();
  activity.render().props.children.props.onOpenChange(false);
  assert.equal(activity.render().props.children.props.open, false);
  requestLuniiReport(run);
  activity.render(); activity.flush();
  const shown = activity.render().props.children;
  assert.equal(shown.props.open, true);
  const issueGroup = shown.props.children.find(group => group?.key === 'issue');
  const entry = issueGroup.props.children[1][0];
  assert.equal(entry.key, `queue-report:${run}`);
  let scrolled = 0;
  entry.props.entryRef.current = { scrollIntoView: () => { scrolled++; } };
  activity.flush();
  assert.equal(scrolled, 1);
  assert.equal(pendingLuniiReport(), null);
  activity.unmount();
});

test('Lunii tooltips never advertise the folder shortcut, including disabled buttons, in FR/EN/IT', async () => {
  const provider = runner(() => ErrorDialogProvider({}));
  const context = provider.render();
  context.type._currentValue = context.props.value;
  const seed = runner(() => useLuniiDevices(undefined, { catalogue: false }));
  const { store } = seed.render();
  const snapshot = store.getSnapshot();
  const previous = snapshot.luniiDevices;
  snapshot.luniiDevices = [device()];
  try {
    for (const language of ['fr', 'en', 'it']) {
      await i18next.changeLanguage(language);
      for (const available of [true, false]) {
        const production = runner(() => EditorProduction({ generate: { id: 'generate', available, shortcut: 'Ctrl+G', unavailableReason: 'common:toolbar.sendLunii.send' }, project: savedProject }));
        const rendered = production.render();
        const split = rendered.props.children.find(child => child?.props?.className === 'chrome-generate-split');
        const button = split.props.children.props.children;
        assert.equal(button.props['data-destination'], 'lunii');
        assert.doesNotMatch(button.props['aria-label'], /Ctrl\+G/);
        production.unmount();
      }
    }
  } finally { snapshot.luniiDevices = previous; seed.unmount(); await i18next.changeLanguage('fr'); }
});

test('destination: the folder without a Lunii, the chosen Lunii by name, back to auto when it leaves', () => {
  const a = device({ id: 'a', name: 'Salon' }), b = device({ id: 'b', name: 'Chambre' });
  assert.deepEqual(editorDestination([], null, null), { kind: FOLDER, device: null, targets: [] });
  assert.equal(editorDestination([device({ state: 'detected' })], null, null).kind, FOLDER, 'not mounted: nothing changes');
  assert.equal(editorDestination([device({ state: 'readOnly' })], null, null).kind, FOLDER);
  assert.equal(editorDestination([a, b], 'b', null).device, b, 'the active Lunii first');
  assert.equal(editorDestination([a, b], null, null).device, a);
  assert.equal(editorDestination([a, b], 'a', 'b').device, b, 'chosen by name');
  assert.equal(editorDestination([a, b], 'a', FOLDER).kind, FOLDER);
  assert.equal(editorDestination([a], null, 'b').device, a, 'the chosen Lunii left');
  assert.deepEqual(luniiDestinations([a, device({ id: 'c', state: 'damaged' })]).map(d => d.id), ['a']);
  let changes = 0;
  const stop = destinationChoice.subscribe(() => changes++);
  destinationChoice.set('b'); destinationChoice.set('b');
  assert.equal(destinationChoice.get(), 'b'); assert.equal(changes, 1);
  destinationChoice.set(null); stop();
});

const { useEditorLuniiMirror } = await import('../src/hooks/useEditorLuniiMirror.js');
const { confirmCatalogueReplacements, replacementConfirmation } = await import('../src/store/catalogue/luniiReplacement.js');
const { sendContext, sendReport, sendBilanKind, virtualRows } = await import('../src/store/catalogue/luniiSend.js');
const { luniiWriteRefusal } = await import('../src/store/catalogue/luniiDevices.js');
const { LuniiBanner } = await import('../src/components/Catalogue/lunii/LuniiBanner.jsx');
const { EditorReplacementNotice } = await import('../src/components/layout/EditorReplacementNotice.jsx');

test('E1 mirror button: all states, dirty or saved, selected Lunii by name', () => {
  for (const [state, clean, dirty] of [['absent','send','saveAndSend'],['unknown','update','saveAndUpdate'],['outdated','update','saveAndUpdate'],['current','current','saveAndUpdate']]) {
    assert.equal(sendButtonMode(savedProject, { state }), clean);
    assert.equal(sendButtonMode({ ...savedProject, dirty: true }, { state }), dirty);
  }
  assert.equal(sendButtonMode(savedProject, null), 'send', 'absent from inspection means send');
  const targets = [device(), device({ id: 'b', name: 'Chambre' })];
  assert.equal(editorDestination(targets, 'd', 'b').device.name, 'Chambre');
  assert.equal(editorDestination([device({state:'replacementPending'})]).device.state, 'replacementPending');
});

test('E1 mirror rereads on inspection / save, never a repeated render; ignores a late other-device response', async () => {
  const calls = [], responses = [];
  const api = { mirror: (...args) => { calls.push(args); return new Promise(resolve => responses.push(resolve)); } };
  let target = device(), project = { ...savedProject, savePath: '/p.mbah', pack: { uuid: 'uuid' }, lastSavedAt: 1 };
  const hook = runner(() => useEditorLuniiMirror(target, project, api));
  hook.render(); hook.flush();
  responses.shift()({stories:[{uuid:'uuid',state:'current'}]}); await settle();
  assert.equal(hook.render().state, 'current'); hook.flush();
  hook.render(); hook.flush(); assert.equal(calls.length, 1);
  project = {...project, lastSavedAt:2}; assert.equal(hook.render().state, 'outdated'); hook.flush();
  target = device({id:'b'}); assert.equal(hook.render(), null); hook.flush();
  responses.shift()({stories:[{uuid:'uuid',state:'current'}]}); await settle();
  assert.equal(hook.render(), null, 'response for previous device ignored');
  responses.shift()({stories:[{uuid:'uuid',state:'unknown',expectedPayload:'b-signature'}]}); await settle();
  assert.equal(hook.render().state, 'unknown');
  target = {...target, stories:[...target.stories]}; hook.render(); hook.flush();
  assert.equal(calls.length, 4, 'new inspection rereads the mirror');
  assert.deepEqual(calls[0], ['d', {keys:['uuid'],editorPath:'/p.mbah'}]);
  hook.unmount();
});

test('E1 catalogue confirmation preserves signature, cancellation leaves no replacement; unknown never says current', async () => {
  const existing = card('c'); existing.uuids = ['a'];
  const entries = [{card:existing,selection:{exemplarId:'c-x',expectedRevision:4}}];
  const mirror = {uuid:'a',state:'unknown',expectedPayload:'observed-before-confirmation'};
  const api = {mirror: async (id,args) => {assert.equal(id,'d');assert.deepEqual(args,{keys:['a']});return {stories:[mirror]};}};
  let asked;
  const kept = await confirmCatalogueReplacements(entries, device(), api, async request => {asked=request;return true;});
  assert.equal(asked.mirror,mirror);
  assert.deepEqual(kept[0].selection.replace,{expectedPayload:'observed-before-confirmation'});
  const wording = replacementConfirmation(i18next.t.bind(i18next),asked);
  assert.match(wording.title,/C.*Salon/); assert.match(wording.message,/version inconnue.*Remplacer/);
  assert.deepEqual(await confirmCatalogueReplacements(entries,device(),api,async()=>false),[]);
});

test('E1 catalogue drag and button use the same confirmation and selection; Changed reaches the real bilan', async () => {
  for (const drop of [false,true]) {
    const lunii = engine(()=>({step:'refused',reason:{code:'STORYTELLER_DEVICE_CHANGED',params:{}}}));
    await ready(lunii.store);
    lunii.api.mirror=async()=>({stories:[{uuid:'a',state:'unknown',expectedPayload:'old'}]});
    const existing = card('c'); existing.uuids=['a'];
    let confirmations=0;
    const hook=runner(()=>useLuniiSend({lunii:{...lunii.store.getSnapshot(),store:lunii.store},cards:[existing],revision:7,operations:{sessionKey:{},state:{items:{}}},api:lunii.api,confirmReplacement:async()=>{confirmations++;return true;}}));
    const send=hook.render();
    await (drop ? send.drop(lunii.store.getSnapshot().luniiDevices[0],null,['c']) : send.sendCards('d',['c']));
    assert.equal(confirmations,1);
    assert.deepEqual(lunii.sent[0].selection,[{exemplarId:'c-x',expectedRevision:7,replace:{expectedPayload:'old'}}]);
    const context=hook.render().contexts.at(-1);
    assert.equal(context.entries[0].replacement.position,1);
    const report=sendReport(context,{status:'partial',result:{stories:[{exemplarId:'c-x',step:'refused',reason:{code:'STORYTELLER_DEVICE_CHANGED',params:{}}}]}});
    assert.equal(report.refused[0].presentation.key,'catalogue:lunii.replacement.changed');
    hook.unmount();
  }
});

test('E1 editor saves before confirming and queues the observed signature; cancelling queues nothing', async()=>{
  for(const accepted of [false,true]) {
    const lunii=engine(()=>({step:'updated'}));await ready(lunii.store);
    const order=[];
    lunii.api.mirror=async()=>{order.push('mirror');return {stories:[{uuid:'a',state:'outdated',expectedPayload:'signature'}]};};
    const hook=runner(()=>useEditorLuniiSend({lunii:{...lunii.store.getSnapshot(),store:lunii.store},project:{...savedProject,dirty:true},api:lunii.api,sessionKey:{},onSave:async()=>{order.push('save');return '/saved.mbah';},waitSaved:async()=>true,selectOpenProject:async()=>{order.push('selection');return 'open';},confirmReplacement:async()=>{order.push('confirm');return accepted;}}));
    const result=await hook.render().send(lunii.store.getSnapshot().luniiDevices[0]);
    assert.deepEqual(order,accepted?['save','mirror','confirm','selection']:['save','mirror','confirm']);
    assert.equal(lunii.sent.length,accepted?1:0);
    if(accepted){assert.deepEqual(lunii.sent[0].selection,[{openProject:'open',replace:{expectedPayload:'signature'}}]);assert.equal(result.entries[0].replacement.position,1);}
    hook.unmount();
  }
});

test('E1 M8 and m-N4: updates keep rank and hidden state, mixed sends advance only insertions, real outcome beats late cancellation',()=>{
  const entries=['u','n','h','m'].map(id=>({card:card(id),selection:{exemplarId:id},...(['u','h'].includes(id)?{replacement:{key:id,position:id==='u'?2:null,hidden:id==='h'}}:{})}));
  const context=sendContext({operationId:'op',device:device(),startIndex:1,cards:entries.map(e=>e.card),entries});
  const snapshot={status:'cancelled',result:{stories:['updated','done','updated','done'].map((step,i)=>({exemplarId:entries[i].selection.exemplarId,step}))}};
  const report=sendReport(context,snapshot);
  assert.deepEqual(report.done.map(item=>item.position),[2,2,null,3]);
  assert.equal(sendBilanKind(report).kind,'done');
  assert.deepEqual(virtualRows(context,snapshot).map(row=>row.title),['N','M']);
  const restored=sendReport(context,{status:'cancelled',result:{stories:[{exemplarId:'u',step:'failed',reason:{code:'STORYTELLER_REPLACEMENT_RESTORED',params:{}}}]}});
  assert.equal(sendBilanKind(restored).kind,'failed');
  assert.equal(restored.failed[0].reason.code,'STORYTELLER_REPLACEMENT_RESTORED');
});

test('E1 pending recovery: banner and editor notice queue resume and disable other writes with the engine reason', async()=>{
  const pending=device({state:'replacementPending',replacementPending:true});
  for(const method of ['send','remove','repair','restore','hide','rename','nameStory']) assert.equal(luniiWriteRefusal(pending,method),'STORYTELLER_REPLACEMENT_PENDING');
  assert.equal(luniiWriteRefusal(pending,'resumeReplacement'),null);
  let resumed=0;
  const banner=runner(()=>LuniiBanner({kind:'replacementPending',device:pending,gestures:{resumeReplacement:()=>resumed++}}));
  const elements=node=>!node||typeof node!=='object'?[]:Array.isArray(node)?node.flatMap(elements):[node,...elements(node.props?.children)];
  const button=elements(banner.render()).find(node=>node.props?.onClick);
  button.props.onClick();assert.equal(resumed,1);banner.unmount();
  const calls=[];
  const store={mutate:async(...args)=>{calls.push(args);return {};}};
  const notice=runner(()=>EditorReplacementNotice({lunii:{luniiDevices:[pending],store}}));
  let toast=notice.render().props.children[0];notice.flush();
  assert.equal(toast.props.visible,true);assert.match(toast.props.title,/mise à jour.*interrompue/);
  await toast.props.onAction();assert.deepEqual(calls,[['d','resumeReplacement']]);
  toast.props.onClose();toast=notice.render().props.children[0];assert.equal(toast.props.visible,false);notice.unmount();
});

const { DestinationChip } = await import('../src/components/layout/EditorDestinationChip.jsx');
const { refusalPresentation } = await import('../src/store/catalogue/luniiSend.js');

test('destination menu only lists folder and devices, eject follows the selected live device', () => {
  const targets = [device(), device({ id: 'b', name: 'Chambre' })];
  let selected, ejected;
  const liveDevices = [...targets];
  const hook = runner(() => DestinationChip({
    destination: editorDestination(targets, null, selected), lunii: { luniiDevices: liveDevices },
    onChoose: value => { selected = value; }, onEject: value => { ejected = value; },
  }));
  const [menu, eject] = hook.render().props.children;
  const items = menu.props.children.flat();
  assert.deepEqual(items.map(item => item.props.role), Array(3).fill('menuitemradio'));
  assert.equal(eject.props.children.props['aria-label'], 'Éjecter');
  eject.props.children.props.onClick();
  assert.equal(ejected, targets[0]);
  items[2].props.onClick();
  liveDevices[1] = { ...targets[1], busy: true };
  const live = hook.render().props.children[1];
  assert.equal(live.props.text, i18next.t('catalogue:lunii.ejectQueue.ejectLater'));
  live.props.children.props.onClick();
  assert.equal(ejected, liveDevices[1]);
  items[0].props.onClick();
  assert.equal(selected, 'folder');
  assert.equal(hook.render().props.children[1], false);
  hook.unmount();
});

test('E1 replacement failures keep their causes, missing space and old-story guarantee',()=>{
  const result=refusalPresentation({code:'STORYTELLER_NO_SPACE',params:{missingBytes:4096}},{replacement:true});
  assert.equal(result.key,'catalogue:lunii.replacement.noSpace');assert.equal(result.bytes,4096);assert.equal(result.action,null);
  for(const code of ['STORYTELLER_BARRIER_UNAVAILABLE','STORYTELLER_BARRIER_INTERRUPTED','STORYTELLER_REPLACEMENT_RESTORED','STORYTELLER_REPLACEMENT_CARD_REFUSED']) {
    const reason={code,params:{}};
    assert.equal(refusalPresentation(reason,{replacement:true}).reason,reason,'typed engine reason is retained');
  }
});

test('E1 updated terminal announces update and late cancellation keeps committed success',async()=>{
  const lunii=engine(()=>({step:'updated'}));await ready(lunii.store);
  lunii.api.mirror=async()=>({stories:[{uuid:'a',state:'outdated',expectedPayload:'sig'}]});
  const notices=runner(()=>LuniiTransferNotices({api:lunii.api}));notices.render();notices.flush();
  const hook=runner(()=>useEditorLuniiSend({lunii:{...lunii.store.getSnapshot(),store:lunii.store},project:savedProject,api:lunii.api,sessionKey:{},waitSaved:async()=>true,selectOpenProject:async()=>'open',confirmReplacement:async()=>true}));
  const before=await hook.render().send(lunii.store.getSnapshot().luniiDevices[0]);
  assert.ok(before);
  const toast=notices.render()[0];assert.equal(toast.props.severity,'success');assert.equal(toast.props.title,'1 histoire mise à jour sur Salon');
  const context=sendContext({operationId:'op',device:device(),startIndex:0,cards:[card('c')],entries:[{card:card('c'),selection:{exemplarId:'open'}}]});
  const {verifiedTransferCount}=await import('../src/store/catalogue/luniiTransferOutcome.js');
  assert.equal(verifiedTransferCount('send',{status:'cancelled',result:{stories:[{exemplarId:'open',step:'updated'}]}},context),1);
  hook.unmount();notices.unmount();
});

const { editorPack } = await import('../src/store/editorDestination.js');
const { luniiStatus } = await import('../src/store/catalogue/luniiStatus.js');
const { useCatalogueSendUi } = await import('../src/hooks/useCatalogueSendUi.js');

test('B1/m5 confirmation names the saved pack, not Envoi C22, with UUID alias priority', async () => {
  const free = { projectName: 'Envoi C22', packUuid: 'root', packMetadata: { packUuid: 'alias', title: 'C22 histoire mise à jour' } };
  assert.deepEqual(editorPack(free), {uuid:'alias',title:'C22 histoire mise à jour'});
  assert.deepEqual(editorPack(free, {uuid:'graph',title:'Graphe'}), {uuid:'graph',title:'Graphe'});
  assert.equal(editorPack({...free,packMetadata:{}}).title,'Envoi C22');
  const lunii=engine(()=>({step:'updated'})); await ready(lunii.store);
  let project={...savedProject,title:'Envoi C22',dirty:true,pack:{uuid:'before',title:'Avant'}};
  let request, keys;
  lunii.api.mirror=async(_id,args)=>{keys=args.keys; return {stories:[{uuid:'a',state:'outdated',expectedPayload:'sig'}]};};
  const hook=runner(()=>useEditorLuniiSend({lunii:{...lunii.store.getSnapshot(),store:lunii.store},project,api:lunii.api,sessionKey:{},
    onSave:async()=>{project={...project,dirty:false,pack:editorPack(free)};hook.render();return '/saved.mbah';},waitSaved:async()=>true,
    selectOpenProject:async()=>'open',confirmReplacement:async value=>{request=value;return true;}}));
  await hook.render().send(lunii.store.getSnapshot().luniiDevices[0]);
  assert.deepEqual(keys,['alias']);
  assert.equal(replacementConfirmation(i18next.t.bind(i18next),request).title,'Mettre à jour « C22 histoire mise à jour » sur Salon ?');
  hook.unmount();
});

test('reread sequences retain presence, downgrade current, and failure falls back to inspection',async()=>{
  for(const initial of ['current','outdated','unknown','absent']) {
    let target=device({stories:[]}),project={...savedProject,savePath:'/p.mbah',lastSavedAt:1,pack:{uuid:'a'}};
    const pending=[];const api={mirror:()=>new Promise((resolve,reject)=>pending.push({resolve,reject}))};
    const hook=runner(()=>useEditorLuniiMirror(target,project,api));
    assert.equal(sendButtonMode(project,hook.render(),target),'send'); hook.flush();
    pending.shift().resolve({stories:[{uuid:'a',state:initial}]});await settle();
    assert.equal(hook.render().state,initial);
    project={...project,dirty:true};hook.render();hook.flush();assert.equal(pending.length,0,'dirty does not read media');
    project={...project,dirty:false,lastSavedAt:2};
    assert.equal(hook.render().state,initial==='current'?'outdated':initial);hook.flush();
    assert.equal(sendButtonMode(project,hook.render(),target),initial==='absent'?'send':'update');
    pending.shift().reject(new Error('unreadable'));await settle();
    assert.equal(hook.render(),null);
    assert.equal(sendButtonMode(project,hook.render(),target),'send');
    target={...target,busy:true};assert.notEqual(hook.render()?.state,'current');hook.flush();
    target={...target,busy:false};assert.notEqual(hook.render()?.state,'current');hook.flush();
    pending.shift().resolve({stories:[{uuid:'a',state:'current'}]});await settle();assert.equal(hook.render().state,'current');
    target={...target,stories:[...stories]};assert.equal(hook.render().state,'outdated');hook.flush();
    assert.equal(sendButtonMode(project,hook.render()),'update');
    pending.shift().resolve({stories:[{uuid:'a',state:'absent'}]});await settle();assert.equal(sendButtonMode(project,hook.render()),'send');
    hook.unmount();
  }
});

test('I2/I3 two Lunii: check pill, retained selection, writable default, explicit recovery choice',async()=>{
  const pending=device({state:'replacementPending',replacementPending:true});const other=device({id:'b',name:'Chambre'});
  assert.equal(luniiStatus([pending,other],'d').kind,'check');
  assert.equal(luniiStatus([device({banner:['replacementPending']}),other],'b').kind,'check');
  assert.equal(editorDestination([pending,other],'d').device,other);
  assert.equal(editorDestination([pending,other],'b','d').device,pending);
  assert.equal(editorDestination([pending]).device,pending);
  const chip=runner(()=>DestinationChip({destination:editorDestination([pending,other],'b','d'),lunii:{luniiDevices:[pending,other]}}));
  const pill=chip.render().props.children[0].props.trigger().props.children;assert.match(pill.props.className,/--check/);chip.unmount();
  const lunii=engine();lunii.api.inspect=async id=>id==='d'?pending:other;
  lunii.store.reconcile([{id:'d',state:'detected'},{id:'b',state:'detected'}]);await lunii.store.inspect('d');await lunii.store.inspect('b');
  lunii.store.selectDevice('d');lunii.store.select('lunii',['a']);
  lunii.store.reconcile([{id:'d',state:'ready',busy:false},{id:'b',state:'ready',busy:false}]);
  assert.deepEqual(lunii.store.getSnapshot().selection.ids,['a']);
});

test('m2/m3 unreadable signature and changed mirror refuse only their card; insertions still send',async()=>{
  for(const state of ['unknown','absent']) {
    const lunii=engine();await ready(lunii.store);const existing=card('c');existing.uuids=['a'];const inserted=card('n');
    lunii.api.mirror=async()=>({stories:[{uuid:'a',state,expectedPayload:null}]});
    let asked=0;
    const hook=runner(()=>useLuniiSend({lunii:{...lunii.store.getSnapshot(),store:lunii.store},cards:[existing,inserted],revision:7,operations:{sessionKey:{},state:{items:{}}},api:lunii.api,confirmReplacement:async()=>{asked++;return true;}}));
    await hook.render().sendCards('d',['c','n']);
    assert.equal(asked,0);assert.deepEqual(lunii.sent[0].selection,[{exemplarId:'n-x',expectedRevision:7}]);
    const report=sendReport(hook.render().contexts.at(-1),{status:'success',result:{stories:[{exemplarId:'n-x',step:'done'}]}});
    assert.equal(report.refused.length,1);assert.equal(report.done.length,1);
    assert.equal(report.refused[0].presentation.key,state==='unknown'?'catalogue:lunii.replacement.unreadable':'catalogue:lunii.replacement.changed');
    hook.unmount();
  }
  const lunii=engine();await ready(lunii.store);lunii.api.mirror=async()=>({stories:[{uuid:'a',state:'unknown'}]});
  const hook=runner(()=>useEditorLuniiSend({lunii:{...lunii.store.getSnapshot(),store:lunii.store},project:savedProject,api:lunii.api,waitSaved:async()=>true}));
  for(let i=0;i<2;i++){await hook.render().send(lunii.store.getSnapshot().luniiDevices[0]);assert.equal(hook.render().refusal.key,'catalogue:lunii.replacement.unreadable');}
  assert.equal(lunii.sent.length,0);assert.match(i18next.t(hook.render().refusal.key),/illisible.*Vérifier/);hook.unmount();
});

test('m4/m7 present card offers update wording; disabled recovery notice explains busy',()=>{
  const existing=card('c');existing.uuids=['a'];
  const ui=runner(()=>useCatalogueSendUi({lunii:{luniiDevices:[device()],activeLuniiId:'d'},targets:[existing]}));
  const entry=ui.render().menuEntries([],{kind:'card'},existing)[0];
  assert.equal(entry.label,'Mettre à jour sur Salon');assert.equal(entry.detail,'En position 1 · à mettre à jour');
  assert.equal(entry.action.labelKey,'catalogue:lunii.replacement.update');ui.unmount();
  const notice=runner(()=>EditorReplacementNotice({lunii:{luniiDevices:[device({state:'replacementPending',busy:true})],store:{}}}));
  const toast=notice.render().props.children[0];assert.equal(toast.props.actionDisabled,true);
  assert.equal(toast.props.detail.props.children[1].props.children,i18next.t('rust:STORYTELLER_DEVICE_BUSY'));notice.unmount();
});

test('m8 mixed batch no-space notice keeps old-story guarantee only for failed replacements',async()=>{
  for(const failedReplacement of [false,true]) {
    const lunii=engine(selection=>selection.exemplarId===(failedReplacement?'u-x':'n-x')?{step:'refused',reason:{code:'STORYTELLER_NO_SPACE',params:{missingBytes:100}}}:{step:selection.replace?'updated':'done'});
    await ready(lunii.store);lunii.api.mirror=async()=>({stories:[{uuid:'a',state:'unknown',expectedPayload:'sig'}]});
    const updated=card('u');updated.uuids=['a'];
    const notices=runner(()=>LuniiTransferNotices({api:lunii.api}));notices.render();notices.flush();
    const hook=runner(()=>useLuniiSend({lunii:{...lunii.store.getSnapshot(),store:lunii.store},cards:[updated,card('n')],revision:7,operations:{sessionKey:{},state:{items:{}}},api:lunii.api,confirmReplacement:async()=>true}));
    await hook.render().sendCards('d',['u','n']);await settle();
    const toast=notices.render()[0];assert.ok(toast);
    assert.equal(toast.props.detail.includes('conservée'),failedReplacement);
    hook.unmount();notices.unmount();
  }
});

test('R6 unknown version stays in the destination tooltip in FR/EN/IT, including compact markup',async()=>{
  const { luniiDeviceApi }=await import('../src/store/catalogue/luniiDeviceApi.js');
  const provider=runner(()=>ErrorDialogProvider({}));const context=provider.render();context.type._currentValue=context.props.value;
  const seed=runner(()=>useLuniiDevices(undefined,{catalogue:false}));const {store}=seed.render();const snapshot=store.getSnapshot();
  const previous=snapshot.luniiDevices, previousMirror=luniiDeviceApi.mirror, previousStart=store.start;
  store.start=()=>{};
  snapshot.luniiDevices=[device()];luniiDeviceApi.mirror=async()=>({stories:[{uuid:'a',state:'unknown'}]});
  try {for(const language of ['fr','en','it']) {
    await i18next.changeLanguage(language);
    const hook=runner(()=>EditorProduction({generate:{id:'generate',available:true},project:{...savedProject,savePath:'/p.mbah',pack:{uuid:'a'}}}));
    hook.render();hook.flush();await settle();const tree=hook.render();
    const split=tree.props.children.find(child=>child?.props?.className==='chrome-generate-split');
    const button=split.props.children.props.children;
    const note=button.props.children.find(child=>child?.props?.className==='editor-lunii-version');
    assert.equal(note, undefined);
    const status = tree.props.children.find(child => child?.props?.destination);
    const chip = runner(() => DestinationChip({ ...status.props, lunii: snapshot }));
    assert.equal(chip.render().props.children[0].props.trigger().props.text, i18next.t('catalogue:lunii.replacement.unknownVersion'));
    chip.unmount();
    assert.equal(button.props.disabled,false);hook.unmount();
  }} finally {snapshot.luniiDevices=previous;luniiDeviceApi.mirror=previousMirror;store.start=previousStart;seed.unmount();provider.unmount();await i18next.changeLanguage('fr');}
});

test('initial render without a device is unread, and Save as retains presence for the same UUID',async()=>{
  const empty=runner(()=>useEditorLuniiMirror(null,{}));assert.equal(empty.render(),null);empty.flush();empty.unmount();
  let project={...savedProject,savePath:'/p.mbah',pack:{uuid:'a'}};const pending=[];
  const hook=runner(()=>useEditorLuniiMirror(device(),project,{mirror:()=>new Promise(resolve=>pending.push(resolve))}));
  hook.render();hook.flush();pending.shift()({stories:[{uuid:'a',state:'absent'}]});await settle();
  project={...project,savePath:'/saved-as.mbah'};assert.equal(hook.render().state,'absent');hook.unmount();
});

test('N1 production uses inspection before mirror response and after failure, without unknown-version wording',async()=>{
  const { luniiDeviceApi }=await import('../src/store/catalogue/luniiDeviceApi.js');
  const provider=runner(()=>ErrorDialogProvider({}));const context=provider.render();context.type._currentValue=context.props.value;
  const seed=runner(()=>useLuniiDevices(undefined,{catalogue:false}));const {store}=seed.render();const snapshot=store.getSnapshot();
  const previous=snapshot.luniiDevices, previousMirror=luniiDeviceApi.mirror, previousStart=store.start;
  store.start=()=>{};
  try {
    for(const present of [false,true]) for(const saved of [false,true]) {
      const target=device({stories:present?[{key:'PACK-UUID',title:'A',kind:'creation'}]:[]});
      snapshot.luniiDevices=[target];
      let rejectMirror;
      luniiDeviceApi.mirror=()=>new Promise((_resolve,reject)=>{rejectMirror=reject;});
      const project={...savedProject,hasSavePath:saved,savePath:saved?'/p.mbah':null,pack:{uuid:'pack-uuid'}};
      const hook=runner(()=>EditorProduction({generate:{id:'generate',available:true},project}));
      const check=()=>{
        const tree=hook.render();
        const split=tree.props.children.find(child=>child?.props?.className==='chrome-generate-split');
        const button=split.props.children.props.children;
        const label=button.props.children.find(child=>child?.props?.className==='chrome-generate-main-label');
        const key=present?'update':'send';
        assert.equal(label.props.children,i18next.t(`common:toolbar.sendLunii.${key}`));
        assert.equal(button.props.disabled,false);
        assert.equal(button.props.children.some(child=>child?.props?.className==='editor-lunii-version'),false);
        const mirror=tree.props.children.find(child=>child?.props?.destination)?.props.mirror;
        assert.equal(mirror,null,'failed/unread mirror never becomes unknown');
        const chip=runner(()=>DestinationChip({destination:editorDestination([target]),lunii:{store,luniiDevices:[target]},mirror}));
        assert.equal(chip.render().props.children[0].props.trigger().props.text,i18next.t('catalogue:lunii.destination.luniiHint',{name:'Salon'}));
        chip.unmount();
      };
      check();hook.flush();check();
      rejectMirror(new Error('reserve refused'));await settle();check();
      hook.unmount();
    }
  } finally {snapshot.luniiDevices=previous;luniiDeviceApi.mirror=previousMirror;store.start=previousStart;seed.unmount();provider.unmount();}
});

const { openEditorPack } = await import('../src/store/editorDestination.js');
const { queueKindLabel } = await import('../src/components/Catalogue/activity/LuniiQueueReport.jsx');

test('22-E visuel: a failed update is announced as an update, named like its confirmation; a plain send keeps its words', async () => {
  try {
    for (const language of ['fr', 'en', 'it']) {
      await i18next.changeLanguage(language);
      const lunii = engine(() => ({ step: 'refused', reason: { code: 'STORYTELLER_DEVICE_CHANGED', params: {} } }));
      await ready(lunii.store);
      lunii.api.mirror = async () => ({ stories: [{ uuid: 'a', state: 'outdated', expectedPayload: 'sig' }] });
      const notices = runner(() => LuniiTransferNotices({ api: lunii.api }));
      notices.render(); notices.flush(); notices.replayEffects();
      let asked;
      const project = { ...savedProject, title: 'Envoi visuelE2', pack: { uuid: 'a', title: 'Visuel E2 titre changé' } };
      const hook = runner(() => useEditorLuniiSend({ lunii: { ...lunii.store.getSnapshot(), store: lunii.store }, project, api: lunii.api, sessionKey: {},
        waitSaved: async () => true, selectOpenProject: async () => 'open', confirmReplacement: async value => { asked = value; return true; } }));
      await hook.render().send(lunii.store.getSnapshot().luniiDevices[0]);
      await settle();
      const [toast] = notices.render();
      assert.equal(asked.title, 'Visuel E2 titre changé');
      assert.equal(toast.props.title, i18next.t('catalogue:lunii.replacement.failedNotice', { title: 'Visuel E2 titre changé', name: 'Salon' }));
      assert.notEqual(toast.props.title, i18next.t('catalogue:lunii.transferNotice.sendFailed', { title: 'Visuel E2 titre changé', name: 'Salon' }));
      const [entry] = lunii.store.getSnapshot().luniiQueue.d;
      assert.equal(entry.title, 'Visuel E2 titre changé', 'the queue and its report name the story, not the project file');
      assert.equal(queueKindLabel(i18next.t.bind(i18next), entry), i18next.t('catalogue:lunii.queueReport.kind.update'));
      assert.equal(queueKindLabel(i18next.t.bind(i18next), { kind: 'send' }), i18next.t('catalogue:lunii.queueReport.kind.send'));
      hook.unmount(); notices.unmount();
    }
  } finally { await i18next.changeLanguage('fr'); }
  // A plain send of the same project keeps « L'envoi de … » and the project title.
  const plain = engine(() => ({ step: 'refused', reason: { code: 'STORYTELLER_STORY_DUPLICATE', params: { position: 1 } } }));
  await ready(plain.store);
  const notices = runner(() => LuniiTransferNotices({ api: plain.api }));
  notices.render(); notices.flush(); notices.replayEffects();
  const { hook } = editorHook(plain, { project: { ...savedProject, pack: { uuid: 'project-uuid', title: 'Titre du pack' } } });
  await hook.render().send(plain.store.getSnapshot().luniiDevices[0]);
  await settle();
  assert.equal(notices.render()[0].props.title, i18next.t('catalogue:lunii.transferNotice.sendFailed', { title: 'Mon conte', name: 'Salon' }));
  hook.unmount(); notices.unmount();
});

test('22-E visuel: the bilan of failed updates says « Mise à jour impossible », a send or a mixed batch keeps « Envoi impossible »', () => {
  const entries = ['u', 'n'].map(id => ({ card: card(id), selection: { exemplarId: id }, ...(id === 'u' ? { replacement: { key: id, position: 1, hidden: false } } : {}) }));
  const context = sendContext({ operationId: 'op', device: device(), startIndex: 1, cards: entries.map(e => e.card), entries });
  const refused = { step: 'refused', reason: { code: 'STORYTELLER_DEVICE_CHANGED', params: {} } };
  const onlyUpdate = sendContext({ operationId: 'op', device: device(), startIndex: 1, cards: [entries[0].card], entries: [entries[0]] });
  assert.equal(sendBilanKind(sendReport(onlyUpdate, { status: 'failed', result: { stories: [{ exemplarId: 'u', ...refused }] } })).titleKey, 'catalogue:lunii.replacement.failedBilan');
  assert.equal(sendBilanKind(sendReport(onlyUpdate, { status: 'failed', result: { stories: [] } })).titleKey, 'catalogue:lunii.replacement.failedBilan', 'an update that never started');
  assert.equal(sendBilanKind(sendReport(context, { status: 'failed', result: { stories: [{ exemplarId: 'u', ...refused }, { exemplarId: 'n', ...refused }] } })).titleKey, 'catalogue:lunii.sendBilan.failed');
  const onlySend = sendContext({ operationId: 'op', device: device(), startIndex: 1, cards: [entries[1].card], entries: [entries[1]] });
  assert.equal(sendBilanKind(sendReport(onlySend, { status: 'failed', result: { stories: [{ exemplarId: 'n', ...refused }] } })).titleKey, 'catalogue:lunii.sendBilan.failed');
  for (const language of ['fr', 'en', 'it']) {
    const t = i18next.getFixedT(language);
    assert.notEqual(t('catalogue:lunii.replacement.failedBilan'), t('catalogue:lunii.sendBilan.failed'));
  }
});

test('22-E visuel: an unsaved graph pack already on the Lunii offers « save and update », never « up to date »', async () => {
  const draft = uuid => ({ draft: { title: 'Pack importé', uuid, version: '1' }, governance: {}, counters: {} });
  const unsaved = { dirty: true, hasSavePath: false, title: 'Sans titre' };
  const onLunii = device({ stories: [{ key: 'ABC-123', title: 'Pack importé', kind: 'creation' }] });
  const absent = device({ stories });
  const graph = openEditorPack({ projectName: 'Sans titre' }, { advanced: true, advancedForm: draft('abc-123') });
  assert.deepEqual(graph, { uuid: 'abc-123', title: 'Pack importé' });
  assert.equal(sendButtonMode({ ...unsaved, pack: graph }, null, onLunii), 'saveAndUpdate');
  assert.equal(sendButtonMode({ ...unsaved, pack: graph }, null, absent), 'saveAndSend');
  assert.equal(sendButtonMode({ ...unsaved, dirty: false, pack: graph }, { state: 'current' }, onLunii), 'saveAndUpdate', 'unsaved: never current');
  // Without a sheet the graph keeps the project's root identity; the menus read their own metadata.
  assert.deepEqual(openEditorPack({ projectName: 'P', packUuid: 'root' }, { advanced: true, advancedForm: null }), { uuid: 'root', title: 'P' });
  assert.deepEqual(openEditorPack({ projectName: 'P', packMetadata: { uuid: 'm', title: 'Menus' } }, { advanced: true, advancedForm: draft('g') }), { uuid: 'g', title: 'Pack importé' });
  assert.deepEqual(openEditorPack({ projectName: 'P', packMetadata: { uuid: 'm', title: 'Menus' } }, { advanced: false, advancedForm: draft('g') }), { uuid: 'm', title: 'Menus' });
  // The mirror of an unsaved project only asks by identity (no fingerprint input): never current.
  const asked = [];
  const api = { mirror: async (_id, args) => { asked.push(args); return { stories: [{ uuid: 'abc-123', state: 'current' }] }; } };
  const project = { ...unsaved, savePath: null, pack: graph };
  const hook = runner(() => useEditorLuniiMirror(onLunii, project, api));
  hook.render(); hook.flush(); await settle();
  assert.deepEqual(asked, [{ keys: ['abc-123'], editorPath: null }]);
  assert.equal(sendButtonMode(project, hook.render(), onLunii), 'saveAndUpdate');
  hook.unmount();
  const app = readFileSync(new URL('../src/App.jsx', import.meta.url), 'utf8');
  assert.match(app, /pack: openEditorPack\(store\.project, \{ advanced: isAdvanced, advancedForm: advancedMetadataForm \}\)/);
});

test('reopening a saved project rereads the mirror when the lease arrives', async t => {
  const { createLuniiDeviceApi } = await import('../src/store/catalogue/luniiDeviceApi.js');
  const { catalogueFilesApi } = await import('../src/store/catalogue/catalogueFilesApi.js');
  const access = await import('../src/store/projectSessionAccess.js');
  t.mock.method(catalogueFilesApi, 'projectAccess', async () => {});
  const calls = [];
  const api = createLuniiDeviceApi({ invoke: async (name, { projectAccess }) => {
    assert.equal(name, 'lunii_device_mirror');
    calls.push(projectAccess);
    return { stories: [{ uuid: 'uuid', state: projectAccess ? 'current' : 'unknown' }] };
  } });
  const target = device();
  const project = { ...savedProject, savePath: '/p.mbah', pack: { uuid: 'uuid' } };
  const hook = runner(() => useEditorLuniiMirror(target, project, api));
  t.after(async () => {
    hook.unmount();
    await access.releaseActiveProjectAccess();
    access.setActiveProjectModified(true);
  });
  hook.render(); hook.flush(); await settle();
  assert.deepEqual(calls, [null]);
  assert.equal(hook.render().state, 'unknown');
  access.setActiveProjectModified(false);
  let notifications = 0;
  const unsubscribe = access.subscribeProjectAccess(() => notifications++);
  t.after(unsubscribe);
  await access.installProjectAccess('tok');
  assert.equal(notifications, 1);
  hook.render(); hook.flush(); await settle();
  assert.deepEqual(calls[1], { token: 'tok', editorPath: '/p.mbah' });
  assert.equal(sendButtonMode(project, hook.render()), 'current');
  hook.flush(); await settle();
  assert.equal(calls.length, 2);
  assert.equal(notifications, 1);
  project.dirty = true;
  access.setActiveProjectModified(true);
  await access.syncActiveProjectAccess();
  assert.equal(notifications, 2);
  hook.render(); hook.flush(); await settle();
  assert.equal(hook.render().state, 'outdated');
  assert.equal(calls.length, 2, 'modified lease cannot replace the last known version');
});

test('editor keeps the busy label during reservation and edits sound directly before saving', async t => {
  const { luniiDeviceApi } = await import('../src/store/catalogue/luniiDeviceApi.js');
  const { catalogueFilesApi } = await import('../src/store/catalogue/catalogueFilesApi.js');
  const access = await import('../src/store/projectSessionAccess.js');
  let selections = 0;
  t.mock.method(catalogueFilesApi, 'projectAccess', async action => {
    if (action === 'sendSelection') { selections++; return { selection: 'open' }; }
  });
  access.setActiveProjectModified(false);
  await access.installProjectAccess('audio');
  const seed = runner(() => useLuniiDevices(undefined, { catalogue: false }));
  const { store } = seed.render();
  const snapshot = store.getSnapshot();
  const previous = snapshot.luniiDevices;
  t.mock.method(store, 'start', () => {});
  let finish, updating, answer, queued;
  t.mock.method(store, 'enqueueSend', () => {
    queued++;
    return { finished: new Promise(resolve => { finish = resolve; }) };
  });
  t.mock.method(luniiDeviceApi, 'mirror', async () => ({
    stories: [updating ? { uuid: 'a', state: 'outdated', expectedPayload: 'before' } : { uuid: 'a', state: 'absent' }],
  }));
  const provider = runner(() => ErrorDialogProvider({}));
  const context = provider.render().type;
  const before = context._currentValue;
  const dialogs = [];
  context._currentValue = { showChoiceDialog: async dialog => {
    dialogs.push(dialog);
    return new Promise(resolve => { answer = resolve; });
  } };
  t.after(async () => {
    context._currentValue = before;
    snapshot.luniiDevices = previous;
    seed.unmount(); provider.unmount();
    await access.releaseActiveProjectAccess();
    access.setActiveProjectModified(true);
  });

  for (const update of [false, true]) {
    updating = update;
    selections = queued = dialogs.length = 0;
    const target = device({ stories: update ? stories : [] });
    snapshot.luniiDevices = [target];
    const project = { ...savedProject, savePath: '/p.mbah', dirty: false, pack: { uuid: 'a' },
      globalOptions: { harmonizeLoudness: true, silenceMode: 'add', leadingSilenceSec: 1, trailingSilenceSec: 2 } };
    let saves = 0;
    // fiche-premier-envoi: a first send opens the pack sheet (`requestSend`), an update the short confirmation.
    const sheets = [];
    let answerSheet;
    const hook = runner(() => EditorProduction({
      generate: { id: 'generate', available: true }, project,
      packMetadata: {
        applyAudio(audio) { project.globalOptions = audio; },
        requestSend(request) { sheets.push(request); return new Promise(resolve => { answerSheet = resolve; }); },
      },
      onSaveProject: async () => { saves++; return project.savePath; },
    }));
    const button = () => hook.render().props.children.find(child =>
      child?.props?.className === 'chrome-generate-split').props.children.props.children;
    const normal = button().props.children[1].props.children;
    const done = button().props.onClick();
    function checkWaiting() {
      const waiting = button().props;
      assert.equal(waiting['aria-busy'], undefined);
      assert.equal(waiting.children[1].props.children, normal);
      assert.notEqual(waiting.children[0].props.className, 'validation-pill-spinner');
      assert.equal(selections, 0);
      assert.equal(queued, 0);
    }
    checkWaiting();
    hook.flush(); await settle();
    assert.equal(dialogs.length, update ? 1 : 0, 'no confirmation on a first send');
    assert.deepEqual(sheets, update ? [] : [{ title: 'Mon conte' }], 'the first send opens the pack sheet with the current name');
    checkWaiting();
    if (update) {
      const { form, icon, variant, actions } = dialogs[0];
      assert.equal(variant, 'info');
      assert.equal(icon, (await import('../src/components/icons/LucideLocal.jsx')).Send);
      assert.equal(actions[1].kind, 'primary');
      // An update keeps the name retained on the Lunii: the sound only.
      assert.deepEqual(form.initial, project.globalOptions);
      assert.equal(form.parse({ ...form.initial, leadingSilenceSec: 'oops' }), null);
      assert.equal(form.render(form.initial, null, true).props.children[0], false);
      const sound = { harmonizeLoudness: false, silenceMode: 'off', leadingSilenceSec: '0', trailingSilenceSec: '3' };
      const parsed = form.parse(sound);
      assert.equal(form.render(sound, null, parsed).props.children[0].props.children, "Tes modifications seront enregistrées avant l'envoi.");
      checkWaiting();
      assert.equal(saves, 0);
      answer(parsed);
      await settle();
      assert.deepEqual(project.globalOptions, { ...sound, leadingSilenceSec: 0, trailingSilenceSec: 3 });
    } else {
      assert.equal(saves, 0);
      answerSheet({ title: 'Mon conte', changed: true });
      await settle();
    }
    assert.equal(selections, 1);
    assert.equal(queued, 1);
    snapshot.luniiDevices = [{ ...target, busy: true }];
    const busy = button().props;
    assert.equal(busy['aria-busy'], true);
    assert.equal(busy['aria-label'], update ? 'Mise à jour en cours…' : 'Envoi en cours…');
    assert.equal(busy.children[1].props.children, busy['aria-label']);
    assert.equal(busy.children[0].props.className, 'validation-pill-spinner');
    snapshot.luniiDevices = [target];
    finish();
    await done;
    assert.equal(saves, 1);
    assert.equal(button().props['aria-busy'], undefined);
    project.dirty = false;
    const cancelled = button().props.onClick();
    await settle();
    if (update) {
      const cancelledForm = dialogs.at(-1).form;
      cancelledForm.parse({ ...cancelledForm.initial, harmonizeLoudness: true });
      answer(false);
      await cancelled;
      assert.equal(project.globalOptions.harmonizeLoudness, false);
    } else {
      answerSheet(null);
      await cancelled;
    }
    assert.equal(saves, 1);
    assert.equal(selections, 1);
    assert.equal(queued, 1);
    hook.unmount();
  }
});

test('R6 modified project keeps its known version on a lease reread', async () => {
  const target = device();
  const project = { ...savedProject, savePath: '/p.mbah', pack: { uuid: 'a' } };
  const api = { mirror: async () => ({ stories: [{ uuid: 'a', state: project.dirty ? 'unknown' : 'current' }] }) };
  const hook = runner(() => useEditorLuniiMirror(target, project, api));
  hook.render(); hook.flush(); await settle();
  assert.equal(hook.render().state, 'current');
  project.dirty = true;
  hook.render(); hook.flush(); await settle();
  assert.equal(hook.render().state, 'outdated');
  hook.unmount();
});

test('R6 known UUID: consent precedes quiet save and the original signature reaches the queue', async () => {
  for (const accepted of [false, true]) {
    const lunii = engine(() => ({ step: 'updated' }));
    await ready(lunii.store);
    const order = [];
    lunii.api.mirror = async () => ({ stories: [{ uuid: 'a', state: 'unknown', expectedPayload: 'observed' }] });
    const hook = runner(() => useEditorLuniiSend({
      lunii, project: { ...savedProject, dirty: true, pack: { uuid: 'a' } }, api: lunii.api, sessionKey: {},
      confirmReplacement: async request => { order.push([request.dirty, request.mirror.state]); return accepted; },
      onSave: async options => { order.push(options); return '/p.mbah'; },
      waitSaved: async () => true, selectOpenProject: async () => 'open',
    }));
    await hook.render().send(lunii.store.getSnapshot().luniiDevices[0]);
    assert.deepEqual(order, accepted ? [[true, 'outdated'], { quiet: true }] : [[true, 'outdated']]);
    assert.equal(lunii.sent.length, accepted ? 1 : 0);
    if (accepted) assert.equal(lunii.sent[0].selection[0].replace.expectedPayload, 'observed');
    hook.unmount();
  }
});

test('fiche-premier-envoi: a first send opens the pack sheet instead of a confirmation; its title is written, saved, then sent; Cancel sends nothing; an update keeps its short confirmation without a name', async t => {
  const { luniiDeviceApi } = await import('../src/store/catalogue/luniiDeviceApi.js');
  const { catalogueFilesApi } = await import('../src/store/catalogue/catalogueFilesApi.js');
  const access = await import('../src/store/projectSessionAccess.js');
  t.mock.method(catalogueFilesApi, 'projectAccess', async action => (action === 'sendSelection' ? { selection: 'open' } : undefined));
  access.setActiveProjectModified(false);
  await access.installProjectAccess('nom-lunii');
  const seed = runner(() => useLuniiDevices(undefined, { catalogue: false }));
  const { store } = seed.render();
  const snapshot = store.getSnapshot();
  const previous = snapshot.luniiDevices;
  t.mock.method(store, 'start', () => {});
  let queued = 0, updating = false, answer;
  t.mock.method(store, 'enqueueSend', () => { queued++; return { finished: Promise.resolve() }; });
  t.mock.method(luniiDeviceApi, 'mirror', async () => ({
    stories: [updating ? { uuid: 'a', state: 'outdated', expectedPayload: 'before' } : { uuid: 'a', state: 'absent' }],
  }));
  const provider = runner(() => ErrorDialogProvider({}));
  const context = provider.render().type;
  const before = context._currentValue;
  const dialogs = [];
  context._currentValue = { showChoiceDialog: async dialog => { dialogs.push(dialog); return new Promise(resolve => { answer = resolve; }); } };
  t.after(async () => {
    context._currentValue = before;
    snapshot.luniiDevices = previous;
    seed.unmount(); provider.unmount();
    await access.releaseActiveProjectAccess();
    access.setActiveProjectModified(true);
  });
  const order = [];
  const project = { ...savedProject, savePath: '/p.mbah', title: 'Projet sans titre', pack: { uuid: 'a', title: 'Histoire sans titre' }, globalOptions: {} };
  const sheets = [];
  let answerSheet;
  const hook = runner(() => EditorProduction({
    generate: { id: 'generate', available: true }, project,
    packMetadata: { applyAudio() {}, requestSend(request) { sheets.push(request); return new Promise(resolve => { answerSheet = resolve; }); } },
    onSaveProject: async options => { order.push(['save', options]); return '/p.mbah'; },
  }));
  const button = () => hook.render().props.children.find(child => child?.props?.className === 'chrome-generate-split').props.children.props.children;

  snapshot.luniiDevices = [device({ stories: [] })];
  let done = button().props.onClick();
  hook.flush(); await settle();
  assert.equal(dialogs.length, 0, 'no confirmation on a first send');
  // The sheet receives the name the story would carry; it empties a default name itself (PackNameModal).
  assert.deepEqual(sheets, [{ title: 'Histoire sans titre' }]);
  assert.equal(queued, 0, 'the send waits for the sheet');
  answerSheet({ title: 'Le loup', changed: true });
  await done;
  assert.deepEqual(order, [['save', { quiet: true }]], 'the sheet has written; the project is saved before the send');
  assert.equal(queued, 1);

  // Cancel: nothing written, nothing saved, nothing sent.
  project.pack = { uuid: 'a', title: 'Le loup' };
  order.length = 0;
  done = button().props.onClick();
  hook.flush(); await settle();
  assert.deepEqual(sheets.at(-1), { title: 'Le loup' });
  answerSheet(null);
  await done;
  assert.deepEqual(order, []);
  assert.equal(queued, 1);

  // An update keeps the name retained on the Lunii: the short confirmation, sound only, no sheet.
  updating = true;
  snapshot.luniiDevices = [device()];
  done = button().props.onClick();
  hook.flush(); await settle();
  assert.equal(sheets.length, 2);
  const updateForm = dialogs.at(-1).form;
  assert.equal(Object.hasOwn(updateForm.initial, 'luniiName'), false);
  assert.equal(updateForm.render(updateForm.initial, () => {}, true).props.children[0], false);
  answer(updateForm.parse(updateForm.initial));
  await done;
  assert.deepEqual(order, []);
  assert.equal(queued, 2);
  hook.unmount();
});

test('bilan-nom-envoye: a first send from the menus or the graph names its card, queue and bilan after the name sent on the Lunii, not the project file', async () => {
  // Menus (pack from the project) and graph (pack from the graph form) reach the same hook with the project file name as title.
  for (const pack of [{ uuid: 'project-uuid', title: 'Histoire sans titre' }, { uuid: 'project-uuid', title: 'Pack importé' }]) {
    for (const written of [true, false]) {
      const lunii = engine();
      await ready(lunii.store);
      const hook = runner(() => useEditorLuniiSend({
        lunii: { ...lunii.store.getSnapshot(), store: lunii.store }, project: { ...savedProject, title: 'Envoi C22', savePath: '/p.mbah', pack }, api: lunii.api, sessionKey: {},
        applyAudio() {},
        confirmReplacement: async () => ({ title: 'C22 nom saisi', changed: written }),
        onSave: async () => '/p.mbah', waitSaved: async () => true, selectOpenProject: async () => 'open',
      }));
      await hook.render().send(lunii.store.getSnapshot().luniiDevices[0]);
      const [entry] = lunii.store.getSnapshot().luniiQueue.d;
      assert.equal(entry.title, 'C22 nom saisi', 'the queue and its report name the story sent');
      assert.equal(entry.items[0].title, 'C22 nom saisi', 'the card and the bilan name the story sent');
      hook.unmount();
    }
  }
});

test('fiche-premier-envoi: an unchanged sheet needs no save; a changed one is saved before the send', async () => {
  for (const changed of [false, true]) {
    const lunii = engine();
    await ready(lunii.store);
    let saves = 0;
    const hook = runner(() => useEditorLuniiSend({
      lunii, project: { ...savedProject, savePath: '/p.mbah', pack: { uuid: 'project-uuid', title: 'Le loup' } }, api: lunii.api, sessionKey: {},
      applyAudio() {},
      confirmReplacement: async () => ({ title: 'Le loup', changed }),
      onSave: async () => { saves++; return '/p.mbah'; },
      waitSaved: async () => true, selectOpenProject: async () => 'open',
    }));
    await hook.render().send(lunii.store.getSnapshot().luniiDevices[0]);
    assert.equal(saves, changed ? 1 : 0);
    assert.equal(lunii.sent.length, 1);
    assert.equal(hook.render().refusal, null);
    hook.unmount();
  }
});

test('fiche-premier-envoi E2E: an inventory read during the send mirror (engine reservation) does not refuse the send as « busy »', async () => {
  // c22-envoi-editeur: the 2 s poll ran while the send's own mirror held the engine reservation; the store
  // kept `busy` until the next poll and the send was refused (« Une écriture est en cours sur la Lunii »).
  const lunii = engine();
  let reserved = false;
  const list = lunii.api.list;
  lunii.api.list = async () => (await list()).map(d => ({ ...d, busy: reserved }));
  lunii.api.mirror = async () => {
    reserved = true;
    try { lunii.store.reconcile(await lunii.api.list()); } finally { reserved = false; }
    return { stories: [{ uuid: 'project-uuid', state: 'absent', expectedPayload: null }] };
  };
  await ready(lunii.store);
  const { hook } = editorHook(lunii);
  await hook.render().send(lunii.store.getSnapshot().luniiDevices[0]);
  await settle();
  assert.equal(hook.render().refusal, null, 'no refusal');
  assert.equal(lunii.sent.length, 1, 'the send reaches the engine');
  hook.unmount();

  // A reservation that outlasts the mirror (another write of the engine) keeps its refusal, after a bounded wait.
  const held = engine();
  let lasting = false;
  held.api.list = async () => [{ id: 'd', state: 'ready', busy: lasting }];
  held.api.mirror = async () => {
    lasting = true;
    held.store.reconcile(await held.api.list());
    return { stories: [{ uuid: 'project-uuid', state: 'absent', expectedPayload: null }] };
  };
  await ready(held.store);
  const started = Date.now();
  const occupied = editorHook(held);
  await occupied.hook.render().send(held.store.getSnapshot().luniiDevices[0]);
  assert.equal(occupied.hook.render().refusal?.code, 'STORYTELLER_DEVICE_BUSY', 'an engine still reserved is refused');
  assert.ok(Date.now() - started < 8000, 'bounded wait');
  assert.equal(held.sent.length, 0);
  occupied.hook.unmount();
});
