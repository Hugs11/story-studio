// Gestes du montage de l'atelier : sélection, déplacement borné par le voisin, rognage borné par le fichier,
// aimant, poser E/W/D, couper, supprimer, refermer un vide, coller, repères, zoom, historique Ctrl+Z / Ctrl+Y.
// Le moteur Rust applique les gestes (`gestures/tests.rs` et le test de format de fil de `commands/audio_workshop`) :
// ici on vérifie ce que l'interface décide et envoie.
import test from 'node:test';
import assert from 'node:assert/strict';
import { cutPosition } from '../src/components/AudioWorkshop/workshopGestures.js';
import { TIMELINE_RATE } from '../src/audio/positionClock.js';
import { emptyWorkshopRecipe } from '../src/components/AudioWorkshop/workshopRecipe.js';
import { timelineLanes } from '../src/components/AudioWorkshop/fieldMontage.js';
import {
  EMPTY_HISTORY, closeGapGesture, copyTarget, deleteGestures, hitTest, lassoSelect, moveGestures, neighbourMarker, pasteGesture,
  planMove, planTrim, poseGesture, poseOnFrozenTrack, previewLanes, pushHistory, redoHistory, snapCandidates, snapOffset,
  splitGestures, undoHistory, voidsOf, zoomTarget,
} from '../src/components/AudioWorkshop/workshopGestures.js';

const R = TIMELINE_RATE;
const S = (n) => n * R;
const SRC = { id: 'source-1', path: 'C:/m/a.mp3', length: S(10) };
const block = (id, at, from, to) => ({ id, sourceId: 'source-1', in: S(from), out: S(to), at: S(at), gainDb: 0 });
function recipeOf(...tracks) {
  const recipe = emptyWorkshopRecipe();
  recipe.sources = [SRC];
  recipe.tracks = tracks.map((blocks, index) => ({ id: `track-${index + 1}`, gainDb: 0, followTime: true, blocks }));
  recipe.length = Math.max(0, ...tracks.flat().map((b) => b.at + b.out - b.in));
  return recipe;
}
// Pistes de 56 px sous une règle de 26 px : la piste 1 va de y = 26 à 82.
const PPS = 100; // pixels par seconde
const ppf = PPS / R;
const at = (seconds) => seconds * PPS;

test('groupe franchit un voisin, aimant et place occupée', () => {
  const recipe = recipeOf([block('a', 1, 0, 2), block('b', 3, 0, 2), block('z', 8, 0, 1)]);
  const base = { recipe, ids: ['a', 'b'], grabbed: 'a', laneIndex: 0 };
  const right = planMove({ ...base, dx: S(10) });
  assert.deepEqual(right.moves.map((m) => m.at), [S(11), S(13)]);
  assert.deepEqual(moveGestures(recipe, right), [{ kind: 'moveBlocks', ids: ['a', 'b'], delta: S(10) }]);
  assert.deepEqual(moveGestures(recipe, planMove({ ...base, dx: S(1) })), [{ kind: 'moveBlocks', ids: ['a', 'b'], delta: S(1) }], 'les anciennes positions se recouvrent : une seule validation finale');
  assert.equal(planMove({ ...base, dx: S(5) }).delta, S(3), 'place occupée : calage dans le vide initial');
  const snapped = planMove({ ...base, dx: S(9.96), snap: { candidates: [S(11)], threshold: S(0.09) } });
  assert.equal(snapped.delta, S(10));
  assert.equal(snapped.snapAt, S(11));
  const later = recipeOf([block('z', 8, 0, 1), block('a', 11, 0, 2), block('b', 13, 0, 2)]);
  assert.deepEqual(planMove({ ...base, recipe: later, dx: S(-10) }).moves.map((m) => m.at), [S(1), S(3)]);
});

