// Clavier et historique de l'atelier audio : surface modale (aucun raccourci de
// l'app sous l'atelier), Échap, flèches, Ctrl+Maj+Z, Ctrl+Z / Ctrl+Y verrouillés pendant un geste, avertissement de
// fermeture indépendant du plafond de l'historique.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { registerHooks, register } from 'node:module';
import { fileURLToPath } from 'node:url';
import { runner } from './reactHookDriver.mjs';

register('./nodeSourceResolver.mjs', import.meta.url);
const moduleUrl = (source) => `data:text/javascript,${encodeURIComponent(source)}`;
let invokes = 0;
globalThis.__workshopKeyboardInvoke = async () => ({ recipe: { marker: ++invokes, tracks: [], sources: [], markers: [], length: 0 } });
registerHooks({
  resolve(specifier, context, next) {
    if (specifier === '@tauri-apps/api/core') return { url: moduleUrl('export const invoke = (...args) => globalThis.__workshopKeyboardInvoke(...args);'), shortCircuit: true };
    if (specifier === '@tauri-apps/api/event') return { url: moduleUrl('export const listen = async () => () => {};'), shortCircuit: true };
    if (specifier.startsWith('.') && !/\.[a-z]+$/i.test(specifier)) {
      const base = new URL(specifier, context.parentURL);
      for (const suffix of ['.js', '.jsx', '/index.js']) {
        if (existsSync(fileURLToPath(base.href + suffix))) return next(base.href + suffix, context);
      }
    }
    return next(specifier, context);
  },
  // Les catalogues de langue sont importés sans attribut 	ype: json (Vite) : lus ici comme JSON.
  load(url, context, next) {
    if (url.endsWith('.json')) return { format: 'json', shortCircuit: true, source: readFileSync(fileURLToPath(url), 'utf8') };
    return next(url, context);
  },
});

const { useAppShortcuts } = await import('../src/hooks/useAppShortcuts.js');
const { useWorkshopShortcuts } = await import('../src/components/AudioWorkshop/useWorkshopShortcuts.js');
const { useWorkshopEditing } = await import('../src/components/AudioWorkshop/useWorkshopEditing.js');
const { useFieldMontage } = await import('../src/components/AudioWorkshop/useFieldMontage.js');
const { DEFAULT_SHORTCUTS, setCurrentShortcuts, getCurrentShortcuts } = await import('../src/store/keyboardShortcuts.js');
const { HISTORY_LIMIT } = await import('../src/components/AudioWorkshop/workshopGestures.js');
const { emptyWorkshopRecipe } = await import('../src/components/AudioWorkshop/workshopRecipe.js');

const eventOf = (key, extra = {}) => ({
  key, code: extra.code ?? (key.length === 1 ? `Key${key.toUpperCase()}` : key), ctrlKey: false, shiftKey: false, altKey: false, metaKey: false,
  target: { tagName: 'DIV' }, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; },
  stopPropagation() { this.stopped = true; }, stopImmediatePropagation() { this.stopped = true; this.immediateStopped = true; }, ...extra,
});

/** Fenêtre factice : capture puis bulle, comme le navigateur ; `modalMarkup` simule la présence de l'atelier dans le DOM. */
function setup(t, { modal }) {
  const previous = { window: globalThis.window, document: globalThis.document, navigator: Object.getOwnPropertyDescriptor(globalThis, 'navigator'), shortcuts: getCurrentShortcuts() };
  const listeners = [];
  globalThis.window = {
    addEventListener(type, fn, capture = false) { listeners.push({ type, fn, capture: capture === true }); },
    removeEventListener(type, fn) { const index = listeners.findIndex((item) => item.type === type && item.fn === fn); if (index >= 0) listeners.splice(index, 1); },
  };
  globalThis.document = { querySelectorAll: () => [], querySelector: (selector) => (modal && selector.includes('[data-modal-surface]') ? {} : null) };
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { platform: 'Win32' } });
  setCurrentShortcuts(DEFAULT_SHORTCUTS);
  const app = []; const workshop = [];
  const driven = [
    runner(() => useAppShortcuts({ actionsRef: { current: { canUndo: true, canRedo: true, undo: () => app.push('undo'), redo: () => app.push('redo') } }, keyboardShortcutsRef: { current: DEFAULT_SHORTCUTS }, saveHandlerRef: {}, saveAsHandlerRef: {} })),
    runner(() => useWorkshopShortcuts({ actions: Object.fromEntries(['undo', 'redo', 'close', 'cutBlock', 'pasteBlock', 'nudgeBack', 'nudgeForward', 'nudgeBackFar', 'nudgeForwardFar'].map((name) => [name, () => workshop.push(name)])) })),
  ];
  for (const hook of driven) { hook.render(); hook.flush(); }
  t.after(() => {
    driven.forEach((hook) => hook.unmount());
    globalThis.window = previous.window; globalThis.document = previous.document;
    if (previous.navigator) Object.defineProperty(globalThis, 'navigator', previous.navigator); else delete globalThis.navigator;
    setCurrentShortcuts(previous.shortcuts);
  });
  return {
    app, workshop,
    press(key, extra) {
      const event = eventOf(key, extra);
      for (const { fn } of listeners.filter((item) => item.capture)) { fn(event); if (event.immediateStopped) return event; }
      for (const { fn } of listeners.filter((item) => !item.capture)) { fn(event); if (event.immediateStopped) break; }
      return event;
    },
  };
}

