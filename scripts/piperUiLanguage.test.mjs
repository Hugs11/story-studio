import test from 'node:test';
import assert from 'node:assert/strict';
import i18n from 'i18next';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import react from '@vitejs/plugin-react';
import { createServer } from './viteTestServer.mjs';
import { click, installMountedDom } from './treeMountedDom.mjs';
import { KEYS } from '../src/store/persistentSettings.js';
import { batchTitleVoice, loadXttsSettings, resolvePiperSelection, saveXttsSettings } from '../src/store/xttsSettings.js';
import { EXAMPLE_PIPER_VOICES } from '../src/store/advancedExamples/media.js';

test('Piper follows the UI language until a voice is selected', async t => {
  const values = new Map();
  t.after(() => { delete globalThis.localStorage; });
  globalThis.localStorage = { getItem: key => values.get(key) ?? null, setItem: (key, value) => values.set(key, value) };
  await i18n.init({ lng: 'en', resources: {} });
  const settings = loadXttsSettings();
  assert.equal(batchTitleVoice(settings), EXAMPLE_PIPER_VOICES.en);
  assert.equal(resolvePiperSelection(settings).piperLanguage, 'en_US');
  saveXttsSettings({ ...settings, piperSpeed: 1.2 });
  await i18n.changeLanguage('it');
  assert.equal(batchTitleVoice(settings), EXAMPLE_PIPER_VOICES.it);
  assert.equal(batchTitleVoice(loadXttsSettings()), EXAMPLE_PIPER_VOICES.it);
  assert.equal(resolvePiperSelection(loadXttsSettings()).piperLanguage, 'it_IT');
  await i18n.changeLanguage('fr');
  assert.equal(batchTitleVoice(settings), EXAMPLE_PIPER_VOICES.fr);
  saveXttsSettings({ ...settings, piperVoice: EXAMPLE_PIPER_VOICES.fr });
  await i18n.changeLanguage('en');
  assert.equal(batchTitleVoice(loadXttsSettings()), EXAMPLE_PIPER_VOICES.fr);
  values.delete(KEYS.XTTS_SETTINGS);
  values.set(KEYS.PIPER_LAST_VOICE, 'fr_FR-tom-medium');
  assert.equal(batchTitleVoice(loadXttsSettings()), 'fr_FR-tom-medium');
});

test('Generating with a missing default voice installs it without pinning it', async t => {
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
  const voices = Object.values(EXAMPLE_PIPER_VOICES).map(id => ({
    id, language: id.split('-')[0], label: id, installed: false,
  }));
  const calls = [];
  dom.document.defaultView.__TAURI_INTERNALS__ = {
    transformCallback: () => 1,
    async invoke(command, params) {
      if (command === 'piper_list_voices') return { voices, binaryInstalled: true };
      if (command === 'piper_ensure_voice') calls.push(['install', params.voice]);
    },
  };
  let settings = loadXttsSettings();
  for (const language of ['en', 'it', 'fr']) {
    await act(async () => ui.changeLanguage(language));
    await act(async () => root.render(React.createElement(GenerateVoiceModal, {
      key: language, xttsSettings: settings, initialText: 'Test', onClose() {},
      onQueueGenerate: job => calls.push(['generate', job.request.voice]),
      onUpdateXttsSettings: fields => { settings = { ...settings, ...fields }; saveXttsSettings(settings); },
    })));
    const submit = host.querySelectorAll('button').find(node => node.textContent === ui.t('ai:generation.submit.action'));
    await act(async () => click(submit));
    const voice = EXAMPLE_PIPER_VOICES[language];
    assert.deepEqual(calls.splice(0), [['install', voice], ['generate', voice]]);
  }
});
