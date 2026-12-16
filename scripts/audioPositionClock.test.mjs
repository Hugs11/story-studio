import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

import { interpolate, PositionClock } from '../src/audio/positionClock.js';

// Fixture commune avec le test Rust `interpolation_matches_the_shared_fixture` : attendus écrits à la
// main dans le fichier, jamais calculés par ce code.
const fixture = JSON.parse(await readFile(new URL('./fixtures/audio-anchor-interpolation.json', import.meta.url), 'utf8'));

for (const entry of fixture.cases) {
  test(`fixture commune : ${entry.name}`, () => {
    assert.equal(interpolate(entry.anchor, entry.nowNs, entry.deviceRate), entry.expected, entry.how);
  });
}

test('la fixture couvre avant / après, les deux bornes et 44,1 / 48 kHz', () => {
  assert.ok(fixture.cases.length >= 10);
  assert.ok(fixture.cases.some((entry) => entry.nowNs < entry.anchor.presentationNs));
  assert.ok(fixture.cases.some((entry) => entry.nowNs > entry.anchor.presentationNs));
  assert.ok(fixture.cases.some((entry) => entry.expected === entry.anchor.generationStartFrames && entry.nowNs < entry.anchor.presentationNs));
  assert.ok(fixture.cases.some((entry) => entry.expected === entry.anchor.availableUntilFrames));
  assert.ok(fixture.cases.some((entry) => entry.deviceRate === 44_100));
  assert.ok(fixture.cases.some((entry) => entry.deviceRate === 48_000));
});

const anchor = { positionFrames: 44_100, presentationNs: 5_000_000_000, generationStartFrames: 0, availableUntilFrames: 400_000 };

test('horloge : correspondance moteur / performance.now() et recalage à chaque état', () => {
  const clock = new PositionClock();
  clock.update({ status: 'playing', positionFrames: 44_100, anchor, nowNs: 5_000_000_000, deviceRate: 48_000 }, 1_000);
  assert.equal(clock.frames(1_000), 44_100);
  assert.equal(clock.frames(1_500), 44_100 + 22_050);
  // Un état plus récent remplace la correspondance : pas de dérive cumulée.
  clock.update({ status: 'playing', positionFrames: 100_000, anchor: { ...anchor, positionFrames: 100_000, presentationNs: 6_000_000_000 }, nowNs: 6_000_000_000, deviceRate: 48_000 }, 3_000);
  assert.equal(clock.frames(3_000), 100_000);
});

test('horloge : à l’arrêt la position est celle de l’état, sans avance', () => {
  const clock = new PositionClock();
  clock.update({ status: 'paused', positionFrames: 12_345, anchor, nowNs: 9, deviceRate: 48_000 }, 10);
  assert.equal(clock.frames(99_999), 12_345);
});

test('horloge : saut local en attendant l’état suivant, en lecture ou à l’arrêt', () => {
  const clock = new PositionClock();
  clock.pin(88_200, 2_000, false);
  assert.equal(clock.frames(5_000), 88_200);
  clock.pin(88_200, 2_000, true);
  assert.equal(clock.frames(2_500), 88_200 + 22_050);
});

test('horloge : jamais d’instant moteur négatif', () => {
  const clock = new PositionClock();
  clock.update({ status: 'playing', positionFrames: 500, anchor: { ...anchor, positionFrames: 500, presentationNs: 100 }, nowNs: 0, deviceRate: 44_100 }, 1_000);
  assert.ok(clock.frames(900) >= 0);
});

test('la fixture couvre l’arrière et les vitesses ×2, ×4, ×8, de part et d’autre de la présentation', () => {
  const reverse = fixture.cases.filter((entry) => entry.anchor.direction === 'reverse');
  assert.ok(reverse.some((entry) => entry.nowNs > entry.anchor.presentationNs));
  assert.ok(reverse.some((entry) => entry.nowNs < entry.anchor.presentationNs));
  assert.ok(reverse.some((entry) => entry.expected === entry.anchor.availableUntilFrames));
  assert.ok(reverse.some((entry) => entry.expected === entry.anchor.generationStartFrames));
  for (const rate of [2, 4, 8]) assert.ok(fixture.cases.some((entry) => entry.anchor.rate === rate), `×${rate}`);
});

