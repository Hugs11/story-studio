import test from 'node:test';
import assert from 'node:assert/strict';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import react from '@vitejs/plugin-react';
import { createServer } from './viteTestServer.mjs';
import { click, installMountedDom } from './treeMountedDom.mjs';
import { createNativeTransport } from '../src/audio/nativeTransport.js';
import { createNativeAudioPlayer } from '../src/audio/nativeAudioPlayer.js';

test('An interrupted simulator resumes on the first click without advancing', async t => {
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
  initializeI18n('fr');
  const { FlatSimulator } = await server.ssrLoadModule('/src/tabs/EmulatorTab/FlatSimulator.jsx');
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const tick = () => act(async () => { t.mock.timers.tick(200); });
  let emit, loadId, player;
  let revision = 0;
  let evictOnOpen = false;
  let refusePlay = false;
  const transport = createNativeTransport({
    makeToken: () => (loadId = crypto.randomUUID()),
    listen: async (_, callback) => { emit = callback; },
    invoke: async command => {
      if (evictOnOpen && command === 'audio_output_open_file') emit({ evicted: { loadId } });
      const applied = !(refusePlay && command === 'audio_output_play');
      return { applied, loadId, revision: ++revision, durationFrames: 441000 };
    },
  });
  const media = {
    loadAudio: async request => request,
    createAudio: ({ mediaId }) => {
      player = createNativeAudioPlayer(mediaId, { transport, raf: () => 1, caf: () => {} });
      return player;
    },
  };
  const stages = new Map(['a', 'b'].map(id => [id, {
    id, name: id, audio: { kind: 'consultation', mediaId: id, consultationId: 'pack' },
    controlSettings: { pause: true, autoplay: id === 'a', ok: true },
    okTransition: { actionNode: 'next', optionIndex: 0 },
  }]));
  const graph = { entryId: 'a', stages, actions: new Map([['next', { options: ['b'] }]]) };
  const visited = [];
  const mount = key => act(async () => root.render(React.createElement(FlatSimulator, {
    key, source: { kind: 'consultation', graph, media }, onActiveNodeChange: id => visited.push(id),
  })));
  const button = () => host.querySelectorAll('button').find(node => ['Pause', 'Reprendre'].includes(node.getAttribute('aria-label')));
  const label = () => button().getAttribute('aria-label');
  const toggle = () => act(async () => click(button()));
  const end = () => act(async () => emit({ loadId, revision: ++revision, state: { status: 'ended', positionFrames: 441000 } }));
  await t.test('Eviction during open allows immediate resume', async () => {
    evictOnOpen = true;
    await mount('opening');
    evictOnOpen = false;
    assert.equal(player.paused, true);
    assert.equal(label(), 'Reprendre');
    await toggle();
    assert.equal(player.paused, false);
  });
  await t.test('A refused resume keeps the play button', async () => {
    await mount('refused');
    await toggle();
    refusePlay = true;
    await toggle();
    refusePlay = false;
    assert.equal(player.paused, true);
    assert.equal(label(), 'Reprendre');
    await toggle();
    assert.equal(player.paused, false);
  });
  visited.length = 0;
  await mount('playing');
  await tick();
  assert.equal(player.paused, false);
  assert.equal(label(), 'Pause');
  await act(async () => emit({ evicted: { loadId, positionFrames: 44100 } }));
  await tick();
  assert.equal(player.paused, true);
  assert.equal(label(), 'Reprendre');
  assert.deepEqual(visited, ['a']);
  await toggle();
  assert.equal(player.paused, false);
  assert.equal(label(), 'Pause');
  await toggle();
  assert.equal(player.paused, true);
  assert.equal(label(), 'Reprendre');
  await toggle();
  await end();
  await tick();
  assert.deepEqual(visited, ['a', 'b']);
  assert.equal(label(), 'Pause');
});