test('insertion avant/après : le pointeur choisit le bord, les suivants sont poussés sans coupe', () => {
  const recipe = recipeOf([block('a', 0, 0, 2), block('b', 2, 0, 4), block('c', 6, 0, 1)]);
  for (const [pointer, boundary, pushed] of [[3, 2, ['b', 'c']], [5, 6, ['c']]]) {
    const plan = planMove({ recipe, ids: ['a'], grabbed: 'a', dx: S(4), laneIndex: 0, pointer: S(pointer) });
    assert.equal(plan.insertion, S(boundary));
    assert.deepEqual(plan.moves, [{ id: 'a', laneIndex: 0, at: S(boundary) }]);
    assert.deepEqual(plan.pushed.map((move) => move.id), pushed);
    const gestures = moveGestures(recipe, plan);
    assert.equal(gestures[0].kind, 'deleteBlock');
    assert.equal(gestures.at(-1).kind, 'pasteBlock');
    assert.equal(gestures.at(-1).placement.at, S(boundary));
    assert.deepEqual(gestures.filter((g) => g.kind === 'moveBlocks'), [
      { kind: 'moveBlocks', ids: pushed, delta: S(2) },
    ]);
    assert.ok(!gestures.some((g) => /split|trim/i.test(g.kind)), 'aucune coupe du voisin');
    assert.deepEqual(gestures.at(-1).clip.block, { ...recipe.tracks[0].blocks[0], at: 0, crossfadeIn: 0 });
  }
  assert.equal(recipe.tracks[0].blocks[1].at, S(2), 'plan pur');
});

test('insertion vers la gauche : garde les fondus du groupe et pousse les voisins ensemble', () => {
  const recipe = recipeOf([block('a', 0, 0, 2), { ...block('b', 2, 2, 4), crossfadeIn: S(.5) },
    block('c', 6, 0, 2), { ...block('d', 8, 2, 4), crossfadeIn: S(.5) }]);
  const args = { recipe, ids: ['d', 'c'], grabbed: 'c', dx: S(-5), laneIndex: 0 };
  const plan = planMove({ ...args, pointer: S(1) });
  assert.equal(plan.insertion, S(2), 'milieu exact : après');
  assert.deepEqual(plan.moves.map(({ id, at }) => [id, at]), [['d', S(4)], ['c', S(2)]]);
  const gestures = moveGestures(recipe, plan);
  assert.deepEqual(gestures.filter((g) => g.kind === 'moveBlocks'), [{ kind: 'moveBlocks', ids: ['b'], delta: S(4) }]);
  assert.deepEqual(gestures.at(-1), { kind: 'setCrossfade', track: 'track-1', rightBlock: 'd', duration: S(.5) });
  assert.deepEqual(planMove({ ...args, pointer: S(1), overwrite: true }), planMove(args), 'Ctrl garde le geste existant');
});

test('cutter : trame exacte avec défilement, même aimant que la coupe, règle exclue', () => {
  const recipe = recipeOf([block('a', 0, 0, 2), block('b', 2, 0, 4)]);
  const lanes = timelineLanes(recipe);
  const at = { x: 99, y: 60, scrollLeft: 100, pixelsPerSecond: 100, shiftKey: true };
  assert.deepEqual(cutPosition({ recipe, lanes, at }), { laneIndex: 0, frame: S(2) });
  assert.deepEqual(cutPosition({ recipe, lanes, at: { ...at, shiftKey: false } }), { laneIndex: 0, frame: S(1.99) });
  assert.equal(cutPosition({ recipe, lanes, at: { ...at, y: 10 } }), null);
});

test('changer de piste restaure tous les enchaînés internes après les déplacements', () => {
  for (const down of [true, false]) {
    const chain = [block('a', 1, 0, 2), { ...block('b', 3, 2, 4), crossfadeIn: S(0.5) },
      { ...block('c', 5, 4, 6), crossfadeIn: S(0.25) }];
    const recipe = down ? recipeOf(chain, []) : recipeOf([], chain);
    const laneIndex = down ? 1 : 0;
    const plan = planMove({ recipe, ids: ['c', 'a', 'b'], grabbed: 'a', dx: S(2), laneIndex });
    const gestures = moveGestures(recipe, plan);
    assert.deepEqual(gestures.slice(0, 3).map((g) => g.kind), ['moveBlock', 'moveBlock', 'moveBlock']);
    assert.deepEqual(gestures.slice(3), [
      { kind: 'setCrossfade', track: `track-${laneIndex + 1}`, rightBlock: 'b', duration: S(0.5) },
      { kind: 'setCrossfade', track: `track-${laneIndex + 1}`, rightBlock: 'c', duration: S(0.25) },
    ], 'enchaînés rétablis de gauche à droite, dans le même lot');
    const alone = planMove({ recipe, ids: ['b'], grabbed: 'b', dx: 0, laneIndex });
    assert.equal(moveGestures(recipe, alone).length, 1, 'sans partenaire sélectionné, aucun enchaîné recréé');
  }
});

