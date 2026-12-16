// Fondus = objets attachés : zones dessinées, priorités du pointeur, sélection, Suppr, durée
// tirée par le bord libre, menus du fondu et de la jonction, suivi du bloc, équivalence des gestes avec 3d74afa2, et
// forme d'onde qui suit le volume de piste. Le modèle ne change pas : le moteur reçoit les mêmes gestes qu'avant.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { fileURLToPath } from 'node:url';
import { runner } from './reactHookDriver.mjs';

registerHooks({
  load(url, context, next) {
    if (url.endsWith('.json')) return { format: 'json', shortCircuit: true, source: readFileSync(fileURLToPath(url), 'utf8') };
    return next(url, context);
  },
});

const { TIMELINE_RATE } = await import('../src/audio/positionClock.js');
const { emptyWorkshopRecipe } = await import('../src/components/AudioWorkshop/workshopRecipe.js');
const { timelineLanes } = await import('../src/components/AudioWorkshop/fieldMontage.js');
const { hitTest, junctionAt, previewLanes } = await import('../src/components/AudioWorkshop/workshopGestures.js');
const { edgeAt } = await import('../src/components/AudioWorkshop/workshopTimeline.js');
const { fadeMenu, junctionMenu, menuItemKey } = await import('../src/components/AudioWorkshop/workshopMenus.js');
const { paintTimeline, waveGain, fadeEnvelope, WAVE_GAIN_MAX } = await import('../src/components/AudioWorkshop/workshopPaint.js');
const L = await import('../src/components/AudioWorkshop/workshopLevels.js');
const { useWorkshopEditing } = await import('../src/components/AudioWorkshop/useWorkshopEditing.js');

const R = TIMELINE_RATE;
const S = (n) => n * R;
const PPS = 100;
const ppf = PPS / R;
const block = (id, at, from, to, extra = {}) => ({ id, sourceId: 'source-1', in: S(from), out: S(to), at: S(at), gainDb: 0, fadeIn: 0, fadeOut: 0, crossfadeIn: 0, ...extra });
function recipeOf(...tracks) {
  const recipe = emptyWorkshopRecipe();
  recipe.sources = [{ id: 'source-1', path: 'C:/m/a.mp3', length: S(20) }];
  recipe.tracks = tracks.map((blocks, index) => ({ id: `track-${index + 1}`, gainDb: 0, followTime: true, blocks }));
  recipe.length = Math.max(0, ...tracks.flat().map((b) => b.at + b.out - b.in));
  return recipe;
}
// Piste 1 : 26..82 ; bloc 29..79 ; bandeau 29..44 ; onde 46..77 ; ligne de gain à 0 dB : 53,75.
const WAVE_Y = 70;
const STRIP_Y = 35;

test('croix bornée sur bloc court à faible zoom, onde et bord extérieur accessibles', () => {
  const recipe = recipeOf([block('a', 0, 0, 8), block('b', 8, 2, 5, { crossfadeIn: S(0.02) })]);
  const lanes = timelineLanes(recipe);
  const zone = L.fadeZones(lanes, { pixelsPerSecond: 5 })[0];
  assert.equal(zone.x1 - zone.cx, 7.5);
  const hit = (x) => hitTest({ recipe, lanes, x, y: WAVE_Y, ppf: 5 / R });
  assert.equal(hit(48).kind, 'block');
  assert.equal(hit(48).zone, 'body');
  assert.equal(hit(55).zone, 'R');
  const surrounded = recipeOf([block('a', 0, 0, 8), block('b', 8, 2, 5, { crossfadeIn: S(0.02) }), block('c', 11, 2, 5, { crossfadeIn: S(0.02) })]);
  const center = hitTest({ recipe: surrounded, lanes: timelineLanes(surrounded), x: 47.5, y: WAVE_Y, ppf: 5 / R });
  assert.deepEqual([center.kind, center.zone, center.block.id], ['block', 'body', 'b'], 'onde accessible entre deux enchaînés');
});
const LINE_Y = L.lineY(L.levelFrame({ top: 26, laneHeight: 56, compact: false }), 0);

// a : entrée 1 s, sortie 0,5 s ; c | d jointifs, enchaîné de 1 s en 10 s (d a 2 s de marge avant la coupe).
const mixed = () => recipeOf([
  block('a', 1, 0, 4, { fadeIn: S(1), fadeOut: S(0.5) }), block('c', 6, 0, 4), block('d', 10, 2, 5, { crossfadeIn: S(1) }),
]);
const hitOf = (recipe) => {
  const lanes = timelineLanes(recipe);
  return (x, y) => hitTest({ recipe, lanes, x, y, ppf });
};

test('zones : entrée et sortie au bord du bloc sur leur durée, enchaîné centré sur la jonction, sous le bandeau', () => {
  const zones = L.fadeZones(timelineLanes(mixed()), { pixelsPerSecond: PPS });
  const by = Object.fromEntries(zones.map((zone) => [`${zone.ref.kind}:${zone.ref.block}`, zone]));
  assert.deepEqual(Object.keys(by).sort(), ['cross:d', 'in:a', 'out:a']);
  assert.deepEqual([by['in:a'].x0, by['in:a'].x1, by['in:a'].edges], [100, 200, [{ x: 200, side: 1 }]]);
  assert.deepEqual([by['out:a'].x0, by['out:a'].x1, by['out:a'].edges], [450, 500, [{ x: 450, side: -1 }]]);
  assert.deepEqual([by['cross:d'].x0, by['cross:d'].x1, by['cross:d'].edges.map((e) => e.x)], [950, 1050, [950, 1050]]);
  assert.deepEqual([by['in:a'].y0, by['in:a'].y1], [46, 77], 'hauteur d’onde : le bandeau reste au bloc');
  // Un fondu très court reste attrapable : 20 px au moins (enchaîné : 16 px de chaque côté si la place existe).
  const tiny = L.fadeZones(timelineLanes(recipeOf([block('a', 0, 0, 4, { fadeIn: S(0.05) }), block('b', 4, 2, 6, { crossfadeIn: S(0.02) })])), { pixelsPerSecond: PPS });
  assert.equal(tiny[0].x1 - tiny[0].x0, L.FADE_ZONE_MIN_PX);
  assert.equal(tiny[1].x1 - tiny[1].x0, 2 * L.CROSS_ZONE_HALF_MIN_PX);
});

