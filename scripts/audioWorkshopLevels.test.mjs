// Niveaux et fondus de l'atelier : ligne de niveau (pas, bornes, sélection multiple), poignées de fondu,
// boutons ╱ ╲ ✕, volume de piste, priorités du pointeur. Le moteur applique les gestes (`gestures/tests.rs`) ; ici on
// vérifie ce que l'interface décide et envoie.
import test from 'node:test';
import assert from 'node:assert/strict';
import { TIMELINE_RATE } from '../src/audio/positionClock.js';
import { emptyWorkshopRecipe } from '../src/components/AudioWorkshop/workshopRecipe.js';
import { timelineLanes } from '../src/components/AudioWorkshop/fieldMontage.js';
import { hitTest } from '../src/components/AudioWorkshop/workshopGestures.js';
import {
  GAIN_MAX_DB, GAIN_MIN_DB, crossfadeFramesAt, crossfadeMaxQuery, crossfadeGestures, crossfadeTarget, fadeButtonGestures, fadeFramesAt, gainAtY, gainGestures,
  gainResetGestures, gainText, handlePositions, hasLevelLine, levelFrame, levelZone, lineY, snapGain, trackGainGesture,
} from '../src/components/AudioWorkshop/workshopLevels.js';

const R = TIMELINE_RATE;
const S = (n) => n * R;
const block = (id, at, from, to, extra = {}) => ({ id, sourceId: 'source-1', in: S(from), out: S(to), at: S(at), gainDb: 0, ...extra });
function recipeOf(...tracks) {
  const recipe = emptyWorkshopRecipe();
  recipe.sources = [{ id: 'source-1', path: 'C:/m/a.mp3', length: S(10) }];
  recipe.tracks = tracks.map((blocks, index) => ({ id: `track-${index + 1}`, gainDb: 0, followTime: true, blocks }));
  recipe.length = Math.max(0, ...tracks.flat().map((b) => b.at + b.out - b.in));
  return recipe;
}
const PPS = 100;
const ppf = PPS / R;
const FRAME = levelFrame({ top: 26, laneHeight: 56, compact: false });

test('échelle de la maquette : +12 dB au haut de l’onde, -24 dB aux trois quarts', () => {
  assert.equal(lineY(FRAME, 12), FRAME.waveTop);
  assert.equal(lineY(FRAME, -24), FRAME.waveTop + FRAME.span * 0.75);
  assert.equal(gainAtY(FRAME, FRAME.waveTop), 12);
});

test('piste basse : création des fondus dans le bandeau, sans ligne de gain', () => {
  const recipe = recipeOf([block('a', 1, 0, 4)]);
  for (const height of [32, 40, 42]) {
    const lanes = timelineLanes(recipe).map((lane) => ({ ...lane, height }));
    const y = 26 + 3 + 15 / 2 + 0.5;
    const hit = (x, atY = y) => hitTest({ recipe, lanes, x, y: atY, ppf });
    assert.equal(hit(110).level, 'fadeIn', `entrée à ${height} px`);
    assert.equal(hit(490).level, 'fadeOut', `sortie à ${height} px`);
    assert.equal(hit(300).level, null, 'aucun gain dans le bandeau');
    assert.equal(hit(110, 26 + height - 4).level, null, 'corps libre pour déplacer');
    assert.equal(hit(101).zone, 'L', 'bord libre pour rogner');
  }
  const frame = levelFrame({ top: 26, laneHeight: 32, compact: false });
  const args = { x: 110, y: 37, x0: 100, x1: 500, block: recipe.tracks[0].blocks[0], frame, laneHeight: 32, compact: false, ppf };
  assert.equal(levelZone({ ...args, blocked: { in: true } }), null, 'pas de poignée sur un bord enchaîné');
  assert.equal(levelZone({ ...args, block: { ...args.block, fadeIn: S(1) } }), null, 'fondu posé : son objet porte la durée et le retrait');
});

