// Portage de la maquette de l'atelier : glisser un son vers la ligne de temps (gestes envoyés au moteur),
// panneau Médias (sons proposés, son ouvert dans la source), géométrie des pistes, silences, formats de temps.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { TIMELINE_RATE } from '../src/audio/positionClock.js';
import { emptyWorkshopRecipe, resolveSourceRange } from '../src/components/AudioWorkshop/workshopRecipe.js';
import {
  dropGestures, dropPreview, formatClock, formatSpan, laneAt, laneGeometry, mediaDropDuration, recipeSourceFor, silentGaps, sourceFromMedia, sourcePiece, targetAfterRemoval, clampPieceToSource, workshopBusyForbids,
  timelineExtent, workshopMediaItems,
} from '../src/components/AudioWorkshop/workshopTimeline.js';

const R = TIMELINE_RATE;
test('audio search folds accents and keeps contiguous matches', () => {
  const sound = { kind: 'audio', name: 'Épisode de la Sirène.mp3' };
  const items = [sound, { ...sound, kind: 'image' }, { ...sound, name: 'Episode 2.mp3' }];
  assert.deepEqual(workshopMediaItems(items, { query: ' episode DE LA sirene ' }), [sound]);
  assert.deepEqual(workshopMediaItems(items, { query: 'episode sirene' }), []);
});

const SOURCE_A = { id: 'source-1', path: 'C:/m/a.mp3', length: 10 * R };

const freeDropFixture = JSON.parse(await readFile(new URL('./fixtures/audio-workshop/free-drop.json', import.meta.url), 'utf8'));
for (const entry of freeDropFixture.cases) {
  test(`free_drop Rust / fantôme : ${entry.name}`, () => {
    const recipe = recipeWith(entry.blocks);
    recipe.timelineRate = freeDropFixture.timelineRate;
    const before = structuredClone(recipe);
    assert.deepEqual(dropPreview({ recipe, laneIndex: 0, at: entry.at / recipe.timelineRate, duration: entry.duration / recipe.timelineRate }), { at: entry.expected / recipe.timelineRate, covered: [] });
    assert.deepEqual(recipe, before, 'le calcul ne réordonne pas la recette');
  });
}

test('durée Médias : source existante, inspection exacte, métadonnées, puis 1 s si inconnue', () => {
  const recipe = recipeWith([]);
  assert.equal(mediaDropDuration(recipe, { path: SOURCE_A.path, durationSecs: 9.97 }, { length: 9 * R }), 10);
  const item = { path: 'C:/m/b.mp3', durationSecs: 5.97 };
  assert.equal(mediaDropDuration(recipe, item, { length: 6 * R }), 6);
  assert.equal(mediaDropDuration(recipe, item, null), 5.97);
  assert.equal(mediaDropDuration(recipe, { path: item.path }, null), 1);
  assert.equal(mediaDropDuration(null, { path: item.path }, { length: 6 * R }), 6);
  const occupied = recipeWith([{ id: 'a', at: 2 * R, in: 0, out: 4 * R }]);
  assert.equal(dropPreview({ recipe: occupied, laneIndex: 0, at: 1,
    duration: mediaDropDuration(occupied, { path: item.path }, { length: 6 * R }) }).at, 6,
  'un son inspecté de 6 s ne tient pas dans le vide initial de 2 s');
});

test('fantôme du dépôt : calage au bord libre le plus proche, puis à la place suivante', () => {
  const recipe = recipeWith([{ id: 'a', at: 4 * R, in: 0, out: 4 * R }, { id: 'b', at: 9 * R, in: 0, out: R }]);
  const preview = (at, duration = 2) => dropPreview({ recipe, laneIndex: 0, at, duration, overwrite: false });
  assert.deepEqual(preview(5), { at: 2, covered: [] }, 'moitié gauche : calé avant');
  assert.equal(preview(6).at, 2, 'égalité : bord gauche');
  assert.equal(preview(7).at, 10, 'moitié droite : premier vide suffisant après');
  assert.equal(preview(3, 5).at, 10, 'pas de place avant : cherche après');
  assert.equal(preview(1).at, 1, 'place libre conservée');
  assert.equal(dropPreview({ recipe, laneIndex: 1, at: 5, duration: 2 }).at, 5, 'nouvelle piste');
});