test('priorités : zone d’enchaîné > rognage > bord libre > poignée de création > ligne de gain > zone de fondu > corps', () => {
  const hit = hitOf(mixed());
  // Enchaîné : sa zone prime sur les bords de la jonction, qui rognent encore dans le bandeau.
  assert.deepEqual([hit(1000, WAVE_Y).kind, hit(1000, WAVE_Y).fade, hit(1000, WAVE_Y).part], ['fade', { kind: 'cross', block: 'd' }, 'body']);
  assert.equal(hit(1000, STRIP_Y).kind, 'block');
  assert.ok(['L', 'R'].includes(hit(1000, STRIP_Y).zone), 'bandeau : un bord de la jonction rogne');
  assert.deepEqual([hit(1050, WAVE_Y).part, hit(1050, WAVE_Y).side], ['edge', 1]);
  assert.deepEqual([hit(951, WAVE_Y).part, hit(951, WAVE_Y).side], ['edge', -1]);
  // Fondu simple : le bord du bloc rogne d'abord, puis le bord libre de la zone, puis la zone.
  assert.deepEqual([hit(101, WAVE_Y).kind, hit(101, WAVE_Y).zone], ['block', 'L']);
  assert.deepEqual([hit(198, WAVE_Y).kind, hit(198, WAVE_Y).part, hit(198, WAVE_Y).fade.kind], ['fade', 'edge', 'in']);
  assert.deepEqual([hit(150, WAVE_Y).kind, hit(150, WAVE_Y).part], ['fade', 'body']);
  assert.deepEqual([hit(150, LINE_Y).kind, hit(150, LINE_Y).part], ['fade', 'body'], 'la ligne y est en pente : la zone');
  assert.deepEqual([hit(470, WAVE_Y).fade, hit(470, WAVE_Y).part], [{ kind: 'out', block: 'a' }, 'body']);
  // Bandeau : toujours le bloc (déplacer).
  assert.deepEqual([hit(150, STRIP_Y).kind, hit(150, STRIP_Y).zone, hit(150, STRIP_Y).level], ['block', 'body', null]);
  // Ligne de gain sur sa partie plate ; corps ailleurs.
  assert.equal(hit(300, LINE_Y).level, 'gain');
  assert.deepEqual([hit(300, WAVE_Y).kind, hit(300, WAVE_Y).level], ['block', null]);
  // Poignée de création sur un bord sans fondu (c) ; jamais sur un bord qui porte un enchaîné.
  assert.equal(hit(610, LINE_Y).level, 'fadeIn');
  assert.equal(hit(1290, LINE_Y).level, 'fadeOut');
  const frame = L.levelFrame({ top: 26, laneHeight: 56, compact: false });
  const c = mixed().tracks[0].blocks[1];
  assert.equal(L.levelZone({ x: 990, y: LINE_Y, x0: 600, x1: 1000, block: c, frame, laneHeight: 56, compact: false, ppf, blocked: { in: false, out: true } }), 'gain', 'bord enchaîné : pas de poignée, la ligne');
  assert.equal(L.levelZone({ x: 990, y: LINE_Y, x0: 600, x1: 1000, block: c, frame, laneHeight: 56, compact: false, ppf }), 'fadeOut');
});

test('priorités : le bord bas de piste (D7, ±3 px) est sous le bas des blocs', () => {
  const recipe = mixed();
  const lanes = timelineLanes(recipe);
  // Bloc dessiné jusqu'à 79 ; bande du bord bas : 79..85 (une bande DOM posée sur le canevas, qui la reçoit d'abord).
  for (const y of [79, 82, 85]) assert.equal(edgeAt(lanes, y), 0, `bord bas à y=${y}`);
  assert.equal(edgeAt(lanes, 77), -1, 'dans l’onde : pas de bord bas');
  assert.equal(hitTest({ recipe, lanes, x: 150, y: 77, ppf }).kind, 'fade', 'bas de l’onde : la zone de fondu');
});

test('durée tirée par le bord libre : relative, mêmes bornes que la poignée ; enchaîné centré, borné par le moteur', () => {
  const a = mixed().tracks[0].blocks[0];
  const max = L.fadeMaxFrames(a, 'in');
  assert.equal(max, S(3.5), 'longueur du bloc moins la sortie');
  assert.equal(L.fadeEdgeFrames({ kind: 'in', origin: S(1), dxPx: 50, ppf, max }), S(1.5));
  assert.equal(L.fadeEdgeFrames({ kind: 'in', origin: S(1), dxPx: -500, ppf, max }), 0, 'jusqu’à zéro = retirer');
  assert.equal(L.fadeEdgeFrames({ kind: 'in', origin: S(1), dxPx: 5000, ppf, max }), max);
  assert.equal(L.fadeEdgeFrames({ kind: 'out', origin: S(0.5), dxPx: -50, ppf, max: L.fadeMaxFrames(a, 'out') }), S(1), 'sortie : vers la gauche');
  assert.equal(L.fadeEdgeFrames({ kind: 'cross', origin: S(1), dxPx: 25, ppf, max: S(3), side: 1 }), S(1.5));
  assert.equal(L.fadeEdgeFrames({ kind: 'cross', origin: S(1), dxPx: 25, ppf, max: S(3), side: -1 }), S(0.5));
  assert.equal(L.fadeEdgeFrames({ kind: 'cross', origin: S(1), dxPx: 999, ppf, max: S(3), side: 1 }), S(3), 'cap du moteur');
});

test('menus : fondu (Durée 0,5 / 1 / 2 s cochée, Retirer avec Suppr) et jonction (grisée avec le refus sans marge)', () => {
  const t = (key, params = {}) => (params.value ? `${key}:${params.value}` : key);
  const keys = { audioDeleteBlock: 'Suppr' };
  const items = fadeMenu({ t, keys, kind: 'in', frames: S(1), rate: R, decimal: ',' });
  assert.deepEqual(items.map((item) => item.head ?? item.action ?? 'sep'), ['workshop:menu.fade.duration.in', 'fadeDuration', 'fadeDuration', 'fadeDuration', 'sep', 'fadeRemove']);
  assert.deepEqual(items.filter((item) => item.action === 'fadeDuration').map((item) => [item.label, item.key]), [
    ['workshop:menu.fade.seconds:0,5', undefined], ['workshop:menu.fade.seconds:1', '✓'], ['workshop:menu.fade.seconds:2', undefined],
  ]);
  assert.deepEqual(items.at(-1), { action: 'fadeRemove', label: 'workshop:menu.fade.remove', key: 'Suppr' });
  assert.equal(fadeMenu({ t, keys, kind: 'cross', frames: S(2), rate: R })[0].head, 'workshop:menu.fade.duration.cross');
  assert.equal(fadeMenu({ t, keys, kind: 'out', frames: S(2), rate: R, decimal: '.' })[1].label, 'workshop:menu.fade.seconds:0.5');
  const blocked = junctionMenu({ t, cap: 0 });
  assert.equal(blocked[0].head, 'workshop:bar.crossfade');
  assert.deepEqual(blocked.slice(1).map((item) => [item.seconds, item.disabled]), [[0.5, true], [1, true], [2, true]]);
  assert.equal(blocked[1].sub, 'workshop:refusal.noCrossfadeMargin');
  assert.ok(junctionMenu({ t, cap: S(3) }).slice(1).every((item) => !item.disabled && !item.sub));
  assert.ok(junctionMenu({ t, cap: null }).slice(1).every((item) => !item.disabled), 'limite inconnue : le moteur tranchera');
});