test('gain : pas de 0,5 dB, 0,1 dB avec Maj, bornes -24 / +12', () => {
  assert.equal(snapGain(1.74), 1.5);
  assert.equal(snapGain(1.76), 2);
  assert.equal(snapGain(1.74, true), 1.7);
  assert.equal(snapGain(99), GAIN_MAX_DB);
  assert.equal(snapGain(-99), GAIN_MIN_DB);
  assert.equal(gainText(2), '+2 dB');
  assert.equal(gainText(-1.5), '−1,5 dB');
  assert.equal(gainText(0), '');
});

test('la ligne de niveau est à 25 % de l\'onde à 0 dB et le gain se relit de l\'ordonnée', () => {
  const zero = lineY(FRAME, 0);
  assert.ok(Math.abs(zero - (FRAME.waveTop + FRAME.span * 0.25)) < 1e-9);
  for (const db of [-24, -6.5, 0, 3, 12]) assert.ok(Math.abs(gainAtY(FRAME, lineY(FRAME, db)) - db) < 1e-9);
  assert.ok(lineY(FRAME, 12) < zero && lineY(FRAME, -12) > zero, 'plus de gain = plus haut');
  assert.equal(hasLevelLine({ width: 23, laneHeight: 56, compact: false }), false, 'bloc trop étroit');
  assert.equal(hasLevelLine({ width: 100, laneHeight: 40, compact: false }), false, 'piste trop basse');
  assert.equal(hasLevelLine({ width: 100, laneHeight: 56, compact: false }), true);
});

test('priorités du pointeur : bords = rognage, fondu posé = sa zone, poignée = créer un fondu, ligne = gain, reste = déplacer', () => {
  const recipe = recipeOf([block('a', 1, 0, 4, { fadeIn: S(1) })]);
  const lanes = timelineLanes(recipe);
  const lineAt0 = lineY(FRAME, 0);
  const hit = (x, y) => hitTest({ recipe, lanes, x: x * PPS, y, ppf });
  assert.equal(hit(1.0, lineAt0).zone, 'L', 'sur le bord : rognage');
  // Fondus = objets attachés (changement voulu) : le bout d'un fondu posé est le bord libre de sa zone.
  assert.deepEqual([hit(2, lineAt0).kind, hit(2, lineAt0).fade, hit(2, lineAt0).part], ['fade', { kind: 'in', block: 'a' }, 'edge'], 'bord libre du fondu d\'entrée (1 s)');
  assert.equal(hit(4.9, lineAt0).level, 'fadeOut', 'poignée de sortie au repos près du bord');
  assert.equal(hit(3, lineAt0).level, 'gain');
  assert.equal(hit(3, lineAt0 + 4).level, 'gain');
  assert.equal(hit(3, lineAt0 + 15).level, null, 'loin de la ligne : déplacer');
  assert.equal(hit(3, lineAt0 + 15).zone, 'body');
  const narrow = recipeOf([block('a', 1, 0, 0.2)]);
  assert.equal(hitTest({ recipe: narrow, lanes: timelineLanes(narrow), x: 1.1 * PPS, y: lineAt0, ppf }).level, null, 'sous 24 px : pas de ligne');
  const poignees = handlePositions({ x0: 100, x1: 300, fadeInPx: 0, fadeOutPx: 0 });
  assert.deepEqual([poignees.inX, poignees.outX], [110, 290], 'un fondu nul garde une poignée attrapable');
  assert.equal(levelZone({ x: 0, y: 0, x0: 0, x1: 200, block: block('a', 0, 0, 1), frame: FRAME, laneHeight: 34, compact: true, ppf }), null);
});

test('gain d\'un bloc : un geste moteur, rien si le gain ne change pas', () => {
  const recipe = recipeOf([block('a', 0, 0, 2), block('b', 3, 0, 2, { gainDb: 1 })]);
  assert.deepEqual(gainGestures(recipe, ['a'], 'a', 2), [{ kind: 'setBlockGain', track: 'track-1', id: 'a', gainDb: 2 }]);
  assert.deepEqual(gainGestures(recipe, ['b'], 'b', 1), []);
  assert.deepEqual(gainResetGestures(recipe, ['b'], 'b'), [{ kind: 'setBlockGain', track: 'track-1', id: 'b', gainDb: 0 }], 'double clic = 0 dB');
});

