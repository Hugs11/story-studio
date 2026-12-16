// Hauteur réglable des pistes de l'atelier (« Tailles réglables ») : bornes, défaut, en-tête compact,
// bord bas à attraper, mise en page verticale à plusieurs hauteurs, défilement, test d'atteinte et mémorisation.
import test from 'node:test';
import assert from 'node:assert/strict';
import { TIMELINE_RATE } from '../src/audio/positionClock.js';
import { emptyWorkshopRecipe } from '../src/components/AudioWorkshop/workshopRecipe.js';
import { timelineLanes } from '../src/components/AudioWorkshop/fieldMontage.js';
import { hitTest, lassoSelect } from '../src/components/AudioWorkshop/workshopGestures.js';
import { paintTimeline } from '../src/components/AudioWorkshop/workshopPaint.js';
import {
  EDGE_GRAB_PX, LANE_HEIGHT, RULER_HEIGHT, TRACK_HEIGHT_MAX, TRACK_HEIGHT_MIN, clampTrackHeight, contentHeight, edgeAt, headerLayout,
  laneAt, laneGeometry, maxTrackScroll, minBodyHeight, targetTrackScroll, trackEdges,
} from '../src/components/AudioWorkshop/workshopTimeline.js';

test('720 px : trois pistes entières, titres visibles après ajout et ciblage', () => {
  const lanes = [1, 2, 3, 4].map(id => ({ id, height: 56 }));
  const view = 26 + 3 * 56 + 24;
  assert.equal(maxTrackScroll(lanes.slice(0, 3), view), 0);
  assert.equal(maxTrackScroll(lanes, view), 56);
  assert.equal(targetTrackScroll(lanes, view, 10, 0), 0);
  assert.equal(targetTrackScroll(lanes, view, 10, 3), 56);
  assert.equal(targetTrackScroll(lanes, view, 10, 1), 10, 'cible entière visible : pas de recalage');
  lanes[0].height = 70;
  assert.equal(targetTrackScroll(lanes, view, 35, 3), 70);
});

// Stockage local en mémoire, avant le chargement de `persistentSettings` (lu à chaque appel).
const memory = new Map();
globalThis.localStorage = {
  getItem: (key) => (memory.has(key) ? memory.get(key) : null),
  setItem: (key, value) => { memory.set(key, String(value)); },
  removeItem: (key) => { memory.delete(key); },
};
globalThis.document ??= { createElement: () => ({ getContext: () => new Proxy({}, { get: () => () => {}, set: () => true }) }) };
const { KEYS } = await import('../src/store/persistentSettings.js');
const {
  DEFAULT_SIZES, SOURCE_HEIGHT_DEFAULT, decodeSizes, readWorkshopSizes, saveWorkshopSizes, trackHeightAt, withTrackHeight,
} = await import('../src/components/AudioWorkshop/workshopSizes.js');

const R = TIMELINE_RATE;
const S = (n) => n * R;
const lane = (id, height, blocks = [{}]) => ({ id, height, blocks });

test('bornes 32 à 160 px, défaut 56 pour une hauteur absente ou illisible', () => {
  assert.equal(TRACK_HEIGHT_MIN, 32);
  assert.equal(TRACK_HEIGHT_MAX, 160);
  assert.equal(LANE_HEIGHT, 56);
  assert.equal(clampTrackHeight(10), 32);
  assert.equal(clampTrackHeight(500), 160);
  assert.equal(clampTrackHeight(87.6), 88);
  for (const missing of [undefined, null, 'x', NaN, 0, -4]) assert.equal(clampTrackHeight(missing), 56, String(missing));
});

test('sous 44 px l’en-tête se compacte sur une ligne ; la piste seule et vide reste compacte', () => {
  assert.deepEqual(headerLayout(43), { sm: true, tight: true });
  assert.deepEqual(headerLayout(44), { sm: false, tight: true });
  assert.deepEqual(headerLayout(54), { sm: false, tight: false });
  assert.deepEqual(headerLayout(34, true), { sm: true, tight: false });
});

