import test from 'node:test';
import assert from 'node:assert/strict';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import react from '@vitejs/plugin-react';
import { createServer } from './viteTestServer.mjs';
import { installMountedDom, click } from './treeMountedDom.mjs';

test('les quatre gravités ont une icône, une région live et la fermeture prévue', async () => {
  const dom = installMountedDom();
  const { document } = dom;
  document.getElementById = id => document.body.querySelector('#' + id);
  const server = await createServer({ configFile: false, plugins: [react()],
    server: { middlewareMode: true, hmr: false, ws: false, watch: null } });
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  try {
    const { initializeI18n } = await server.ssrLoadModule('/src/i18n/index.js');
    initializeI18n('fr');
    const { NotificationToast } = await server.ssrLoadModule('/src/components/common/NotificationToast.jsx');
    let visible = false;
    let closed = 0;
    const render = () => root.render(React.createElement(React.Fragment, null,
      ...['error', 'info', 'success', 'warning'].map(severity => React.createElement(NotificationToast, {
        key: severity, severity, visible, title: severity, autoCloseMs: null,
        dismissible: severity !== 'warning', closeLabel: severity === 'success' ? 'Acquitter' : undefined,
        onClose: () => closed++,
      }))));
    await act(async () => render());
    const stack = document.getElementById('notification-toast-stack');
    const regions = () => stack.querySelectorAll('.notification-toast-region');
    const assertive = regions().find(node => node.getAttribute('role') === 'alert');
    assert.equal(assertive.textContent, '');
    visible = true;
    await act(async () => render());
    const cards = stack.querySelectorAll('.notification-toast');
    assert.deepEqual(cards.map(card => card.textContent), ['error', 'info', 'success', 'warning']);
    assert.equal(cards[0].parentNode, assertive, 'la région assertive précède l’insertion de l’erreur');
    const iconShapes = new Set();
    for (const card of cards) {
      const severity = card.textContent;
      assert.ok(card.getAttribute('class').split(' ').includes('notification-toast--' + severity));
      assert.equal(card.parentNode.getAttribute('role'), severity === 'error' ? 'alert' : 'status');
      if (severity !== 'error') assert.equal(card.parentNode.getAttribute('aria-live'), 'polite');
      const icon = card.querySelector('.notification-toast__icon');
      assert.equal(icon.localName, 'svg');
      assert.equal(icon.getAttribute('aria-hidden'), 'true');
      iconShapes.add(JSON.stringify(icon.children.map(child => child.attributes)));
    }
    assert.equal(iconShapes.size, 4);
    assert.equal(cards[0].querySelector('button').getAttribute('aria-label'), 'Fermer la notification');
    assert.equal(cards[2].querySelector('button').getAttribute('aria-label'), 'Acquitter');
    assert.equal(cards[3].querySelector('button'), null);
    await act(async () => click(cards[0].querySelector('button')));
    assert.equal(closed, 1);
  } finally {
    await act(async () => root.unmount());
    await server.close();
    dom.restore();
  }
});

