import assert from 'node:assert/strict';
import test from 'node:test';
import { timerResolutionMs } from '../../src/bench/audioProbe.js';

// Horloge fausse qui avance de `tick` à chaque lecture et arrondit au pas `step` (WebKitGTK : 1 ms).
const clockOf = (step, tick) => {
  let real = 100;
  return () => { real += tick; return Math.floor(real / step) * step; };
};

test('la résolution du minuteur de la page est le plus petit pas observé de performance.now()', () => {
  assert.equal(timerResolutionMs(clockOf(1, 0.01)), 1);
  assert.ok(Math.abs(timerResolutionMs(clockOf(0.1, 0.01)) - 0.1) < 1e-9);
});