test('jonction au clic droit : deux blocs qui se touchent, à 5 px près, avec ou sans enchaîné', () => {
  const recipe = recipeOf([block('a', 0, 0, 2), block('b', 2, 0, 2), block('c', 5, 0, 2), block('d', 7, 2, 4, { crossfadeIn: S(1) })]);
  const lanes = timelineLanes(recipe);
  const at = (x, y = WAVE_Y) => junctionAt({ recipe, lanes, x, y, ppf });
  assert.deepEqual(at(203), { track: 'track-1', block: 'b', laneIndex: 0, crossfade: 0 });
  assert.equal(at(206), null, 'au-delà de 5 px');
  assert.equal(at(400), null, 'b et c ne se touchent pas');
  assert.deepEqual(at(700, STRIP_Y), { track: 'track-1', block: 'd', laneIndex: 0, crossfade: S(1) });
  assert.equal(at(203, 10), null, 'sur la règle : rien');
});

test('suit son bloc : déplacement (aperçu et autre piste), coupe S, collage, annulation', () => {
  const recipe = mixed();
  const lanes = timelineLanes(recipe);
  // Aperçu d'un déplacement : la zone suit le bloc.
  const moved = previewLanes(lanes, { moves: [{ id: 'a', laneIndex: 0, at: S(2) }] }, R);
  const zoneIn = L.fadeZones(moved, { pixelsPerSecond: PPS }).find((zone) => zone.ref.kind === 'in');
  assert.deepEqual([zoneIn.x0, zoneIn.x1], [200, 300]);
  // Bloc passé sur la piste 2 (recette du moteur) : la sélection du fondu le suit, avec sa nouvelle piste.
  const other = recipeOf([block('c', 6, 0, 4)], [block('a', 1, 0, 4, { fadeIn: S(1) })]);
  assert.deepEqual(L.resolveFade(other, { kind: 'in', block: 'a' })?.track, 'track-2');
  assert.equal(L.fadeZones(timelineLanes(other), { pixelsPerSecond: PPS })[0].laneIndex, 1);
  // Coupe S au milieu (règle du moteur, `gestures/tests.rs` : l'entrée reste à la 1re moitié, la sortie passe à la 2de).
  const split = recipeOf([block('a', 1, 0, 2, { fadeIn: S(1) }), block('a~1', 3, 2, 4, { fadeOut: S(0.5) })]);
  const zones = L.fadeZones(timelineLanes(split), { pixelsPerSecond: PPS });
  assert.deepEqual(zones.map((zone) => [zone.ref.kind, zone.ref.block]), [['in', 'a'], ['out', 'a~1']]);
  assert.equal(L.resolveFade(split, { kind: 'out', block: 'a' }), null, 'la sortie a changé de morceau : sa sélection s’efface');
  // Collage d'un bloc copié avec ses fondus (le moteur garde entrée et sortie, retire l'enchaîné) : ses zones apparaissent.
  const pasted = recipeOf([block('a', 1, 0, 4, { fadeIn: S(1) }), block('block-1', 8, 0, 3, { fadeIn: S(1) })]);
  assert.ok(L.fadeZones(timelineLanes(pasted), { pixelsPerSecond: PPS }).some((zone) => zone.ref.block === 'block-1'));
  // Annulation : la recette d'avant revient, le fondu retiré redevient résoluble.
  assert.equal(L.resolveFade(recipeOf([block('a', 1, 0, 4)]), { kind: 'in', block: 'a' }), null);
  assert.equal(L.resolveFade(recipe, { kind: 'in', block: 'a' }).frames, S(1));
});

// ---------------------------------------------------------------------------------------------- Équivalence 3d74afa2

const BASE = JSON.parse(readFileSync(new URL('./fixtures/workshop-fade-gestures-3d74afa2.json', import.meta.url), 'utf8'));

test('équivalence : mêmes gestes moteur qu’en 3d74afa2 (valeurs relevées sur la copie, pas recalculées)', () => {
  assert.equal(BASE.rate, R);
  const { A, F, M } = BASE.recipes;
  const none = new Set();
  const fadeOf = (recipe, kind, id) => L.resolveFade(recipe, { kind, block: id });
  // Boutons ╱ ╲ ✕ (sans fondu sélectionné : la sélection de blocs, comme avant).
  assert.deepEqual(L.fadeButtonGestures(A, L.fadeButtonSelection(new Set(['a', 'c']), null), 'in'), BASE.buttons.fadeInAC);
  assert.deepEqual(L.fadeButtonGestures(A, L.fadeButtonSelection(new Set(['b']), null), 'out'), BASE.buttons.fadeOutB);
  assert.deepEqual(L.crossfadeGestures(M, new Set(['b']), undefined, L.crossfadeButtonTarget(M, new Set(['b']), null)), BASE.buttons.crossfadeSetM);
  // Fondu sélectionné : ╱ sur l'entrée de a = l'ancien retrait par le bouton ; ✕ sur l'enchaîné = l'ancien retrait.
  assert.deepEqual(L.fadeButtonGestures(F, L.fadeButtonSelection(none, fadeOf(F, 'in', 'a')), 'in'), BASE.buttons.removeFadeInA);
  assert.deepEqual(L.crossfadeGestures(F, none, undefined, L.crossfadeButtonTarget(F, none, fadeOf(F, 'cross', 'b'))), BASE.buttons.crossfadeRemoveF);
  // Suppr = l'ancien « Retirer le fondu d'entrée/de sortie » et l'ancien ✕ qui retirait.
  assert.deepEqual([L.fadeRemoveGesture(fadeOf(F, 'in', 'a'))], BASE.menuRemove.fadeIn);
  assert.deepEqual([L.fadeRemoveGesture(fadeOf(F, 'out', 'a'))], BASE.menuRemove.fadeOut);
  assert.deepEqual([L.fadeRemoveGesture(fadeOf(F, 'cross', 'b'))], BASE.buttons.crossfadeRemoveF);
  // Menu de jonction, 1 s = l'ancien clic droit « Fondu enchaîné ».
  assert.deepEqual([L.crossfadeSetGesture(A, { track: 'track-1', block: 'b' }, 1)], BASE.buttons.crossfadeExplicitA);
  // Bord libre tiré depuis le bout du fondu (là où était la poignée) jusqu'à x : même durée que l'ancienne poignée.
  const inFade = fadeOf(F, 'in', 'a');
  for (const { x, gesture } of BASE.drags.fadeIn) {
    const frames = L.fadeEdgeFrames({ kind: 'in', origin: inFade.frames, dxPx: x - 100, ppf, max: L.fadeMaxFrames(inFade.block, 'in') });
    assert.deepEqual(L.fadeSetGesture(inFade, frames), gesture, `entrée tirée jusqu’à ${x}`);
  }
  const outFade = fadeOf(F, 'out', 'a');
  for (const { x, gesture } of BASE.drags.fadeOut) {
    const frames = L.fadeEdgeFrames({ kind: 'out', origin: outFade.frames, dxPx: x - 150, ppf, max: L.fadeMaxFrames(outFade.block, 'out') });
    assert.deepEqual(L.fadeSetGesture(outFade, frames), gesture, `sortie tirée jusqu’à ${x}`);
  }
  const cross = fadeOf(BASE.recipes.MX, 'cross', 'b');
  for (const { x, gesture } of BASE.drags.crossfade) {
    const side = x >= 400 ? 1 : -1;
    const frames = L.fadeEdgeFrames({ kind: 'cross', origin: cross.frames, dxPx: x - (400 + side * 50), ppf, max: S(3), side });
    assert.deepEqual(L.fadeSetGesture(cross, frames), gesture, `enchaîné tiré jusqu’à ${x}`);
  }
});