test('l’atelier est une surface modale : le marqueur est sur son fond', () => {
  const source = readFileSync(new URL('../src/components/AudioWorkshop/AudioWorkshop.jsx', import.meta.url), 'utf8');
  // Le fond peut aussi porter des attributs de positionnement des notifications.
  assert.match(source, /<div(?=\s)[^>]*\sclassName="aw-ov"[^>]*\sdata-modal-surface(?=\s|>)[^>]*>/);
  const selector = readFileSync(new URL('../src/utils/modalSurfaces.js', import.meta.url), 'utf8');
  assert.match(selector, /\[data-modal-surface\]/);
});

test('atelier ouvert : Ctrl+Z et Ctrl+Y arrivent à l’atelier, jamais à l’arbre', (t) => {
  const ui = setup(t, { modal: true });
  ui.press('z', { ctrlKey: true });
  ui.press('y', { ctrlKey: true });
  ui.press('z', { ctrlKey: true, shiftKey: true });
  assert.deepEqual(ui.app, []);
  assert.deepEqual(ui.workshop, ['undo', 'redo', 'redo']);
});

test('sans surface modale, le même Ctrl+Z annule l’arbre (le test ci-dessus prouve donc bien le marqueur)', (t) => {
  const ui = setup(t, { modal: false });
  ui.press('z', { ctrlKey: true });
  assert.deepEqual(ui.app, ['undo']);
});

test('Ctrl+X / Ctrl+V atteignent les blocs ; les champs de texte gardent leur presse-papiers', (t) => {
  const ui = setup(t, { modal: true });
  assert.equal(ui.press('x', { ctrlKey: true }).defaultPrevented, true);
  assert.equal(ui.press('v', { ctrlKey: true }).defaultPrevented, true);
  assert.deepEqual(ui.workshop, ['cutBlock', 'pasteBlock']);
  assert.equal(ui.press('x', { ctrlKey: true, target: { tagName: 'INPUT', type: 'text' } }).defaultPrevented, false);
  assert.deepEqual(ui.workshop, ['cutBlock', 'pasteBlock']);
  assert.deepEqual(ui.app, []);
});

test('Échap atteint l’atelier ; les flèches : pas de 50 ms seule, Maj = grand pas ; Alt+Échap ignoré', async (t) => {
  const ui = setup(t, { modal: true });
  ui.press('Escape');
  ui.press('ArrowLeft'); ui.press('ArrowRight');
  ui.press('ArrowLeft', { shiftKey: true }); ui.press('ArrowRight', { shiftKey: true });
  ui.press('Escape', { altKey: true });
  assert.deepEqual(ui.workshop, ['close', 'nudgeBack', 'nudgeForward', 'nudgeBackFar', 'nudgeForwardFar']);
  const source = readFileSync(new URL('../src/components/AudioWorkshop/AudioWorkshop.jsx', import.meta.url), 'utf8');
  assert.match(source, /nudgeBack: \(\) => zone\.transport\.nudge\(-NUDGE_SECONDS\)/);
  assert.match(source, /nudgeBackFar: \(\) => seekBy\(-SEEK_FAR_SECONDS\)/);
  assert.equal((await import('../src/components/AudioWorkshop/workshopShuttle.js')).NUDGE_SECONDS, 0.05);
});

test('un curseur ou une case qui a le focus laisse passer les flèches ; un champ de texte les garde', (t) => {
  const ui = setup(t, { modal: true });
  ui.press('ArrowLeft', { target: { tagName: 'INPUT', type: 'range' } });
  ui.press('ArrowLeft', { target: { tagName: 'INPUT', type: 'text' } });
  assert.deepEqual(ui.workshop, ['nudgeBack']);
});

