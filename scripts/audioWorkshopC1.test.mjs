import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { registerHooks } from 'node:module';
import { transformSync } from 'rolldown/experimental';
import { runner } from './reactHookDriver.mjs';

// Frontières asynchrones seulement : pics, IPC, transports et contexte de l'application.
const boundary = globalThis.__workshopC1 = { loads: [], nextRecipe: null, montage: null };
const stubs = {
  '/store/audioPeaks.js': `export function loadAudioPeaks(path, { signal } = {}) {
    return new Promise((resolve, reject) => {
      globalThis.__workshopC1.loads.push({ path, resolve, reject, signal });
      signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true });
    });
  }`,
  '/store/ProjectContext.js': `export const useProjectContext = () => globalThis.__workshopC1.context;`,
  '/AudioWorkshop/useSourceTransport.js': `export const useSourceTransport = () => globalThis.__workshopC1.transport;`,
  '/AudioWorkshop/useMontageTransport.js': `export const useMontageTransport = () => globalThis.__workshopC1.transport;`,
  '/AudioWorkshop/useWorkshopExtract.js': `export const useWorkshopExtract = () => ({ status: 'ready', busy: false });`,
  '/AudioWorkshop/useWorkshopAudioInputs.jsx': `export const useWorkshopAudioInputs = () => ({});`,
  '/AudioWorkshop/useWorkshopNotices.jsx': `export const useWorkshopNotices = () => ({ announce() {}, mark: () => 0, settle() {} });`,
};
registerHooks({
  resolve(specifier, context, next) {
    if (specifier === '@tauri-apps/api/core') return { url: 'c1:ipc', shortCircuit: true };
    if (specifier === './useFieldMontage.js' && context.parentURL?.endsWith('/AudioWorkshop.jsx')) {
      return { url: 'c1:montage', shortCircuit: true };
    }
    try { return next(specifier, context); } catch (error) {
      if (!specifier.startsWith('.')) throw error;
      for (const suffix of ['.js', '.jsx']) {
        const url = new URL(specifier + suffix, context.parentURL);
        if (existsSync(url)) return next(url.href, context);
      }
      throw error;
    }
  },
  load(url, context, next) {
    let source;
    if (url === 'c1:ipc') source = `export * from '${new URL('../node_modules/@tauri-apps/api/core.js', import.meta.url).href}';
      export const invoke = async () => ({ recipe: globalThis.__workshopC1.nextRecipe });`;
    if (url === 'c1:montage') source = `export const useFieldMontage = () => globalThis.__workshopC1.montage;`;
    for (const [suffix, stub] of Object.entries(stubs)) if (url.endsWith(suffix)) source = stub;
    if (url.endsWith('.css')) source = '';
    if (url.endsWith('/src/i18n/index.js')) source = readFileSync(fileURLToPath(url), 'utf8').replaceAll('import.meta.env.DEV', 'false');
    if (source !== undefined) return { format: 'module', shortCircuit: true, source };
    if (url.endsWith('.json')) return { format: 'json', shortCircuit: true, source: readFileSync(fileURLToPath(url), 'utf8') };
    if (url.endsWith('.jsx')) return { format: 'module', shortCircuit: true, source:
      `import * as TestReact from '${new URL('../node_modules/react/index.js', import.meta.url).href}';\n` +
      transformSync(fileURLToPath(url), readFileSync(fileURLToPath(url), 'utf8'), { jsx: { runtime: 'classic', pragma: 'TestReact.createElement' } }).code };
    return next(url, context);
  },
});