test('mise en page verticale : chaque piste a sa hauteur, les suivantes se décalent', () => {
  const lanes = [lane('track-1', 40), lane('track-2'), lane('track-3', 160)];
  const { rows, bottom } = laneGeometry(lanes);
  assert.deepEqual(rows.map((r) => [r.top, r.height]), [[26, 40], [66, 56], [122, 160]]);
  assert.equal(bottom, 282);
  assert.equal(contentHeight(lanes), 282 + 24, 'rangée « nouvelle piste » sous la dernière');
  assert.equal(laneAt(lanes, 65), 0);
  assert.equal(laneAt(lanes, 66), 1);
  assert.equal(laneAt(lanes, 281), 2);
  assert.equal(laneAt(lanes, 283), 3, 'zone « nouvelle piste »');
  // Piste seule et vide : basse (34 px) quelle que soit sa hauteur retenue.
  assert.equal(laneGeometry([lane('track-1', 120, [])]).rows[0].height, 34);
});

test('défilement : la règle reste fixe, les pistes passent dessous ; borne du défilement', () => {
  const lanes = [lane('track-1', 160), lane('track-2', 160), lane('track-3', 160)];
  assert.equal(maxTrackScroll(lanes, 200), 26 + 480 + 24 - 200);
  assert.equal(maxTrackScroll(lanes, 2000), 0);
  const { rows } = laneGeometry(lanes, 100);
  assert.deepEqual(rows.map((r) => r.top), [-74, 86, 246]);
  assert.equal(laneAt(lanes, 20, 100), -1, 'la règle prime sur la piste défilée dessous');
  assert.equal(laneAt(lanes, 30, 100), 0);
  assert.equal(laneAt(lanes, 90, 100), 1);
  // Zone minimale : règle, « nouvelle piste » et 44 px de pistes.
  assert.equal(minBodyHeight(lanes), 26 + 24 + 44);
  assert.equal(minBodyHeight([lane('track-1', 32)]), 26 + 24 + 32);
});

test('bord bas à attraper : ±3 px autour du bas de chaque piste, jamais sous la règle ni sur la piste seule et vide', () => {
  const lanes = [lane('track-1', 40), lane('track-2', 90)];
  assert.deepEqual(trackEdges(lanes), [{ index: 0, y: 66 }, { index: 1, y: 156 }]);
  assert.equal(EDGE_GRAB_PX, 3);
  assert.equal(edgeAt(lanes, 63), 0);
  assert.equal(edgeAt(lanes, 69), 0);
  assert.equal(edgeAt(lanes, 70), -1);
  assert.equal(edgeAt(lanes, 62), -1);
  assert.equal(edgeAt(lanes, 154, 0), 1);
  // Défilé de 50 px : le bord de la piste 1 (y = 16) est sous la règle, il n'est plus attrapable.
  assert.deepEqual(trackEdges(lanes, 50), [{ index: 1, y: 106 }]);
  assert.equal(edgeAt(lanes, 16, 50), -1);
  assert.deepEqual(trackEdges([lane('track-1', 56, [])]), []);
});

/** Recette à deux pistes : un bloc de 0 à 10 s sur chacune. */
function twoTracks() {
  const recipe = emptyWorkshopRecipe();
  recipe.sources = [{ id: 'source-1', path: 'C:/m/a.mp3', length: S(20) }];
  const b = (id) => ({ id, sourceId: 'source-1', in: 0, out: S(10), at: 0, gainDb: 0 });
  recipe.tracks = [
    { id: 'track-1', gainDb: 0, followTime: true, blocks: [b('block-1')] },
    { id: 'track-2', gainDb: 0, followTime: true, blocks: [b('block-2')] },
  ];
  recipe.length = S(10);
  return recipe;
}