test('collage garde les enchaînés internes et cale les pistes du groupe', async () => {
  const { copyTargets, pasteGestures } = await import('../src/components/AudioWorkshop/workshopGestures.js');
  const source = recipeOf([block('a', 1, 0, 2), { ...block('b', 3, 2, 4), crossfadeIn: S(0.5) }], [block('c', 6, 0, 1)]);
  const clips = copyTargets(source, new Set(['a', 'b', 'c'])).map((target) => ({ ...target, clip: { source: SRC,
    block: { ...source.tracks[target.laneIndex].blocks.find((b) => b.id === target.id), at: 0, crossfadeIn: 0 },
  } }));
  const gestures = pasteGestures({ recipe: recipeOf([], []), clips, laneIndex: 1, at: S(10) });
  assert.deepEqual(gestures.slice(0, 3).map((g) => [g.track, g.placement.at]), [['track-1', S(10)], ['track-1', S(12)], ['track-2', S(15)]]);
  assert.deepEqual(gestures[3], { kind: 'setCrossfade', track: 'track-1', rightBlock: gestures[1].id, duration: S(0.5) });
  assert.equal(pasteGestures({ recipe: recipeOf([]), clips, laneIndex: 0, at: 0 }), null);
  assert.equal(pasteGestures({ recipe: recipeOf([], []), clips: clips.slice(1), laneIndex: 0, at: 0 }).filter((g) => g.kind === 'setCrossfade').length, 0, 'sans le bloc gauche copié, aucun enchaîné recréé');
  const reversed = [{ ...clips[0], laneIndex: 1 }, { ...clips[2], laneIndex: 0 }];
  assert.deepEqual(pasteGestures({ recipe: recipeOf([], []), clips: reversed, laneIndex: 0, at: 0 }).map((g) => g.track), ['track-2', 'track-1']);
});

test('changement de piste du groupe, gestes sans recouvrement intermédiaire', () => {
  for (const down of [true, false]) {
    const recipe = down
      ? recipeOf([block('a', 1, 0, 2)], [block('b', 1, 0, 2)], [])
      : recipeOf([], [block('a', 1, 0, 2)], [block('b', 1, 0, 2)]);
    const plan = planMove({ recipe, ids: ['a', 'b'], grabbed: 'a', dx: 0, laneIndex: down ? 1 : 0 });
    assert.deepEqual(plan.moves.map((m) => m.laneIndex), down ? [1, 2] : [0, 1]);
    const ghosts = previewLanes(timelineLanes(recipe), plan, R);
    const current = structuredClone(recipe);
    const gestures = moveGestures(recipe, plan);
    assert.deepEqual(gestures.map((g) => g.id), down ? ['b', 'a'] : ['a', 'b']);
    for (const g of gestures) {
      const from = current.tracks.find((t) => t.id === g.track);
      const moving = from.blocks.splice(from.blocks.findIndex((b) => b.id === g.id), 1)[0];
      const dest = current.tracks.find((t) => t.id === g.destination);
      assert.ok(dest.blocks.every((b) => g.at + moving.out - moving.in <= b.at || b.at + b.out - b.in <= g.at), 'chaque geste a une destination libre');
      dest.blocks.push({ ...moving, at: g.at });
    }
    assert.deepEqual(timelineLanes(current).map((l) => l.blocks.map((b) => [b.id, b.start])), ghosts.map((l) => l.blocks.map((b) => [b.id, b.start])));
  }
  const crowded = recipeOf([block('a', 0, 0, 2), block('b', 3, 0, 2)], [block('z', 0, 0, 10)]);
  assert.equal(planMove({ recipe: crowded, ids: ['a', 'b'], grabbed: 'a', dx: S(1), laneIndex: 1 }).delta, S(10));
});

