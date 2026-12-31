import test from 'node:test';
import assert from 'node:assert/strict';
import React, { act } from 'react';
import react from '@vitejs/plugin-react';
import { I18nextProvider } from 'react-i18next';
import { createServer } from './viteTestServer.mjs';
import { createTestI18n } from './i18nTestSetup.mjs';
import { installMountedDom, click } from './treeMountedDom.mjs';

test('media explorer gestures', async t => {
  const dom = installMountedDom();
  document.querySelector = selector => document.body.querySelector(selector);
  document.getElementById = id => document.querySelector('#' + id);
  t.after(() => dom.restore());
  globalThis.IntersectionObserver = class { observe() {} disconnect() {} };
  t.after(() => { delete globalThis.IntersectionObserver; });
  window.__TAURI_INTERNALS__ = { invoke: async () => [] };
  const { createRoot } = await import('react-dom/client');
  const server = await createServer({
    configFile: false, plugins: [react(), {
      name: 'show-open-media', enforce: 'pre',
      load(id) {
        if (id.endsWith('/AudioWorkshop/AudioWorkshop.jsx')) return 'export function AudioWorkshop({item}) { return "Workshop " + item.name; }';
        if (id.endsWith('/MediaExplorer/MediaPopover.jsx')) return 'export function MediaPopover({item}) { return "Preview " + item.name; }';
      },
    }],
    server: { middlewareMode: true, hmr: false, ws: false, watch: null },
  });
  t.after(() => server.close());
  const { MediaExplorer } = await server.ssrLoadModule('/src/components/MediaExplorer/MediaExplorerImpl.jsx');
  const paths = ['a', 'b', 'c', 'd'].map(name => '/w/' + name + '.wav');
  const project = {};
  async function mount(t) {
    const host = document.body.appendChild(document.createElement('div'));
    const root = createRoot(host);
    t.after(async () => { await act(() => root.unmount()); document.body.removeChild(host); });
    const i18n = createTestI18n();
    const render = tagged => act(() => root.render(React.createElement(I18nextProvider, { i18n },
      React.createElement(MediaExplorer, { project, extraPaths: paths, onAddMediaTag() {},
        mediaTags: Object.fromEntries(tagged.map(path => [path, ['test']])) }))));
    await render(paths);
    const rows = () => host.querySelectorAll('*').filter(el => el.hasAttribute('data-tile-idx'));
    const panel = host.querySelector('.media-explorer');
    const query = panel.querySelector.bind(panel);
    panel.querySelector = selector => selector.startsWith('[data-tile-idx=')
      ? rows()[Number(selector.split('"')[1])] : query(selector);
    return { host, rows, render };
  }

  await t.test('double click opens the first row hit across a layout change', async t => {
    const { host, rows } = await mount(t);
    await server.ssrLoadModule('/src/components/AudioWorkshop/AudioWorkshop.jsx');
    const [first, target, below] = rows();
    await act(() => click(first));
    await act(() => target.dispatchEvent({ type: 'click', button: 0, ctrlKey: true }));
    assert.ok(host.querySelector('.media-selection-bar'));
    const send = (row, type, detail) => act(async () => {
      const event = { type, detail, button: 0, target: row, stopPropagation() { this.cancelBubble = true; } };
      for (const listener of host.listeners.get(type)) if (listener.capture) listener.callback(event);
      if (!event.cancelBubble) row.dispatchEvent(event);
    });
    await send(target, 'click', 1);
    assert.equal(host.querySelector('.media-selection-bar'), null);
    await send(below, 'click', 2);
    await send(below, 'dblclick', 2);
    assert.ok(host.textContent.includes('Workshop b.wav'), host.textContent);
    assert.equal(target.getAttribute('aria-selected'), 'true');
  });

  await t.test('shift click follows the anchor after sorting', async t => {
    const { host, rows } = await mount(t);
    const sort = () => act(() => click(host.querySelector('.me-col-sort-btn')));
    await sort();
    await act(() => click(rows()[0]));
    await sort();
    await act(() => rows()[2].dispatchEvent({ type: 'click', button: 0, shiftKey: true }));
    assert.deepEqual(rows().map(row => row.getAttribute('aria-selected')), ['false', 'false', 'true', 'true']);
  });

  await t.test('preview keeps its file when a tag hides the row', async t => {
    const { host, rows, render } = await mount(t);
    await act(() => click(host.querySelector('.media-tag-pill')));
    await act(() => rows()[0].dispatchEvent({ type: 'keydown', key: ' ', preventDefault() {} }));
    assert.ok(host.textContent.includes('Preview a.wav'));
    await render(paths.slice(1));
    assert.equal(rows().length, 3);
    assert.ok(host.textContent.includes('Preview a.wav'), host.textContent);
  });
});
