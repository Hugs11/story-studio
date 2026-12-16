import assert from 'node:assert/strict';
import test from 'node:test';
import { indexAt, instantAt, judge, trialDelta, onsetIndex, offsetIndex, gateVerdict, GATE_LIMITS_MS } from './ara-analyze.mjs';

const RATE = 48000;
// Capture synthétique : bruit déterministe faible, tampons de 480 trames, instants à 100 ns, origine arbitraire.
function capture(seconds, bursts, { noise = 0.0005, amplitude = 0.2, origin = 5e9 } = {}) {
  const samples = new Float32Array(seconds * RATE);
  let seed = 7;
  for (let i = 0; i < samples.length; i++) { seed = (seed * 1103515245 + 12345) & 0x7fffffff; samples[i] = ((seed / 0x7fffffff) - .5) * 2 * noise; }
  for (const [from, to] of bursts) for (let i = Math.round(from * RATE); i < Math.round(to * RATE); i++) samples[i] += amplitude * Math.sin(2 * Math.PI * 1000 * i / RATE);
  const chunks = [];
  for (let index = 0; index < samples.length; index += 480) chunks.push([origin + index * 1e7 / RATE, index, 480]);
  return { rate: RATE, samples, chunks };
}
const at = (cap, seconds) => cap.chunks[0][0] + seconds * 1e7;

test('instants et rangs se correspondent', () => {
  const cap = capture(1, []);
  assert.equal(indexAt(cap, instantAt(cap, 12345)), 12345);
});

test('un ton annoncé 3 ms trop tôt donne un écart de +3 ms', () => {
  const cap = capture(3, [[1, 1.5]]);
  const delta = trialDelta(cap, { kind: 'play', firstPresented: at(cap, 1) - 3e4 }, 0.006, 0.2);
  assert.ok(Math.abs(delta - 3) < 0.1, `écart ${delta}`);
});

test('la fin du ton est datée sur le dernier échantillon sonore', () => {
  const cap = capture(3, [[0.5, 1.2]]);
  const delta = trialDelta(cap, { kind: 'stop', lastPresented: at(cap, 1.2) + 2e4 }, 0.006, 0.2);
  assert.ok(Math.abs(delta + 2) < 0.1, `écart ${delta}`);
});

test('un arrêt par rampe linéaire de 4 ms : l’annonce est corrigée du seuil relatif, écart nul', () => {
  // Ton 0,2 jusqu'à 1,0 s, puis extinction linéaire sur 4 ms ; annonce = fin de la rampe (dernière trame non nulle).
  const cap = capture(3, [[0.5, 1.0]]);
  for (let i = 0; i < 192; i++) cap.samples[Math.round(1.0 * RATE) + i] = 0.2 * Math.sin(2 * Math.PI * 1000 * (Math.round(1.0 * RATE) + i) / RATE) * (1 - i / 192);
  const delta = trialDelta(cap, { kind: 'stop', lastPresented: at(cap, 1.004) }, 0.012, 0.2);
  assert.ok(Math.abs(delta) < 0.25, `écart ${delta}`);
});

test('un ton déjà présent avant le geste, ou une capture tronquée, invalide l’essai', () => {
  const cap = capture(2, [[0.5, 1.9]]);
  assert.equal(trialDelta(cap, { kind: 'play', firstPresented: at(cap, 1) }, 0.006, 0.2), null);
  assert.equal(trialDelta(cap, { kind: 'play', firstPresented: at(cap, 1.95) }, 0.006, 0.2), null);
  assert.equal(trialDelta(cap, { kind: 'play', firstPresented: null }, 0.006, 0.2), null);
});

test('un parasite isolé n’est pas pris pour le début du ton', () => {
  const samples = new Float32Array(48000);
  samples[1000] = 0.5;
  for (let i = 20000; i < 30000; i++) samples[i] = 0.2 * Math.sin(i);
  assert.ok(onsetIndex(samples, 0, 48000, 0.006, 0.2) >= 20000);
  assert.ok(offsetIndex(samples, 15000, 40000, 0.006) >= 29900);
});

