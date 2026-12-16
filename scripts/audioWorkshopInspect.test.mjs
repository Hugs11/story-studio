import test from 'node:test';
import assert from 'node:assert/strict';
import { createInspectionCache } from '../src/components/AudioWorkshop/workshopInspect.js';

const KEY = { size: 10, modifiedMs: 1, createdMs: 1, edgesSha256: 'a'.repeat(64) };

test('le fantôme peut lire la durée dès la fin du préchargement, sans attendre take', async () => {
  const h = harness();
  h.hold();
  h.cache.prefetch('C:/a.mp3');
  assert.equal(h.cache.peek('C:/a.mp3'), null);
  h.release();
  await new Promise((resolve) => { setTimeout(resolve, 0); });
  assert.equal(h.cache.peek('C:/a.mp3').length, 100);
  assert.equal(h.cache.peek('C:/b.mp3'), null);
  assert.equal(h.calls.length, 1, 'aucune inspection ou vérification supplémentaire pour le fantôme');
  h.cache.clear();
  assert.equal(h.cache.peek('C:/a.mp3'), null);
});

function harness({ fail = 0 } = {}) {
  const calls = [];
  let key = KEY;
  let failures = fail;
  let release = () => {};
  let gate = Promise.resolve();
  const cache = createInspectionCache({
    inspect: async (id, path, stream) => {
      calls.push(['inspect', id, path, stream]);
      await gate;
      if (failures > 0) { failures -= 1; throw new Error('AUDIO_WORKSHOP_DECODE'); }
      return { id, path, length: 100, identity: { sha256: 'f'.repeat(64), quickKey: { ...key } } };
    },
    quickKey: async (path) => { calls.push(['quickKey', path]); return key; },
  });
  return {
    cache, calls,
    setKey: (next) => { key = next; },
    hold: () => { gate = new Promise((resolve) => { release = resolve; }); },
    release: () => release(),
  };
}

test('un dépôt réutilise l’inspection anticipée, sous son propre identifiant', async () => {
  const h = harness();
  h.cache.prefetch('C:/a.mp3');
  h.cache.prefetch('C:/a.mp3');
  const source = await h.cache.take('s2', 'C:/a.mp3');
  assert.equal(source.id, 's2');
  assert.equal(source.path, 'C:/a.mp3');
  assert.deepEqual(h.calls, [['inspect', 'prefetch', 'C:/a.mp3', 0], ['quickKey', 'C:/a.mp3']]);
});

test('un dépôt pendant l’inspection attend la même promesse', async () => {
  const h = harness();
  h.hold();
  h.cache.prefetch('C:/a.mp3');
  const taken = h.cache.take('s1', 'C:/a.mp3');
  h.release();
  assert.equal((await taken).id, 's1');
  assert.equal(h.calls.filter(([kind]) => kind === 'inspect').length, 1);
});

test('un fichier modifié depuis l’anticipation est réinspecté', async () => {
  const h = harness();
  h.cache.prefetch('C:/a.mp3');
  await new Promise((resolve) => { setTimeout(resolve, 0); });
  h.setKey({ ...KEY, modifiedMs: 2 });
  const source = await h.cache.take('s1', 'C:/a.mp3');
  assert.equal(source.identity.quickKey.modifiedMs, 2);
  assert.deepEqual(h.calls.map(([kind, id]) => (kind === 'inspect' ? id : kind)), ['prefetch', 'quickKey', 's1']);
});

test('une anticipation en échec reste muette ; le dépôt réinspecte et rend sa propre issue', async () => {
  const h = harness({ fail: 1 });
  h.cache.prefetch('C:/a.mp3');
  const source = await h.cache.take('s1', 'C:/a.mp3');
  assert.equal(source.id, 's1');
  const failing = harness({ fail: 2 });
  failing.cache.prefetch('C:/b.mp3');
  await assert.rejects(failing.cache.take('s1', 'C:/b.mp3'), /AUDIO_WORKSHOP_DECODE/);
  // L'échec n'est pas gardé : le dépôt suivant réessaie.
  assert.equal((await failing.cache.take('s1', 'C:/b.mp3')).id, 's1');
});

test('le chemin exact sert de clé et clear oublie tout', async () => {
  const h = harness();
  await h.cache.take('s1', 'C:/a.mp3');
  await h.cache.take('s1', 'C:/A.mp3');
  h.cache.clear();
  await h.cache.take('s1', 'C:/a.mp3');
  assert.equal(h.calls.filter(([kind]) => kind === 'inspect').length, 3);
});

test('clear abandonne l’inspection en vol et take ne la relance pas', async () => {
  let observedSignal;
  let calls = 0;
  const cache = createInspectionCache({
    inspect: async (_id, _path, _stream, { signal }) => {
      calls += 1;
      observedSignal = signal;
      return new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true });
      });
    },
    quickKey: () => { throw new Error('inspection annulée'); },
  });
  cache.prefetch('C:/a.wav');
  const taken = cache.take('s1', 'C:/a.wav');
  await new Promise((resolve) => setImmediate(resolve));
  cache.clear();
  await assert.rejects(taken, { name: 'AbortError' });
  assert.equal(observedSignal.aborted, true);
  assert.equal(calls, 1);
});