test('Ctrl au dépôt : seules les portions recouvertes sont annoncées, relâcher rend le calage', () => {
  const recipe = recipeWith([{ id: 'a', at: 4 * R, in: 0, out: 4 * R }, { id: 'b', at: 9 * R, in: 0, out: 3 * R }]);
  const args = { recipe, laneIndex: 0, at: 6, duration: 4 };
  assert.deepEqual(dropPreview({ ...args, overwrite: true }), { at: 6, covered: [{ start: 6, stop: 8 }, { start: 9, stop: 10 }] });
  assert.deepEqual(dropPreview({ ...args, overwrite: false }), { at: 0, covered: [] });
  assert.deepEqual(dropPreview({ ...args, at: 0, overwrite: true }), { at: 0, covered: [] }, 'bords jointifs : aucun écrasement');
});
function recipeWith(blocks, extraTracks = []) {
  const recipe = emptyWorkshopRecipe();
  recipe.sources = [SOURCE_A];
  recipe.tracks[0].blocks = blocks;
  recipe.tracks.push(...extraTracks);
  recipe.length = Math.max(0, ...[...blocks, ...extraTracks.flatMap((t) => t.blocks)].map((b) => b.at + b.out - b.in));
  return recipe;
}

test('glisser la plage de la source sur la piste 1 : une pose « drop » au temps lâché, trames de la source', () => {
  const recipe = recipeWith([{ id: 'block-1', sourceId: 'source-1', in: 0, out: 2 * R, at: 0 }]);
  const range = resolveSourceRange({ markIn: 1, markOut: 4, length: 10 * R });
  const gestures = dropGestures({ recipe, laneIndex: 0, source: SOURCE_A, piece: sourcePiece(range), atSeconds: 5 });
  assert.deepEqual(gestures, [{
    kind: 'place', track: 'track-1', id: 'block-2', source: SOURCE_A, sourceIn: 1 * R, sourceOut: 4 * R,
    placement: { kind: 'drop', at: 5 * R },
  }]);
});

test('Ctrl tenu au lâcher : la pose écrase ; un temps négatif est ramené à zéro', () => {
  const recipe = recipeWith([]);
  const [gesture] = dropGestures({ recipe, laneIndex: 0, source: SOURCE_A, piece: { sourceIn: 0, sourceOut: R }, atSeconds: -3, overwrite: true });
  assert.deepEqual(gesture.placement, { kind: 'overwrite', at: 0 });
  assert.equal(gesture.id, 'block-1');
});

test('lâcher dans la zone « nouvelle piste » : ajout de piste puis pose sur elle ; rien au-delà de quatre pistes', () => {
  const recipe = recipeWith([{ id: 'block-1', sourceId: 'source-1', in: 0, out: R, at: 0 }]);
  const gestures = dropGestures({ recipe, laneIndex: 1, source: SOURCE_A, piece: { sourceIn: 0, sourceOut: R }, atSeconds: 2 });
  assert.deepEqual(gestures.map((g) => g.kind), ['addTrack', 'place']);
  assert.equal(gestures[0].id, 'track-2');
  assert.equal(gestures[1].track, 'track-2');
  const full = recipeWith([], [2, 3, 4].map((n) => ({ id: `track-${n}`, gainDb: 0, followTime: true, blocks: [] })));
  assert.deepEqual(dropGestures({ recipe: full, laneIndex: 4, source: SOURCE_A, piece: { sourceIn: 0, sourceOut: R }, atSeconds: 0 }), []);
  assert.deepEqual(dropGestures({ recipe, laneIndex: -1, source: SOURCE_A, piece: { sourceIn: 0, sourceOut: R }, atSeconds: 0 }), []);
  assert.deepEqual(dropGestures({ recipe, laneIndex: 0, source: SOURCE_A, piece: null, atSeconds: 0 }), [], 'rien à prendre');
});

test('un son déjà employé par la recette garde sa source ; un nouveau son reçoit un identifiant libre', () => {
  const recipe = recipeWith([]);
  assert.deepEqual(recipeSourceFor(recipe, 'C:/m/b.mp3'), { existing: null, id: 'source-2' });
});

test('« ce qui partira » : la plage, sinon le son entier ; rien si la sortie précède l’entrée', () => {
  assert.deepEqual(sourcePiece(resolveSourceRange({ markIn: null, markOut: null, length: 10 * R })), { sourceIn: 0, sourceOut: 10 * R, frames: 10 * R, whole: true });
  assert.equal(sourcePiece(resolveSourceRange({ markIn: 5, markOut: 2, length: 10 * R })), null);
});

test('piste visée sous le pointeur : règle, pistes, zone « nouvelle piste »', () => {
  const lanes = [{ id: 'track-1', blocks: [{}] }, { id: 'track-2', blocks: [] }];
  const { rows, bottom } = laneGeometry(lanes);
  assert.deepEqual(rows.map((r) => [r.top, r.height]), [[26, 56], [82, 56]]);
  assert.equal(laneAt(lanes, 10), -1);
  assert.equal(laneAt(lanes, 30), 0);
  assert.equal(laneAt(lanes, 100), 1);
  assert.equal(laneAt(lanes, bottom + 4), 2);
  assert.equal(laneGeometry([{ id: 'track-1', blocks: [] }]).rows[0].height, 34, 'piste seule et vide : basse');
});

