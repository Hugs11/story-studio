import test from 'node:test';
import assert from 'node:assert/strict';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import react from '@vitejs/plugin-react';
import i18n from 'i18next';
import { createServer } from './viteTestServer.mjs';
import { click, installMountedDom } from './treeMountedDom.mjs';
import { KEYS } from '../src/store/persistentSettings.js';
import { batchTitleVoice, loadXttsSettings, resolvePiperSelection, saveXttsSettings } from '../src/store/xttsSettings.js';

test('Copied preferences retain only explicit Piper choices', async t => {
  const values = new Map();
  t.after(() => { delete globalThis.localStorage; });
  globalThis.localStorage = { getItem: key => values.get(key) ?? null, setItem: (key, value) => values.set(key, value) };
  await i18n.init({ lng: 'en', resources: {} });
  const settings = { ...loadXttsSettings(), piperSpeed: 1.2 };
  assert.equal(batchTitleVoice(settings), 'en_US-kristin-medium');
  saveXttsSettings(settings);
  const stored = JSON.parse(values.get(KEYS.XTTS_SETTINGS));
  assert.equal(Object.hasOwn(stored, 'piperVoice'), false);
  assert.equal(Object.hasOwn(stored, 'piperLanguage'), false);
  await i18n.changeLanguage('it');
  assert.equal(resolvePiperSelection(settings).piperLanguage, 'it_IT');
  assert.equal(batchTitleVoice(loadXttsSettings()), 'it_IT-serena-medium');
  saveXttsSettings({ ...settings, piperVoice: 'fr_FR-siwis-medium' });
  assert.equal(batchTitleVoice(loadXttsSettings()), 'fr_FR-siwis-medium');
});

test('A legacy last voice migrates even without voice settings', t => {
  t.after(() => { delete globalThis.localStorage; });
  globalThis.localStorage = { getItem: key => key === KEYS.PIPER_LAST_VOICE ? 'fr_FR-gilles-low' : null };
  assert.equal(batchTitleVoice(loadXttsSettings()), 'fr_FR-siwis-medium');
});

test('Batch titles reuse the replacement for a removed voice', async t => {
  const dom = installMountedDom();
  const server = await createServer({
    configFile: false, plugins: [react()],
    server: { middlewareMode: true, hmr: false, ws: false, watch: null },
  });
  const host = dom.document.createElement('div');
  dom.document.body.appendChild(host);
  const root = createRoot(host);
  t.after(async () => {
    await act(async () => root.unmount());
    await server.close();
    dom.restore();
  });
  const { initializeI18n } = await server.ssrLoadModule('/src/i18n/index.js');
  const ui = initializeI18n('en');
  const { GenerateVoiceModal } = await server.ssrLoadModule('/src/components/GenerateVoiceModal/GenerateVoiceModal.jsx');
  const replacement = 'fr_FR-siwis-medium';
  dom.document.defaultView.__TAURI_INTERNALS__ = {
    transformCallback: () => 1,
    async invoke(command) {
      if (command === 'piper_list_voices') return { binaryInstalled: true, voices: [
        { id: replacement, label: 'Siwis', language: 'fr_FR', installed: true, isDefault: true },
      ] };
    },
  };
  let settings = { backend: 'piper', piperVoice: 'fr_FR-removed', piperLanguage: 'fr_FR' };
  let generated;
  await act(async () => root.render(React.createElement(GenerateVoiceModal, {
    xttsSettings: settings, initialText: 'Test', onClose() {},
    onQueueGenerate: job => { generated = job.request.voice; },
    onUpdateXttsSettings: fields => {
      settings = { ...settings, ...fields };
      saveXttsSettings(settings);
    },
  })));
  await act(async () => click(host.querySelectorAll('button').find(node => node.textContent === ui.t('ai:generation.submit.action'))));
  assert.equal(generated, replacement);
  assert.equal(batchTitleVoice(settings), replacement);
});