// ---------------------------------------------------------------------------------------------- Hook : gestes à la souris

class FakeWindow extends EventTarget {}
globalThis.window = new FakeWindow();
const pointer = (type, x, y = WAVE_Y) => window.dispatchEvent(Object.assign(new Event(type), { clientX: x, clientY: y, shiftKey: false }));
const settle = () => new Promise((resolve) => setImmediate(resolve));

/**
 * Monte `useWorkshopEditing` : a | b jointifs (b a 2 s de marge), entrée de 1 s sur a ; `cap` : réponse à `crossfadeMax`
 * (`query` la remplace, ex. un appel qui échoue). `ui.setRecipe` simule une nouvelle recette rendue par le moteur.
 */
function mount({ cap = S(3), query = null, height = null, recipe = recipeOf([block('a', 0, 0, 4, { fadeIn: S(1) }), block('b', 4, 2, 6), block('c', 10, 0, 2)]) } = {}) {
  const runs = []; const notes = []; const queries = [];
  const montage = { status: 'ready', recipe, query: async (request) => { queries.push(request); return query ? query(request) : { frames: cap }; }, undo() {}, redo() {} };
  const rows = (value) => timelineLanes(value).map((lane) => height === null ? lane : { ...lane, height });
  let lanes = rows(recipe);
  const hook = runner(() => useWorkshopEditing({
    montage, lanes, run: async (gestures, after, locked, label) => { runs.push({ gestures, label }); after?.(); },
    transport: { time: 0, seek() {} }, targetIndex: 0, setTarget() {}, markIn: null, markOut: null, extent: 60, setView() {},
    notify: (text) => notes.push(text), tellFrozen: () => notes.push('workshop:message.frozen'), busy: false, isLocked: () => false, pose() {}, t: (key) => key, keys: {},
  }));
  const ui = {
    runs, notes, queries, value: null, render() { ui.value = hook.render(); hook.flush(); return ui.value; }, unmount: () => hook.unmount(),
    setRecipe(next) { montage.recipe = next; lanes = rows(next); ui.render(); ui.render(); },
  };
  ui.render();
  return ui;
}
const AT = (x, y = WAVE_Y) => ({ x, y, left: 0, top: 0, scrollLeft: 0, pixelsPerSecond: PPS, scrollY: 0 });
const press = (ui, x, y = WAVE_Y) => ui.value.canvas.onPress({ clientX: x, clientY: y, ctrlKey: false, metaKey: false, detail: 1 }, AT(x, y));

test('cutter enfoncé : curseur SVG immédiat, liseré égal à la coupe aimantée, usage unique et Échap', () => {
  const recipe = recipeOf([block('a', 0, 0, 4)]);
  recipe.markers = [S(2)];
  const ui = mount({ recipe });
  try {
    ui.value.actions.toggleCutter(); ui.render();
    assert.equal(ui.value.cutter, true);
    assert.match(ui.value.canvas.cursor, /data:image\/svg\+xml/);
    const at = { ...AT(197), shiftKey: true };
    ui.value.canvas.onHover({ ...at, shiftKey: false }); ui.render();
    assert.equal(ui.value.overlay.cutLine, 1.97);
    window.dispatchEvent(Object.assign(new Event('keydown'), { key: 'Shift', shiftKey: true })); ui.render();
    assert.equal(ui.value.overlay.cutLine, 2, 'Maj cale sur le repère à 3 pixels');
    assert.match(ui.value.canvas.cursor, /data:image\/svg\+xml/);
    ui.value.canvas.onPress({ clientX: 197, clientY: WAVE_Y, shiftKey: true }, at); ui.render();
    assert.equal(ui.value.cutter, false);
    assert.equal(ui.value.overlay, null);
    assert.equal(ui.runs.length, 1);
    assert.equal(ui.runs[0].gestures[0].at, S(2));
    ui.value.actions.toggleCutter(); ui.render();
    assert.equal(ui.value.cancel(), true); ui.render();
    assert.equal(ui.value.cutter, false);
    ui.value.actions.toggleCutter(); ui.render();
    ui.value.actions.toggleCutter(); ui.render();
    assert.equal(ui.value.cutter, false);
    assert.equal(ui.runs.length, 1, 'désactiver ne coupe rien');
  } finally { ui.unmount(); }
});

test('glisser sur un bloc : liseré avant/après et une seule étape de déplacement', () => {
  for (const [x, boundary] of [[500, 4], [700, 8]]) {
    const ui = mount({ recipe: recipeOf([block('a', 0, 0, 4), block('b', 4, 0, 4), block('c', 8, 0, 2)]) });
    try {
      press(ui, 200, STRIP_Y); pointer('pointermove', x, STRIP_Y); ui.render();
      assert.equal(ui.value.overlay.insertionLine, boundary);
      assert.equal(ui.value.lanes[0].blocks.find((b) => b.id === 'a').start, boundary);
      assert.equal(ui.value.lanes[0].blocks.find((b) => b.id === 'c').start, 12);
      pointer('pointerup', x, STRIP_Y); ui.render();
      assert.equal(ui.runs.length, 1);
      assert.equal(ui.runs[0].label, 'workshop:hist.move');
      assert.ok(!ui.runs[0].gestures.some((g) => g.kind === 'splitBlock'));
    } finally { ui.unmount(); }
  }
});

test('Ctrl+X copie plusieurs blocs puis laisse leurs vides ; Ctrl+V garde le presse-papiers et crée des copies', async () => {
  const recipe = recipeOf([block('a', 1, 0, 2), block('b', 5, 2, 4)]);
  const ui = mount({ recipe, query: (request) => ({ clip: { source: recipe.sources[0], block: { ...recipe.tracks[0].blocks.find((b) => b.id === request.id), at: 0, crossfadeIn: 0 } } }) });
  try {
    ui.value.select(['a', 'b']); ui.render();
    await ui.value.actions.cut(); ui.render();
    assert.deepEqual(ui.runs, [{ gestures: [
      { kind: 'deleteBlock', track: 'track-1', id: 'a' }, { kind: 'deleteBlock', track: 'track-1', id: 'b' },
    ], label: 'workshop:hist.cutBlocks' }]);
    assert.equal(ui.value.selection.size, 0);
    assert.equal(ui.value.hasClip, true);
    ui.setRecipe(recipeOf([]));
    ui.value.actions.paste(); ui.render();
    assert.equal(ui.runs.length, 2);
    assert.equal(ui.runs[1].label, 'workshop:hist.pasteMany');
    assert.deepEqual(ui.runs[1].gestures.map((g) => g.placement.at), [0, S(4)]);
    assert.ok(ui.runs[1].gestures.every((g) => !['a', 'b'].includes(g.id)));
    assert.equal(ui.value.hasClip, true, 'coller ne consomme pas le presse-papiers');
    ui.value.actions.paste();
    assert.equal(ui.runs.length, 3);
  } finally { ui.unmount(); }
});

