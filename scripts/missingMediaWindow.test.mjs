import test from 'node:test';
import assert from 'node:assert/strict';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import react from '@vitejs/plugin-react';
import { createServer } from './viteTestServer.mjs';
import { installMountedDom } from './treeMountedDom.mjs';
import { KEYS } from '../src/store/persistentSettings.js';

test('relink filters accented file names', async t => {
  const dom = installMountedDom();
  const server = await createServer({ configFile: false, plugins: [react()], optimizeDeps: { noDiscovery: true }, server: { middlewareMode: true, hmr: false, ws: false, watch: null } });
  const root = createRoot(document.createElement('div'));
  t.after(async () => { await act(async () => root.unmount()); });
  t.after(() => server.close());
  t.after(() => dom.restore());
  (await server.ssrLoadModule('/src/i18n/index.js')).initializeI18n('fr');
  const { MissingMediaRelinkModal } = await server.ssrLoadModule('/src/components/MissingMediaRelink/MissingMediaRelinkModal.jsx');
  const missingMedia = ['Sirène.wav', 'Mer.wav'].map(fileName => ({ fileName, path: '/audio/' + fileName, kind: 'audio', labels: [], count: 1 }));
  await act(async () => root.render(React.createElement(MissingMediaRelinkModal, { missingMedia })));
  const rows = () => document.body.querySelectorAll('.relink-row-name').map(node => node.textContent);
  assert.equal(rows().length, 2);
  const input = document.body.querySelector('.relink-search').querySelector('input');
  const props = input[Object.keys(input).find(key => key.startsWith('__reactProps$'))];
  await act(async () => props.onChange({ target: { value: 'sirene' } }));
  assert.deepEqual(rows(), ['Sirène.wav']);
});

test('relink resizes from a corner and restores its own size', async t => {
  const dom = installMountedDom();
  t.after(() => dom.restore());
  const events = new EventTarget();
  const audio = '{"width":1100,"height":700,"tracks":[90]}';
  const data = new Map([[KEYS.AUDIO_WORKSHOP_SIZES, audio]]);
  Object.assign(window, {
    innerWidth: 1400, innerHeight: 900,
    addEventListener: events.addEventListener.bind(events),
    removeEventListener: events.removeEventListener.bind(events),
    localStorage: { getItem: key => data.get(key) ?? null, setItem: (key, value) => data.set(key, value) },
  });
  const server = await createServer({ configFile: false, plugins: [react()], optimizeDeps: { noDiscovery: true }, server: { middlewareMode: true, hmr: false, ws: false, watch: null } });
  const root = createRoot(document.createElement('div'));
  try {
    (await server.ssrLoadModule('/src/i18n/index.js')).initializeI18n('fr');
    const { MissingMediaRelinkModal } = await server.ssrLoadModule('/src/components/MissingMediaRelink/MissingMediaRelinkModal.jsx');
    const dir = '/home/user/recordings/chapters/the-last-folder';
    const render = key => act(async () => root.render(React.createElement(MissingMediaRelinkModal, {
      key, missingMedia: [{ path: dir + '/a.wav', fileName: 'a.wav', kind: 'audio', labels: [], count: 1 }],
    })));
    const modal = () => document.body.querySelector('.relink-modal');
    await render(1);
    assert.equal(modal().querySelectorAll('.aw-edge').length, 8);
    const path = modal().querySelector('.relink-ghead-path');
    assert.equal(path.attributes.title, undefined);
    assert.equal(path.textContent, dir);
    assert.ok(path.lastChild.textContent.endsWith('the-last-folder'));
    modal().getBoundingClientRect = () => ({ width: 940, height: 350 });
    await act(async () => modal().querySelector('.aw-edge-nw').dispatchEvent({
      type: 'pointerdown', button: 0, clientX: 200, clientY: 200, preventDefault() {}, stopPropagation() {},
    }));
    await act(async () => events.dispatchEvent(Object.assign(new Event('pointermove'), { clientX: 100, clientY: 50 })));
    assert.equal(modal().style.width, '1140px');
    assert.equal(modal().style.height, '650px');
    assert.equal(data.has(KEYS.MISSING_MEDIA_SIZES), false);
    await act(async () => events.dispatchEvent(new Event('pointerup')));
    assert.equal(data.get(KEYS.AUDIO_WORKSHOP_SIZES), audio);
    assert.deepEqual(JSON.parse(data.get(KEYS.MISSING_MEDIA_SIZES)), { width: 1140, height: 650 });
    window.innerWidth = 800;
    window.innerHeight = 550;
    await render(2);
    assert.equal(modal().style.width, '784px');
    assert.equal(modal().style.height, '534px');
    window.innerWidth = 1400;
    window.innerHeight = 900;
    await act(async () => events.dispatchEvent(new Event('resize')));
    assert.equal(modal().style.width, '1140px');
    assert.equal(modal().style.height, '650px');
  } finally {
    await act(async () => root.unmount());
    await server.close();
  }
});