test('horloge : navette arrière sans ancre, la position descend à la vitesse choisie et reste ≥ 0', () => {
  const clock = new PositionClock();
  clock.update({ status: 'playing', positionFrames: 100_000, shuttle: { direction: 'reverse', rate: 2 }, anchor: null }, 1_000);
  assert.equal(clock.frames(1_500), 100_000 - 44_100);
  assert.equal(clock.frames(10_000), 0);
  clock.update({ status: 'playing', positionFrames: 100_000, shuttle: { direction: 'forward', rate: 4 }, anchor: null }, 2_000);
  assert.equal(clock.frames(2_250), 100_000 + 44_100);
  // Un état sans navette repart en avant ×1.
  clock.update({ status: 'playing', positionFrames: 100_000, shuttle: null, anchor: null }, 3_000);
  assert.equal(clock.frames(3_500), 100_000 + 22_050);
});

test('horloge : un saut local peut porter le sens et la vitesse de la navette', () => {
  const clock = new PositionClock();
  clock.pin(88_200, 2_000, true, { direction: 'reverse', rate: 1 });
  assert.equal(clock.frames(2_500), 88_200 - 22_050);
  clock.pin(88_200, 2_000, true);
  assert.equal(clock.frames(2_500), 88_200 + 22_050);
});

test('horloge : avec ancre, la navette arrière suit l’ancre et son sens', () => {
  const clock = new PositionClock();
  const reverseAnchor = { positionFrames: 100_000, presentationNs: 5_000_000_000, generationStartFrames: 120_000, availableUntilFrames: 20_000, direction: 'reverse', rate: 1 };
  clock.update({ status: 'playing', positionFrames: 100_000, anchor: reverseAnchor, nowNs: 5_000_000_000, deviceRate: 48_000, shuttle: { direction: 'reverse', rate: 1 } }, 1_000);
  assert.equal(clock.frames(1_500), 100_000 - 22_050);
});

test('horloge : entre deux états du moteur (~200 ms), l’aiguille avance sans buter sur les trames livrées de l’ancre', () => {
  // Cas réel : le moteur a livré ~20 ms d'avance au moment de l'état ; l'état suivant n'arrive que 200 ms plus tard.
  const tight = { positionFrames: 44_100, presentationNs: 5_000_000_000, generationStartFrames: 0, availableUntilFrames: 44_100 + 882 };
  const clock = new PositionClock();
  clock.update({ status: 'playing', positionFrames: 44_100, anchor: tight, nowNs: 5_000_000_000, deviceRate: 44_100 }, 1_000);
  const samples = [0, 50, 100, 150, 199].map((ms) => clock.frames(1_000 + ms));
  // Avant : bloqué à 44 982 dès 20 ms, puis saut à l'état suivant. Maintenant : 50 ms = 2 205 trames chacune.
  assert.deepEqual(samples, [44_100, 44_100 + 2_205, 44_100 + 4_410, 44_100 + 6_615, 44_100 + 8_775]);
  // Navette arrière : la borne basse descend de même.
  const back = { positionFrames: 100_000, presentationNs: 5_000_000_000, generationStartFrames: 100_000, availableUntilFrames: 100_000 - 882, direction: 'reverse', rate: 1 };
  clock.update({ status: 'playing', positionFrames: 100_000, anchor: back, nowNs: 5_000_000_000, deviceRate: 44_100, shuttle: { direction: 'reverse', rate: 1 } }, 2_000);
  assert.equal(clock.frames(2_100), 100_000 - 4_410);
});