test('saut avant/arrière du voisin, fantôme et geste à la même position libre', () => {
  const recipe = recipeOf([block('a', 0, 0, 2), block('b', 5, 0, 1), block('c', 9, 0, 2)]);
  for (const [id, dx, expected] of [['a', 7, 7], ['c', -7, 2]]) {
    const plan = planMove({ recipe, ids: [id], grabbed: id, dx: S(dx), laneIndex: 0 });
    assert.equal(plan.moves[0].at, S(expected));
    assert.equal(moveGestures(recipe, plan)[0].at, S(expected));
    assert.equal(previewLanes(timelineLanes(recipe), plan, R)[0].blocks.find((b) => b.id === id).start, expected);
  }
});

test('collage groupé, espaces et pistes relatives, place occupée et piste absente', async () => {
  const { copyTargets, pasteGestures } = await import('../src/components/AudioWorkshop/workshopGestures.js');
  const recipe = recipeOf([block('a', 1, 0, 2)], [], [block('b', 4, 0, 1)]);
  const targets = copyTargets(recipe, new Set(['b', 'a']));
  assert.deepEqual(targets.map(({ id, at, laneIndex }) => [id, at, laneIndex]), [['a', S(1), 0], ['b', S(4), 2]]);
  const clips = targets.map((target) => ({ ...target, clip: { source: SRC, block: recipe.tracks[target.laneIndex].blocks[0] } }));
  const pasted = pasteGestures({ recipe, laneIndex: 0, clips, at: S(6) });
  assert.deepEqual(pasted.map((g) => [g.track, g.placement.at]), [['track-1', S(6)], ['track-3', S(9)]]);
  assert.equal(new Set(pasted.map((g) => g.id)).size, 2);
  assert.deepEqual(pasteGestures({ recipe, laneIndex: 1, clips, at: S(6) }).map((g) => g.track), ['track-1', 'track-3'], 'le groupe remonte pour rentrer');
  const occupied = recipeOf([block('x', 6, 0, 2)], [], []);
  const shifted = pasteGestures({ recipe: occupied, laneIndex: 0, clips, at: S(7.5) });
  assert.equal(shifted.length, 1, 'une seule mutation moteur');
  assert.equal(shifted[0].kind, 'insertPasteGroup');
  assert.equal(shifted[0].at, S(7.5), 'inséré exactement à l’aiguille');
  assert.deepEqual(shifted[0].entries.map((g) => [g.track, g.offset]), [['track-1', 0], ['track-3', S(3)]], 'espaces et pistes conservés');
  const secondTrackOccupied = recipeOf([], [], [block('z', 10, 0, 2)]);
  const raised = pasteGestures({ recipe: secondTrackOccupied, laneIndex: 1, clips, at: S(7.5) });
  assert.equal(raised[0].kind, 'insertPasteGroup', 'la collision sur la seconde piste suffit');
  assert.deepEqual(raised[0].entries.map((entry) => entry.track), ['track-1', 'track-3'], 'recalage du groupe vers le haut aussi en insertion');
});

test('sélection au clic : un bloc, les bords en rognage, le vide, la règle, le reste de la piste', () => {
  const recipe = recipeOf([block('a', 1, 0, 2), block('b', 5, 0, 1)]);
  const lanes = timelineLanes(recipe);
  const hit = (x, y = 50) => hitTest({ recipe, lanes, x: at(x), y, ppf });
  assert.deepEqual([hit(2).kind, hit(2).zone, hit(2).block.id], ['block', 'body', 'a']);
  assert.equal(hit(1.01).zone, 'L');
  assert.equal(hit(2.99).zone, 'R');
  assert.deepEqual([hit(4).kind, hit(4).gap], ['void', { start: S(3), stop: S(5) }]);
  assert.equal(hit(3.5, 10).kind, 'ruler');
  assert.equal(hit(8).kind, 'tail');
  assert.equal(hit(2, 600).kind, 'free');
  assert.deepEqual(voidsOf(recipe.tracks[0]), [{ start: 0, stop: S(1) }, { start: S(3), stop: S(5) }]);
  assert.equal(hit(0.5).kind, 'void', 'le vide de début de piste est sélectionnable');
});

