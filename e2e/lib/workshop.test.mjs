import assert from 'node:assert/strict';
import test from 'node:test';
import { clockSeconds, firstPrelisten, ipcPosition } from './workshop.mjs';
import { nudgePlan, timelineGeometry, gainDragY, closeNextGap } from './workshop.mjs';
import { levelFrame, gainAtY, snapGain } from '../../src/components/AudioWorkshop/workshopLevels.js';

test('temps atelier : marques françaises et durée sans décimale', () => {
  assert.deepEqual(clockSeconds('Entrée 0:04,5 → Sortie 0:06,5 (0:02)'), [4.5, 6.5, 2]);
  assert.deepEqual(clockSeconds('1:02,3 / 25:00'), [62.3, 1500]);
});

test('closeNextGap : clic au milieu du vide malgré la largeur arrondie', async () => {
  let time = 2;
  let clicked;
  const stopAtClick = new Error('arrêt après observation du clic');
  const keys = [];
  const node = () => ({
    locator: child => node(child),
    click: async () => {},
    count: async () => 1,
    isVisible: async () => true,
    isDisabled: async () => false,
    getAttribute: async name => name === 'data-active' ? 'true' : String(time),
    innerText: async () => '0:07',
    boundingBox: async () => ({ x: 100, y: 200, width: 601, height: 200 }),
    evaluateAll: async () => [{ top: 26, height: 56, compact: false }],
    evaluate: async fn => fn.toString().includes('scrollWidth')
      ? { scrollWidth: 601, scrollLeft: 0 } : 'pointer',
  });
  const page = {
    locator: node,
    keyboard: { press: async key => { keys.push(key); time = 4; } },
    mouse: {
      move: async () => {},
      click: async (x, y) => { clicked = { x, y }; throw stopAtClick; },
    },
  };
  await assert.rejects(closeNextGap(page), error => error === stopAtClick);
  assert.deepEqual(keys, ['Shift+o']);
  // Vide [2, 4] s, milieu 3 s ; étendue minimale 60 s, 601 px arrondis.
  assert.deepEqual(clicked, { x: 130.05, y: 254 });
});

test('nudgePlan : 0 → 2 s, quarante flèches droites', () => {
  assert.deepEqual(nudgePlan(0, 2), [{ key: 'ArrowRight', count: 40 }]);
});

test('nudgePlan : 2 → 0,5 s, trente flèches gauches', () => {
  assert.deepEqual(nudgePlan(2, 0.5), [{ key: 'ArrowLeft', count: 30 }]);
});

test('nudgePlan : pas long de 10 s et cible arrondie à 0,05 s, sans dérive de trame', () => {
  assert.deepEqual(nudgePlan(0, 20.349), [
    { key: 'Shift+ArrowRight', count: 2 }, { key: 'ArrowRight', count: 7 },
  ]);
  assert.deepEqual(nudgePlan(20.35, 0), [
    { key: 'Shift+ArrowLeft', count: 2 }, { key: 'ArrowLeft', count: 7 },
  ]);
  assert.deepEqual(nudgePlan(0.5, 0.5), []);
  assert.deepEqual(nudgePlan(0, 2, { step: 0.05, farStep: 1 }), [{ key: 'Shift+ArrowRight', count: 2 }]);
  assert.throws(() => nudgePlan(0, 2, { step: 0.05, farStep: 0.07 }), /pas long/);
  assert.throws(() => nudgePlan(0.001, 2), /départ hors grille/);
});

test('timelineGeometry : montage 7 s, étendue 60 s et pistes de hauteurs réelles', () => {
  const g = timelineGeometry({ box: { x: 100, y: 200, width: 600 }, scrollWidth: 600, scrollLeft: 0, montageSeconds: 7, laneHeights: [56, 160, 80] });
  assert.equal(g.pixelsPerSecond, 10);
  assert.equal(g.xAt(30), 400);
  assert.equal(g.laneTop(0), 226);
  assert.equal(g.laneTop(1), 282);
  assert.equal(g.laneTop(2), 442);
});

test('timelineGeometry : largeur totale zoomée, défilement et marge de 5 %', () => {
  const args = { box: { x: 100, y: 0, width: 600 }, scrollWidth: 1200, montageSeconds: 7, laneHeights: [56] };
  const initial = timelineGeometry({ ...args, scrollLeft: 0 });
  const scrolled = timelineGeometry({ ...args, scrollLeft: 175 });
  assert.equal(initial.xAt(30), 700);
  assert.equal(scrolled.xAt(30), initial.xAt(30) - 175);
  assert.equal(timelineGeometry({ ...args, montageSeconds: 100, scrollLeft: 0 }).xAt(105), 1300);
});

for (const laneHeight of [56, 160]) {
  test(`gainDragY : −6 et 0 dB exacts après snap, piste ${laneHeight} px`, () => {
    const laneTop = 137.25;
    const frame = levelFrame({ top: laneTop, laneHeight, compact: false });
    for (const db of [-6, 0]) {
      const y = gainDragY({ laneTop, laneHeight, compact: false, db });
      assert.equal(snapGain(gainAtY(frame, y)), db);
    }
    if (laneHeight === 56) {
      const delta = gainDragY({ laneTop, laneHeight, compact: false, db: -3 }) - gainDragY({ laneTop, laneHeight, compact: false, db: 0 });
      assert.ok(delta < 2, '3 dB occupent moins de 2 px : ne pas arrondir les coordonnées');
    }
  });
}

test('gainDragY : contre-épreuve, une mauvaise hauteur ne donne pas −6 dB', () => {
  const y = gainDragY({ laneTop: 26, laneHeight: 160, compact: false, db: -6 });
  const actualFrame = levelFrame({ top: 26, laneHeight: 56, compact: false });
  assert.notEqual(snapGain(gainAtY(actualFrame, y)), -6);
});

test('temps atelier : ancien affichage et séparateur anglais', () => {
  assert.deepEqual(clockSeconds('00:04.55 / 01:00.00'), [4.55, 60]);
  assert.deepEqual(clockSeconds('0:05.1'), [5.1]);
  assert.deepEqual(clockSeconds('Source indisponible'), []);
});

test('IPC : ±50 ms observés en trames, même quand le texte reste au même dixième', () => {
  const seek = { cmd: 'audio_output_seek', body: { frame: 220500 } };
  const right = { cmd: 'audio_output_play_range', body: { fromFrame: 222705, toFrame: 225351, returnTo: 'start' } };
  const left = { cmd: 'audio_output_play_range', body: { fromFrame: 220500, toFrame: 223146, returnTo: 'start' } };
  assert.equal(ipcPosition([seek]), 5);
  assert.equal(firstPrelisten([right]).time, 5.05);
  assert.equal(ipcPosition([seek, right]), 5.05);
  assert.equal(firstPrelisten([left]).time, 5);
  assert.equal(firstPrelisten([right]).returnTo, 'start');
  assert.throws(() => ipcPosition([]), /Position source absente/);
  assert.throws(() => firstPrelisten([seek]), /Pré-écoute absente/);
});

