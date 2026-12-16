// Geste des poignées de taille de l'atelier (bord bas d'une piste, forme d'onde de la source) : borne du geste
// (jamais de retour au défaut en tirant trop loin), bouton principal seul, mémoire écrite au relâchement.
import test from 'node:test';
import assert from 'node:assert/strict';

// Fenêtre et document minimaux : `dragHeight` écoute la fenêtre et change le curseur du corps du document.
globalThis.window = new EventTarget();
globalThis.document = { body: { style: { cursor: '' } } };

const { dragHeight } = await import('../src/components/AudioWorkshop/useWorkshopSizes.js');
const { SOURCE_HEIGHT_MIN, boundSourceHeight, withTrackHeight } = await import('../src/components/AudioWorkshop/workshopSizes.js');
const {
  LANE_HEIGHT, TRACK_HEIGHT_MAX, TRACK_HEIGHT_MIN, TRACK_SCROLL_END, boundTrackHeight, boundTrackScroll, maxTrackScroll,
} = await import('../src/components/AudioWorkshop/workshopTimeline.js');

function press({ clientY = 100, button = 0 } = {}) {
  return { clientY, button, preventDefault() {}, stopPropagation() {} };
}

function pointer(type, clientY) {
  return Object.assign(new Event(type), { clientY });
}

test('tirer un bord bien au-dessus de la piste la laisse au minimum, pas au défaut', () => {
  const heights = [];
  dragHeight(press({ clientY: 300 }), LANE_HEIGHT, (height) => heights.push(withTrackHeight([], 0, height)[0]));
  window.dispatchEvent(pointer('pointermove', 300 - LANE_HEIGHT - 40));
  window.dispatchEvent(pointer('pointerup', 300 - LANE_HEIGHT - 40));
  assert.deepEqual(heights, [TRACK_HEIGHT_MIN]);
  assert.deepEqual(withTrackHeight([], 0, -1), [TRACK_HEIGHT_MIN]);
  assert.deepEqual(withTrackHeight([], 0, 0), [TRACK_HEIGHT_MIN]);
  assert.equal(boundTrackHeight(-500), TRACK_HEIGHT_MIN);
  assert.equal(boundTrackHeight(9999), TRACK_HEIGHT_MAX);
  assert.equal(boundTrackHeight(87.6), 88);
});

test('tirer la poignée de la source au-dessus de son haut la laisse à 40 px', () => {
  const heights = [];
  dragHeight(press({ clientY: 200 }), 72, (height) => heights.push(boundSourceHeight(height)));
  window.dispatchEvent(pointer('pointermove', 100));
  window.dispatchEvent(pointer('pointerup', 100));
  assert.deepEqual(heights, [SOURCE_HEIGHT_MIN]);
  assert.equal(boundSourceHeight(-8), 40);
  assert.equal(boundSourceHeight(0), 40);
  assert.equal(boundSourceHeight(999), 260);
});

test('seul le bouton principal ouvre un redimensionnement', () => {
  for (const button of [1, 2]) {
    let moved = 0;
    let ended = 0;
    dragHeight(press({ button }), LANE_HEIGHT, () => { moved += 1; }, () => { ended += 1; });
    window.dispatchEvent(pointer('pointermove', 140));
    window.dispatchEvent(pointer('pointerup', 140));
    assert.equal(moved, 0, `bouton ${button}`);
    assert.equal(ended, 0, `bouton ${button}`);
    assert.equal(document.body.style.cursor, '');
  }
});

test('la fin du geste est signalée une fois, au relâchement ou à l’annulation, pas à chaque mouvement', () => {
  for (const release of ['pointerup', 'pointercancel']) {
    const heights = [];
    let ended = 0;
    dragHeight(press({ clientY: 100 }), LANE_HEIGHT, (height) => heights.push(height), () => { ended += 1; });
    assert.equal(document.body.style.cursor, 'ns-resize');
    window.dispatchEvent(pointer('pointermove', 110));
    window.dispatchEvent(pointer('pointermove', 120));
    assert.equal(ended, 0, release);
    window.dispatchEvent(pointer(release, 120));
    window.dispatchEvent(pointer('pointermove', 130));
    window.dispatchEvent(pointer('pointerup', 130));
    assert.deepEqual(heights, [LANE_HEIGHT + 10, LANE_HEIGHT + 20], release);
    assert.equal(ended, 1, release);
    assert.equal(document.body.style.cursor, '');
  }
});

test('défiler « jusqu’au bout » après l’ajout d’une piste s’arrête au défilement maximal', () => {
  const lanes = [160, 160, 160, 160].map((height, index) => ({ id: `t${index}`, height, blocks: [{}] }));
  assert.equal(boundTrackScroll(lanes, 200, TRACK_SCROLL_END), maxTrackScroll(lanes, 200));
  assert.ok(maxTrackScroll(lanes, 200) > 0);
  assert.equal(boundTrackScroll(lanes, 200, -30), 0);
  assert.equal(boundTrackScroll(lanes, 200, 12), 12);
  // Zone pas encore mesurée : aucun défilement.
  assert.equal(boundTrackScroll(lanes, 0, TRACK_SCROLL_END), 0);
});