test('sélection multiple : tous les blocs sélectionnés reçoivent le même écart, bornés', () => {
  const recipe = recipeOf([block('a', 0, 0, 2, { gainDb: 0 })], [block('b', 0, 0, 2, { gainDb: 10 }), block('c', 3, 0, 1, { gainDb: -3 })]);
  const gestures = gainGestures(recipe, ['a', 'b', 'c'], 'a', 3);
  assert.deepEqual(gestures.map((g) => [g.id, g.gainDb]), [['a', 3], ['b', 12], ['c', 0]], 'b est plafonné à +12 dB');
  assert.deepEqual(gainGestures(recipe, ['a', 'b'], 'a', -2).map((g) => [g.id, g.gainDb]), [['a', -2], ['b', 8]]);
  assert.deepEqual(gainGestures(recipe, [], 'c', -3), [], 'c n\'a pas bougé');
});

test('fondus : poignée tirée, boutons ╱ ╲ de 1 s sur la sélection, ✕ seulement sur une jonction', () => {
  const recipe = recipeOf([block('a', 0, 0, 2), block('b', 2, 0, 3), block('c', 6, 0, 1)]);
  assert.equal(fadeFramesAt({ side: 'in', x: 150, x0: 100, x1: 500, ppf, block: recipe.tracks[0].blocks[0] }), Math.round(50 / ppf));
  assert.equal(fadeFramesAt({ side: 'in', x: 20, x0: 100, x1: 500, ppf, block: recipe.tracks[0].blocks[0] }), 0, 'jamais négatif');
  assert.equal(fadeFramesAt({ side: 'out', x: 0, x0: 100, x1: 500, ppf, block: recipe.tracks[0].blocks[0] }), S(2), 'au plus la durée du bloc');
  assert.deepEqual(fadeButtonGestures(recipe, new Set(['a', 'c']), 'in'), [
    { kind: 'setFade', track: 'track-1', block: 'a', side: 'in', duration: S(1) },
    { kind: 'setFade', track: 'track-1', block: 'c', side: 'in', duration: S(1) },
  ]);
  assert.deepEqual(fadeButtonGestures(recipe, new Set(), 'out'), [], 'sans bloc : rien (boutons grisés)');
  const faded = recipeOf([block('a', 0, 0, 2, { fadeIn: S(1) }), block('b', 2, 0, 3, { crossfadeIn: S(0.5) })]);
  assert.deepEqual(fadeButtonGestures(faded, new Set(['a']), 'in').map((g) => g.duration), [0], 'le bouton retire un fondu déjà posé');
  assert.deepEqual(fadeButtonGestures(faded, new Set(['a', 'b']), 'in').map((g) => g.duration), [S(1), S(1)], 'un seul bloc sans fondu : on pose pour tous');
  assert.equal(crossfadeGestures(faded, new Set(['b']))[0].duration, 0, 'le ✕ retire le fondu enchaîné d’une jonction');
  assert.equal(crossfadeTarget(recipe, new Set(['a'])), null, 'a n\'a pas de voisin de gauche');
  assert.equal(crossfadeTarget(recipe, new Set(['c'])), null, 'c ne touche pas b');
  assert.deepEqual(crossfadeGestures(recipe, new Set(['b'])), [{ kind: 'setCrossfade', track: 'track-1', rightBlock: 'b', duration: S(1) }]);
});

