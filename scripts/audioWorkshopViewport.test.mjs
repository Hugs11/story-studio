import test from 'node:test';
import assert from 'node:assert/strict';
import { dragScroll, edgeSpeed, timeAtPixel } from '../src/components/AudioWorkshop/waveformMath.js';
import { decodeSizes, workshopLayout } from '../src/components/AudioWorkshop/workshopSizes.js';

test('aiguille : vitesse progressive et symétrique, même hors de la vue', () => {
  for (const x of [370, 390, 400, 420]) {
    assert.ok(edgeSpeed(x, 400) > edgeSpeed(x - 10, 400));
    assert.equal(edgeSpeed(x, 400), -edgeSpeed(400 - x, 400));
  }
});

test('aiguille : arrêt aux deux extrémités et en revenant au centre', () => {
  assert.equal(dragScroll(3, -10, 400, 1000, 0.02), 0);
  assert.equal(dragScroll(598, 410, 400, 1000, 0.02), 600);
  assert.equal(dragScroll(0, 410, 400, 300, 0.02), 0);
  const left = dragScroll(100, 390, 400, 1000, 0.02);
  assert.equal(timeAtPixel(390, left, 100, 10), 4.99);
  assert.equal(dragScroll(left, 200, 400, 1000, 0.02), left);
});

const small = { width: 1280, height: 720 };
test('premier lancement : l’atelier prend toute la largeur de la fenêtre, colonne des médias inchangée', () => {
  assert.deepEqual(workshopLayout({}, small), { width: 1264, height: 704, media: 420, mediaMax: 580 });
  assert.deepEqual(workshopLayout({}, { width: 2560, height: 1440 }), { width: 2544, height: 1424, media: 420, mediaMax: 1860 });
});

test('changement d’écran : borner la fenêtre et les médias sans écraser les préférences', () => {
  const saved = decodeSizes(JSON.stringify({ width: 2400, height: 1300, media: 1200 }));
  assert.deepEqual(workshopLayout(saved, small), { width: 1264, height: 704, media: 580, mediaMax: 580 });
  assert.deepEqual(workshopLayout(saved, { width: 2560, height: 1440 }),
    { width: 2400, height: 1300, media: 1200, mediaMax: 1716 });
});