test('lasso : les blocs touchés, Ctrl garde la sélection de départ', () => {
  const recipe = recipeOf([block('a', 1, 0, 2), block('b', 5, 0, 1)], [block('c', 1, 0, 1)]);
  const lanes = timelineLanes(recipe);
  const rect = { x0: at(3.5), y0: 30, x1: at(6), y1: 200 };
  assert.deepEqual([...lassoSelect({ recipe, lanes, rect, ppf })].sort(), ['b']);
  const wide = { x0: at(0), y0: 30, x1: at(6), y1: 200 };
  assert.deepEqual([...lassoSelect({ recipe, lanes, rect: wide, ppf })].sort(), ['a', 'b', 'c']);
  assert.deepEqual([...lassoSelect({ recipe, lanes, rect: { x0: at(5.5), y0: 30, x1: at(5.8), y1: 60 }, ppf, base: new Set(['c']), add: true })].sort(), ['b', 'c']);
  // La piste 1 seule : le lasso ne touche pas la piste 2 (y de 82 à 138).
  assert.deepEqual([...lassoSelect({ recipe, lanes, rect: { x0: at(0), y0: 30, x1: at(6), y1: 60 }, ppf })].sort(), ['a', 'b']);
});

test('déplacer : le bloc franchit le voisin, se cale dans l’espace libre, change de piste', () => {
  const recipe = recipeOf([block('a', 0, 0, 2), block('b', 5, 0, 1)], [block('c', 3, 0, 4)]);
  // Vers la droite, au-delà de b : la position visée est libre.
  const plan = planMove({ recipe, ids: ['a'], grabbed: 'a', dx: S(10), laneIndex: 0 });
  assert.deepEqual(plan.moves, [{ id: 'a', laneIndex: 0, at: S(10) }]);
  assert.deepEqual(moveGestures(recipe, plan), [{ kind: 'moveBlock', track: 'track-1', id: 'a', destination: 'track-1', at: S(10) }]);
  // Vers la gauche, contre le début.
  assert.equal(planMove({ recipe, ids: ['b'], grabbed: 'b', dx: S(-1), laneIndex: 0 }).moves[0].at, S(4));
  assert.equal(planMove({ recipe, ids: ['b'], grabbed: 'b', dx: S(-9), laneIndex: 0 }).moves[0].at, S(2), 'colle à a');
  // Sur l’autre piste : la place la plus proche du pointeur, jamais sur c.
  const other = planMove({ recipe, ids: ['a'], grabbed: 'a', dx: S(5), laneIndex: 1 });
  assert.deepEqual(other.moves, [{ id: 'a', laneIndex: 1, at: S(7) }]);
  assert.deepEqual(moveGestures(recipe, other), [{ kind: 'moveBlock', track: 'track-1', id: 'a', destination: 'track-2', at: S(7) }]);
  // Immobile : aucun geste (pas d’étape d’historique).
  assert.deepEqual(moveGestures(recipe, planMove({ recipe, ids: ['a'], grabbed: 'a', dx: 0, laneIndex: 0 })), []);
});

test('déplacer une sélection : décalage horizontal commun au-delà des voisins non sélectionnés', () => {
  const recipe = recipeOf([block('a', 1, 0, 1), block('b', 3, 0, 1), block('z', 8, 0, 1)]);
  const plan = planMove({ recipe, ids: ['a', 'b'], grabbed: 'a', dx: S(9), laneIndex: 0 });
  assert.equal(plan.delta, S(9), 'le groupe franchit z vers une place libre');
  assert.deepEqual(moveGestures(recipe, plan), [{ kind: 'moveBlocks', ids: ['a', 'b'], delta: S(9) }]);
  assert.equal(planMove({ recipe, ids: ['a', 'b'], grabbed: 'a', dx: S(-5), laneIndex: 0 }).delta, S(-1), 'a s’arrête au début');
});

