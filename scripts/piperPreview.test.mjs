import test from 'node:test';
import assert from 'node:assert/strict';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { I18nextProvider } from 'react-i18next';
import react from '@vitejs/plugin-react';
import { createServer } from './viteTestServer.mjs';
import { installMountedDom, click } from './treeMountedDom.mjs';

test('Écoute Piper montée avec le lecteur natif', async (t) => {
  const dom = installMountedDom();
  const server = await createServer({ configFile: false, plugins: [react()],
    server: { middlewareMode: true, hmr: false, ws: false, watch: null } });
  const host = dom.document.createElement('div');
  dom.document.body.appendChild(host);
  const root = createRoot(host);
  const calls = [];
  const voices = ['en_US', 'fr_FR'].map(language => ({ id: language + '-test', language, label: language }));
  const path = '/cache/audio-previews/voix-generees/test.flac';
  let generate, ensure, audioEvent;
  dom.document.defaultView.__TAURI_INTERNALS__ = {
    transformCallback(callback) { audioEvent = callback; return 1; },
    async invoke(command, params) {
      calls.push({ command, params });
      if (command === 'plugin:path|resolve_directory') return '/cache';
      if (command === 'plugin:path|join') return params.paths.join('/');
      if (command === 'piper_list_voices') return { voices, binaryInstalled: true };
      if (command === 'piper_ensure_voice') return ensure?.promise;
      if (command === 'piper_generate_audio' && params.request.workspaceDir === '/project') return '/project/job.flac';
      if (command === 'piper_generate_audio') return generate?.promise ?? path;
      if (command.startsWith('audio_output_')) return { applied: true, revision: calls.length, durationFrames: 44100 };
    },
  };
  const raf = globalThis.requestAnimationFrame;
  const caf = globalThis.cancelAnimationFrame;
  globalThis.requestAnimationFrame = () => 1;
  globalThis.cancelAnimationFrame = () => {};
  try {
    const { initializeI18n } = await server.ssrLoadModule('/src/i18n/index.js');
    const i18n = initializeI18n('fr');
    const { PiperVoiceSettings } = await server.ssrLoadModule('/src/tabs/OptionsTab/PiperVoiceSettings.jsx');
    const { GenerateVoiceModal } = await server.ssrLoadModule('/src/components/GenerateVoiceModal/GenerateVoiceModal.jsx');
    const render = (component, props) => act(async () => root.render(React.createElement(I18nextProvider,
      { i18n }, React.createElement(component, props))));
    const settings = (index, speed = 1.2) => render(PiperVoiceSettings, {
      piperVoices: voices, piperLanguage: voices[index].language, piperVoice: voices[index].id,
      piperSpeed: speed, piperProvision: { state: 'idle' }, clearProvision() {},
    });
    const button = () => host.querySelectorAll('button').find(b => ['Écouter', 'Arrêter'].includes(b.textContent));
    const toggle = () => act(async () => click(button()));
    const commands = (name) => calls.filter(c => c.command === name);
    const close = () => act(async () => root.render(null));
    await t.test('téléchargement unique, extrait, installation puis arrêt et suppression', async () => {
      ensure = Promise.withResolvers();
      await render(GenerateVoiceModal, { xttsSettings: { backend: 'piper', piperVoice: voices[0].id },
        initialText: 'Bonjour. ' + 'encore '.repeat(60), savePath: '/project/demo.mbah' });
      await toggle();
      assert.ok(host.textContent.includes(i18n.t('ai:voice.piper.preparing')));
      await toggle();
      assert.equal(commands('piper_ensure_voice').length, 1);
      assert.equal(commands('piper_generate_audio').length, 0);
      await act(async () => ensure.resolve());
      const { request } = commands('piper_generate_audio')[0].params;
      assert.equal(request.text, 'Bonjour.');
      assert.equal(request.workspaceDir, '/cache/audio-previews');
      assert.equal(request.savePath, undefined);
      assert.equal(host.querySelectorAll('.select-trigger')[1].textContent, voices[0].label);
      assert.equal(commands('audio_output_play').length, 1);
      assert.equal(button().textContent, 'Arrêter');
      await toggle();
      assert.equal(commands('audio_output_unload').length, 1);
      assert.ok(calls.indexOf(commands('audio_output_unload')[0]) < calls.indexOf(commands('plugin:fs|remove')[0]));
      assert.equal(commands('plugin:fs|remove')[0].params.path, path);
      assert.equal(button().textContent, 'Écouter');
      await close();
    });
    await t.test('changement de voix pendant le téléchargement', async () => {
      calls.length = 0;
      ensure = Promise.withResolvers();
      await settings(0);
      await toggle();
      await settings(1);
      await act(async () => ensure.resolve());
      assert.equal(commands('piper_generate_audio').length, 0);
      assert.equal(commands('audio_output_play').length, 0);
    });
    await t.test('fermeture pendant la synthèse, résultat tardif effacé', async () => {
      calls.length = 0;
      generate = Promise.withResolvers();
      await toggle();
      assert.equal(commands('piper_generate_audio')[0].params.request.text,
        'Il était une fois un petit renard qui aimait les histoires.');
      await close();
      await act(async () => generate.resolve(path));
      assert.equal(commands('audio_output_play').length, 0);
      assert.equal(commands('plugin:fs|remove')[0].params.path, path);
    });
    await t.test('langue et vitesse de la voix, arrêt au changement de vitesse', async () => {
      calls.length = 0;
      await settings(0);
      await toggle();
      const { request } = commands('piper_generate_audio')[0].params;
      assert.match(request.text, /^Once upon/);
      assert.equal(request.speed, 1.2);
      assert.equal(request.voice, voices[0].id);
      await settings(0, 0.9);
      assert.equal(commands('plugin:fs|remove').length, 1);
    });
    await t.test('erreur de synthèse affichée sur place', async () => {
      calls.length = 0;
      generate = Promise.withResolvers();
      await toggle();
      await act(async () => generate.reject('test-piper-error'));
      assert.ok(host.querySelector('.warn').textContent.includes('test-piper-error'));
      assert.equal(commands('audio_output_play').length, 0);
    });
    await t.test('la file termine pendant la synthèse, la fin de lecture ne supprime que l’essai', async () => {
      await close();
      calls.length = 0;
      generate = Promise.withResolvers();
      const { useXttsJobs } = await server.ssrLoadModule('/src/hooks/useXttsJobs.js');
      const results = [];
      const job = { id: 'job', status: 'pending', settings: { backend: 'piper' }, request: { text: 'Projet' } };
      function WithQueue({ jobs }) {
        useXttsJobs({ jobs, updateJob() {} }, (_, file) => results.push(file), '/project');
        return React.createElement(GenerateVoiceModal, { xttsSettings: { backend: 'piper', piperVoice: voices[0].id } });
      }
      await render(WithQueue, { jobs: [] });
      await toggle();
      await render(WithQueue, { jobs: [job] });
      assert.deepEqual(results, ['/project/job.flac']);
      assert.equal(commands('audio_output_play').length, 0);
      await act(async () => generate.resolve(path));
      const { loadId } = commands('audio_output_play')[0].params;
      await act(async () => audioEvent({ payload: { loadId, revision: 1000,
        state: { status: 'ended', positionFrames: 44100, durationFrames: 44100 } } }));
      assert.deepEqual(commands('plugin:fs|remove').map(c => c.params.path), [path]);
      assert.equal(button().textContent, 'Écouter');
    });
  } finally {
    await act(async () => root.unmount());
    globalThis.requestAnimationFrame = raf;
    globalThis.cancelAnimationFrame = caf;
    await server.close();
    dom.restore();
  }
});
