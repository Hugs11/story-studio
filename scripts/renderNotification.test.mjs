import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { register } from 'node:module';

register('./nodeSourceResolver.mjs', import.meta.url);
const { playNotification } = await import('../src/hooks/useRenderQueueExecutor.js');

test('les deux notifications appellent la commande audio native', async () => {
  const calls = [];
  for (const type of ['done', 'error']) {
    await playNotification(type, async (command, args) => { calls.push({ command, args }); });
  }
  assert.deepEqual(calls, ['done', 'error'].map(notification => ({
    command: 'audio_output_notify', args: { notification },
  })));
});

test('une commande de bip refusée reste silencieuse, même si invoke lève immédiatement', async () => {
  await assert.doesNotReject(playNotification('done', async () => { throw new Error('device unavailable'); }));
  await assert.doesNotReject(playNotification('error', () => { throw new Error('runtime unavailable'); }));
});

test('le hook de rendu ne crée plus de contexte WebAudio', async () => {
  const source = await readFile(new URL('../src/hooks/useRenderQueueExecutor.js', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /AudioContext/);
});
