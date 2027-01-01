import test from 'node:test';
import assert from 'node:assert/strict';
import React, { act } from 'react';
import react from '@vitejs/plugin-react';
import { I18nextProvider } from 'react-i18next';
import { createServer } from './viteTestServer.mjs';
import { installMountedDom, click } from './treeMountedDom.mjs';

test('numeric drafts', async t => {
  const dom = installMountedDom();
  document.oninput = null;
  const keys = new Set();
  window.addEventListener = (name, fn) => { if (name === 'keydown') keys.add(fn); };
  window.removeEventListener = (name, fn) => { if (name === 'keydown') keys.delete(fn); };
  const escape = () => act(() => {
    for (const fn of keys) fn({ key: 'Escape', target: document.activeElement, preventDefault() {} });
  });
  document.querySelector = selector => document.body.querySelector(selector);
  document.getElementById = id => document.querySelector('#' + id);
  const values = new Map();
  window.localStorage = { getItem: key => values.get(key), setItem: (key, value) => values.set(key, String(value)) };
  window.__TAURI_INTERNALS__ = { invoke: async () => null };
  const { createRoot } = await import('react-dom/client');
  const server = await createServer({ configFile: false, plugins: [react()],
    server: { middlewareMode: true, hmr: false, ws: false, watch: null } });
  const load = path => server.ssrLoadModule('/src/' + path);
  const i18n = (await load('i18n/index.js')).initializeI18n('fr');
  const { ErrorDialogProvider } = await load('components/common/Dialog.jsx');
  const { KEYS } = await load('store/persistentSettings.js');
  const { AdvancedSection } = await load('tabs/OptionsTab/AdvancedSection.jsx');
  const { VoiceSection } = await load('tabs/OptionsTab/VoiceSection.jsx');
  const { PackNameModal } = await load('components/layout/PackNameModal.jsx');
  const { CommunityPackMetadataModal } = await load('components/CommunityPackChecker/CommunityPackMetadataModal.jsx');
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  t.after(async () => { await act(() => root.unmount()); await server.close(); dom.restore(); });

  const mount = (component, props) => act(async () => root.render(React.createElement(I18nextProvider, { i18n },
    React.createElement(ErrorDialogProvider, null, React.createElement(component, props)))));
  function number(index = 0) {
    const field = host.querySelectorAll('input').filter(el => el.type === 'number')[index];
    field.min = field.getAttribute('min');
    field.focus();
    field.blur = () => { field.dispatchEvent({ type: 'focusout' }); document.activeElement = document.body; };
    return field;
  }
  const type = (field, value) => act(() => {
    field.value = value;
    field.dispatchEvent({ type: 'input', inputType: value ? 'insertText' : 'deleteContentBackward' });
  });
  const step = (field, value) => act(() => {
    field.value = value;
    field.dispatchEvent({ type: 'input' });
  });
  const key = (field, key) => act(() => field.dispatchEvent({ type: 'keydown', key, preventDefault() {} }));

  await t.test('silences keep incomplete input until blur or Enter', async () => {
    await mount(AdvancedSection);
    for (const [index, setting] of [KEYS.PACK_LEADING_SILENCE_SECONDS, KEYS.PACK_TRAILING_SILENCE_SECONDS].entries()) {
      const field = number(index);
      await type(field, '');
      assert.equal(field.value, '');
      await type(field, '0.3');
      assert.equal(values.get(setting), '0.4');
      await act(() => field.blur());
      assert.equal(values.get(setting), '0.3');
      await type(field, '12');
      assert.equal(field.value, '12');
      await key(field, 'Enter');
      assert.equal(values.get(setting), '10');
    }
  });

  await t.test('Piper keeps a leading zero and commits on Enter', async () => {
    let speed = 1;
    function Voice() {
      const [settings, update] = React.useState({ backend: 'piper', piperSpeed: speed });
      return React.createElement(VoiceSection, { xttsSettings: settings, onUpdateXttsSettings: patch => {
        speed = patch.piperSpeed;
        update({ ...settings, ...patch });
      } });
    }
    await mount(Voice);
    const field = number();
    await type(field, '0');
    assert.equal(String(field.value), '0');
    await type(field, '0.8');
    assert.equal(speed, 1);
    await key(field, 'Enter');
    assert.equal(speed, 0.8);
    await type(field, '1.2');
    await act(() => field.blur());
    assert.equal(speed, 1.2);
  });

  await t.test('silence steps persist immediately and empty input keeps the previous value', async () => {
    await mount(AdvancedSection);
    const field = number();
    await step(field, '9.9');
    assert.equal(values.get(KEYS.PACK_LEADING_SILENCE_SECONDS), '9.9');
    await type(field, '');
    await act(() => field.blur());
    assert.equal(values.get(KEYS.PACK_LEADING_SILENCE_SECONDS), '9.9');
    assert.equal(String(field.value), '9.9');
  });

  await t.test('Piper steps update the label immediately', async () => {
    function Voice() {
      const [settings, update] = React.useState({ backend: 'piper', piperSpeed: 1 });
      return React.createElement(VoiceSection, { xttsSettings: settings, onUpdateXttsSettings: update });
    }
    await mount(Voice);
    const field = number();
    await step(field, '1.05');
    assert.ok(host.textContent.includes('1.05'));
    await type(field, '');
    await act(() => field.blur());
    assert.ok(host.textContent.includes('1.05'));
    assert.equal(String(field.value), '1.05');
  });

  await t.test('editing speed stops playback without starting a second generation', async t => {
    const { PiperVoiceSettings } = await load('tabs/OptionsTab/PiperVoiceSettings.jsx');
    const calls = [];
    const previous = window.__TAURI_INTERNALS__;
    const raf = globalThis.requestAnimationFrame;
    const caf = globalThis.cancelAnimationFrame;
    globalThis.requestAnimationFrame = () => 1;
    globalThis.cancelAnimationFrame = () => {};
    t.after(() => { globalThis.requestAnimationFrame = raf; globalThis.cancelAnimationFrame = caf; });
    t.after(() => { window.__TAURI_INTERNALS__ = previous; });
    window.__TAURI_INTERNALS__ = {
      transformCallback: () => 1,
      async invoke(command) {
        calls.push(command);
        if (command.startsWith('plugin:path')) return '/cache';
        if (command === 'piper_generate_audio') return '/cache/sample.wav';
        if (command.startsWith('audio_output_')) return { applied: true, revision: calls.length, durationFrames: 44100 };
      },
    };
    function Player() {
      const [speed, setSpeed] = React.useState(1);
      return React.createElement(PiperVoiceSettings, {
        piperVoices: [{ id: 'fr-test', language: 'fr_FR', installed: true, label: 'Test' }],
        piperVoice: 'fr-test', piperLanguage: 'fr_FR', piperSpeed: speed,
        updatePiperSpeed: raw => setSpeed(Number(raw)), clearProvision() {}, piperProvision: { state: 'idle' },
      });
    }
    await mount(Player);
    const button = host.querySelector('.xtts-actions').querySelectorAll('button')[1];
    await act(async () => click(button));
    assert.equal(button.textContent, 'Arrêter');
    const field = number();
    await type(field, '1.2');
    const stopVisible = button.textContent === 'Arrêter';
    await act(() => field.blur());
    if (stopVisible) await act(async () => click(button));
    assert.equal(calls.filter(name => name === 'piper_generate_audio').length, 1);
    assert.equal(stopVisible, false);
    assert.equal(button.textContent, 'Écouter');
  });

  for (const action of ['apply', 'generate', 'check']) {
    await t.test('version can be cleared before ' + action, async () => {
      const saved = [];
      const save = data => saved.push(data.version);
      if (action === 'check') {
        await mount(CommunityPackMetadataModal, { report: { packTitle: '3+ Stories', packName: '3+ Stories.zip' }, onSubmit: save });
      } else {
        await mount(PackNameModal, { key: action, open: true, project: { rootEntries: [] },
          packMetadata: { title: 'Stories', minAge: '3' }, onSave: save, onSaveAndGenerate: save });
      }
      const field = number();
      await type(field, '');
      assert.equal(field.value, '');
      await key(field, 'Enter');
      assert.equal(String(field.value), '1');
      await type(field, '2');
      const button = action === 'check' ? host.querySelector('.checker-correction-cta')
        : host.querySelector('.pack-meta-actions').querySelectorAll('button')[action === 'apply' ? 1 : 2];
      await act(async () => click(button));
      assert.deepEqual(saved, [2]);
    });
  }

  await t.test('Escape cancels the pack draft', async () => {
    let closed = false;
    await mount(PackNameModal, { open: true, project: { rootEntries: [] }, packMetadata: { title: 'Stories' },
      onSave: assert.fail, onClose: () => { closed = true; } });
    await type(number(), '7');
    await escape();
    assert.equal(closed, true);
  });

  await t.test('window close persists a focused preference before destruction', async () => {
    const { createWindowCloseHandler } = await load('hooks/useWindowCloseGuard.js');
    await mount(AdvancedSection);
    await type(number(), '0.9');
    let stored;
    const close = createWindowCloseHandler({
      readCurrent: () => ({ askSaveBeforeLeave: () => true, saveHandlerRef: {} }),
      win: { destroy() { stored = values.get(KEYS.PACK_LEADING_SILENCE_SECONDS); } },
    });
    await act(async () => close({ preventDefault() {} }));
    assert.equal(stored, '0.9');
  });

  await t.test('Escape commits a focused preference before closing', async () => {
    const { OptionsTab } = await load('tabs/OptionsTab.jsx');
    let stored;
    await mount(OptionsTab, { asModal: true, initialFocus: 'advanced', xttsSettings: {}, sdSettings: {},
      onClose() { stored = values.get(KEYS.PACK_TRAILING_SILENCE_SECONDS); } });
    await type(number(2), '0.7');
    await escape();
    assert.equal(stored, '0.7');
  });
});