test('Ctrl au dépôt : les portions écrasées sont colorées en rouge dans le dessin', () => {
  const rectangles = [];
  const context = new Proxy({ measureText: () => ({ width: 10 }), createPattern: () => 'pattern' }, {
    get(target, name) {
      return name in target ? target[name] : (...args) => {
        if (name === 'fillRect' && target.fillStyle === 'rgba(227,90,88,.38)') rectangles.push(args);
      };
    },
    set(target, name, value) { target[name] = value; return true; },
  });
  paintTimeline(context, { width: 1200, height: 150, scrollLeft: 100, pixelsPerSecond: PPS }, {
    lanes: timelineLanes(recipeOf([block('a', 4, 0, 4), block('b', 9, 0, 3)])),
    gaps: [], markIn: null, markOut: null, markers: [], time: null, active: false,
    decimal: ',', texts: { dropHere: 'x', newTrack: 'y', limit: 'z' },
    drop: { laneIndex: 0, at: 6, duration: 4, overwrite: true, label: '', covered: [{ start: 6, stop: 8 }, { start: 9, stop: 10 }] },
  });
  assert.deepEqual(rectangles, [[500, 29, 200, 50], [800, 29, 100, 50]], 'les intervalles réels, défilement compris');
});

test('piste basse : poignées dessinées, création à la souris, durée au menu et Suppr', async () => {
  const recipe = recipeOf([block('a', 1, 0, 4)]);
  const y = 37;
  const arcs = [];
  const context = new Proxy({ measureText: () => ({ width: 10 }), createPattern: () => 'pattern' }, {
    get(target, name) {
      return name in target ? target[name] : (...args) => { if (name === 'arc') arcs.push(args.slice(0, 2)); };
    },
    set(target, name, value) { target[name] = value; return true; },
  });
  paintTimeline(context, { width: 800, height: 100, scrollLeft: 0, pixelsPerSecond: PPS }, {
    lanes: timelineLanes(recipe).map((lane) => ({ ...lane, height: 32 })), peaksBySource: {},
    gaps: [], markIn: null, markOut: null, markers: [], time: null, active: false,
    decimal: ',', texts: { dropHere: 'x', newTrack: 'y', limit: 'z' },
  });
  assert.deepEqual(arcs, [[110, y], [490, y]], 'les poignées sont dessinées aux points attrapables du bandeau');
  const ui = mount({ recipe, height: 32 });
  try {
    press(ui, 110, y); pointer('pointermove', 200, y); pointer('pointerup', 200, y);
    assert.deepEqual(ui.runs.at(-1).gestures, [{ kind: 'setFade', track: 'track-1', block: 'a', side: 'in', duration: S(1) }]);
    press(ui, 490, y); pointer('pointermove', 400, y); pointer('pointerup', 400, y);
    assert.deepEqual(ui.runs.at(-1).gestures, [{ kind: 'setFade', track: 'track-1', block: 'a', side: 'out', duration: S(1) }]);
    ui.setRecipe(recipeOf([block('a', 1, 0, 4, { fadeIn: S(1) })]));
    ui.value.canvas.onContextMenu({ clientX: 150, clientY: 50 }, AT(150, 50)); ui.render();
    ui.value.runMenuAction(ui.value.menu.items.find((item) => item.seconds === 2));
    await settle();
    assert.equal(ui.runs.at(-1).gestures[0].duration, S(2));
    ui.render(); ui.value.actions.remove();
    assert.deepEqual(ui.runs.at(-1).gestures, [{ kind: 'setFade', track: 'track-1', block: 'a', side: 'in', duration: 0 }]);
  } finally { ui.unmount(); }
});

test('collage enchaîné envoyé dans un seul lot, seules les copies sont sélectionnées', async () => {
  const recipe = recipeOf([block('a', 0, 0, 4), block('b', 4, 2, 6, { crossfadeIn: S(0.5) })]);
  const ui = mount({ recipe, query: (request) => ({ clip: { source: recipe.sources[0], block: { ...recipe.tracks[0].blocks.find((b) => b.id === request.id), at: 0, crossfadeIn: 0 } } }) });
  ui.value.select(['a', 'b']); ui.render();
  await ui.value.actions.copy(); ui.render();
  ui.setRecipe(recipeOf([]));
  ui.value.actions.paste(); ui.render();
  assert.equal(ui.runs.length, 1);
  const gestures = ui.runs[0].gestures;
  assert.deepEqual(gestures.map((g) => g.kind), ['pasteBlock', 'pasteBlock', 'setCrossfade']);
  assert.equal(gestures[2].duration, S(0.5));
  assert.equal(ui.runs[0].label, 'workshop:hist.pasteMany');
  const copies = gestures.slice(0, 2).map((g) => ({ ...g.clip.block, id: g.id, at: g.placement.at }));
  ui.setRecipe(recipeOf(copies));
  assert.deepEqual([...ui.value.selection], copies.map((b) => b.id));
  ui.unmount();
});

test('glisser multiple au-delà du voisin, fantômes et Échap', () => {
  const ui = mount({ recipe: recipeOf([block('a', 1, 0, 1), block('b', 3, 0, 1), block('z', 8, 0, 1)]) });
  ui.value.select(['a', 'b']); ui.render();
  press(ui, 150); pointer('pointermove', 1150); ui.render();
  assert.deepEqual(ui.value.lanes[0].blocks.filter((b) => b.id !== 'z').map((b) => b.start), [11, 13]);
  pointer('pointerup', 1150); ui.render();
  assert.deepEqual(ui.runs[0].gestures, [{ kind: 'moveBlocks', ids: ['a', 'b'], delta: S(10) }]);
  press(ui, 150); pointer('pointermove', 1150); ui.render();
  assert.equal(ui.value.cancel(), true);
  pointer('pointerup', 1150);
  assert.equal(ui.runs.length, 1);
  ui.unmount();
});