function editingFor(overrides = {}) {
  const calls = [];
  const montage = { status: 'ready', recipe: emptyWorkshopRecipe(), undo: () => { calls.push('undo'); return 'x'; }, redo: () => { calls.push('redo'); return 'x'; } };
  const hook = runner(() => useWorkshopEditing({
    montage, lanes: [], run: async () => {}, transport: { time: 0, seek() {} }, targetIndex: 0, setTarget() {}, markIn: null, markOut: null,
    extent: 10, setView() {}, notify() {}, busy: false, pose() {}, t: (key) => key, keys: {}, ...overrides,
  }));
  return { calls, hook, current: () => { const value = hook.render(); hook.flush(); return value; } };
}

test('history success lasts four seconds; empty history remains a manual warning', () => {
  const notices = [];
  let label = 'cut';
  const ui = editingFor({
    montage: { status: 'ready', recipe: emptyWorkshopRecipe(), undo: () => label, redo: () => label },
    notify: (...args) => notices.push(args),
  });
  try {
    const editing = ui.current();
    editing.actions.undo(); editing.actions.redo();
    label = null;
    editing.actions.undo(); editing.actions.redo();
    assert.deepEqual(notices, [
      ['workshop:message.undone', 'info', 4000],
      ['workshop:message.redone', 'info', 4000],
      ['workshop:message.nothingToUndo', 'warning', undefined],
      ['workshop:message.nothingToRedo', 'warning', undefined],
    ]);
  } finally { ui.hook.unmount(); }
});

test('Ctrl+Z / Ctrl+Y ne font rien pendant un geste (envoi en cours ou verrou) et reprennent après', () => {
  let locked = false;
  const free = editingFor({ isLocked: () => locked });
  const idle = free.current();
  idle.actions.undo(); idle.actions.redo();
  assert.deepEqual(free.calls, ['undo', 'redo']);
  locked = true;
  idle.actions.undo(); idle.actions.redo();
  assert.deepEqual(free.calls, ['undo', 'redo'], 'verrou synchrone');
  locked = false;
  const busy = editingFor({ busy: true });
  const working = busy.current();
  working.actions.undo(); working.actions.redo();
  assert.deepEqual(busy.calls, [], 'envoi ou validation en cours');
  idle.actions.undo();
  assert.deepEqual(free.calls, ['undo', 'redo', 'undo']);
});

test('l’avertissement de fermeture suit la recette, pas la profondeur de l’historique (plafond de 100)', async () => {
  const montage = runner(() => useFieldMontage({ file: null, readAudioRecipes: () => ({}), blank: true }));
  let value = montage.render(); montage.flush(); value = montage.render();
  assert.equal(value.status, 'ready');
  assert.equal(value.modified, false, 'ouverture : rien à perdre');
  for (let step = 0; step < HISTORY_LIMIT + 1; step++) { await value.apply({ kind: 'noop' }, { label: `geste ${step}` }); value = montage.render(); }
  assert.equal(value.edits, HISTORY_LIMIT);
  assert.equal(value.modified, true);
  for (let step = 0; step < HISTORY_LIMIT; step++) { value.undo(); value = montage.render(); }
  assert.equal(value.edits, 0, 'l’historique est vide, mais le premier geste est gardé');
  assert.equal(value.modified, true, 'fermer doit encore demander confirmation');
  montage.unmount();
});

test('annuler jusqu’à l’état d’ouverture : plus rien à confirmer', async () => {
  const montage = runner(() => useFieldMontage({ file: null, readAudioRecipes: () => ({}), blank: true }));
  let value = montage.render(); montage.flush(); value = montage.render();
  await value.apply({ kind: 'noop' }, { label: 'un' }); value = montage.render();
  assert.equal(value.modified, true);
  value.undo(); value = montage.render();
  assert.equal(value.modified, false);
  montage.unmount();
});