test('aimant (Maj) : repères, bords des autres blocs, plage et aiguille ; sinon rien', () => {
  const recipe = recipeOf([block('a', 0, 0, 2), block('b', 6, 0, 1)]);
  recipe.markers = [S(4)];
  const candidates = snapCandidates({ recipe, exclude: new Set(['b']), cursor: S(5), markIn: null, markOut: S(3) });
  assert.deepEqual([...candidates].sort((x, y) => x - y), [0, 0, S(2), S(3), S(4), S(5)].sort((x, y) => x - y));
  const threshold = Math.round(9 / ppf);
  assert.deepEqual(snapOffset([S(3.95)], candidates, threshold), { delta: S(0.05), at: S(4) });
  assert.equal(snapOffset([S(3.5)], candidates, threshold), null);
  // Déplacement de b avec l’aimant : son bord gauche vient sur le repère 4 s.
  const plan = planMove({ recipe, ids: ['b'], grabbed: 'b', dx: S(-1.97), laneIndex: 0, snap: { candidates, threshold } });
  assert.equal(plan.moves[0].at, S(4));
  assert.equal(plan.snapAt, S(4));
  // Sans Maj, la même souris ne s’aimante pas.
  assert.notEqual(planMove({ recipe, ids: ['b'], grabbed: 'b', dx: S(-1.97), laneIndex: 0 }).moves[0].at, S(4));
});

test('rogner par la fin : borné par le fichier (limite signalée) et par le voisin', () => {
  const recipe = recipeOf([block('a', 0, 0, 2), block('b', 5, 0, 10)]);
  const grow = planTrim({ recipe, id: 'a', side: 'R', dx: S(1) });
  assert.deepEqual(grow.preview, { at: 0, in: 0, out: S(3) });
  assert.deepEqual(grow.gesture, { kind: 'trimEnd', track: 'track-1', id: 'a', at: S(3) });
  assert.equal(grow.limit, null);
  assert.deepEqual(planTrim({ recipe, id: 'a', side: 'R', dx: S(20) }).preview.out, S(5), 'contre b');
  const file = planTrim({ recipe: recipeOf([block('a', 0, 0, 9)]), id: 'a', side: 'R', dx: S(5) });
  assert.equal(file.preview.out, S(10));
  assert.equal(file.limit, 'R', 'fin du fichier source hachurée');
  assert.equal(planTrim({ recipe, id: 'a', side: 'R', dx: S(-5) }).preview.out, Math.round(0.01 * R), 'durée minimale de 10 ms');
});

test('rogner par le début : allonger vers la gauche jusqu’au début du fichier ; règle B pour un bloc posé à 0:00', () => {
  const recipe = recipeOf([block('a', 4, 1, 3), block('p', 0, 0, 2)]);
  const grow = planTrim({ recipe, id: 'a', side: 'L', dx: S(-0.5) });
  assert.deepEqual(grow.preview, { at: S(3.5), in: S(0.5), out: S(3) });
  assert.deepEqual(grow.gesture, { kind: 'trimStart', track: 'track-1', id: 'a', at: S(3.5) });
  const limit = planTrim({ recipe, id: 'a', side: 'L', dx: S(-3) });
  assert.equal(limit.preview.in, 0);
  assert.equal(limit.limit, 'L');
  assert.equal(planTrim({ recipe, id: 'a', side: 'L', dx: S(-3) }).preview.at, S(3), 'jamais avant le début du fichier');
  // Règle B : le bord gauche d’un bloc à zéro suit la souris, un vide apparaît au début.
  const first = planTrim({ recipe: recipeOf([block('p', 0, 0, 4)]), id: 'p', side: 'L', dx: S(1) });
  assert.deepEqual(first.preview, { at: S(1), in: S(1), out: S(4) });
  assert.deepEqual(first.gesture, { kind: 'trimStart', track: 'track-1', id: 'p', at: S(1) });
  // Contre le bloc précédent, pas au-delà.
  const crowded = recipeOf([block('p', 0, 0, 2), block('a', 2, 3, 6)]);
  assert.equal(planTrim({ recipe: crowded, id: 'a', side: 'L', dx: S(-5) }).preview.at, S(2));
});