test('copier tous les blocs, un seul lot de collage et sélection des copies (actions et menu)', async () => {
  const ui = mount({ query: () => ({ clip: { source: { path: 'a.wav' }, block: block('', 0, 0, 4) } }) });
  ui.value.select(['a', 'c']); ui.render();
  await ui.value.actions.copy(); ui.render();
  assert.equal(ui.queries.length, 2);
  ui.value.runMenuAction({ action: 'paste' }); ui.render();
  assert.equal(ui.runs.length, 1);
  assert.equal(ui.runs[0].gestures.length, 1);
  assert.equal(ui.runs[0].gestures[0].kind, 'insertPasteGroup');
  assert.equal(ui.runs[0].label, 'workshop:hist.pasteMany');
  const { entries, at } = ui.runs[0].gestures[0];
  ui.setRecipe(recipeOf(entries.map((g) => ({ ...g.clip.block, id: g.id, at: at + g.offset }))));
  assert.deepEqual([...ui.value.selection], entries.map((g) => g.id));
  ui.unmount();
});

test('collage occupé sur piste figée : actions et menu gardent le message et le libellé existants', async () => {
  for (const count of [1, 2]) {
    const recipe = recipeOf([block('a', 0, 0, 4), block('b', 4, 2, 6)]);
    recipe.tracks[0].followTime = false;
    const ui = mount({ recipe, query: (request) => ({ clip: { source: recipe.sources[0], block: { ...recipe.tracks[0].blocks.find((b) => b.id === request.id), at: 0 } } }) });
    try {
      ui.value.select(count === 1 ? ['a'] : ['a', 'b']); ui.render();
      await ui.value.actions.copy(); ui.render();
      if (count === 1) ui.value.actions.paste();
      else ui.value.runMenuAction({ action: 'paste' });
      assert.equal(ui.notes.at(-1), 'workshop:message.frozen');
      assert.equal(ui.runs.length, 1);
      assert.equal(ui.runs[0].gestures.length, 1);
      assert.equal(ui.runs[0].label, count === 1 ? 'workshop:hist.paste' : 'workshop:hist.pasteMany');
    } finally { ui.unmount(); }
  }
});

test('Resolve : diagonale contrastée et accentuée, prise à faible zoom et piste compacte', () => {
  const recipe = recipeOf([block('a', 0, 0, 4), block('b', 4, 2, 6, { crossfadeIn: S(0.001) })]);
  const lanes = timelineLanes(recipe).map((lane) => ({ ...lane, height: 32 }));
  const zone = L.fadeZones(lanes, { pixelsPerSecond: PPS })[0];
  assert.ok(zone.x1 - zone.x0 >= 32, 'zone existante élargie à 32 px');
  const strokes = [];
  const context = new Proxy({ measureText: () => ({ width: 10 }) }, {
    get(target, key) { if (key in target) return target[key]; return () => { if (key === 'stroke') strokes.push([target.strokeStyle, target.lineWidth]); }; },
  });
  assert.equal(hitTest({ recipe, lanes, x: zone.cx - 15, y: (zone.y0 + zone.y1) / 2, ppf }).kind, 'fade');
  const draw = (selFade, hoverFade = null) => {
    strokes.length = 0;
    paintTimeline(context, { width: 800, height: 200, scrollLeft: 0, pixelsPerSecond: PPS }, {
      lanes, peaksBySource: {}, gaps: [], markIn: null, markOut: null, markers: [], time: null, active: false,
      texts: {}, selection: new Set(), selFade, hoverFade, overlay: null, targetIndex: 0,
    });
    return strokes.map((s) => [...s]);
  };
  const rest = draw(null); const selected = draw(zone.ref);
  assert.ok(rest.some(([color, width]) => color === '#ddd9f2' && width === 1.5), 'diagonale au repos');
  assert.ok(selected.some(([color, width]) => color === '#b3a8ee' && width === 3), 'accent de sélection');
  assert.ok(draw(null, zone.ref).some(([color, width]) => color === '#ddd9f2' && width === 2.5), 'accent au survol');
});

test('glisser au-delà du voisin, aperçu puis dépôt ; annulation du geste par Échap', () => {
  const ui = mount({ recipe: recipeOf([block('a', 0, 0, 2), block('b', 5, 0, 1)]) });
  press(ui, 100); pointer('pointermove', 800); ui.render();
  assert.equal(ui.value.lanes[0].blocks.find((b) => b.id === 'a').start, 7);
  pointer('pointerup', 800); ui.render();
  assert.equal(ui.runs[0].gestures[0].at, S(7));
  press(ui, 100); pointer('pointermove', 800); ui.render();
  assert.equal(ui.value.cancel(), true); pointer('pointerup', 800);
  assert.equal(ui.runs.length, 1);
  ui.unmount();
});

test('menu Copier garde la sélection multiple ; collage sans piste refusé avant mutation', async () => {
  const recipe = recipeOf([block('a', 0, 0, 2)], [block('b', 3, 0, 1)]);
  const ui = mount({ recipe, query: () => ({ clip: { source: {}, block: block('', 0, 0, 1) } }) });
  ui.value.select(['a', 'b']); ui.render();
  ui.value.canvas.onContextMenu({ clientX: 100, clientY: WAVE_Y }, AT(100)); ui.render();
  ui.value.runMenuAction(ui.value.menu.items.find((item) => item.action === 'copy'));
  await new Promise((resolve) => setImmediate(resolve)); ui.render();
  assert.equal(ui.queries.length, 2);
  ui.setRecipe(recipeOf([]));
  ui.value.actions.paste();
  assert.deepEqual(ui.runs, []);
  assert.equal(ui.notes.at(-1), 'workshop:refusal.pasteTracks');
  ui.unmount();
});

test('clic sur un fondu : il est sélectionné (pas le bloc) ; Suppr le retire en une étape nommée ; Échap désélectionne', async () => {
  const ui = mount();
  ui.value.select(['b']);
  ui.render();
  press(ui, 50); pointer('pointerup', 50);
  ui.render();
  assert.deepEqual(ui.value.selFade.ref, { kind: 'in', block: 'a' });
  assert.equal(ui.value.selection.size, 0, 'la sélection de blocs est vidée');
  assert.deepEqual(ui.value.canvas.fades.selected, { kind: 'in', block: 'a' }, 'le dessin le montre');
  ui.value.actions.remove();
  await settle();
  assert.deepEqual(ui.runs, [{ gestures: [{ kind: 'setFade', track: 'track-1', block: 'a', side: 'in', duration: 0 }], label: 'workshop:hist.fadeRemove.in' }]);
  // Échap : de nouveau sélectionné, puis annulé.
  ui.render();
  press(ui, 50); pointer('pointerup', 50);
  ui.render();
  assert.equal(ui.value.cancel(), true);
  ui.render();
  assert.equal(ui.value.selFade, null);
  ui.unmount();
});