const { useFieldMontage } = await import('../src/components/AudioWorkshop/useFieldMontage.js');
const { useWorkshopEditing } = await import('../src/components/AudioWorkshop/useWorkshopEditing.js');
const { useHeightDrag } = await import('../src/components/AudioWorkshop/useWorkshopSizes.js');
const { emptyWorkshopRecipe } = await import('../src/components/AudioWorkshop/workshopRecipe.js');
const { timelineLanes } = await import('../src/components/AudioWorkshop/fieldMontage.js');
const { AudioWorkshop } = await import('../src/components/AudioWorkshop/AudioWorkshop.jsx');
const { initializeI18n } = await import('../src/i18n/index.js');
initializeI18n('fr');
const settle = () => new Promise(resolve => setImmediate(resolve));

function environment(t) {
  const previous = { window: globalThis.window, document: globalThis.document, localStorage: globalThis.localStorage };
  const localStorage = { getItem: () => null, setItem() {} };
  globalThis.localStorage = localStorage;
  globalThis.window = Object.assign(new EventTarget(), { localStorage });
  globalThis.document = { body: { style: { cursor: 'default' } }, querySelector: () => null, querySelectorAll: () => [] };
  boundary.loads = [];
  t.after(() => Object.assign(globalThis, previous));
}
function recipe() {
  const value = emptyWorkshopRecipe();
  value.length = 441000;
  const sha = 'a'.repeat(64);
  value.sources = [{ id: 'a', path: '/a.wav', length: value.length, stream: 0, nativeRate: 44100, channels: 2, nativeLength: value.length,
    identity: { sha256: sha, quickKey: { size: 10, modifiedMs: null, createdMs: null, edgesSha256: sha } },
    decode: { ffmpeg: { version: '7', sha256: sha }, decoder: 'pcm', profile: 'v1', positionMarkers: [null, null, null, null] } }];
  value.tracks[0].blocks = [{ id: 'b', sourceId: 'a', at: 88200, in: 0, out: 352800, gainDb: 0, fadeIn: 44100, fadeOut: 0, crossfadeIn: 0 }];
  return value;
}

test('C1-01 : clic droit dans le vide après sélection du fondu ferme le vide et garde le fondu', t => {
  environment(t);
  const value = recipe();
  const gestures = [];
  const hook = runner(() => useWorkshopEditing({
    montage: { status: 'ready', recipe: value }, lanes: timelineLanes(value),
    run: steps => gestures.push(...steps), transport: { time: 0 }, targetIndex: 0, setTarget() {},
    markIn: null, markOut: null, extent: 10, setView() {}, notify() {}, busy: false, pose() {}, t: key => key, keys: {},
  }));
  t.after(() => hook.unmount());
  const render = () => { hook.render(); hook.flush(); return hook.render(); };
  render().selectFade({ kind: 'in', block: 'b' });
  assert.ok(render().selFade);
  render().canvas.onContextMenu({ clientX: 100, clientY: 60 }, { x: 100, y: 60, pixelsPerSecond: 100, scrollLeft: 0 });
  const editing = render();
  assert.equal(editing.selFade, null);
  assert.ok(editing.selGap);
  editing.actions.remove();
  assert.deepEqual(gestures, [{ kind: 'closeGap', track: 'track-1', at: 0 }]);
  assert.equal(value.tracks[0].blocks[0].fadeIn, 44100);
});

test('C1-02 : ajouter B pendant les pics de A relance A, sans effacement par son ancien rejet', async t => {
  environment(t);
  const hook = runner(() => useFieldMontage({ blank: true }));
  t.after(() => hook.unmount());
  const render = () => { hook.render(); hook.flush(); return hook.render(); };
  render();
  boundary.nextRecipe = recipe();
  await render().apply({});
  render();
  assert.equal(boundary.loads.length, 1);
  boundary.nextRecipe = { ...recipe(), sources: [...recipe().sources, { id: 'c', path: '/c.wav' }] };
  await render().apply({});
  render();
  await settle();
  assert.deepEqual(boundary.loads.map(load => load.path), ['/a.wav', '/a.wav', '/c.wav']);
  assert.equal(boundary.loads[0].signal.aborted, true);
  boundary.loads[1].resolve({ duration: 10, count: 0, windows: new Int16Array() });
  boundary.loads[2].resolve({ duration: 10, count: 0, windows: new Int16Array() });
  await settle();
  assert.ok(render().peaksBySource.a);
  assert.ok(render().peaksBySource.c);
  assert.equal(render().peaksFailed, false);
  // Un changement ultérieur conserve les pics aboutis (aucun troisième chargement de A).
  boundary.nextRecipe = { ...boundary.nextRecipe, sources: [...boundary.nextRecipe.sources, { id: 'd', path: '/d.wav' }] };
  await render().apply({});
  render();
  assert.equal(boundary.loads.filter(load => load.path === '/a.wav').length, 2);
});