test('la carte suspend son minuteur sous une modale, en arrière-plan et hors de la pile visible', async t => {
  const dom = installMountedDom();
  const { document } = dom;
  const modalObserver = globalThis.MutationObserver;
  const intersectionObserver = globalThis.IntersectionObserver;
  let detectModal;
  let detectIntersection;
  let visibilityDisconnected = false;
  let modalOpen = false;
  let windowFocused = true;
  let now = 0;
  const windowListeners = new Map();
  document.querySelectorAll = selector => {
    if (selector.startsWith('[aria-modal=')) {
      return modalOpen ? [{ matches: () => false, contains: () => false }] : [];
    }
    return document.body.querySelectorAll(selector);
  };
  document.getElementById = id => document.body.querySelector('#' + id);
  document.querySelector = selector => document.body.querySelector(selector);
  document.hasFocus = () => windowFocused;
  globalThis.HTMLElement.prototype.matches = () => false;
  window.addEventListener = (name, listener) => windowListeners.set(name, listener);
  window.removeEventListener = name => windowListeners.delete(name);
  globalThis.MutationObserver = class {
    constructor(callback) { detectModal = callback; }
    observe() {}
    disconnect() {}
  };
  globalThis.IntersectionObserver = class {
    constructor(callback) { detectIntersection = callback; }
    observe() {}
    disconnect() { visibilityDisconnected = true; }
  };

  const server = await createServer({ configFile: false, plugins: [react()],
    server: { middlewareMode: true, hmr: false, ws: false, watch: null } });
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  try {
    const { initializeI18n } = await server.ssrLoadModule('/src/i18n/index.js');
    initializeI18n('fr');
    const { NotificationToast } = await server.ssrLoadModule('/src/components/common/NotificationToast.jsx');
    t.mock.method(performance, 'now', () => now);
    t.mock.timers.enable({ apis: ['setTimeout'] });
    let closed = 0;
    const advance = ms => { now += ms; t.mock.timers.tick(ms); };
    await act(async () => root.render(React.createElement(NotificationToast, {
      visible: true, title: 'Information', onClose: () => closed++,
    })));
    advance(10000);
    assert.equal(closed, 0, 'la carte attend sa mesure initiale');
    detectIntersection([{ intersectionRatio: 1 }]);
    advance(2000);
    detectIntersection([{ intersectionRatio: 0 }]);
    modalOpen = true;
    detectModal();
    windowFocused = false;
    windowListeners.get('blur')();
    advance(10000);
    modalOpen = false;
    detectModal();
    advance(10000);
    assert.equal(closed, 0);
    windowFocused = true;
    windowListeners.get('focus')();
    advance(10000);
    assert.equal(closed, 0, 'une carte hors de la zone visible reste en pause');
    detectIntersection([{ intersectionRatio: 0.5 }]);
    advance(3999);
    assert.equal(closed, 0);
    advance(1);
    assert.equal(closed, 1);
  } finally {
    await act(async () => root.unmount());
    assert.equal(visibilityDisconnected, true);
    t.mock.timers.reset();
    t.mock.restoreAll();
    await server.close();
    delete globalThis.HTMLElement.prototype.matches;
    if (modalObserver === undefined) delete globalThis.MutationObserver;
    else globalThis.MutationObserver = modalObserver;
    if (intersectionObserver === undefined) delete globalThis.IntersectionObserver;
    else globalThis.IntersectionObserver = intersectionObserver;
    dom.restore();
  }
});

test('N5 : un titre ou un détail JSX recréé à chaque rendu ne relance pas le minuteur ; resetKey le relance', async t => {
  const dom = installMountedDom();
  const { document } = dom;
  const originals = { MutationObserver: globalThis.MutationObserver, IntersectionObserver: globalThis.IntersectionObserver };
  let detectIntersection;
  let now = 0;
  document.querySelectorAll = selector => selector.startsWith('[aria-modal=') ? [] : document.body.querySelectorAll(selector);
  document.getElementById = id => document.body.querySelector('#' + id);
  document.querySelector = selector => document.body.querySelector(selector);
  document.hasFocus = () => true;
  globalThis.HTMLElement.prototype.matches = () => false;
  globalThis.MutationObserver = class { observe() {} disconnect() {} };
  globalThis.IntersectionObserver = class {
    constructor(callback) { detectIntersection = callback; }
    observe() {}
    disconnect() {}
  };
  const server = await createServer({ configFile: false, plugins: [react()],
    server: { middlewareMode: true, hmr: false, ws: false, watch: null } });
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  try {
    const { initializeI18n } = await server.ssrLoadModule('/src/i18n/index.js');
    initializeI18n('fr');
    const { NotificationToast } = await server.ssrLoadModule('/src/components/common/NotificationToast.jsx');
    t.mock.method(performance, 'now', () => now);
    t.mock.timers.enable({ apis: ['setTimeout'] });
    let closed = 0;
    const advance = ms => { now += ms; t.mock.timers.tick(ms); };
    const render = resetKey => act(async () => root.render(React.createElement(NotificationToast, {
      visible: true, severity: 'success', resetKey, onClose: () => closed++,
      title: React.createElement('strong', null, 'Progression'), detail: React.createElement('span', null, '42 %'),
    })));
    await render(1);
    detectIntersection([{ intersectionRatio: 1 }]);
    advance(4000);
    await render(1);
    await render(1);
    advance(1999);
    assert.equal(closed, 0);
    advance(1);
    assert.equal(closed, 1, 'les rendus du parent ne prolongent pas la carte');
    await render(2);
    detectIntersection([{ intersectionRatio: 1 }]);
    advance(5999);
    assert.equal(closed, 1);
    advance(1);
    assert.equal(closed, 2, 'resetKey relance un compte entier');
  } finally {
    await act(async () => root.unmount());
    t.mock.timers.reset();
    t.mock.restoreAll();
    await server.close();
    delete globalThis.HTMLElement.prototype.matches;
    for (const [key, value] of Object.entries(originals)) {
      if (value === undefined) delete globalThis[key];
      else globalThis[key] = value;
    }
    dom.restore();
  }
});