test('✕ avec deux blocs jointifs sélectionnés : la jonction entre eux, pas celle de gauche déjà enchaînée', () => {
  // a | b | c jointifs, enchaîné déjà posé en a-b ; sélection b + c → viser b-c, ne pas retirer a-b.
  const chain = recipeOf([block('a', 0, 0, 2), block('b', 2, 0, 2, { crossfadeIn: S(0.5) }), block('c', 4, 0, 2)]);
  assert.deepEqual(crossfadeTarget(chain, new Set(['b', 'c'])), { track: 'track-1', block: 'c' });
  assert.deepEqual(crossfadeGestures(chain, new Set(['b', 'c'])), [{ kind: 'setCrossfade', track: 'track-1', rightBlock: 'c', duration: S(1) }]);
  // Un seul bloc : inchangé (jonction avec son voisin de gauche).
  assert.deepEqual(crossfadeTarget(chain, new Set(['b'])), { track: 'track-1', block: 'b' });
});

test('volume de piste : entier, borné à -24 / +6 dB', () => {
  assert.deepEqual(trackGainGesture('track-2', -3.4), { kind: 'setTrackGain', id: 'track-2', gainDb: -3 });
  assert.equal(trackGainGesture('track-1', 40).gainDb, 6);
  assert.equal(trackGainGesture('track-1', -40).gainDb, -24);
});

test('poignée du fondu enchaîné : au milieu de la jonction, centrée, bornée par la limite du moteur', () => {
  const recipe = recipeOf([block('a', 0, 0, 4), block('b', 4, 2, 5, { crossfadeIn: S(1) })]);
  const lanes = timelineLanes(recipe);
  const middle = 26 + 56 / 2;
  const hit = (x, y) => hitTest({ recipe, lanes, x: x * PPS, y, ppf });
  // Fondus = objets attachés (changement voulu) : la poignée est devenue la zone de l'enchaîné, qui prime
  // toujours sur le rognage des deux bords de la jonction.
  assert.equal(hit(4, middle).kind, 'fade', 'la zone prime sur le rognage du bord');
  assert.deepEqual(hit(4, middle).fade, { kind: 'cross', block: 'b' });
  assert.equal(hit(4, middle).block.id, 'b');
  assert.equal(hit(4, 26 + 4).kind, 'block', 'en haut du bloc : le bord rogne toujours');
  assert.equal(hit(4.8, middle).kind, 'block');
  const plain = recipeOf([block('a', 0, 0, 4), block('b', 4, 2, 5)]);
  assert.equal(hitTest({ recipe: plain, lanes: timelineLanes(plain), x: 4 * PPS, y: middle, ppf }).kind, 'block', 'sans fondu enchaîné : pas de poignée');
  const track = recipe.tracks[0];
  const b = track.blocks[1];
  assert.deepEqual(crossfadeMaxQuery(track.id, b.id), { kind: 'crossfadeMax', track: track.id, rightBlock: b.id }, 'la limite est demandée au moteur');
  // Tiré de 0,25 s à droite de la jonction : durée totale 0,5 s (le fondu reste centré), jamais au-delà du cap.
  assert.equal(crossfadeFramesAt({ x: 4 * PPS + 25, cx: 4 * PPS, ppf, cap: S(3) }), S(0.5));
  assert.equal(crossfadeFramesAt({ x: 4 * PPS - 25, cx: 4 * PPS, ppf, cap: S(3) }), S(0.5));
  assert.equal(crossfadeFramesAt({ x: 4 * PPS + 9999, cx: 4 * PPS, ppf, cap: S(3) }), S(3));
  assert.equal(crossfadeFramesAt({ x: 4 * PPS, cx: 4 * PPS, ppf, cap: S(3) }), 0, 'simple jonction');
});

// Fondus = objets attachés (changement voulu) : `menuCrossfadeTarget` (enchaîné au clic droit d'un bloc) est
// remplacé par le clic droit sur la jonction (`junctionAt`), vérifié dans `audioWorkshopFadeObjects.test.mjs`.
test('la cible explicite d’une jonction passe par le même geste que le bouton ✕', () => {
  const chain = recipeOf([block('a', 0, 0, 2), block('b', 2, 0, 2), block('c', 5, 0, 2)]);
  assert.deepEqual(crossfadeGestures(chain, new Set(['a']), undefined, { track: 'track-1', block: 'b' }),
    [{ kind: 'setCrossfade', track: 'track-1', rightBlock: 'b', duration: S(1) }]);
});
