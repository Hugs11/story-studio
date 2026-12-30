import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import react from '@vitejs/plugin-react';
import { createServer } from './viteTestServer.mjs';
import { createTestI18n } from './i18nTestSetup.mjs';
import { I18nextProvider } from 'react-i18next';

test('media panel owns selection shortcuts', async (t) => {
  const server = await createServer({ configFile: false, plugins: [react()],
    server: { middlewareMode: true, hmr: false, ws: false, watch: null } });
  t.after(() => server.close());
  const { MediaExplorer } = await server.ssrLoadModule('/src/components/MediaExplorer/MediaExplorerImpl.jsx');
  const { setCurrentShortcuts } = await server.ssrLoadModule('/src/store/keyboardShortcuts.js');
  const i18n = createTestI18n();
  const path = '/music/voice.mp3';
  globalThis.document = { querySelector: () => null };
  t.after(() => { delete globalThis.document; });

  function press(key, { target = { tagName: 'DIV' }, select = true, ...modifiers } = {}) {
    const event = {
      key, code: key.length === 1 ? 'Key' + key.toUpperCase() : key, target, ...modifiers,
      preventDefault() { this.defaultPrevented = true; },
      stopPropagation() { this.stopped = true; },
    };
    let sent = false;
    let items;
    function Panel() {
      const panel = MediaExplorer({ project: {}, extraPaths: [path], onDeleteMedia: assert.fail });
      const children = React.Children.toArray(panel.props.children);
      const content = children.find(child => child.props.onSelectItem).props;
      items = children.find(child => child.props.onDeleteDiskChange).props.items;
      if (select && !content.selectedItems.length) {
        content.onSelectItem(content.visible[0], 0, {});
      } else if (!sent) {
        sent = true;
        panel.props.onKeyDownCapture(event);
      }
      return null;
    }
    renderToStaticMarkup(React.createElement(I18nextProvider, { i18n }, React.createElement(Panel)));
    return [!!event.defaultPrevented, !!event.stopped, items?.map(item => item.path)];
  }

  const blocked = [true, true, undefined];
  const passed = [false, false, undefined];
  for (const key of ['Backspace', 'Delete']) {
    assert.deepEqual(press(key), [true, true, [path]], key);
    assert.deepEqual(press(key, { select: false }), blocked);
    assert.deepEqual(press(key, { target: { tagName: 'INPUT' } }), passed);
  }
  for (const key of 'cxvd') {
    assert.deepEqual(press(key, { ctrlKey: true }), blocked);
    assert.deepEqual(press(key, { ctrlKey: true, target: { tagName: 'INPUT' } }), passed);
  }
  t.mock.getter(globalThis, 'navigator', () => ({ platform: 'MacIntel' }));
  for (const key of 'cxvd') assert.deepEqual(press(key, { metaKey: true }), blocked);
  for (const key of 'szy') assert.deepEqual(press(key, { ctrlKey: true }), passed);
  setCurrentShortcuts({
    selectionDelete: { key: 'F7', code: 'F7' },
    selectionCopy: { key: 'F8', code: 'F8' },
    selectionCut: { key: 'F9', code: 'F9' },
    selectionPaste: { key: 'F10', code: 'F10' },
    selectionDuplicate: { key: 'F11', code: 'F11' },
  });
  assert.deepEqual(press('F7'), [true, true, [path]]);
  for (const key of ['F8', 'F9', 'F10', 'F11']) {
    assert.deepEqual(press(key), blocked);
    assert.deepEqual(press(key, { target: { isContentEditable: true } }), passed);
  }
  assert.deepEqual(press('Backspace'), passed);
});

