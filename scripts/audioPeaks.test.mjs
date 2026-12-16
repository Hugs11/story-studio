import test from 'node:test';
import assert from 'node:assert/strict';
import { createAudioPeaksApi, parseAudioPeaks, peaksToChannel } from '../src/store/audioPeaks.js';

// Même séquence d'octets que le test Rust `encoding_matches_the_documented_layout` :
// 22 050 Hz, fenêtres de 441 échantillons, 1000 échantillons, fenêtres
// (min, max) = (-1, 2) et (-3, 4).
const HEX = '5353504b' + '01000000' + '22560000' + 'b9010000' + 'e803000000000000' + '02000000' + 'ffff0200' + 'fdff0400';
const bytes = () => Uint8Array.from(Buffer.from(HEX, 'hex'));
const arrayBuffer = () => bytes().buffer;

function peaksOf(windowPairs, windowSamples = 441, sampleRate = 22050) {
  const windows = Int16Array.from(windowPairs.flat());
  const count = windowPairs.length;
  return { sampleRate, windowSamples, totalSamples: count * windowSamples, duration: (count * windowSamples) / sampleRate, windowSeconds: windowSamples / sampleRate, count, windows };
}

test('parseAudioPeaks lit l’en-tête et les fenêtres min/max', () => {
  const peaks = parseAudioPeaks(arrayBuffer());
  assert.equal(peaks.sampleRate, 22050);
  assert.equal(peaks.windowSamples, 441);
  assert.equal(peaks.totalSamples, 1000);
  assert.equal(peaks.count, 2);
  assert.ok(Math.abs(peaks.duration - 1000 / 22050) < 1e-12);
  assert.ok(Math.abs(peaks.windowSeconds - 0.02) < 1e-12);
  assert.deepEqual([...peaks.windows], [-1, 2, -3, 4]);
});

test('parseAudioPeaks accepte une vue typée', () => {
  assert.deepEqual([...parseAudioPeaks(bytes()).windows], [-1, 2, -3, 4]);
  const shifted = new Uint8Array(bytes().length + 3);
  shifted.set(bytes(), 3);
  assert.deepEqual([...parseAudioPeaks(shifted.subarray(3)).windows], [-1, 2, -3, 4]);
});

test('parseAudioPeaks refuse un tampon tronqué, d’une autre version ou incohérent', () => {
  assert.throws(() => parseAudioPeaks(new ArrayBuffer(4)), RangeError);
  assert.throws(() => parseAudioPeaks(arrayBuffer().slice(0, 30)), RangeError);
  const other = bytes();
  other[4] = 2;
  assert.throws(() => parseAudioPeaks(other.buffer), RangeError);
  const wrongMagic = bytes();
  wrongMagic[0] = 0;
  assert.throws(() => parseAudioPeaks(wrongMagic.buffer), RangeError);
  assert.throws(() => parseAudioPeaks('texte'), TypeError);
});

test('peaksToChannel donne l’amplitude crête (0..1) de chaque fenêtre', () => {
  const channel = peaksToChannel(peaksOf([[-16384, 8192], [-32768, 0], [100, 200], [0, 32767]]));
  assert.deepEqual([...channel], [0.5, 1, 200 / 32768, 32767 / 32768]);
});

test('loadAudioPeaks invoque la commande native avec le chemin et décode la réponse', async () => {
  const calls = [];
  const api = createAudioPeaksApi({ invoke: async (command, args) => { calls.push([command, args]); return command === 'audio_source_request' ? 'request-1' : arrayBuffer(); } });
  const peaks = await api.loadAudioPeaks('/tmp/a.flac');
  assert.deepEqual(calls, [['audio_source_request', undefined], ['audio_waveform_peaks', { path: '/tmp/a.flac', requestId: 'request-1' }]]);
  assert.equal(peaks.count, 2);
});

test('loadAudioPeaks propage l’erreur codée de la commande', async () => {
  const failure = { code: 'AUDIO_PEAKS_FAILED', params: { error: 'x' } };
  const api = createAudioPeaksApi({ invoke: async () => { throw failure; } });
  await assert.rejects(api.loadAudioPeaks('/tmp/a.flac'), (error) => error === failure);
});

test('loadAudioPeaks abandonné rejette en AbortError sans attendre le moteur', async () => {
  let release;
  const slow = new Promise((resolve) => { release = resolve; });
  const api = createAudioPeaksApi({ invoke: () => slow });
  const controller = new AbortController();
  const pending = api.loadAudioPeaks('/tmp/a.flac', { signal: controller.signal });
  controller.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  release(arrayBuffer());
  await assert.rejects(api.loadAudioPeaks('/tmp/a.flac', { signal: controller.signal }), { name: 'AbortError' });
});

test('abandonner les pics transmet une annulation native propre au demandeur', async () => {
  const calls = [];
  const api = createAudioPeaksApi({ invoke: async (command, args) => {
    calls.push([command, args]);
    if (command === 'audio_source_request') return 'request-a';
    if (command === 'audio_source_cancel') return;
    return new Promise(() => {});
  } });
  const controller = new AbortController();
  const pending = api.loadAudioPeaks('/tmp/a.flac', { signal: controller.signal });
  await new Promise((resolve) => setImmediate(resolve));
  controller.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  assert.ok(calls.some(([command, args]) => command === 'audio_source_cancel' && args.requestId === 'request-a'));
});

test('un abandon avant réception du jeton reste immédiat et annule ensuite le travail natif', async () => {
  let ticket;
  const calls = [];
  const api = createAudioPeaksApi({ invoke: (command, args) => {
    calls.push([command, args]);
    if (command === 'audio_source_request') return new Promise((resolve) => { ticket = resolve; });
    return Promise.resolve(arrayBuffer());
  } });
  const controller = new AbortController();
  const pending = api.loadAudioPeaks('/tmp/a.flac', { signal: controller.signal });
  controller.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  ticket('request-late');
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(calls.slice(1), [
    ['audio_waveform_peaks', { path: '/tmp/a.flac', requestId: 'request-late' }],
    ['audio_source_cancel', { requestId: 'request-late' }],
  ]);
});