function nodes(tree) {
  if (!tree || typeof tree !== 'object') return [];
  return [tree, ...[tree.props?.children].flat(Infinity).flatMap(nodes)];
}
for (const state of ['blocks', 'modified', 'empty']) {
  test(`C1-03 : réouverture avec ligne ${state}, refus intact puis acceptation`, async t => {
    environment(t);
    const saved = recipe();
    const reopens = [];
    boundary.context = { audioRecipes: { '/saved.flac': saved } };
    boundary.transport = { time: 1, duration: 10, pause() {}, seek() {} };
    boundary.montage = { status: 'ready', recipe: state === 'blocks' ? recipe() : emptyWorkshopRecipe(), modified: state === 'modified',
      sources: {}, reopen: async (...args) => { reopens.push(args); } };
    const hook = runner(() => AudioWorkshop({ item: { path: '/saved.flac', name: 'saved.flac' }, onClose() {} }));
    t.after(() => hook.unmount());
    const render = () => hook.render();
    const find = prop => nodes(render()).find(node => prop in (node.props ?? {}));
    find('onMarkIn').props.onMarkIn();
    // Les marques de montage sont réglées sur le panneau de ligne de temps.
    const timeline = () => find('onTrackResize');
    timeline().props.onMarkIn(); timeline().props.onMarkOut();
    assert.equal(timeline().props.markIn, 1);
    await find('onReopen').props.onReopen();
    await settle();
    if (state !== 'empty') {
      assert.equal(reopens.length, 0);
      assert.equal(timeline().props.markIn, 1);
      find('label').props.onClose();
      assert.equal(reopens.length, 0);
      assert.equal(timeline().props.markOut, 1);
      await find('onReopen').props.onReopen();
      const dialog = find('label');
      nodes(dialog).find(node => node.props?.variant === 'primary').props.onClick();
      await settle();
    }
    assert.equal(reopens.length, 1);
    assert.equal(reopens[0][0], saved);
    assert.equal(timeline().props.markIn, null);
    assert.equal(timeline().props.markOut, null);
  });
}

test('C1-04 : démontage en plein redimensionnement retire les trois écouteurs et restaure le curseur', t => {
  environment(t);
  const listeners = new Set();
  for (const method of ['addEventListener', 'removeEventListener']) {
    const original = window[method].bind(window);
    window[method] = (type, callback) => {
      if (method === 'addEventListener') listeners.add(type); else listeners.delete(type);
      original(type, callback);
    };
  }
  let moved = 0; let ended = 0;
  const hook = runner(useHeightDrag);
  const start = hook.render(); hook.flush();
  start({ button: 0, clientY: 10, preventDefault() {}, stopPropagation() {} }, 70, () => moved++, () => ended++);
  assert.equal(listeners.size, 3);
  hook.unmount();
  window.dispatchEvent(Object.assign(new Event('pointermove'), { clientY: 20 }));
  window.dispatchEvent(new Event('pointerup'));
  assert.equal(listeners.size, 0);
  assert.equal(document.body.style.cursor, 'default');
  assert.equal(moved, 0);
  assert.equal(ended, 0, 'le démontage ne demande pas de sauvegarde');
});

