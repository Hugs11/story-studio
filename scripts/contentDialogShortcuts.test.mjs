import './chromeBench.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { installMountedDom } from './treeMountedDom.mjs';

// Un <dialog> natif ouvert (« Enlever le début ou la fin… ») suspend les raccourcis de l'éditeur caché dessous.
test('Ctrl+S et Ctrl+Z sont suspendus sous une ContentDialog', async t => {
  const dom = installMountedDom();
  const { act, createElement } = await import('react');
  const { createRoot } = await import('react-dom/client');
  const { ContentDialog } = await import('../src/components/common/ContentDialog.jsx');
  const { useAppShortcuts } = await import('../src/hooks/useAppShortcuts.js');
  const { DEFAULT_SHORTCUTS, getCurrentShortcuts } = await import('../src/store/keyboardShortcuts.js');
  const proto = Object.getPrototypeOf(dom.document.createElement('dialog'));
  proto.showModal = function () { this.setAttribute('open', ''); };
  proto.close = function () { this.removeAttribute('open'); };
  // Sélecteurs simples séparés par des virgules : classe ou attribut nu.
  dom.document.querySelector = selector => {
    const parts = selector.split(',').map(s => s.trim());
    return dom.document.body.querySelectorAll('*').find(n => parts.some(p => p.startsWith('.')
      ? (n.getAttribute('class') ?? '').split(' ').includes(p.slice(1))
      : p.startsWith('[') ? n.hasAttribute(p.slice(1, -1))
      : p === 'dialog[open]' && n.localName === 'dialog' && n.hasAttribute('open'))) ?? null;
  };
  const listeners = [];
  window.addEventListener = (type, fn) => { if (type === 'keydown') listeners.push(fn); };
  const ran = [];
  function App() {
    useAppShortcuts({
      actionsRef: { current: { canUndo: true, undo: () => ran.push('undo') } },
      keyboardShortcutsRef: { current: getCurrentShortcuts?.() ?? DEFAULT_SHORTCUTS },
      saveHandlerRef: { current: () => ran.push('save') }, saveAsHandlerRef: { current: null },
    });
    return createElement(ContentDialog, { className: 'sound-trim', label: 'x', onClose() {} }, createElement('button', null, 'ok'));
  }
  const host = dom.document.createElement('div');
  dom.document.body.appendChild(host);
  const root = createRoot(host);
  t.after(async () => { await act(() => root.unmount()); dom.restore(); });
  await act(() => root.render(createElement(App)));
  assert.ok(dom.document.body.querySelectorAll('dialog')[0].hasAttribute('open'), 'fenêtre ouverte');
  const key = (k, code) => ({ key: k, code, ctrlKey: true, metaKey: false, shiftKey: false, altKey: false,
    target: dom.document.body, preventDefault() {}, stopPropagation() {} });
  for (const fn of listeners) { fn(key('s', 'KeyS')); fn(key('z', 'KeyZ')); }
  assert.deepEqual(ran, []);
});