test('aperçu : les blocs déplacés ou rognés sont dessinés à leur place d’aperçu, la recette reste intacte', () => {
  const recipe = recipeOf([block('a', 0, 0, 2)], []);
  const lanes = timelineLanes(recipe);
  const moved = previewLanes(lanes, { moves: [{ id: 'a', laneIndex: 1, at: S(3) }] });
  assert.equal(moved[0].blocks.length, 0);
  assert.equal(moved[1].blocks[0].start, 3);
  assert.equal(lanes[0].blocks.length, 1);
  const trimmed = previewLanes(lanes, { id: 'a', trim: { at: S(1), in: S(1), out: S(2) } });
  assert.deepEqual([trimmed[0].blocks[0].start, trimmed[0].blocks[0].sourceStart, trimmed[0].blocks[0].duration], [1, 1, 1]);
  assert.equal(previewLanes(lanes, null), lanes);
});

test('poser E / W / D : fin de la piste cible, insertion et écrasement au point d’entrée ou à l’aiguille', () => {
  const recipe = recipeOf([block('a', 0, 0, 2)], []);
  const piece = { sourceIn: S(1), sourceOut: S(3) };
  const base = { recipe, laneIndex: 1, source: SRC, piece, blockId: 'block-9' };
  assert.deepEqual(poseGesture({ ...base, kind: 'E', at: S(5) }), { kind: 'place', track: 'track-2', id: 'block-9', source: SRC, sourceIn: S(1), sourceOut: S(3), placement: { kind: 'append' } });
  assert.deepEqual(poseGesture({ ...base, kind: 'W', laneIndex: 0, at: S(1.5) }).placement, { kind: 'insert', at: Math.round(S(1.5)) });
  assert.deepEqual(poseGesture({ ...base, kind: 'D', at: S(4) }).placement, { kind: 'overwrite', at: S(4) });
  assert.equal(poseGesture({ ...base, kind: 'E', piece: null }), null);
  assert.equal(poseGesture({ ...base, kind: 'E', laneIndex: 7 }), null);
  recipe.tracks[1].followTime = false;
  assert.equal(poseOnFrozenTrack(recipe, 1, 'W'), true, 'W sur une piste figée agit comme D : l’interface le dit');
  assert.equal(poseOnFrozenTrack(recipe, 1, 'D'), false);
});

test('couper au curseur : les blocs sélectionnés sous l’aiguille, sinon la piste cible', () => {
  const recipe = recipeOf([block('a', 0, 0, 4)], [block('c', 1, 0, 2), block('d', 5, 0, 1)]);
  assert.deepEqual(splitGestures({ recipe, selection: new Set(), laneIndex: 0, cursor: S(2) }), [{ kind: 'splitAt', track: 'track-1', at: S(2) }]);
  assert.deepEqual(splitGestures({ recipe, selection: new Set(['c']), laneIndex: 0, cursor: S(1.5) }), [{ kind: 'splitAt', track: 'track-2', at: S(1.5) }]);
  assert.deepEqual(splitGestures({ recipe, selection: new Set(['a', 'c']), laneIndex: 0, cursor: S(1.5) }).map((g) => g.track), ['track-1', 'track-2']);
  assert.deepEqual(splitGestures({ recipe, selection: new Set(['d']), laneIndex: 0, cursor: S(1.5) }), []);
  assert.deepEqual(splitGestures({ recipe, selection: new Set(), laneIndex: 1, cursor: S(3) }), []);
});

