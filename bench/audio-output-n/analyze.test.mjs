import test from 'node:test';
import assert from 'node:assert/strict';
import { onsetAfter, percentiles, silenceAfter, timeline, verdict } from './analyze.mjs';

// Capture synthétique : 48 kHz mono, un paquet de 1 s dont l'horloge démarre à 1 000 ms (QPC en 100 ns).
function capture(pcm) {
  return { rate: 48000, channels: 1, pcm: Float32Array.from(pcm), frames: pcm.length, packets: [[0, pcm.length, 1000 * 1e4, 0, 0, 0]] };
}

test('percentiles par rang le plus proche', () => {
  const p = percentiles([5, 1, 3, 2, 4, NaN]);
  assert.deepEqual([p.n, p.p50, p.p95, p.max], [5, 3, 5, 5]);
});

test('le premier son est daté à la trame qui franchit le seuil', () => {
  const pcm = new Array(48000).fill(0);
  for (let i = 4800; i < 9600; i++) pcm[i] = 0.25 * Math.sin(i / 3);
  const cap = capture(pcm);
  const at = onsetAfter(cap, timeline(cap), 1000);
  assert.ok(Math.abs(at - 1100) < 1, `${at}`);
});

test('le silence exige une fenêtre entière sous le seuil (les passages par zéro ne comptent pas)', () => {
  const pcm = new Array(48000).fill(0);
  for (let i = 0; i < 4800; i++) pcm[i] = 0.25 * Math.sin(i / 3);
  const cap = capture(pcm);
  const at = silenceAfter(cap, timeline(cap), 1000, 4);
  assert.ok(at > 1099 && at < 1102, `${at}`);
});

test('verdict à trois valeurs', () => {
  assert.equal(verdict(40, 30, 50), 'tenu');
  assert.equal(verdict(60, 55, 50), 'manqué');
  assert.equal(verdict(60, 45, 50), 'indéterminé');
  assert.equal(verdict(null, null, 50), 'non mesuré');
});

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { calibrate, captureIncidents, captureMarkers, cursor, cursorVerdict, joins, latencies, latencyVerdict, loadCapture, sleepEvidence } from './analyze.mjs';

