import test from 'node:test';
import assert from 'node:assert/strict';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import react from '@vitejs/plugin-react';
import { createServer } from './viteTestServer.mjs';
import { createDiskHarness } from './tauriDiskHarness.mjs';
import { installMountedDom, click } from './treeMountedDom.mjs';

test('folder selection opens the report once and cancellation preserves the screen', async () => {
  const analyses = [];
  const disk = await createDiskHarness({ commands: {
    path_kinds: async () => ['folder'],
    convert_folder_pack_to_zip: async () => '/pack.zip',
    analyze_community_pack: async args => {
      analyses.push(args);
      return { zipPath: args.zipPath, issues: [], audioItems: [], imageItems: [], technicalLog: [] };
    },
    'plugin:event|listen': async () => 1,
    'plugin:event|unlisten': async () => null,
  } });
  const internals = window.__TAURI_INTERNALS__;
  const dom = installMountedDom();
  dom.document.getElementById = id => dom.document.body.querySelector(`#${id}`);
  window.__TAURI_INTERNALS__ ??= internals;
  window.__TAURI_INTERNALS__.transformCallback ??= () => 1;
  window.__TAURI_INTERNALS__.metadata ??= { currentWindow: { label: 'main' }, currentWebview: { label: 'main', windowLabel: 'main' } };
  window.__TAURI_EVENT_PLUGIN_INTERNALS__ ??= { unregisterListener() {} };
  globalThis.HTMLElement.prototype.closest ??= () => null;
  const server = await createServer({ configFile: false, plugins: [react()],
    optimizeDeps: { noDiscovery: true, include: [] },
    server: { middlewareMode: true, hmr: false, ws: false, watch: null } });
  const host = dom.document.createElement('div');
  dom.document.body.appendChild(host);
  const root = createRoot(host);
  try {
    const { initializeI18n } = await server.ssrLoadModule('/src/i18n/index.js');
    initializeI18n('fr');
    const { CommunityPackCheckerFunnel } = await server.ssrLoadModule('/src/components/CommunityPackChecker/CommunityPackCheckerFunnel.jsx');
    await act(async () => root.render(React.createElement(CommunityPackCheckerFunnel, { onClose() {} })));
    const body = dom.document.body;
    const choose = async path => {
      disk.answerOpen(path);
      const button = body.querySelectorAll('button').find(node => node.textContent === 'Choisir un dossier');
      await act(async () => click(button));
    };
    const initial = body.textContent;
    await choose(null);
    assert.equal(body.textContent, initial);
    assert.equal(analyses.length, 0);
    await choose('/folder');
    assert.equal(analyses.length, 1);
    assert.equal(analyses[0].sourceLabel, '/folder');
    assert.equal(analyses[0].zipPath, '/pack.zip');
    assert.ok(body.querySelector('.pack-checker-step--report'));
  } finally {
    await act(async () => root.unmount());
    await server.close();
    dom.restore();
    await disk.dispose();
  }
});
