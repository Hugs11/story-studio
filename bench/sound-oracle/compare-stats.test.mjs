import { test } from 'node:test';
import assert from 'node:assert/strict';
import { diffRecords, neutralizeToolStats } from './compare.mjs';

test('la durée et la vitesse de la ligne de statistiques de ffmpeg ne font pas un écart', () => {
  const line = (t) => `size=       0KiB time=N/A bitrate=N/A speed=N/A elapsed=${t}\nConversion failed!`;
  assert.equal(neutralizeToolStats(line('0:00:00.01')), neutralizeToolStats(line('0:00:00.00')));
  const record = (t) => ({ input: 'x', route: 'verificateur', outcome: 'refused', refusal: { code: 'C', params: { toolError: line(t) } } });
  assert.deepEqual(diffRecords(record('0:00:00.01'), record('0:00:00.00')), []);
});

test('le reste du texte d’erreur compte toujours', () => {
  const record = (msg) => ({ input: 'x', refusal: { params: { toolError: `${msg} elapsed=0:00:00.01` } } });
  assert.deepEqual(diffRecords(record('Unsupported codec'), record('Invalid data')), ['refusal.params.toolError']);
});

test('l’adresse mémoire d’un composant de ffmpeg (macOS la tire au hasard) ne fait pas un écart', () => {
  const line = (addr) => `[mp3 @ ${addr}] Header missing\n[in#0/mp3 @ ${addr}] Error during demuxing`;
  assert.equal(neutralizeToolStats(line('0x13a6164a0')), neutralizeToolStats(line('0x12e6164a0')));
  const record = (addr) => ({ input: 'x', route: 'pastille', outcome: 'refused', refusal: { code: 'C', params: { toolError: line(addr) } } });
  assert.deepEqual(diffRecords(record('0x13a6164a0'), record('0x12e6164a0')), []);
  // Le composant nommé compte toujours.
  assert.deepEqual(diffRecords(
    { input: 'x', refusal: { params: { toolError: '[mp3 @ 0x1] Header missing' } } },
    { input: 'x', refusal: { params: { toolError: '[aac @ 0x2] Header missing' } } },
  ), ['refusal.params.toolError']);
});
