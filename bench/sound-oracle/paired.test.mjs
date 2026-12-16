import assert from 'node:assert/strict';
import test from 'node:test';
import { interval, logRatioInterval, memoryVerdict, noiseVerdict, pairOrder, runPairs, tQuantile, verdict } from './paired.mjs';

// Série déterministe : bruit autour d'un rapport donné.
const series = (n, ratio, jitter = 0.01) => Array.from({ length: n }, (_, i) => {
  const a = 1000 + (i % 3) * 5;
  return { a, b: a * ratio * (1 + (i % 2 ? jitter : -jitter)) };
});

test("l'intervalle d'une série constante est réduit à sa moyenne", () => {
  const r = interval([2, 2, 2, 2]);
  assert.equal(r.mean, 2);
  assert.equal(r.low, 2);
  assert.equal(r.high, 2);
});

test('le quantile de Student décroît puis tombe à 1,96', () => {
  assert.equal(tQuantile(9), 2.262);
  assert.ok(tQuantile(9) > tQuantile(29));
  assert.equal(tQuantile(100), 1.96);
});

test('verdict passé : rapport égal à 1, borne haute sous +3 %', () => {
  const r = verdict(series(10, 1.0));
  assert.equal(r.verdict, 'passé');
  assert.equal(r.extend, false);
});

test('verdict régression : rapport de 1,10, borne basse au-dessus de +3 %', () => {
  const r = verdict(series(10, 1.10));
  assert.equal(r.verdict, 'régression');
});

test("verdict indécis : l'intervalle chevauche le seuil, on prolonge jusqu'à 30", () => {
  const r = verdict(series(10, 1.03, 0.08));
  assert.equal(r.verdict, 'indécis');
  assert.equal(r.extend, true);
  const full = verdict(series(30, 1.03, 0.08));
  assert.equal(full.extend, false);
});

test("titre court : seuil absolu de 20 ms sur l'écart moyen", () => {
  const pairs = Array.from({ length: 10 }, (_, i) => ({ a: 100 + i, b: 105 + i }));
  assert.equal(verdict(pairs, { absoluteMs: 20 }).verdict, 'passé');
  const slow = Array.from({ length: 10 }, (_, i) => ({ a: 100 + i, b: 140 + i }));
  assert.equal(verdict(slow, { absoluteMs: 20 }).verdict, 'régression');
});

test("l'intervalle porte sur le logarithme du rapport", () => {
  const r = logRatioInterval(series(10, 2));
  assert.ok(Math.abs(r.ratio - 2) < 0.05);
});

test('essai ancien/ancien : calme sous le seuil, bruyant au-dessus', () => {
  assert.equal(noiseVerdict(series(10, 1.0)).quiet, true);
  assert.equal(noiseVerdict(series(10, 1.0, 0.2)).quiet, false);
});

test('ordre ABBA : les paires alternent', () => {
  assert.deepEqual([0, 1, 2, 3].map(pairOrder), [['A', 'B'], ['B', 'A'], ['A', 'B'], ['B', 'A']]);
});

test('runPairs prolonge tant que le verdict est indécis, sans dépasser le maximum', async () => {
  let calls = 0;
  const { pairs, result } = await runPairs(async () => { calls += 1; return { a: 100, b: 103 + (calls % 2 ? 6 : -6) }; },
    p => verdict(p), { min: 10, max: 30 });
  assert.equal(pairs.length, 30);
  assert.equal(result.verdict, 'indécis');
});

test("runPairs s'arrête dès la dixième paire quand le verdict est net", async () => {
  const { pairs } = await runPairs(async order => ({ a: 100 + (order[0] === 'A' ? 0 : 1), b: 100 }), p => verdict(p), { min: 10, max: 30 });
  assert.equal(pairs.length, 10);
});

test("mémoire : l'écart des pics se juge contre 64 Mo", () => {
  const near = Array.from({ length: 4 }, (_, i) => ({ a: 500 + i, b: 510 + i }));
  assert.equal(memoryVerdict(near).verdict, 'passé');
  const heavy = Array.from({ length: 4 }, (_, i) => ({ a: 500 + i, b: 700 + i }));
  assert.equal(memoryVerdict(heavy).verdict, 'régression');
  assert.equal(memoryVerdict([{ a: 1, b: 2 }]).verdict, 'indécis');
});
