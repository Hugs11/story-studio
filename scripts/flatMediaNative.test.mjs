import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from './viteTestServer.mjs';
import { createNativeTransport, describeAudioError } from '../src/audio/nativeTransport.js';
import { createPlaybackArbiter } from '../src/audio/playbackArbiter.js';
import { createMediaRequestLifecycle } from '../src/tabs/EmulatorTab/mediaRequestLifecycle.js';

test('flat audio : sources natives sans octets ni blob, rafale et fermeture de consultation', async () => {
  const server = await createServer({ configFile: false, server: { middlewareMode: true, hmr: false, ws: false, watch: null } });
  const original = URL.createObjectURL;
  URL.createObjectURL = () => { throw new Error('audio blob forbidden'); };
  try {
    const { loadFlatMedia, createFlatAudio, createConsultationMediaLoader } = await server.ssrLoadModule('/src/tabs/EmulatorTab/flatMedia.js');
    const calls = [];
    let subscriber, revision = 0, token = 0;
    const transport = createNativeTransport({
      makeToken: () => `load-${++token}`,
      listen: async (_name, callback) => { subscriber = callback; return () => {}; },
      invoke: async (name, args) => {
        calls.push({ name, args });
        return { applied: true, revision: ++revision, durationFrames: 441_000, durationExact: false };
      },
    });
    const arbiter = createPlaybackArbiter();
    const options = { transport, arbiter, raf: () => 1, caf: () => {} };
    for (const [request, command, args] of [
      [{ kind: 'local', path: '/disk.wav' }, 'audio_output_open_file', { path: '/disk.wav' }],
      [{ kind: 'pack', zipPath: '/pack.zip', assetName: 'voix.mp3' }, 'audio_output_open_entry', { zip: '/pack.zip', asset: 'voix.mp3' }],
      [{ kind: 'consultation', consultationId: 'c', mediaId: 'm' }, 'audio_output_open_entry', { consultation: 'c', media: 'm' }],
    ]) {
      const player = createFlatAudio(await loadFlatMedia(request), options);
      assert.equal(player.transportKind, 'native');
      await player.play();
      const opened = calls.findLast(call => call.name === command);
      assert.deepEqual(opened.args, { loadId: player._token, ...args });
      await player.destroy();
    }

    let current = null;
    let ended = 0;
    const lifecycle = createMediaRequestLifecycle({
      clearCurrent() { current?.destroy(); current = null; },
      load: loadFlatMedia,
      createResource: request => createFlatAudio(request, options),
      applyResource(player) { current = player; player.addEventListener('ended', () => ended++); },
      discardResource: player => player.destroy(),
    });
    await lifecycle.request({ kind: 'local', path: '/old.wav' });
    await current.play();
    const oldToken = current._token;
    const burst = [];
    const players = [];
    for (let i = 0; i < 20; i++) {
      burst.push(lifecycle.request({ kind: 'local', path: `/node-${i}.wav` }).then(result => {
        if (result === 'applied') { players.push(current); return current.play(); }
      }));
    }
    await Promise.all(burst);
    assert.equal(players.length, 1, 'only the last node can start');
    assert.equal(current.path, '/node-19.wav');
    assert.equal(arbiter.activeCount(), 1);
    subscriber({ payload: { loadId: oldToken, revision: ++revision, state: { status: 'ended' } } });
    assert.equal(ended, 0, 'the old load token cannot end the current node');
    lifecycle.invalidate();

    const failures = [];
    const loader = createConsultationMediaLoader({ consultationId: 'opaque', readAsset: () => { throw new Error('audio bytes forbidden'); }, onFailure: error => failures.push(error) });
    const loaded = await loader.loadAudio({ kind: 'consultation', mediaId: 'media' });
    const player = loader.createAudio(loaded, options);
    await player.play();
    const loadId = player._token;
    assert.deepEqual(calls.findLast(call => call.name === 'audio_output_open_entry').args, { loadId, consultation: 'opaque', media: 'media' });
    loader.dispose();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(player.paused, true);
    assert.ok(calls.some(call => call.name === 'audio_output_unload' && call.args.loadId === loadId));
    assert.equal(arbiter.activeCount(), 0);
    assert.equal(loader.createAudio(loaded, options), null);
    assert.deepEqual(failures, []);
    assert.doesNotMatch(describeAudioError({ code: 'AUDIO_OUTPUT_OPEN_FAILED', params: { detail: 'fixture' } }), /\[object Object\]/);
  } finally {
    URL.createObjectURL = original;
    await server.close();
  }
});