test('Source : la règle et le trait pilotent la même aiguille que le montage, hors du glisser de plage', async t => {
  environment(t);
  const { sourceNeedleHit } = await import('../src/components/AudioWorkshop/workshopGestures.js');
  const value = recipe();
  const times = [];
  const transport = { time: 3, seek: time => times.push(time) };
  const hook = runner(() => useWorkshopEditing({
    montage: { status: 'ready', recipe: value }, lanes: timelineLanes(value), transport,
    targetIndex: 0, markIn: null, markOut: null, extent: 10, t: key => key, keys: {},
  }));
  t.after(() => hook.unmount());
  const editing = hook.render();
  const at = { x: 200, y: 50, left: 20, scrollLeft: 100, pixelsPerSecond: 100 };
  assert.ok(sourceNeedleHit(at, 3));
  assert.ok(!sourceNeedleHit(at, 4));
  const ruler = { ...at, x: 100, y: 5 };
  assert.ok(sourceNeedleHit(ruler, 3));
  for (const press of [
    () => editing.dragNeedle({ clientX: 220 }, at, transport, 10),
    () => editing.dragNeedle({ clientX: 120 }, ruler, transport, 10),
    () => editing.canvas.onPress({ clientX: 120 }, ruler),
  ]) {
    press();
    const move = clientX => window.dispatchEvent(Object.assign(new Event('pointermove'), { clientX }));
    move(320);
    move(1200);
    window.dispatchEvent(new Event('pointerup'));
    move(80);
  }
  assert.deepEqual(times, [3, 4, 10, 2, 4, 10, 2, 4, 10]);
});

test('R18 : le trait du montage défile sans autre mouvement et libère la boucle au centre et au relâchement', t => {
  environment(t);
  let pending;
  window.requestAnimationFrame = callback => { pending = callback; return 1; };
  window.cancelAnimationFrame = () => { pending = null; };
  const value = recipe();
  let time;
  const hook = runner(() => useWorkshopEditing({
    montage: { status: 'ready', recipe: value }, lanes: timelineLanes(value),
    transport: { time: 4, seek: seconds => { time = seconds; } },
    targetIndex: 0, markIn: null, markOut: null, extent: 10, t: key => key, keys: {},
  }));
  t.after(() => hook.unmount());
  const scroller = { clientWidth: 400, scrollLeft: 100, setPointerCapture() {} };
  hook.render().canvas.onPress({ clientX: 320 }, {
    x: 300, y: 10, left: 20, scrollLeft: 100, pixelsPerSecond: 100, scroller,
  });
  const move = clientX => window.dispatchEvent(Object.assign(new Event('pointermove'), { clientX }));
  move(410);
  const start = performance.now();
  pending(start + 16);
  const first = scroller.scrollLeft;
  pending(start + 32);
  assert.ok(scroller.scrollLeft > first && first > 100);
  assert.equal(time, (scroller.scrollLeft + 390) / 100);
  move(200);
  assert.equal(pending, null);
  move(0);
  pending(start + 48);
  assert.equal(time, scroller.scrollLeft / 100);
  window.dispatchEvent(new Event('pointerup'));
  assert.equal(pending, null);
});

const { createWindowCloseHandler } = await import('../src/hooks/useWindowCloseGuard.js');

function windowFixture(t, field = null) {
  t.after(() => hook.unmount());
  environment(t);
  const calls = [];
  boundary.context = { audioRecipes: {} };
  boundary.transport = { time: 1, duration: 10, pause() {}, seek() {} };
  boundary.montage = { status: 'ready', recipe: recipe(), modified: true, sources: {} };
  const hook = runner(() => AudioWorkshop({ field, item: { path: '/a.wav', name: 'a.wav' }, onClose: () => { calls.push('workshop'); hook.unmount(); } }));
  const render = () => {
    const tree = hook.render();
    hook.flush();
    return nodes(tree);
  };
  render();
  const current = {
    saveHandlerRef: { current: null },
    askSaveBeforeLeave: async () => { calls.push('save'); return true; },
    beforeClose: async () => calls.push('cleanup'),
  };
  const handler = createWindowCloseHandler({ readCurrent: () => current, win: { destroy: async () => calls.push('destroy') } });
  const close = () => handler({ preventDefault() {} });
  const dialog = () => render().find(node => node.props?.onDiscard)?.props;
  return { calls, current, close, dialog, render, hook };
}