test('sélections exclusives : un bloc efface le fondu, un fondu efface les blocs et le vide ; clic ailleurs désélectionne', () => {
  const ui = mount();
  press(ui, 50); pointer('pointerup', 50);
  ui.render();
  assert.ok(ui.value.selFade);
  press(ui, 300, STRIP_Y); pointer('pointerup', 300, STRIP_Y);
  ui.render();
  assert.equal(ui.value.selFade, null);
  assert.deepEqual([...ui.value.selection], ['a']);
  press(ui, 50); pointer('pointerup', 50);
  ui.render();
  assert.equal(ui.value.selection.size, 0);
  press(ui, 800); pointer('pointerup', 800);
  ui.render();
  assert.equal(ui.value.selFade, null, 'clic dans un vide');
  ui.unmount();
});

test('bord libre tiré : une étape « fondu d’entrée » avec la nouvelle durée ; sans mouvement, rien', async () => {
  const ui = mount();
  press(ui, 100); pointer('pointermove', 150); pointer('pointerup', 150);
  await settle();
  assert.deepEqual(ui.runs, [{ gestures: [{ kind: 'setFade', track: 'track-1', block: 'a', side: 'in', duration: S(1.5) }], label: 'workshop:hist.fadeIn' }]);
  ui.render();
  press(ui, 100); pointer('pointerup', 100);
  await settle();
  assert.equal(ui.runs.length, 1, 'un clic sur le bord ne change rien');
  ui.unmount();
});

test('boutons ╱ ✕ avec un fondu sélectionné : ils agissent sur lui', async () => {
  const withCross = recipeOf([block('a', 0, 0, 4, { fadeIn: S(1) }), block('b', 4, 2, 6, { crossfadeIn: S(1) })]);
  const ui = mount({ recipe: withCross });
  press(ui, 50); pointer('pointerup', 50);
  ui.render();
  assert.equal(ui.value.canFade, true);
  ui.value.actions.fade('in');
  await settle();
  assert.deepEqual(ui.runs.at(-1).gestures, [{ kind: 'setFade', track: 'track-1', block: 'a', side: 'in', duration: 0 }]);
  press(ui, 400); pointer('pointerup', 400);
  ui.render();
  assert.deepEqual(ui.value.selFade.ref, { kind: 'cross', block: 'b' });
  assert.equal(ui.value.canCrossfade, true);
  ui.value.actions.crossfade();
  await settle();
  assert.deepEqual(ui.runs.at(-1).gestures, [{ kind: 'setCrossfade', track: 'track-1', rightBlock: 'b', duration: 0 }]);
  ui.unmount();
});

test('clic droit sur une jonction sans marge : menu grisé avec le refus ; avec marge : 2 s posées en une étape', async () => {
  const blocked = mount({ cap: 0 });
  blocked.value.canvas.onContextMenu({ clientX: 402, clientY: WAVE_Y }, AT(402));
  await settle();
  blocked.render();
  assert.equal(blocked.value.menu.items[0].head, 'workshop:bar.crossfade');
  assert.ok(blocked.value.menu.items.slice(1).every((item) => item.disabled));
  assert.equal(blocked.value.menu.items[1].sub, 'workshop:refusal.noCrossfadeMargin');
  blocked.unmount();
  const ui = mount({ cap: S(3) });
  ui.value.canvas.onContextMenu({ clientX: 398, clientY: STRIP_Y }, AT(398, STRIP_Y));
  await settle();
  ui.render();
  const two = ui.value.menu.items.find((item) => item.seconds === 2);
  assert.equal(two.disabled, false);
  ui.value.runMenuAction(two);
  await settle();
  assert.deepEqual(ui.runs, [{ gestures: [{ kind: 'setCrossfade', track: 'track-1', rightBlock: 'b', duration: S(2) }], label: 'workshop:hist.crossfade' }]);
  ui.unmount();
});

test('clic droit sur un fondu : menu du fondu, Durée 2 s puis Retirer ; le menu du bloc n’a plus de retrait', async () => {
  const ui = mount();
  ui.value.canvas.onContextMenu({ clientX: 50, clientY: WAVE_Y }, AT(50));
  ui.render();
  assert.deepEqual(ui.value.selFade.ref, { kind: 'in', block: 'a' });
  assert.equal(ui.value.menu.items[0].head, 'workshop:menu.fade.duration.in');
  ui.value.runMenuAction(ui.value.menu.items.find((item) => item.seconds === 2));
  await settle();
  assert.deepEqual(ui.runs.at(-1), { gestures: [{ kind: 'setFade', track: 'track-1', block: 'a', side: 'in', duration: S(2) }], label: 'workshop:hist.fadeIn' });
  ui.render();
  ui.value.canvas.onContextMenu({ clientX: 50, clientY: WAVE_Y }, AT(50));
  ui.render();
  ui.value.runMenuAction(ui.value.menu.items.find((item) => item.action === 'fadeRemove'));
  await settle();
  assert.equal(ui.runs.at(-1).label, 'workshop:hist.fadeRemove.in');
  ui.render();
  ui.value.canvas.onContextMenu({ clientX: 300, clientY: STRIP_Y }, AT(300, STRIP_Y));
  ui.render();
  const actions = ui.value.menu.items.map((item) => item.action).filter(Boolean);
  assert.deepEqual(actions, ['split', 'copy', 'paste', 'delete', 'fadeIn', 'fadeOut']);
  assert.equal(ui.value.menu.items.find((item) => item.action === 'fadeIn').disabled, true, 'a a déjà son entrée');
  ui.value.runMenuAction(ui.value.menu.items.find((item) => item.action === 'fadeOut'));
  await settle();
  assert.deepEqual(ui.runs.at(-1).gestures, [{ kind: 'setFade', track: 'track-1', block: 'a', side: 'out', duration: S(1) }]);
  ui.unmount();
});

// ---------------------------------------------------------------------------------------------- Ajout : onde et volume de piste

test('onde dessinée : gain du bloc + volume de piste, plafonné à ×4 ; enveloppe des fondus (maquette)', () => {
  assert.equal(waveGain(0, 0), 1);
  assert.ok(waveGain(0, -12) < 0.26 && waveGain(0, -12) > 0.25);
  assert.ok(Math.abs(waveGain(0, 6) - 10 ** (6 / 20)) < 1e-12);
  assert.equal(waveGain(12, 6), WAVE_GAIN_MAX);
  assert.equal(fadeEnvelope(0.25, { duration: 4, fadeIn: 1, fadeOut: 0.5 }), 0.25);
  assert.equal(fadeEnvelope(2, { duration: 4, fadeIn: 1, fadeOut: 0.5 }), 1);
  assert.equal(fadeEnvelope(3.75, { duration: 4, fadeIn: 1, fadeOut: 0.5 }), 0.5);

  // Dessin réel : amplitude de la colonne du milieu d'un bloc selon le volume de la piste.
  const windows = new Int16Array(2000).map((_, i) => (i % 2 ? 8192 : -8192)); // pics à 0,25
  const peaks = { windows, count: 1000, windowSeconds: 0.01 };
  const amplitude = (trackGainDb) => {
    const recipe = recipeOf([block('a', 0, 0, 4)]);
    const lanes = timelineLanes(recipe).map((lane) => ({ ...lane, gainDb: trackGainDb }));
    const lines = [];
    const context = new Proxy({ measureText: () => ({ width: 10 }), createPattern: () => 'pattern' }, {
      get(target, name) {
        if (name in target) return target[name];
        return (...args) => { if (name === 'moveTo' || name === 'lineTo') lines.push([name, ...args]); };
      },
      set(target, name, value) { target[name] = value; return true; },
    });
    paintTimeline(context, { width: 800, height: 200, scrollLeft: 0, pixelsPerSecond: PPS }, {
      lanes, peaksBySource: { 'source-1': peaks }, gaps: [], markIn: null, markOut: null, markers: [], time: null, active: false,
      decimal: ',', texts: { dropHere: 'x', newTrack: 'y', limit: 'z' }, selection: new Set(), selGap: null, overlay: null, targetIndex: 0,
    });
    // Colonne à 2 s dans l'onde (la règle a aussi un trait à 200,5 px, au-dessus).
    const index = lines.findIndex(([name, x, y]) => name === 'moveTo' && x === 200.5 && y > 44);
    return lines[index + 1][2] - lines[index][2];
  };
  const flat = amplitude(0);
  assert.ok(amplitude(-12) < flat, 'piste à −12 dB : onde plus petite');
  assert.ok(amplitude(6) > flat, 'piste à +6 dB : onde plus grande');
  assert.ok(amplitude(24) <= 31 + 1e-9, 'plafonnée à la hauteur d’onde');
});

