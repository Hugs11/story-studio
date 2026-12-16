import test from 'node:test';
import assert from 'node:assert/strict';
import { placeNoticeStack, observeNoticePlacement } from '../src/components/common/noticePlacement.js';

function fixture() {
  const surfaces = [];
  const body = { appendChild(node) { node.parentNode = this; } };
  const doc = { body, documentElement: { clientHeight: 900 }, querySelectorAll: () => surfaces,
    defaultView: { getComputedStyle: node => ({ zIndex: node.layer || 'auto' }) } };
  const stack = { style: {}, parentNode: body, contains: () => false };
  const rect = top => ({ getBoundingClientRect: () => ({ top, height: 40, width: 400 }) });
  function modal({ top = 820, native = false, semantic = true, layer = 1000 } = {}) {
    const footer = rect(top);
    const surface = { layer, parentElement: body, matches: () => native,
      getBoundingClientRect: () => ({ top: 40, height: 820 }),
      querySelectorAll: selector => selector === 'button' || semantic ? [footer] : [] };
    surfaces.push(surface);
    return footer;
  }
  return { doc, stack, surfaces, modal, body };
}

test('C8 : pile au-dessus du pied de l’atelier, y compris dans un portail de funnel', () => {
  const f = fixture();
  f.modal({ top: 820, layer: 10000 });
  f.modal({ top: 800, layer: 1000 });
  placeNoticeStack(f.stack, f.doc);
  assert.equal(f.stack.style.bottom, '112px');
  assert.equal(f.stack.style.zIndex, undefined, 'la couche reste définie par les CSS');
  assert.equal(f.stack.style.maxHeight, 'max(0px, calc(100dvh - 132px))');
});

test('C8 : les anciens dialogues réservent leur rangée de boutons et reviennent au placement normal à la fermeture', () => {
  const f = fixture();
  f.modal({ top: 650, semantic: false, layer: 11000 });
  placeNoticeStack(f.stack, f.doc);
  assert.equal(f.stack.style.bottom, '262px');
  assert.equal(f.stack.style.zIndex, undefined);
  f.surfaces.length = 0;
  placeNoticeStack(f.stack, f.doc);
  assert.equal(f.stack.style.bottom, '16px');
  assert.equal(f.stack.style.zIndex, undefined);
});

test('C8 : aperçu image de la file IA, avec seulement la croix en haut', () => {
  const f = fixture();
  f.modal({ top: 60, semantic: false });
  placeNoticeStack(f.stack, f.doc);
  assert.equal(f.stack.style.bottom, '16px');
  assert.equal(f.stack.style.maxHeight, 'max(0px, calc(100dvh - 36px))');
});

test('C8 : les pieds hors écran sont ignorés et une place insuffisante garde le placement par défaut', () => {
  for (const top of [-30, 950, 100, 191]) {
    const f = fixture();
    f.modal({ top });
    placeNoticeStack(f.stack, f.doc);
    assert.equal(f.stack.style.bottom, '16px', `pied à ${top}`);
  }
  const f = fixture();
  f.modal({ top: 192 });
  placeNoticeStack(f.stack, f.doc);
  assert.equal(f.stack.style.bottom, '720px', '160 px disponibles : la réserve est conservée');
});

test('C8 : la pile entre dans la couche native du dialogue et ressort à sa fermeture', () => {
  const f = fixture();
  f.modal({ native: true });
  f.surfaces[0].appendChild = node => { node.parentNode = f.surfaces[0]; };
  placeNoticeStack(f.stack, f.doc);
  assert.equal(f.stack.parentNode, f.surfaces[0]);
  f.surfaces.length = 0;
  placeNoticeStack(f.stack, f.doc);
  assert.equal(f.stack.parentNode, f.body);
});

test('C8 : ouverture, redimensionnement, défilement et démontage recalculent ou libèrent le placement', () => {
  const f = fixture();
  const saved = Object.fromEntries(['document', 'window', 'MutationObserver', 'ResizeObserver'].map(key => [key, globalThis[key]]));
  const listeners = new Map();
  let mutate, resize;
  let disconnected = 0;
  f.doc.addEventListener = (name, callback) => listeners.set(name, callback);
  f.doc.removeEventListener = name => listeners.delete(name);
  try {
    globalThis.document = f.doc;
    globalThis.window = { addEventListener: f.doc.addEventListener, removeEventListener: f.doc.removeEventListener };
    globalThis.MutationObserver = class {
      constructor(callback) { mutate = callback; }
      observe() {}
      disconnect() { disconnected++; }
    };
    globalThis.ResizeObserver = class {
      constructor(callback) { resize = callback; }
      observe() {}
      disconnect() { disconnected++; }
    };
    const stop = observeNoticePlacement(f.stack);
    const footer = f.modal();
    mutate();
    assert.equal(f.stack.style.bottom, '92px');
    footer.getBoundingClientRect = () => ({ top: 750, width: 400, height: 80 });
    resize();
    assert.equal(f.stack.style.bottom, '162px');
    f.doc.documentElement.clientHeight = 1000;
    listeners.get('resize')();
    assert.equal(f.stack.style.bottom, '262px');
    f.surfaces.length = 0;
    listeners.get('scroll')();
    assert.equal(f.stack.style.bottom, '16px');
    stop();
    assert.equal(listeners.size, 0);
    assert.ok(disconnected >= 2);
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete globalThis[key];
      else globalThis[key] = value;
    }
  }
});
