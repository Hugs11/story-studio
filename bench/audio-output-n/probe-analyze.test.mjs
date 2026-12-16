import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { analyzeProbe, compare, describe, measureGesture, toneEnd } from './probe-analyze.mjs';

const RATE = 48000;
const ORIGIN = 5e9;
const LEVELS = { noiseRms: 0.0003, signalRms: 0.14, plateauPeak: 0.2 };

// Capture synthétique : bruit déterministe, tampons de 480 trames, instants à 100 ns.
function capture(seconds, tones, { amplitude = 0.2 } = {}) {
  const samples = new Float32Array(seconds * RATE);
  let seed = 11;
  for (let i = 0; i < samples.length; i++) { seed = (seed * 1103515245 + 12345) & 0x7fffffff; samples[i] = ((seed / 0x7fffffff) - .5) * 0.0006; }
  for (const [from, to] of tones) for (let i = Math.round(from * RATE); i < Math.round(to * RATE); i++) samples[i] += amplitude * Math.sin(2 * Math.PI * 1000 * i / RATE);
  const chunks = [];
  for (let index = 0; index < samples.length; index += 480) chunks.push([ORIGIN + index * 1e7 / RATE, index, 480]);
  return { rate: RATE, samples, chunks };
}
const at = seconds => ORIGIN + seconds * 1e7;

// 25 essais de 4 s : Play à T, attaque à T + play ; Stop à T + 2, silence à T + 2 + stop.
function session(playMs, stopMs, trials = 25) {
  const tones = [], gestures = [];
  for (let i = 0; i < trials; i++) {
    const t = 1 + i * 4;
    tones.push([t + playMs / 1000, t + playMs / 1000 + 0.6], [t + 1.4, t + 2 + stopMs / 1000]);
    gestures.push({ trial: i, kind: 'play', t: at(t), boundMs: 0.3 }, { trial: i, kind: 'stop', t: at(t + 2), boundMs: 0.3 });
  }
  return { cap: capture(trials * 4 + 3, tones), gestures };
}

test('une attaque à 150 ms et un silence à 120 ms sont mesurés à moins de 10 ms près', () => {
  const { cap, gestures } = session(150, 120);
  const play = measureGesture(cap, gestures[0], LEVELS);
  const stop = measureGesture(cap, gestures[1], LEVELS);
  assert.ok(play.latencyMs > 140 && play.latencyMs <= 151, `play ${play.latencyMs}`);
  assert.ok(stop.latencyMs >= 119 && stop.latencyMs < 131, `stop ${stop.latencyMs}`);
  assert.ok(Math.abs(play.sampleLatencyMs - 150) < 3, `détecteur échantillon ${play.sampleLatencyMs}`);
  assert.ok(Math.abs(stop.sampleLatencyMs - 120) < 3, `détecteur échantillon ${stop.sampleLatencyMs}`);
});

test('un son faible tardif après le silence ne devient pas la fin du ton du détecteur à l\'échantillon', () => {
  // Ton jusqu'à 120 ms après le Stop (t = 2 s), puis une montée à 0,01 (sous le seuil principal de 0,07, au-dessus
  // du seuil à l'échantillon de 0,006) de 620 à 700 ms : cas réel mesuré sous Windows (écart max 549,6 ms).
  const cap = capture(6, [[1.5, 2.12]]);
  for (let i = Math.round(2.62 * RATE); i < Math.round(2.7 * RATE); i++) cap.samples[i] += 0.01 * Math.sin(2 * Math.PI * 700 * i / RATE);
  const stop = measureGesture(cap, { kind: 'stop', t: at(2), boundMs: 0 }, LEVELS);
  assert.ok(stop.latencyMs >= 119 && stop.latencyMs < 131, `principal ${stop.latencyMs}`);
  assert.ok(Math.abs(stop.sampleLatencyMs - 120) < 3, `échantillon ${stop.sampleLatencyMs}`);
  assert.ok(stop.lateSoundMs > 615 && stop.lateSoundMs < 700, `son tardif ${stop.lateSoundMs}`);
  assert.equal(toneEnd(new Float32Array([1, 0, 0, 0, 1]), 0, 5, 0.5, 2).late, 4);
  assert.equal(toneEnd(new Float32Array([0, 0, 0]), 0, 3, 0.5, 2).end, null);
});

test('un essai sans son ou avec un son avant le geste est invalide, jamais compté conforme', () => {
  const silent = capture(6, []);
  assert.equal(measureGesture(silent, { kind: 'play', t: at(2), boundMs: 0 }, LEVELS).invalid, 'aucune attaque');
  assert.equal(measureGesture(silent, { kind: 'stop', t: at(2), boundMs: 0 }, LEVELS).invalid, 'pas de ton avant le geste');
  const early = capture(6, [[1.5, 5]]);
  assert.equal(measureGesture(early, { kind: 'play', t: at(2), boundMs: 0 }, LEVELS).invalid, 'son avant le geste');
  assert.equal(measureGesture(early, { kind: 'stop', t: at(2), boundMs: 0 }, LEVELS).invalid, 'le son ne s\'arrête pas dans la fenêtre');
  assert.match(measureGesture(early, { kind: 'play', t: at(30), boundMs: 0 }, LEVELS).invalid, /couvre/);
});

function writeRun(dir, { cap, gestures }, extra = {}) {
  writeFileSync(join(dir, 'capture.f32'), Buffer.from(cap.samples.buffer));
  writeFileSync(join(dir, 'capture.csv'), cap.chunks.map(c => c.join(',')).join('\n'));
  writeFileSync(join(dir, 'probe-gestures.json'), JSON.stringify(gestures));
  writeFileSync(join(dir, 'probe-summary.json'), JSON.stringify({
    ok: true, mode: 'fake', trials: 25, captureRate: RATE, amplitude: 0.32, ...LEVELS,
    devices: { inputDevice: 'Micro USB', outputDevice: 'Casque (Realtek)' }, driver: {}, ...extra,
  }));
}

test('une série de 25 essais est résumée par geste et comparée entre les deux colonnes', () => {
  const web = mkdtempSync(join(tmpdir(), 'probe-web-'));
  const nat = mkdtempSync(join(tmpdir(), 'probe-nat-'));
  writeRun(web, session(190, 160), { mode: 'webaudio' });
  writeRun(nat, session(150, 120), { mode: 'native' });
  const w = analyzeProbe(web), n = analyzeProbe(nat);
  assert.equal(w.verdict, 'mesuré');
  assert.equal(w.kinds.play.valid, 25);
  const c = compare(w, n);
  assert.ok(Math.abs(c.rows.play.deltaP50Ms - 40) < 10 && Math.abs(c.rows.stop.deltaP50Ms - 40) < 10, JSON.stringify(c.rows));
  assert.equal(c.sameOutput, true);
  assert.equal(c.levelWarning, null);
  assert.ok(describe(w).some(l => l.startsWith('play')));
});

test('moins de 20 essais valides : non concluant, et un refus du moteur est rendu tel quel', () => {
  const dir = mkdtempSync(join(tmpdir(), 'probe-few-'));
  writeRun(dir, session(150, 120, 10));
  assert.equal(analyzeProbe(dir).verdict, 'non concluant');
  const refused = mkdtempSync(join(tmpdir(), 'probe-refused-'));
  writeFileSync(join(refused, 'probe-summary.json'), JSON.stringify({ ok: false, reason: 'capture saturée' }));
  assert.deepEqual(analyzeProbe(refused), { verdict: 'refusé', reason: 'capture saturée', detail: undefined });
});