// ---------------------------------------------------------------------------------------------- Cas limites

test('menus : chaque entrée a une clé React unique (les durées partagent leur action)', () => {
  const tt = (key) => key;
  const menus = {
    fade: fadeMenu({ t: tt, keys: {}, kind: 'in', frames: S(1), rate: R }),
    cross: fadeMenu({ t: tt, keys: {}, kind: 'cross', frames: S(1), rate: R }),
    junction: junctionMenu({ t: tt, cap: S(3) }),
    blocked: junctionMenu({ t: tt, cap: 0 }),
  };
  for (const [name, items] of Object.entries(menus)) {
    const keys = items.map((item, index) => menuItemKey(item, index));
    assert.equal(new Set(keys).size, keys.length, `menu ${name} : ${keys.join(', ')}`);
  }
  assert.match(readFileSync(new URL('../src/components/AudioWorkshop/WorkshopMenu.jsx', import.meta.url), 'utf8'), /key=\{menuItemKey\(item, index\)\}/,
    'le composant emploie cette clé');
});

test('bord d’un enchaîné tiré quand la limite du moteur est inconnue : on raccourcit, on n’allonge pas, jamais de retrait', async () => {
  const withCross = () => recipeOf([block('a', 0, 0, 4), block('b', 4, 2, 6, { crossfadeIn: S(1) })]);
  for (const query of [() => { throw new Error('ipc'); }, () => ({ frames: Number.NaN })]) {
    const ui = mount({ recipe: withCross(), query });
    // Zone de l'enchaîné : 350..450 ; bord droit à 450.
    press(ui, 450); await settle();
    pointer('pointermove', 451); pointer('pointerup', 451);
    await settle();
    assert.deepEqual(ui.runs, [], 'tiré d’1 px vers l’extérieur : la durée posée reste la borne, rien ne change');
    ui.render();
    press(ui, 450); await settle();
    pointer('pointermove', 440); pointer('pointerup', 440);
    await settle();
    assert.deepEqual(ui.runs, [{ gestures: [{ kind: 'setCrossfade', track: 'track-1', rightBlock: 'b', duration: S(0.8) }], label: 'workshop:hist.crossfade' }]);
    ui.unmount();
  }
});

test('bord libre tiré jusqu’à 0 : l’étape s’appelle « Retrait du fondu », comme Suppr', async () => {
  const ui = mount();
  press(ui, 100); pointer('pointermove', -50); pointer('pointerup', -50);
  await settle();
  assert.deepEqual(ui.runs, [{ gestures: [{ kind: 'setFade', track: 'track-1', block: 'a', side: 'in', duration: 0 }], label: 'workshop:hist.fadeRemove.in' }]);
  ui.unmount();
});

test('un fondu sélectionné qui disparaît de la recette n’est pas resélectionné quand il revient', () => {
  const withFade = recipeOf([block('a', 0, 0, 4, { fadeIn: S(1) }), block('b', 4, 2, 6)]);
  const ui = mount({ recipe: withFade });
  press(ui, 50); pointer('pointerup', 50);
  ui.render();
  assert.deepEqual(ui.value.selFade.ref, { kind: 'in', block: 'a' });
  ui.setRecipe(recipeOf([block('a', 0, 0, 4), block('b', 4, 2, 6)]));
  assert.equal(ui.value.selFade, null);
  ui.setRecipe(withFade);
  assert.equal(ui.value.selFade, null, 'reposé (bouton, Ctrl+Z) : pas de sélection sans clic');
  ui.unmount();
});

test('menu de jonction : un appui avant la réponse du moteur l’annule', async () => {
  const ui = mount();
  ui.value.canvas.onContextMenu({ clientX: 402, clientY: WAVE_Y }, AT(402));
  press(ui, 800); pointer('pointerup', 800);
  await settle();
  ui.render();
  assert.equal(ui.value.menu, null);
  ui.unmount();
});

test('« Retirer » du menu d’un fondu retire le fondu visé par le menu, même si la sélection a changé', async () => {
  const ui = mount();
  ui.value.canvas.onContextMenu({ clientX: 50, clientY: WAVE_Y }, AT(50));
  ui.render();
  const item = ui.value.menu.items.find((entry) => entry.action === 'fadeRemove');
  // Menu encore ouvert, la sélection passe au bloc b : « Retirer » vise toujours l'entrée de a, pas la sélection.
  ui.value.select(['b']);
  ui.render();
  ui.value.runMenuAction(item);
  await settle();
  assert.deepEqual(ui.runs, [{ gestures: [{ kind: 'setFade', track: 'track-1', block: 'a', side: 'in', duration: 0 }], label: 'workshop:hist.fadeRemove.in' }]);
  ui.unmount();
});

test('la forme audio reprend les deux fondus entames', () => {
  const recipe = recipeOf([block('a', 0, 0, 4, {
    fadeIn: S(2), fadeInSkip: S(1), fadeOut: S(4), fadeOutSkip: S(3),
  })]);
  const [view] = timelineLanes(recipe)[0].blocks;
  assert.equal(fadeEnvelope(0, view), 0.5);
  assert.equal(fadeEnvelope(4, view), 0.75);
});

test('portion de rampe tronquee aux deux bords', () => {
  const recipe = recipeOf([block('a', 0, 0, 0.5, { fadeIn: S(2), fadeInSkip: S(0.5) })]);
  const [view] = timelineLanes(recipe)[0].blocks;
  assert.equal(fadeEnvelope(0, view), 0.25);
  assert.equal(fadeEnvelope(0.5, view), 0.5);
});