test('media panel restores lost focus after dismissal', async (t) => {
  const { installMountedDom, click } = await import('./treeMountedDom.mjs');
  const dom = installMountedDom();
  Object.assign(window, { innerWidth: 1000, innerHeight: 600 });
  document.querySelector = selector => document.body.querySelector(selector);
  document.getElementById = id => document.querySelector('#' + id);
  globalThis.IntersectionObserver = class { observe() {} disconnect() {} };
  t.after(() => { delete globalThis.IntersectionObserver; });
  const { createRoot } = await import('react-dom/client');
  const server = await createServer({ configFile: false, plugins: [{
    name: 'workshop-close-button',
    enforce: 'pre',
    transform(_, id) {
      if (id.endsWith('/AudioWorkshop/AudioWorkshop.jsx')) {
        return 'export function AudioWorkshop({ onClose }) { return <button className="close-workshop" onClick={() => onClose()} />; }';
      }
    },
  }, react()],
    server: { middlewareMode: true, hmr: false, ws: false, watch: null } });
  t.after(() => server.close());
  const { MediaExplorer } = await server.ssrLoadModule('/src/components/MediaExplorer/MediaExplorerImpl.jsx');
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  t.after(async () => { await React.act(() => root.unmount()); dom.restore(); });
  const removed = [];
  await React.act(() => root.render(React.createElement(I18nextProvider, { i18n: createTestI18n() },
    React.createElement(MediaExplorer, {
      project: {}, extraPaths: ['/music/voice.mp3', '/music/song.mp3'], onAddMediaTag: assert.fail,
      onDeleteMedia: async item => { removed.push(item.path); return { removed: true }; },
    }))));
  const panel = host.querySelector('.media-explorer');
  assert.equal(panel.getAttribute('tabindex'), '-1');
  // Simulate the browser dropping focus when the focused subtree is removed.
  for (const parent of [panel, document.body]) {
    const remove = parent.removeChild.bind(parent);
    parent.removeChild = node => {
      if (node.contains(document.activeElement)) document.body.focus();
      return remove(node);
    };
  }
  const [first, second] = panel.querySelectorAll('.media-item-name');
  await React.act(() => click(first));
  await React.act(() => second.dispatchEvent({ type: 'click', button: 0, ctrlKey: true }));
  const outside = document.body.appendChild(document.createElement('button'));
  const search = panel.querySelector('.media-search');
  const tag = panel.querySelector('.media-selection-tag-input');
  assert.ok(tag && search);
  async function dismiss(target, confirm = false) {
    panel.focus();
    await React.act(() => {
      for (const listener of host.listeners.get('keydown').filter(l => l.capture)) {
        listener.callback({ target: panel, type: 'keydown', key: 'Backspace', code: 'Backspace' });
      }
    });
    const button = panel.querySelector('.gen-footer').querySelectorAll('button')[confirm ? 1 : 0];
    button.focus();
    await React.act(() => {
      click(button);
      target?.focus();
    });
    assert.ok(!panel.querySelector('.gen-footer'));
    assert.ok(document.activeElement === (target ?? panel));
  }
  for (const target of [null, search, tag, outside]) await dismiss(target);
  assert.equal(removed.length, 0);
  await dismiss(outside, true);
  assert.deepEqual(removed.sort(), ['/music/song.mp3', '/music/voice.mp3']);

  const visited = [];
  const audio = '/music/voice.mp3';
  await React.act(() => root.render(React.createElement(I18nextProvider, { i18n: createTestI18n() },
    React.createElement(MediaExplorer, {
      project: { rootEntries: [{ id: 'story', type: 'story', name: 'Story', audio }] },
      extraPaths: [audio], onSelectNode: id => visited.push(id),
    }))));
  await server.ssrLoadModule('/src/components/AudioWorkshop/AudioWorkshop.jsx');
  const name = panel.querySelector('.media-item-name');
  await React.act(() => click(name));
  await React.act(async () => { name.dispatchEvent({ type: 'dblclick', button: 0 }); });
  const close = panel.querySelector('.close-workshop');
  close.focus();
  await React.act(() => click(close));
  assert.ok(document.activeElement === panel);

  const tile = panel.querySelectorAll('*').find(node => node.getAttribute('data-tile-idx') === '0');
  tile.getBoundingClientRect = () => ({ left: 0, top: 0, bottom: 100, width: 100, height: 100 });
  const query = panel.querySelector.bind(panel);
  panel.querySelector = selector => selector === '[data-tile-idx="0"]' ? tile : query(selector);
  await React.act(async () => { name.dispatchEvent({ type: 'keydown', key: ' ', preventDefault() {} }); });
  const go = document.querySelector('.mp-action-btn--goto');
  go.focus();
  await React.act(() => click(go));
  assert.deepEqual(visited, ['story']);
  assert.ok(document.activeElement === document.body);

  HTMLElement.prototype.closest = () => null;
  t.after(() => { delete dom.document.defaultView.HTMLElement.prototype.closest; });
  let revealField;
  globalThis.requestAnimationFrame = callback => { revealField = callback; };
  t.after(() => { delete globalThis.requestAnimationFrame; });
  await React.act(() => panel.querySelector('.media-usage-cell').dispatchEvent({
    type: 'click', button: 0, clientX: 10, clientY: 10, stopPropagation() {},
  }));
  const usage = panel.querySelector('.media-associate-popover').querySelector('.it');
  usage.focus();
  await React.act(() => click(usage));
  assert.deepEqual(visited, ['story', 'story']);
  assert.ok(document.activeElement === document.body);
  outside.dataset = { mediaField: 'audio', mediaEntry: 'story', mediaScope: 'story' };
  const queryAll = document.querySelectorAll.bind(document);
  document.querySelectorAll = selector => selector === '[data-media-field]' ? [outside] : queryAll(selector);
  revealField();
  assert.ok(document.activeElement === outside);
});

test('media name and path headers sort numbered tracks naturally', async t => {
  const server = await createServer({ configFile: false, plugins: [react()],
    server: { middlewareMode: true, hmr: false, ws: false, watch: null } });
  t.after(() => server.close());
  const { MediaExplorer } = await server.ssrLoadModule('/src/components/MediaExplorer/MediaExplorerImpl.jsx');
  const extraPaths = ['/10/École 2.mp3', '/2/E\u0301cole 10.mp3', '/1/Fable.mp3'];
  const orders = [];
  function Panel() {
    const panel = MediaExplorer({ project: {}, extraPaths });
    const content = React.Children.toArray(panel.props.children).find(child => child.props.onSortClick).props;
    if (content.sortCol) orders.push(content.sortedVisible.map(item => item.path));
    if (!content.sortCol) content.onSortClick('name');
    else if (content.sortCol === 'name') content.onSortClick('path');
    return null;
  }
  renderToStaticMarkup(React.createElement(I18nextProvider, { i18n: createTestI18n() }, React.createElement(Panel)));
  assert.deepEqual(orders, [extraPaths, extraPaths.toReversed()]);
});