function fixture(t, pcm, events, rate = 48000) {
  const root = fileURLToPath(new URL('../../src-tauri/target/', import.meta.url));
  mkdirSync(root, { recursive: true });
  const dir = mkdtempSync(join(root, 'ss-audio-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const signal = Float32Array.from(pcm);
  writeFileSync(join(dir, 'loopback.f32'), Buffer.from(signal.buffer));
  writeFileSync(join(dir, 'loopback.csv'), rate + ',1\n0,' + pcm.length + ',10000000,0,0,0\n');
  writeFileSync(join(dir, 'events.jsonl'), events.map(e => JSON.stringify(e)).join('\n'));
  return dir;
}

test('un son quatre secondes après le geste reste mesurable', t => {
  const pcm = new Float32Array(6 * 48000);
  pcm.fill(0.1, 4 * 48000, 4.5 * 48000);
  const dir = fixture(t, pcm, [{ kind: 'play', t: 10000000 }]);
  assert.equal(latencies(dir, ['play'], 'onset', 0).play.raw.p95, 4000);
});

test('un son après le repère suivant ne compte pas pour le premier geste', t => {
  const pcm = new Float32Array(6 * 48000);
  pcm.fill(0.1, 4 * 48000, 4.5 * 48000);
  const dir = fixture(t, pcm, [{ kind: 'play', t: 10000000 }, { kind: 'trialEnd', t: 40000000 }]);
  assert.equal(latencies(dir, ['play'], 'onset', 0).play.raw.n, 0);
});

test('un arrêt sans ton préalable ne produit pas de latence', t => {
  const dir = fixture(t, new Float32Array(48000), [{ kind: 'stop', t: 15000000 }]);
  assert.equal(latencies(dir, ['stop'], 'silence', 0).stop.raw.n, 0);
});

test('Stop exige un ton continu avant le geste et une capture complète', t => {
  const events = [{ kind: 'stop', t: 15000000 }];
  const measure = dir => latencies(dir, ['stop'], 'silence', 0, 400).stop.raw;
  const early = new Float32Array(48000);
  early.fill(.1, 22080, 23040); // Le ton disparaît 20 ms avant le geste.
  assert.equal(measure(fixture(t, early, events)).n, 0);

  const tone = new Float32Array(48000);
  for (let i = 21600; i < 24960; i++) tone[i] = .25 * Math.sin(i * 2 * Math.PI * 440 / 48000);
  assert.ok(Math.abs(measure(fixture(t, tone, events)).p95 - 20) < 1);
  const truncatedStart = fixture(t, tone.subarray(23040), events);
  writeFileSync(join(truncatedStart, 'loopback.csv'), '48000,1\n0,24960,14800000,0,0,0\n');
  assert.equal(measure(truncatedStart).n, 0);
  assert.equal(measure(fixture(t, tone.subarray(0, 43200 - 480), events)).n, 0);
});

test('les raccords rejettent les prises muettes et tronquées', t => {
  const trigger = [{ kind: 'play', t: 11000000 }];
  const silent = fixture(t, new Float32Array(48000 * 3), trigger);
  const oneSecond = new Float32Array(48000);
  oneSecond.fill(0.125, 4800);
  const short = fixture(t, oneSecond, trigger);
  assert.throws(() => joins(silent, silent, 2400, 3));
  assert.throws(() => joins(short, short, 2400, 3));
  const missingTail = new Float32Array(48000 * 3);
  missingTail.set(oneSecond);
  const padded = fixture(t, missingTail, trigger);
  assert.throws(() => joins(padded, padded, 2400, 3));
});

test('24 sur 25 et un étalonnage invalide ne valident jamais le seuil', t => {
  assert.throws(() => calibrate({ clicks: 40, detected: 40, biasMs: { p50: null } }));
  assert.throws(() => calibrate({ clicks: 40, detected: 39, biasMs: { p50: 12 } }));
  const pcm = new Float32Array(25 * 4800);
  const events = [];
  for (let i = 0; i < 24; i++) {
    events.push({ kind: 'play', t: (1000 + i * 100) * 1e4 });
    pcm.fill(.1, i * 4800 + 480, i * 4800 + 960);
  }
  const trial = latencies(fixture(t, pcm, events), ['play'], 'onset', 1).play;
  assert.equal(trial.raw.n, 24);
  assert.equal(latencyVerdict(trial, 25, 'p95', 100), 'non mesuré');
  const uncalibrated = latencies(fixture(t, pcm, events), ['play'], 'onset', undefined).play;
  assert.equal(latencyVerdict(uncalibrated, 24, 'p95', 100), 'non mesuré');
});

test('le plancher continu et un défaut injecté traversent le même gain de capture', t => {
  const rate = 48000, onset = 4800, seconds = 2, amplitude = .2, gain = .25;
  const events = [{ kind: 'play', t: 10800000 }];
  const clean = Float32Array.from({ length: onset + rate * seconds }, (_, i) =>
    i < onset ? 0 : gain * amplitude * Math.cos((i - onset) * 2 * Math.PI * 1000 / rate));
  const damaged = clean.slice();
  damaged[onset + 24000] += gain * .001;
  const a = fixture(t, clean, events), b = fixture(t, clean, events), c = fixture(t, damaged, events);
  assert.ok(joins(a, b, 2400, seconds, [amplitude / Math.SQRT2]).peakDb < -120);
  const result = joins(a, c, 2400, seconds, [amplitude / Math.SQRT2]);
  assert.ok(Math.abs(result.seamPeakDb - (-60)) < .2, JSON.stringify(result));
});

test('une avance de curseur de 80 ms est visible face au contenu capturé', t => {
  const cap = fixture(t, new Float32Array(48000), []);
  writeFileSync(join(cap, 'cursor.csv'), '20100000,47628,0,0\n');
  // Le marqueur de référence fixe la seconde 1 à QPC 2,01 s.
  assert.ok(Math.abs(cursor(cap, [{ qpcMs: 2010, frame: 44100 }], 0).p95 - 80) < .001);
});

test('le verdict p95 du curseur exige 20 observations exploitables', t => {
  const dir = fixture(t, new Float32Array(48000), []);
  const markers = [{ qpcMs: 2010, frame: 44100 }];
  const measure = (count, advance = 0) => {
    const rows = Array.from({ length: count }, (_, i) =>
      `${(2010 + 10 * i) * 1e4},${44100 + 441 * i + advance},0,0`);
    writeFileSync(join(dir, 'cursor.csv'), ['10000000,0,0,0', ...rows, '30100000,99999,0,0'].join('\n'));
    const errors = cursor(dir, markers, 0);
    assert.equal(errors.n, count);
    return cursorVerdict(errors, markers.length, 1);
  };
  assert.equal(measure(1), 'non mesuré');
  assert.equal(measure(19), 'non mesuré');
  assert.equal(measure(20), 'tenu');
  assert.equal(measure(20, 3528), 'manqué');
});

test('les 600 mots de capture donnent leur position indépendamment du rappel', () => {
  const rate = 16000;
  const signal = new Float32Array(601 * rate);
  const tone = (frame, hz, i) => Math.cos(i * hz * 2 * Math.PI / rate) * .08 +
    Math.cos(frame * 441 * 2 * Math.PI / rate) * .015;
  signal[0] = .015;
  for (let second = 0; second < 600; second++) {
    for (let slot = 0; slot <= 10; slot++) {
      const hz = slot === 0 ? 2200 : (second >>> (slot - 1) & 1) ? 1600 : 1000;
      const start = second * rate + 1600 + slot * 320;
      for (let i = 0; i < 320; i++) signal[start + i] = tone(start + i, hz, i);
    }
  }
  const cap = { rate, channels: 1, pcm: signal, frames: signal.length, packets: [[0, signal.length, 10000000, 0, 0]] };
  const markers = captureMarkers(cap, 1000, 600);
  assert.equal(markers.length, 600);
  assert.equal(markers[599].frame, 599 * 44100 + 4410);
  assert.ok(Math.abs(markers[599].qpcMs - 600100) < 5);
});

test('une discontinuité du pilote est relevée même sans manque de données PCM', () => {
  const cap = capture(new Float32Array(48000).fill(.1));
  cap.packets = [[0, 24000, 10000000, 0, 0], [24000, 24000, 15000000, 24000, 1]];
  assert.equal(captureIncidents(cap, 1000, 2000), 1);
});

test('la veille se juge sur la prise qui précède les notifications et le Play', () => {
  const rate = 1000;
  const pcm = new Float32Array(24500);
  const cap = { rate, channels: 1, pcm, frames: pcm.length, packets: [
    [0, 1000, 10000000, 0, 0], [1000, 23500, 110000000, 1000, 0],
  ] };
  const row = { wakeDetected: true, suspendQpc: 20000000, wakeQpc: 112000000,
    playQpc: 320000000, endQpc: 345000000, statusAfterWake: 'interrupted' };
  pcm.fill(.1, 0, 1000);
  assert.equal(sleepEvidence(cap, row).ok, false); // premier Play muet
  pcm.fill(.1, 22010, 22200);
  assert.equal(sleepEvidence(cap, row).ok, true);
  assert.equal(sleepEvidence(cap, { ...row, wakeDetected: false }).ok, false);
  assert.equal(sleepEvidence(cap, { ...row, statusAfterWake: 'playing' }).ok, false);
  pcm.fill(.1, 1010, 1050); // 190 ms avant la notification de réveil
  assert.equal(sleepEvidence(cap, row).spontaneousResume, true);
  assert.equal(sleepEvidence(cap, row).ok, false);
});

test('un second trou entre le réveil et Play invalide le cycle de veille', () => {
  const pcm = new Float32Array(3800);
  const cap = { rate: 1000, channels: 1, pcm, frames: pcm.length, packets: [
    [0, 1000, 10000000, 0, 0], [1000, 300, 110000000, 1000, 0],
    [1300, 2500, 320000000, 1300, 0],
  ] };
  const row = { wakeDetected: true, suspendQpc: 20000000, wakeQpc: 112000000,
    playQpc: 320000000, endQpc: 345000000, statusAfterWake: 'interrupted' };
  pcm.fill(.1, 0, 1000);
  pcm.fill(.1, 1310, 1500);
  assert.deepEqual(sleepEvidence(cap, row), { spontaneousResume: null, soundAtFirstPlay: null, ok: false });
});
test('une prise multipaquet native et WASAPI apporte les mêmes preuves, un trou les invalide', t => {
  const rate = 1000;
  const pcm = new Float32Array(25500);
  pcm.fill(.1, 0, 1000);
  pcm.fill(.1, 22010, 22200);
  const packets = [[0, 1000, 1e7], ...Array.from({ length: 49 }, (_, i) =>
    [1000 + i * 500, 500, 11e7 + i * 5e6])];
  const row = { wakeDetected: true, suspendQpc: 2e7, wakeQpc: 112e6,
    playQpc: 32e7, endQpc: 345e6, statusAfterWake: 'interrupted' };
  const dir = fixture(t, pcm, [], rate);
  const load = data => {
    writeFileSync(join(dir, 'loopback.csv'), [`${rate},1,10000000`, ...data.map(p => p.join(','))].join('\n'));
    return loadCapture(dir);
  };
  for (const data of [packets, packets.map(([index, count, timestamp]) => [index, count, timestamp, index, 0, timestamp])]) {
    const cap = load(data);
    assert.equal(captureIncidents(cap, 11001, 34500), 0);
    assert.equal(sleepEvidence(cap, row).ok, true);
    const gap = load(data.map((p, i) => i > 10 ? [p[0], p[1], p[2] + 50e4, ...p.slice(3)] : p));
    if (data === packets) assert.equal(captureIncidents(gap, 11001, 34500), 1);
    assert.equal(sleepEvidence(gap, row).ok, false);
  }
});

test('le réarmement doit couvrir le réveil et toute la fenêtre jusqu’au premier Play', async () => {
  const { rearmedSleepEvidence } = await import('./analyze.mjs');
  const rate = 1000;
  const take = (start, frames) => ({
    rate, channels: 1, pcm: new Float32Array(frames), frames, packets: [[0, frames, start * 1e4]],
  });
  const before = take(1000, 1000);
  before.pcm.fill(.1);
  const row = { wakeDetected: true, suspendQpc: 2e7, wakeQpc: 11e7,
    captureArmedQpc: 111e6, playQpc: 311e6, endQpc: 338e6, statusAfterWake: 'interrupted' };
  const after = take(10990, 24000);
  after.pcm.fill(.1, 20120, 20300);
  assert.equal(rearmedSleepEvidence(before, after, row).ok, true);
  assert.equal(rearmedSleepEvidence(before, after, { ...row, playQpc: row.playQpc - 1e4 }).ok, false);
  const late = take(11100, 24000);
  late.pcm.fill(.1, 20120, 20300);
  const result = rearmedSleepEvidence(before, late, row);
  assert.equal(result.ok, false);
  assert.equal(result.wakeBlindMs, 100);
  after.pcm[20] = .1;
  assert.equal(rearmedSleepEvidence(before, after, row).ok, false);
});

test('un état historique ok avec une preuve nulle vaut zéro cycle', async () => {
  const { countSleepCycles } = await import('./process.mjs');
  const good = { cycle: 0, ok: true, spontaneousResume: false, soundAtFirstPlay: true };
  assert.equal(countSleepCycles({ 0: { ...good, soundAtFirstPlay: null } }, 10), 0);
  assert.equal(countSleepCycles({ 0: good }, 10), 1);
});
