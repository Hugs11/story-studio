import test from 'node:test';
import assert from 'node:assert/strict';
import { hasCoveringModal, subscribeModalPresence } from '../src/components/common/modalPresence.js';

// Attente changée volontairement (N5) : mêmes conventions que `utils/modalSurfaces.js`, écran Catalogue exclu.
const selector = '[aria-modal="true"], dialog[open], .app-modal-overlay, .modal-overlay, .dialog-overlay, '
  + '[data-modal-surface]:not([data-modal-surface="catalogue"])';
const stack = {};
function modal({ workshop = false, native = false, children = [] } = {}) {
  return {
    workshop,
    matches: value => native && value === 'dialog[open]',
    contains(node) { return node === this || children.some(child => child === node || child.contains?.(node)); },
  };
}

function makeDocument(modals = []) {
  return {
    body: {},
    getElementById: () => stack,
    querySelectorAll(value) {
      assert.equal(value, selector);
      return modals;
    },
    querySelector(value) {
      if (value === '.audio-workshop') return modals.find(node => node.workshop) ?? null;
      return this.querySelectorAll(value)[0] ?? null;
    },
  };
}

test('l’atelier seul laisse l’avis visible et retarde la demande de consentement', () => {
  const doc = makeDocument([modal({ workshop: true })]);
  assert.equal(hasCoveringModal(doc), false);
  assert.equal(hasCoveringModal(doc, { excludeWorkshop: false }), true);
});

test('le portail et le dialogue englobants de l’agrégation laissent la pile de l’atelier visible', () => {
  const workshop = modal({ workshop: true });
  const funnel = modal({ children: [workshop] });
  const overlay = modal({ children: [funnel] });
  const doc = makeDocument([overlay, funnel, workshop]);
  assert.equal(hasCoveringModal(doc), false);
  assert.equal(hasCoveringModal(doc, { excludeWorkshop: false }), true);
});

test('un dialogue dans l’atelier, un dialogue voisin ou un dialogue natif ouvert couvre l’avis', () => {
  const child = modal();
  const workshop = modal({ workshop: true, children: [child] });
  assert.equal(hasCoveringModal(makeDocument([workshop, child])), true);
  assert.equal(hasCoveringModal(makeDocument([workshop, modal()])), true);
  assert.equal(hasCoveringModal(makeDocument([modal({ native: true, children: [workshop] }), workshop])), true);
  assert.equal(hasCoveringModal(makeDocument([modal({ children: [stack] })])), false);
});

test('un observateur sert les deux modes et notifie seulement les changements de présence', () => {
  const originals = { document: globalThis.document, MutationObserver: globalThis.MutationObserver };
  const modals = [];
  const notices = [];
  const release = [];
  let tick;
  let observed = 0;
  let disconnected = 0;
  try {
    globalThis.document = makeDocument(modals);
    globalThis.MutationObserver = class {
      constructor(callback) { tick = callback; }
      observe() { observed++; }
      disconnect() { disconnected++; }
    };
    const stopNotices = subscribeModalPresence(value => notices.push(value));
    const stopRelease = subscribeModalPresence(value => release.push(value), { excludeWorkshop: false });
    assert.equal(observed, 1);
    modals.push(modal({ workshop: true }));
    tick();
    modals.push(modal());
    tick();
    tick();
    modals.splice(0, 2);
    tick();
    assert.deepEqual(notices, [false, true, false]);
    assert.deepEqual(release, [false, true, false]);
    stopNotices();
    assert.equal(disconnected, 0);
    stopRelease();
    stopRelease();
    assert.equal(disconnected, 1);
  } finally {
    for (const [key, value] of Object.entries(originals)) {
      if (value === undefined) delete globalThis[key];
      else globalThis[key] = value;
    }
  }
});

// Évalue le sélecteur réel sur des éléments décrits : chaque alternative est une conjonction de
// classe, de balise, d'attribut présent ou égal, et d'une négation d'attribut égal.
function matchesPart(element, part) {
  const pattern = /^(\w+)?((?:\.[\w-]+|\[[\w-]+(?:="[^"]*")?\]|:not\(\[[\w-]+="[^"]*"\]\))*)$/;
  const match = pattern.exec(part.trim());
  assert.ok(match, `sélecteur non pris en charge : ${part}`);
  if (match[1] && element.tag !== match[1]) return false;
  const tokens = match[2].match(/\.[\w-]+|:not\(\[[\w-]+="[^"]*"\]\)|\[[\w-]+(?:="[^"]*")?\]/g) ?? [];
  return tokens.every(token => {
    if (token.startsWith('.')) return (element.classes ?? []).includes(token.slice(1));
    const negated = token.startsWith(':not(');
    const [, name, value] = /\[([\w-]+)(?:="([^"]*)")?\]/.exec(token);
    const attrs = element.attrs ?? {};
    const hit = value === undefined ? name in attrs : attrs[name] === value;
    return negated ? !hit : hit;
  });
}

function element(descriptor, children = []) {
  return {
    ...descriptor,
    workshop: (descriptor.classes ?? []).includes('audio-workshop'),
    matches: value => value.split(',').some(part => matchesPart(descriptor, part)),
    contains(node) { return node === this || children.some(child => child === node || child.contains?.(node)); },
  };
}

function makeLiveDocument(elements) {
  return {
    body: {},
    getElementById: () => stack,
    querySelectorAll: value => elements.filter(node => node.matches(value)),
    querySelector(value) {
      if (value === '.audio-workshop') return elements.find(node => node.workshop) ?? null;
      return this.querySelectorAll(value)[0] ?? null;
    },
  };
}

test('la progression du portail commun et les overlays marqués suspendent la carte', () => {
  const progress = element({ tag: 'div', classes: ['app-modal-overlay', 'gen-overlay'] });
  const triage = element({ tag: 'div', classes: ['app-modal-overlay', 'session-triage-overlay'] });
  const mediaDelete = element({ tag: 'div', attrs: { 'data-modal-surface': '' } });
  assert.equal(hasCoveringModal(makeLiveDocument([progress])), true);
  assert.equal(hasCoveringModal(makeLiveDocument([triage])), true);
  assert.equal(hasCoveringModal(makeLiveDocument([mediaDelete])), true);
  assert.equal(hasCoveringModal(makeLiveDocument([mediaDelete]), { excludeWorkshop: false }), true);
});

test('l’écran Catalogue et l’atelier découvert ne suspendent pas la carte', () => {
  const catalogue = element({ tag: 'main', classes: ['catalogue-screen'], attrs: { 'data-modal-surface': 'catalogue' } });
  assert.equal(hasCoveringModal(makeLiveDocument([catalogue])), false);
  assert.equal(hasCoveringModal(makeLiveDocument([catalogue]), { excludeWorkshop: false }), false);
  const workshop = element({ tag: 'div', classes: ['audio-workshop'], attrs: { 'aria-modal': 'true' } });
  const overlay = element({ tag: 'div', classes: ['aw-ov'], attrs: { 'data-modal-surface': '' } }, [workshop]);
  assert.equal(hasCoveringModal(makeLiveDocument([catalogue, overlay, workshop])), false);
  const inner = element({ tag: 'div', attrs: { 'data-modal-surface': '' } });
  assert.equal(hasCoveringModal(makeLiveDocument([catalogue, overlay, workshop, inner])), true);
});