test('verdict : concorde, ne concorde pas, non mesuré', () => {
  const near = Array.from({ length: 25 }, (_, i) => 2 + (i % 3) * 0.5);
  assert.equal(judge({ play: near, seek: near, stop: near }).verdict, 'concorde');
  assert.match(judge({ play: near, seek: near, stop: near }).text, /^concorde à ± \d+\.\d ms$/);
  const far = Array.from({ length: 25 }, () => 40);
  assert.equal(judge({ play: near, seek: far, stop: near }).verdict, 'ne concorde pas');
  const few = [...near.slice(0, 15), ...Array(10).fill(null)];
  assert.equal(judge({ play: near, seek: few, stop: near }).verdict, 'non mesuré');
});

// Règle d'arrêt : la concordance (±10 ms) est plus large que la marge d'arrêt ; le seuil se lit sur le plus défavorable
// de la latence acoustique et du pilote augmenté du biais signé.
const rows = (acoustic, driver, delta, n = 25) => Array.from({ length: n }, () => ({ acoustic, driver, delta }));

test('seuil d’arrêt : un pilote optimiste de 8 ms concorde mais ne tient pas le seuil', () => {
  // Pilote 46 ms, capturé 54 ms après le geste : écart +8 ms (concorde à ±10), arrêt réel 54 > 50.
  const gate = gateVerdict(rows(54, 46, 8), GATE_LIMITS_MS.stop);
  assert.equal(gate.verdict, 'manqué');
  assert.equal(gate.ranks.p95.worstMs, 54);
});

test('seuil d’arrêt : la latence acoustique tient, le pilote augmenté du biais aussi', () => {
  const gate = gateVerdict(rows(46, 45, 1), GATE_LIMITS_MS.stop);
  assert.equal(gate.verdict, 'tenu');
  assert.equal(gate.ranks.p95.augmentedMs, 46);
});

test('seuil : le plus défavorable des deux nombres décide', () => {
  // Acoustique 48 ≤ 50 mais pilote 45 + biais 7 = 52 > 50 : manqué.
  assert.equal(gateVerdict(rows(48, 45, 7), GATE_LIMITS_MS.stop).verdict, 'manqué');
  // Pilote 40 + 2 = 42 mais acoustique 51 : manqué.
  assert.equal(gateVerdict(rows(51, 40, 2), GATE_LIMITS_MS.stop).verdict, 'manqué');
});

test('seuil des gestes : p95 100 ms et p99 150 ms, les deux rangs comptent', () => {
  assert.equal(gateVerdict(rows(90, 85, 4), GATE_LIMITS_MS.play).verdict, 'tenu');
  const slowTail = [...rows(90, 85, 4, 20), ...rows(160, 85, 4, 5)];
  const gate = gateVerdict(slowTail, GATE_LIMITS_MS.play);
  assert.equal(gate.ranks.p99.verdict, 'manqué');
  assert.equal(gate.verdict, 'manqué');
});

test('seuil : trop d’essais inexploitables donne non mesuré, jamais tenu', () => {
  const few = [...rows(40, 40, 0, 15), ...Array(10).fill({ acoustic: NaN, driver: NaN, delta: NaN })];
  const gate = gateVerdict(few, GATE_LIMITS_MS.stop);
  assert.equal(gate.verdict, 'non mesuré');
  assert.equal(gate.ranks.p95.verdict, 'non mesuré');
});

test('seuil : un biais signé négatif ne dégrade pas l’acoustique mesurée', () => {
  assert.equal(gateVerdict(rows(49, 60, -12), GATE_LIMITS_MS.stop).verdict, 'tenu');
});
test('20 arrêts de 45 ms et cinq inconnus donnent non mesuré', () => {
  const partial = [...rows(45, 45, 0, 20), ...rows(NaN, NaN, NaN, 5)];
  assert.equal(gateVerdict(partial, GATE_LIMITS_MS.stop).verdict, 'non mesuré');
  assert.equal(gateVerdict(rows(45, 45, 0, 20), GATE_LIMITS_MS.stop, 20).verdict, 'non mesuré');
});

test('un trou entre le ton et le silence rend l’arrêt inexploitable', () => {
  const cap = capture(3, [[0.5, 1.2]]);
  cap.chunks = cap.chunks.map(([t, i, n]) => [i >= 1.2 * RATE ? t + 30e4 : t, i, n]);
  assert.equal(trialDelta(cap, { kind: 'stop', lastPresented: at(cap, 1.2) + 2e4 }, 0.006, 0.2), null);
});