test('silences du fichier produit : début et trous où aucune piste ne joue, la fin n’en est pas un', () => {
  const recipe = recipeWith(
    [{ id: 'a', sourceId: 'source-1', in: 0, out: R, at: R }, { id: 'b', sourceId: 'source-1', in: 0, out: R, at: 4 * R }],
    [{ id: 'track-2', gainDb: 0, followTime: true, blocks: [{ id: 'c', sourceId: 'source-1', in: 0, out: R, at: 2 * R }] }],
  );
  assert.deepEqual(silentGaps(recipe), [{ start: 0, stop: R }, { start: 3 * R, stop: 4 * R }]);
  assert.deepEqual(silentGaps(emptyWorkshopRecipe()), []);
});

test('panneau Médias : sons seulement, filtres, étiquettes, recherche ; un son choisi s’ouvre dans la source', () => {
  const items = [
    { id: '1', path: 'C:/m/Loup.mp3', name: 'Loup.mp3', kind: 'audio', projectUsedCount: 1 },
    { id: '2', path: 'C:/m/Pluie.wav', name: 'Pluie.wav', kind: 'audio', projectUsedCount: 0 },
    { id: '3', path: 'C:/m/cover.png', name: 'cover.png', kind: 'image', projectUsedCount: 1 },
  ];
  const names = (options) => workshopMediaItems(items, options).map((item) => item.name);
  assert.deepEqual(names({}), ['Loup.mp3', 'Pluie.wav']);
  assert.deepEqual(names({ filter: 'unused' }), ['Pluie.wav']);
  assert.deepEqual(names({ filter: 'images' }), []);
  assert.deepEqual(names({ filter: 'recipe', recipes: { 'c:\\m\\loup.mp3': {} } }), ['Loup.mp3']);
  assert.deepEqual(names({ tag: 'Voix OK', mediaTags: { 'C:/m/Pluie.wav': ['Voix OK'] } }), ['Pluie.wav']);
  assert.deepEqual(names({ query: ' lou ' }), ['Loup.mp3']);
  assert.deepEqual(sourceFromMedia(items[0], { duration_secs: 12.5 }), { path: 'C:/m/Loup.mp3', name: 'Loup.mp3', durationSecs: 12.5 });
  assert.deepEqual(sourceFromMedia(items[1], null), { path: 'C:/m/Pluie.wav', name: 'Pluie.wav' });
  assert.equal(sourceFromMedia(null), null);
});

test('temps de la maquette : m:ss,d tronqué, durées m:ss avec un dixième si besoin, étendue d’une minute au moins', () => {
  assert.equal(formatClock(0), '0:00,0');
  assert.equal(formatClock(75.29), '1:15,2');
  assert.equal(formatClock(3.5, '.'), '0:03.5');
  assert.equal(formatSpan(181), '3:01');
  assert.equal(formatSpan(33.04), '0:33');
  assert.equal(formatSpan(2.5), '0:02,5');
  assert.equal(timelineExtent(0), 60);
  assert.equal(timelineExtent(100), 105);
});

test('revue : le morceau est borné à la source inspectée, la piste cible ne saute que si la retirée la précède', () => {
  assert.deepEqual(clampPieceToSource({ sourceIn: 0, sourceOut: 10 * R + 1105, frames: 10 * R + 1105 }, SOURCE_A), { sourceIn: 0, sourceOut: 10 * R, frames: 10 * R + 1105 });
  assert.equal(clampPieceToSource({ sourceIn: 0, sourceOut: 3 * R }, SOURCE_A).sourceOut, 3 * R);
  assert.equal(targetAfterRemoval(1, 2), 1, 'une piste retirée après la cible la laisse en place');
  assert.equal(targetAfterRemoval(1, 0), 0);
  assert.equal(targetAfterRemoval(1, 1), 0);
  assert.equal(targetAfterRemoval(0, 0), 0);
});

test('B3 : pendant l’écriture d’un extrait, ni changement de source ni validation', () => {
  assert.equal(workshopBusyForbids({ extractBusy: true }), true);
  assert.equal(workshopBusyForbids({ extractBusy: false }), false);
});

test('revue : deux dépôts successifs sur une recette qui a déjà reçu le premier reçoivent des identifiants de source distincts', () => {
  const recipe = recipeWith([]);
  const first = recipeSourceFor(recipe, 'C:/m/b.mp3');
  assert.equal(first.id, 'source-2');
  recipe.sources = [...recipe.sources, { id: first.id, path: 'C:/m/b.mp3', length: R }];
  assert.equal(recipeSourceFor(recipe, 'C:/m/c.mp3').id, 'source-3');
});