test('window close asks about the montage before saving', async t => {
  const f = windowFixture(t);
  const closing = f.close();
  await settle();
  assert.deepEqual(f.calls, []);
  await f.close();
  f.dialog().onContinue();
  await closing;
  assert.deepEqual(f.calls, []);
  const again = f.close();
  await settle();
  f.dialog().onDiscard();
  await again;
  assert.deepEqual(f.calls, ['save', 'cleanup', 'destroy']);
});

test('window close joins the open discard dialog', async t => {
  const f = windowFixture(t);
  await f.render().find(node => node.props?.children === 'Fermer').props.onClick();
  assert.ok(f.dialog());
  const closing = f.close();
  f.dialog().onDiscard();
  await closing;
  assert.deepEqual(f.calls, ['save', 'cleanup', 'destroy']);
});

test('clean and unmounted workshops do not prompt', async t => {
  const f = windowFixture(t);
  boundary.montage.modified = false;
  f.render();
  await f.close();
  boundary.montage.modified = true;
  f.render();
  const closing = f.close();
  assert.ok(f.dialog());
  f.hook.unmount();
  await closing;
  await f.close();
  assert.deepEqual(f.calls, ['save', 'cleanup', 'destroy', 'save', 'cleanup', 'destroy']);
});

test('a new recipe during the device wait needs another decision', async t => {
  const f = windowFixture(t);
  let signature = 0;
  f.current.readWorkSignature = () => signature;
  f.current.luniiGuard = {
    confirm: async () => 'wait',
    waitIdle: async () => {
      signature++;
      boundary.montage.recipe = recipe();
      f.render();
      return true;
    },
    isBusy: async () => false,
  };
  const closing = f.close();
  f.dialog().onDiscard();
  await settle();
  assert.deepEqual(f.calls, ['save']);
  f.dialog().onContinue();
  await closing;
  assert.deepEqual(f.calls, ['save']);
});

test('export blocks closing before and during the decision', async t => {
  const f = windowFixture(t);
  f.current.isCloseBlocked = () => true;
  await f.close();
  assert.equal(f.dialog(), undefined);
  f.current.isCloseBlocked = () => false;
  const closing = f.close();
  f.current.isCloseBlocked = () => true;
  f.dialog().onDiscard();
  await closing;
  assert.deepEqual(f.calls, []);
});

for (const modified of [true, false]) {
  test(`stalled validation allows close (modified=${modified})`, async t => {
    const f = windowFixture(t, { file: '/a.wav', onPick: () => new Promise(() => {}) });
    boundary.context.workspaceDir = '/work';
    boundary.montage.modified = modified;
    void f.render().find(node => node.props?.children === 'Valider').props.onClick();
    await settle();
    assert.ok(f.render().some(node => node.props?.children === 'Validation…'));
    const closing = f.close();
    if (modified) f.dialog().onDiscard();
    else assert.equal(f.dialog(), undefined);
    await closing;
    assert.deepEqual(f.calls, ['save', 'cleanup', 'destroy']);
  });
}

test('validation finishing during the question cancels window close', async t => {
  let picks = 0;
  const f = windowFixture(t, { file: '/a.wav', onPick() { picks++; } });
  boundary.context.workspaceDir = '/work';
  const save = f.render().find(node => node.props?.children === 'Valider');
  const publishing = save.props.onClick();
  await save.props.onClick();
  const closing = f.close();
  assert.ok(f.dialog());
  await publishing;
  await closing;
  assert.equal(picks, 1);
  assert.deepEqual(f.calls, ['workshop']);
});