test('collage occupé simple ou groupé : un seul appel moteur et un Ctrl+Z restitue toute la recette', async () => {
  const { pasteGestures } = await import('../src/components/AudioWorkshop/workshopGestures.js');
  const originalInvoke = globalThis.__workshopKeyboardInvoke;
  try {
    for (const count of [1, 2]) {
      const before = emptyWorkshopRecipe();
      const block = { id: 'a', sourceId: 's', in: 0, out: 10, at: 0, gainDb: 0, fadeIn: 0, fadeOut: 0, crossfadeIn: 0 };
      before.tracks[0].blocks = [block]; before.length = 10;
      const clips = Array.from({ length: count }, (_, i) => ({ at: i * 2, laneIndex: 0, clip: { source: { id: 's' }, block: { ...block, out: 2 } } }));
      const gestures = pasteGestures({ recipe: before, laneIndex: 0, clips, at: 5 });
      assert.equal(gestures.length, 1);
      const calls = [];
      const after = { ...before, length: 10 + count * 2, markers: [count * 2] };
      globalThis.__workshopKeyboardInvoke = async (command, args) => {
        calls.push(args.gesture);
        return { recipe: args.gesture.kind === 'seed' ? before : after };
      };
      const hook = runner(() => useFieldMontage({ file: null, blank: true }));
      try {
        hook.render(); hook.flush(); let value = hook.render();
        await value.apply({ kind: 'seed' }); value = hook.render();
        const depth = value.edits;
        await value.apply(gestures[0], { label: 'workshop:hist.paste' }); value = hook.render();
        assert.equal(calls.length, 2, 'un seul appel après la préparation');
        assert.equal(value.edits, depth + 1);
        assert.equal(value.recipe, after);
        assert.equal(value.undo(), 'workshop:hist.paste'); value = hook.render();
        assert.deepEqual(value.recipe, before, 'blocs, repères et longueur restaurés ensemble');
        assert.equal(value.edits, depth);
        value.redo(); value = hook.render();
        assert.equal(value.recipe, after);
      } finally { hook.unmount(); }
    }
  } finally { globalThis.__workshopKeyboardInvoke = originalInvoke; }
});

test('un geste fait de plusieurs gestes moteur est tout ou rien : un refus tardif laisse la piste intacte', async () => {
  const originalInvoke = globalThis.__workshopKeyboardInvoke;
  try {
    const before = { ...emptyWorkshopRecipe(), length: 10 };
    const step = (recipe, gesture) => ({ ...recipe, length: recipe.length + 1, last: gesture.kind });
    const calls = [];
    let refuse = null;
    globalThis.__workshopKeyboardInvoke = async (command, args) => {
      calls.push(args.gesture.kind);
      if (args.gesture.kind === 'seed') return { recipe: before };
      if (args.gesture.kind === refuse) throw { code: 'AUDIO_WORKSHOP_GESTURE_REFUSED', reason: 'sourceConflict' };
      return { recipe: step(args.recipe, args.gesture) };
    };
    const hook = runner(() => useFieldMontage({ file: null, blank: true }));
    try {
      hook.render(); hook.flush(); let value = hook.render();
      await value.apply({ kind: 'seed' }); value = hook.render();
      const depth = value.edits;
      // Collage de B puis A après C : le moteur accepte B et refuse A.
      refuse = 'pasteA';
      await assert.rejects(value.applyAll([{ kind: 'pasteB' }, { kind: 'pasteA' }], { label: 'workshop:hist.pasteMany' }));
      value = hook.render();
      assert.equal(value.recipe, before, 'B n’est pas resté sur la piste');
      assert.equal(value.edits, depth, 'aucune étape d’historique');
      refuse = null;
      await value.applyAll([{ kind: 'pasteB' }, { kind: 'pasteA' }], { label: 'workshop:hist.pasteMany' }); value = hook.render();
      assert.deepEqual(calls.slice(-2), ['pasteB', 'pasteA']);
      assert.equal(value.recipe.length, 12, 'chaque geste part de la recette rendue par le précédent');
      assert.equal(value.edits, depth + 1, 'une seule étape annulable');
      assert.equal(value.undo(), 'workshop:hist.pasteMany'); value = hook.render();
      assert.equal(value.recipe, before);
    } finally { hook.unmount(); }
  } finally { globalThis.__workshopKeyboardInvoke = originalInvoke; }
});

test('workshop ignores handled keys and dialogs above it', t => {
  const ui = setup(t, { modal: true });
  const press = (defaultPrevented = false) => {
    ui.press('z', { ctrlKey: true, defaultPrevented });
    ui.press('Escape', { defaultPrevented });
  };
  for (const surface of ['.dialog-overlay', '.modal-overlay', 'dialog[open]']) {
    document.querySelectorAll = selector => selector.includes(surface) ? [{ contains: () => false }] : [];
    press();
    assert.deepEqual(ui.workshop, [], surface);
  }
  document.querySelectorAll = () => [];
  press(true);
  assert.deepEqual(ui.workshop, []);
  press();
  assert.deepEqual(ui.workshop, ['undo', 'close']);
});
