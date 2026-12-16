import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { fileURLToPath } from 'node:url';
import { transformSync } from 'rolldown/experimental';
import { runner } from './reactHookDriver.mjs';

registerHooks({
  load(url, context, next) {
    if (url.endsWith('.json')) return { format: 'json', shortCircuit: true, source: readFileSync(fileURLToPath(url), 'utf8') };
    if (url.endsWith('.jsx')) return { format: 'module', shortCircuit: true, source:
      `import * as TestReact from '${new URL('../node_modules/react/index.js', import.meta.url).href}';\n` +
      transformSync(fileURLToPath(url), readFileSync(fileURLToPath(url), 'utf8'), { jsx: { runtime: 'classic', pragma: 'TestReact.createElement' } }).code };
    return next(url, context);
  },
});
const { useWorkshopEditing } = await import('../src/components/AudioWorkshop/useWorkshopEditing.js');
const { WaveformCanvas } = await import('../src/components/AudioWorkshop/WaveformCanvas.jsx');
const { useWorkshopShortcuts } = await import('../src/components/AudioWorkshop/useWorkshopShortcuts.js');
const { emptyWorkshopRecipe } = await import('../src/components/AudioWorkshop/workshopRecipe.js');
const { timelineLanes } = await import('../src/components/AudioWorkshop/fieldMontage.js');
const { DEFAULT_SHORTCUTS, getCurrentShortcuts, setCurrentShortcuts } = await import('../src/store/keyboardShortcuts.js');

function environment(t) {
  const previous = { window: globalThis.window, document: globalThis.document, ResizeObserver: globalThis.ResizeObserver };
  globalThis.window = new EventTarget();
  globalThis.document = { querySelector: () => null, querySelectorAll: () => [] };
  globalThis.ResizeObserver = class { observe() {} disconnect() {} };
  const cleanups = [];
  t.after(() => {
    for (const cleanup of cleanups.reverse()) cleanup();
    Object.assign(globalThis, previous);
  });
  return (cleanup) => cleanups.push(cleanup);
}

function cutter(t) {
  const cleanup = environment(t);
  const recipe = emptyWorkshopRecipe();
  const rate = recipe.timelineRate;
  recipe.length = 10 * rate;
  recipe.sources = [{ id: 's', path: 'C:/audio.flac', length: recipe.length }];
  recipe.tracks = [{ id: 't', gainDb: 0, followTime: true, blocks: [{ id: 'b', sourceId: 's', at: 0, in: 0, out: recipe.length, gainDb: 0 }] }];
  const lanes = timelineLanes(recipe);
  const transport = { time: 2, seek() {} };
  const runs = [];
  const hook = runner(() => useWorkshopEditing({
    montage: { status: 'ready', recipe }, lanes, transport,
    run: (gestures) => runs.push(gestures), targetIndex: 0, setTarget() {}, markIn: null, markOut: null,
    extent: 10, setView() {}, notify() {}, busy: false, pose() {}, t: (key) => key, keys: {},
  }));
  cleanup(() => hook.unmount());
  const render = () => { hook.render(); hook.flush(); return hook.render(); };
  render().actions.toggleCutter();
  return { render, transport, runs, rate, cleanup };
}

test('cutter immobile : le liseré suit l’aiguille aimantée et reste égal à la coupe', (t) => {
  const ui = cutter(t);
  const at = { x: 197, y: 60, left: 0, top: 0, pixelsPerSecond: 100, scrollLeft: 0, shiftKey: true };
  ui.render().canvas.onHover(at);
  assert.equal(ui.render().overlay.cutLine, 2);
  ui.transport.time = 3;
  const value = ui.render();
  assert.equal(value.overlay.cutLine, 1.97);
  value.canvas.onPress({ shiftKey: true }, at);
  assert.equal(ui.runs[0][0].at / ui.rate, value.overlay.cutLine);
});

for (const change of ['scroll', 'zoom', 'scroll+shift']) {
  test(`cutter immobile : géométrie ${change}, liseré égal à la coupe`, (t) => {
    const ui = cutter(t);
    let editing = ui.render();
    let view = { zoom: 1, anchor: null };
    const scroller = { clientWidth: 1000, clientHeight: 150, scrollLeft: 0, getBoundingClientRect: () => ({ left: 0, top: 0 }), addEventListener() {}, removeEventListener() {} };
    const wave = runner(() => WaveformCanvas({ duration: 10, view, onHover: editing.canvas.onHover, onPress: editing.canvas.onPress, paint() {} }));
    ui.cleanup(() => wave.unmount());
    const render = () => { const tree = wave.render(); tree.props.ref.current = scroller; wave.flush(); return wave.render(); };
    let tree = render();
    tree.props.onPointerMove({ clientX: 197, clientY: 60, buttons: 0, shiftKey: false });
    editing = ui.render();
    assert.equal(editing.overlay.cutLine, 1.97);
    const shiftKey = change === 'scroll+shift';
    if (shiftKey) {
      window.dispatchEvent(Object.assign(new Event('keydown'), { key: 'Shift', shiftKey }));
      ui.transport.time = 3;
      editing = ui.render();
    }
    if (change.startsWith('scroll')) {
      scroller.scrollLeft = 100;
      tree.props.onScroll({ currentTarget: scroller });
    } else view = { zoom: 2, anchor: null };
    tree = render();
    editing = ui.render();
    assert.equal(editing.overlay.cutLine, shiftKey ? 3 : change === 'scroll' ? 2.97 : 43439 / ui.rate);
    tree.props.onPointerDown({ button: 0, clientX: 197, clientY: 60, shiftKey });
    assert.equal(ui.runs[0][0].at / ui.rate, editing.overlay.cutLine);
    tree.props.onPointerLeave();
    assert.equal(ui.render().overlay, null);
  });
}

test('progression d’import : Ctrl+X et Échap suspendus, reprise dès la fermeture du portail', (t) => {
  const cleanup = environment(t);
  const previous = getCurrentShortcuts();
  setCurrentShortcuts(DEFAULT_SHORTCUTS);
  t.after(() => setCurrentShortcuts(previous));
  let importing = false;
  const workshop = {};
  const funnel = { contains: node => node === workshop };
  const importOverlay = { contains: () => false };
  document.querySelector = selector => selector === '.aw-ov' ? workshop : null;
  document.querySelectorAll = () => importing ? [funnel, importOverlay] : [funnel];
  const calls = [];
  const hook = runner(() => useWorkshopShortcuts({ actions: { playPause: () => calls.push('play'), cutBlock: () => calls.push('cut'), close: () => calls.push('close') } }));
  hook.render(); hook.flush(); cleanup(() => hook.unmount());
  const press = (key, ctrlKey = false) => window.dispatchEvent(Object.assign(new Event('keydown', { cancelable: true }), { key, ctrlKey }));
  press(' ');
  assert.deepEqual(calls, ['play'], 'Espace fonctionne sous l’overlay ancêtre du funnel');
  calls.length = 0;
  press('x', true); press('Escape');
  assert.deepEqual(calls, ['cut', 'close']);
  importing = true;
  press(' '); press('x', true); press('Escape');
  assert.deepEqual(calls, ['cut', 'close'], 'aucune édition ni fermeture derrière la progression');
  importing = false;
  press('x', true); press('Escape');
  assert.deepEqual(calls, ['cut', 'close', 'cut', 'close']);
});