test('discard covers edits visible when answering', async t => {
  const f = windowFixture(t);
  const closing = f.close();
  assert.ok(f.dialog());
  boundary.montage.recipe = recipe();
  f.dialog().onDiscard();
  await closing;
  assert.deepEqual(f.calls, ['save', 'cleanup', 'destroy']);
});

test('the same montage needs one decision across the device wait', async t => {
  const f = windowFixture(t);
  f.current.luniiGuard = {
    confirm: async () => { f.calls.push('device'); return 'wait'; },
    waitIdle: async () => { f.render(); return true; },
    isBusy: async () => false,
  };
  const closing = f.close();
  f.dialog().onDiscard();
  await closing;
  assert.deepEqual(f.calls, ['device', 'save', 'cleanup', 'destroy']);
});

test('cancelling project close keeps the montage for the next attempt', async t => {
  const f = windowFixture(t);
  f.current.askSaveBeforeLeave = async () => false;
  const closing = f.close();
  f.dialog().onDiscard();
  await closing;
  assert.deepEqual(f.calls, []);
  const again = f.close();
  f.dialog().onContinue();
  await again;
  assert.deepEqual(f.calls, []);
});

test('discard enters the modal layer and restores focus', async t => {
  environment(t);
  const { DiscardDialog } = await import('../src/components/AudioWorkshop/DiscardDialog.jsx');
  const calls = [];
  document.activeElement = { isConnected: true, focus: () => calls.push('restore') };
  const hook = runner(() => DiscardDialog({ onContinue: () => calls.push('stay') }));
  const tree = hook.render();
  assert.equal(tree.type, 'dialog');
  tree.props.ref.current = { showModal: () => calls.push('modal'), close: () => calls.push('close') };
  nodes(tree).find(node => node.props?.variant === 'primary').props.ref.current = { focus: () => calls.push('focus') };
  hook.flush();
  tree.props.onCancel({ preventDefault() {} });
  hook.unmount();
  assert.deepEqual(calls, ['modal', 'focus', 'stay', 'close', 'restore']);
});

test('Escape outside the discard buttons leaves the recorder open', async t => {
  environment(t);
  const { useEscapeKey } = await import('../src/hooks/useEscapeKey.js');
  const { DiscardDialog } = await import('../src/components/AudioWorkshop/DiscardDialog.jsx');
  const calls = [];
  const recorder = runner(() => useEscapeKey(true, () => calls.push('record')));
  const discard = runner(() => DiscardDialog({ onContinue: () => calls.push('stay') }));
  recorder.render();
  recorder.flush();
  const tree = discard.render();
  tree.props.ref.current = { showModal() {}, close() {} };
  discard.flush();
  const escape = () => window.dispatchEvent(Object.assign(new Event('keydown', { cancelable: true }), { key: 'Escape' }));
  try {
    assert.equal(escape(), false);
    assert.deepEqual(calls, ['stay']);
    discard.unmount();
    escape();
    assert.deepEqual(calls, ['stay', 'record']);
  } finally {
    discard.unmount();
    recorder.unmount();
  }
});

test('discard dismisses the reopen question before project save', async t => {
  const f = windowFixture(t);
  boundary.context.audioRecipes = { '/a.wav': recipe() };
  const reopen = () => f.render().find(node => node.props?.label === 'Rouvrir le montage ?');
  f.render().find(node => node.props?.onReopen).props.onReopen();
  assert.ok(reopen());
  const first = f.close();
  f.dialog().onContinue();
  await first;
  assert.ok(reopen());
  f.current.askSaveBeforeLeave = async () => {
    assert.equal(!!reopen(), false);
    return false;
  };
  const second = f.close();
  f.dialog().onDiscard();
  await second;
});