test('test d’atteinte et lasso suivent les hauteurs et le défilement', () => {
  const recipe = twoTracks();
  const lanes = timelineLanes(recipe).map((l, i) => ({ ...l, height: [120, 40][i] }));
  const ppf = 40 / R;
  // Piste 1 : 26..146 ; piste 2 : 146..186.
  assert.equal(hitTest({ recipe, lanes, x: 200, y: 140, ppf }).laneIndex, 0);
  assert.equal(hitTest({ recipe, lanes, x: 200, y: 150, ppf }).laneIndex, 1);
  // Piste 2 en 40 px : sous le seuil de la ligne de niveau, pas de poignée ni de gain.
  assert.equal(hitTest({ recipe, lanes, x: 200, y: 175, ppf }).level, null);
  // Piste 1 en 120 px : la ligne de gain (0 dB) est atteinte à sa nouvelle ordonnée.
  const gainHit = [...Array(120).keys()].map((dy) => hitTest({ recipe, lanes, x: 200, y: 26 + dy, ppf }))
    .find((hit) => hit.level === 'gain');
  assert.ok(gainHit, 'ligne de gain atteignable sur la piste haute');
  // Défilé de 100 px : y = 60 tombe dans la piste 2 (46..86).
  assert.equal(hitTest({ recipe, lanes, x: 200, y: 60, ppf, scrollY: 100 }).laneIndex, 1);
  const lasso = lassoSelect({ recipe, lanes, rect: { x0: 100, y0: 150, x1: 300, y1: 180 }, ppf });
  assert.deepEqual([...lasso], ['block-2']);
});

test('le dessin suit la hauteur de chaque piste et le défilement', () => {
  const recipe = twoTracks();
  const lanes = timelineLanes(recipe).map((l, i) => ({ ...l, height: [120, 40][i] }));
  const rects = [];
  const context = new Proxy({ measureText: () => ({ width: 10 }), createPattern: () => 'pattern' }, {
    get(target, name) {
      if (name in target) return target[name];
      return (...args) => { if (name === 'fillRect') rects.push(args); };
    },
    set(target, name, value) { target[name] = value; return true; },
  });
  const paint = (scrollY) => {
    rects.length = 0;
    paintTimeline(context, { width: 800, height: 300, scrollLeft: 0, pixelsPerSecond: 40 }, {
      lanes, peaksBySource: {}, gaps: [], markIn: null, markOut: null, markers: [], time: 0, active: false, decimal: ',',
      texts: { dropHere: 'x', newTrack: 'y', limit: 'z' }, selection: new Set(), selGap: null, overlay: null, targetIndex: -1, scrollY,
    });
    return rects.filter((r) => r[0] === 0 && r[2] === 800 && r[1] >= RULER_HEIGHT - 100).map((r) => [r[1], r[3]]);
  };
  // Fonds des pistes : pleine largeur, au haut et à la hauteur de chaque piste.
  assert.deepEqual(paint(0).filter(([, h]) => h === 120 || h === 40), [[26, 120], [146, 40]]);
  assert.deepEqual(paint(30).filter(([, h]) => h === 120 || h === 40), [[-4, 120], [116, 40]]);
});

test('mémorisation : les tailles sont relues bornées d’une ouverture à l’autre', () => {
  memory.clear();
  assert.deepEqual(readWorkshopSizes(), DEFAULT_SIZES);
  assert.equal(trackHeightAt(readWorkshopSizes(), 0), 56);
  assert.equal(SOURCE_HEIGHT_DEFAULT, 72);
  let tracks = withTrackHeight([], 2, 90);
  assert.deepEqual(tracks, [56, 56, 90], 'les pistes précédentes gardent la hauteur par défaut');
  tracks = withTrackHeight(tracks, 0, 10);
  assert.deepEqual(tracks, [32, 56, 90]);
  assert.equal(saveWorkshopSizes({ source: 300, tracks }), true);
  assert.deepEqual(JSON.parse(memory.get(KEYS.AUDIO_WORKSHOP_SIZES)), { source: 260, tracks: [32, 56, 90] });
  const back = readWorkshopSizes();
  assert.deepEqual(back, { source: 260, tracks: [32, 56, 90] });
  assert.equal(trackHeightAt(back, 2), 90);
  assert.equal(trackHeightAt(back, 3), 56);
  // Valeur abîmée : retour aux défauts, sans exception.
  memory.set(KEYS.AUDIO_WORKSHOP_SIZES, '{pas du json');
  assert.deepEqual(readWorkshopSizes(), DEFAULT_SIZES);
  assert.deepEqual(decodeSizes({ source: 'x', tracks: [500, 'y', 20, 60, 70] }), { source: 72, tracks: [160, 56, 32, 60] });
});