test('Suppr laisse un vide ; clic dans un vide + Suppr le referme (la suite de cette piste recule)', () => {
  const recipe = recipeOf([block('a', 0, 0, 2), block('b', 3, 0, 1)], [block('c', 3, 0, 1)]);
  assert.deepEqual(deleteGestures(recipe, new Set(['a', 'c', 'inconnu'])), [
    { kind: 'deleteBlock', track: 'track-1', id: 'a' }, { kind: 'deleteBlock', track: 'track-2', id: 'c' },
  ]);
  const gap = voidsOf(recipe.tracks[0])[0];
  assert.deepEqual(gap, { start: S(2), stop: S(3) });
  assert.deepEqual(closeGapGesture(recipe, 0, gap), { kind: 'closeGap', track: 'track-1', at: S(2) });
  assert.equal(closeGapGesture(recipe, 5, gap), null);
});

test('copier / coller : un bloc, libre inchangé et occupé inséré exactement à l’aiguille', () => {
  const recipe = recipeOf([block('a', 0, 0, 2), block('b', 3, 1, 2)]);
  assert.deepEqual(copyTarget(recipe, new Set(['b', 'a'])), { track: 'track-1', id: 'a' }, 'le premier dans le temps');
  assert.equal(copyTarget(recipe, new Set()), null);
  const clip = { source: SRC, block: { id: '', sourceId: 'source-1', in: 0, out: S(2), at: 0, gainDb: 0, fadeIn: 0, fadeOut: 0, crossfadeIn: 0 } };
  assert.deepEqual(pasteGesture({ recipe, laneIndex: 0, clip, at: S(6) }), {
    kind: 'pasteBlock', track: 'track-1', id: 'block-1', clip, placement: { kind: 'drop', at: S(6) },
  });
  assert.equal(pasteGesture({ recipe, laneIndex: 0, clip: null, at: 0 }), null);
  for (const at of [0, S(1), S(2)]) {
    const gesture = pasteGesture({ recipe, laneIndex: 0, clip, at });
    assert.deepEqual(gesture.placement, { kind: 'insert', at }, 'le bloc entier doit tenir, même dans un vide trop court');
  }
  recipe.tracks[0].followTime = false;
  assert.equal(pasteGesture({ recipe, laneIndex: 0, clip, at: S(1) }).placement.kind, 'insert', 'le moteur applique W = D sur piste figée');
});

test('repères et zoom : repère voisin, plage, sélection, sinon tout voir', () => {
  assert.equal(neighbourMarker([S(1), S(3)], S(2), 1), S(3));
  assert.equal(neighbourMarker([S(1), S(3)], S(2), -1), S(1));
  assert.equal(neighbourMarker([S(1)], S(2), 1), null);
  const recipe = recipeOf([block('a', 1, 0, 2), block('b', 5, 0, 1)]);
  assert.deepEqual(zoomTarget({ recipe, markIn: 2, markOut: 4, selection: new Set(['a']) }), { from: 2, to: 4 });
  assert.deepEqual(zoomTarget({ recipe, markIn: null, markOut: null, selection: new Set(['a', 'b']) }), { from: 1, to: 6 });
  assert.equal(zoomTarget({ recipe, markIn: null, markOut: null, selection: new Set() }), null);
});

test('historique de la séance : Ctrl+Z restitue l’état d’avant, Ctrl+Y le rétablit, un nouveau geste vide le rétablissable', () => {
  let history = EMPTY_HISTORY;
  assert.equal(undoHistory(history, 's0'), null);
  history = pushHistory(history, { label: 'Ajout', state: 's0' });
  history = pushHistory(history, { label: 'Coupe du bloc', state: 's1' });
  const undone = undoHistory(history, 's2');
  assert.deepEqual([undone.restore, undone.label], ['s1', 'Coupe du bloc']);
  const redone = redoHistory(undone.history, 's1');
  assert.deepEqual([redone.restore, redone.label], ['s2', 'Coupe du bloc']);
  assert.deepEqual(redone.history.past.map((entry) => entry.label), ['Ajout', 'Coupe du bloc']);
  assert.equal(redoHistory(redone.history, 's2'), null);
  const branched = pushHistory(undone.history, { label: 'Autre', state: 's1' });
  assert.equal(branched.future.length, 0);
  assert.deepEqual(undoHistory(undoHistory(history, 's2').history, 's1').restore, 's0');
  assert.equal(history.past.length, 2, 'l’original est intact');
});
