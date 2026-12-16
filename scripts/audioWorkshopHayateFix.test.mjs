// Corrections du parcours Hayate joué dans l'atelier (défauts D1 à D13).
import test from 'node:test';
import assert from 'node:assert/strict';
import { TIMELINE_RATE } from '../src/audio/positionClock.js';
import { emptyWorkshopRecipe } from '../src/components/AudioWorkshop/workshopRecipe.js';
import { timelineLanes } from '../src/components/AudioWorkshop/fieldMontage.js';
import { fadeBlockedByCrossfade } from '../src/components/AudioWorkshop/workshopLevels.js';
import { paintTimeline } from '../src/components/AudioWorkshop/workshopPaint.js';
import { RULER_HEIGHT } from '../src/components/AudioWorkshop/workshopTimeline.js';

globalThis.document ??= { createElement: () => ({ getContext: () => new Proxy({}, { get: () => () => {}, set: () => true }) }) };

const R = TIMELINE_RATE;
const S = (n) => n * R;
const block = (id, at, from, to, extra = {}) => ({ id, sourceId: 'source-1', in: S(from), out: S(to), at: S(at), gainDb: 0, ...extra });
function recipeOf(blocks) {
  const recipe = emptyWorkshopRecipe();
  recipe.sources = [{ id: 'source-1', path: 'C:/m/a.mp3', length: S(20) }];
  recipe.tracks = [{ id: 'track-1', gainDb: 0, followTime: true, blocks }];
  recipe.length = Math.max(...blocks.map((b) => b.at + b.out - b.in));
  return recipe;
}

/** Contexte 2D qui enregistre les appels de dessin utiles. */
function recorder(measureText = () => ({ width: 10 })) {
  const calls = [];
  const context = new Proxy({ measureText, createPattern: () => 'pattern' }, {
    get(target, name) {
      if (name in target) return target[name];
      return (...args) => { calls.push({ name, args, style: context.fillStyle }); };
    },
    set(target, name, value) { target[name] = value; return true; },
  });
  return { context, calls };
}
const TEXTS = { dropHere: 'x', newTrack: 'y', limit: 'fin du fichier source' };
const paint = (recipe, extra = {}, measureText) => {
  const { context, calls } = recorder(measureText);
  paintTimeline(context, { width: 800, height: 200, scrollLeft: 0, pixelsPerSecond: 40 }, {
    lanes: timelineLanes(recipe), peaksBySource: {}, gaps: [], markIn: null, markOut: null, markers: [], time: 0, active: false,
    decimal: ',', texts: TEXTS, selection: new Set(), selGap: null, overlay: null, targetIndex: 0, ...extra,
  });
  return calls;
};

test('D1 : la diagonale du fondu enchaîné est dessinée autour de la jonction, sous le bandeau, hors du clip des blocs', () => {
  const recipe = recipeOf([block('a', 0, 0, 10), block('b', 10, 2, 12, { crossfadeIn: S(1) })]);
  const calls = paint(recipe);
  const xs = calls.filter((c) => ['moveTo', 'lineTo'].includes(c.name) && c.args[1] > RULER_HEIGHT + 18);
  const cross = xs.filter((c) => Math.abs(c.args[0] - 10 * 40) <= 21);
  assert.ok(cross.some((c) => c.args[0] < 10 * 40), 'la moitié gauche de la diagonale (côté bloc voisin) est dessinée');
  assert.ok(cross.some((c) => c.args[0] > 10 * 40), 'la moitié droite aussi');
  // Aucun clip actif au moment du tracé n'exclut une extrémité (l'ancien code le traçait dans le clip du bloc b).
  for (const point of cross) {
    const clips = activeClipsAt(calls, calls.indexOf(point));
    for (const [x, , w] of clips) assert.ok(point.args[0] >= x && point.args[0] <= x + w, `extrémité x=${point.args[0]} hors du clip [${x}, ${x + w}]`);
  }
});

test('Resolve : un long enchaîné occupe sa durée réelle, avec assez de place pour le libellé', () => {
  const recipe = recipeOf([block('a', 0, 0, 10), block('b', 10, 2, 12, { crossfadeIn: S(6) })]);
  const xs = paint(recipe).filter((c) => ['moveTo', 'lineTo'].includes(c.name) && c.args[1] > RULER_HEIGHT + 18 && Math.abs(c.args[0] - 400) <= 200).map((c) => c.args[0]);
  assert.ok(xs.length >= 2);
  assert.equal(Math.max(...xs) - Math.min(...xs), 240, '6 secondes à 40 px/s');
});

test('Resolve : rectangle arrondi, une diagonale, triangles et libellés selon la place, couleurs du thème', () => {
  const colors = { text: '#123456', acc: '#abcdef' };
  const texts = { ...TEXTS, fade: 'Fondu', crossfade: 'Fondu enchaîné' };
  const recipe = recipeOf([block('a', 0, 0, 10, { fadeIn: S(2) }),
    block('b', 10, 2, 12, { crossfadeIn: S(6), fadeOut: S(2) })]);
  const calls = paint(recipe, { texts, fadeColors: colors });
  const rounded = calls.findIndex((c) => c.name === 'roundRect');
  assert.ok(rounded >= 0);
  assert.equal(calls[rounded].args[2], 240);
  assert.equal(calls[rounded].style, colors.text);
  const cross = calls.slice(rounded, calls.findIndex((c, i) => i > rounded && c.name === 'restore'));
  assert.deepEqual(cross.filter((c) => ['moveTo', 'lineTo'].includes(c.name)).map((c) => c.name), ['moveTo', 'lineTo'], 'une seule diagonale, aucune croix');
  assert.equal(calls.filter((c, i) => c.name === 'closePath' && calls[i - 3]?.name === 'moveTo' && calls[i - 3].args[1] > RULER_HEIGHT + 18).length, 2, 'deux triangles sous le bandeau');
  assert.equal(calls.filter((c) => c.name === 'fillText' && c.args[0] === 'Fondu').length, 2);
  assert.equal(cross.find((c) => c.name === 'fillText').args[0], 'Fondu enchaîné');
  const selected = paint(recipe, { texts, fadeColors: colors, selFade: { kind: 'cross', block: 'b' } });
  assert.equal(selected.find((c) => c.name === 'fillText' && c.args[0] === texts.crossfade).style, colors.acc);
  const narrow = paint(recipeOf([block('a', 0, 0, 10), block('b', 10, 2, 12, { crossfadeIn: S(.05) })]), {
    texts,
  }, (text) => ({ width: String(text).length * 6 }));
  assert.ok(narrow.some((c) => c.name === 'roundRect'), 'la zone reste dessinée à faible durée');
  assert.ok(!narrow.some((c) => c.name === 'fillText' && c.args[0] === texts.crossfade), 'libellé masqué si trop étroit');
});

/** Rectangles de clip actifs (pile save/restore) au moment de l'appel `index`. */
function activeClipsAt(calls, index) {
  const stack = [[]];
  let lastRect = null;
  for (const call of calls.slice(0, index)) {
    if (call.name === 'save') stack.push([...stack.at(-1)]);
    else if (call.name === 'restore') stack.pop();
    else if (call.name === 'rect') lastRect = call.args;
    else if (call.name === 'clip' && lastRect) stack.at(-1).push(lastRect);
  }
  return stack.at(-1);
}

test('D1 : un fondu enchaîné très court garde une zone de 32 px au moins', () => {
  const recipe = recipeOf([block('a', 0, 0, 10), block('b', 10, 2, 12, { crossfadeIn: S(0.05) })]);
  const calls = paint(recipe);
  const xs = calls.filter((c) => ['moveTo', 'lineTo'].includes(c.name) && Math.abs(c.args[0] - 400) <= 17 && c.args[1] > RULER_HEIGHT + 18).map((c) => c.args[0]);
  assert.ok(Math.max(...xs) - Math.min(...xs) >= 32);
});

test('I2 : sur un bloc court à faible zoom, la diagonale reste dans les 15 px de sa zone de prise', () => {
  const recipe = recipeOf([block('a', 0, 0, 10), block('b', 10, 2, 5, { crossfadeIn: S(0.5) })]);
  const { context, calls } = recorder();
  paintTimeline(context, { width: 800, height: 200, scrollLeft: 0, pixelsPerSecond: 5 }, {
    lanes: timelineLanes(recipe), peaksBySource: {}, gaps: [], markIn: null, markOut: null, markers: [], time: 0,
    active: false, decimal: ',', texts: TEXTS, selection: new Set(), targetIndex: 0,
  });
  const start = calls.findIndex((c) => c.name === 'moveTo' && c.args[1] > RULER_HEIGHT + 18 && Math.abs(c.args[0] - 50) <= 16);
  assert.ok(start >= 0, 'tracé de la diagonale présent');
  assert.deepEqual(calls.slice(start, start + 3).map((c) => [c.name, c.args[0]]), [
    ['moveTo', 42.5], ['lineTo', 57.5], ['stroke', undefined],
  ]);
});

test('D1 : un fondu simple est refusé d\'avance sur un bord qui porte un fondu enchaîné', () => {
  const recipe = recipeOf([block('a', 0, 0, 10), block('b', 10, 2, 12, { crossfadeIn: S(1) }), block('c', 22, 0, 2)]);
  const [track] = recipe.tracks;
  const [a, b, c] = track.blocks;
  assert.equal(fadeBlockedByCrossfade(track, a, 'out'), true, 'sortie du bloc de gauche de la jonction');
  assert.equal(fadeBlockedByCrossfade(track, b, 'in'), true, 'entrée du bloc de droite');
  assert.equal(fadeBlockedByCrossfade(track, a, 'in'), false);
  assert.equal(fadeBlockedByCrossfade(track, b, 'out'), false);
  assert.equal(fadeBlockedByCrossfade(track, c, 'in'), false);
});

test('D11 : le texte des hachures et la bulle de valeur ne recouvrent pas le bandeau d\'un bloc', () => {
  const recipe = recipeOf([block('a', 0, 0, 10), block('b', 10, 0, 5)]);
  const rowTop = RULER_HEIGHT;
  const stripBottom = rowTop + 3 + 15;
  const overlay = {
    limit: { laneIndex: 0, side: 'L', start: 10, stop: 15 },
    label: { text: '0:01 / 0:03', x: 100 },
  };
  const texts = paint(recipe, { overlay }).filter((c) => c.name === 'fillText' && [TEXTS.limit, '0:01 / 0:03'].includes(c.args[0]));
  assert.equal(texts.length, 2);
  for (const text of texts) assert.ok(text.args[2] > stripBottom + 4, `${text.args[0]} sous le bandeau (y=${text.args[2]})`);
});

// ---- D2 / D3 / D4 / D7 / D9 / D13 ----

const { revealMediaItem } = await import('../src/components/AudioWorkshop/workshopTimeline.js');
const { zoomView } = await import('../src/components/AudioWorkshop/workshopGestures.js');
const { extractDisplayName } = await import('../src/components/AudioWorkshop/workshopExtract.js');
const { formatTotalDuration, formatDuration } = await import('../src/components/MediaExplorer/durationLabel.js');
const { audioReplaceAction } = await import('../src/store/audioProjectActions.js');
const { translateHistoryStep } = await import('../src/store/historyActions.js');
const { useProjectContextValue } = await import('../src/hooks/useProjectContextValue.js');

test('D2 : l\'extrait créé est sélectionné, filtres remis à « Tout », même si un filtre le cache', () => {
  const items = [
    { id: 'm1', kind: 'audio', path: 'C:/p/Hayate 3.wav', name: 'Hayate 3' },
    { id: 'm2', kind: 'audio', path: 'C:/p/Extrait.flac', name: 'Extrait' },
  ];
  assert.deepEqual(revealMediaItem(items, 'C:/p/Extrait.flac'), { id: 'm2', filter: 'all', tag: null, query: '' });
  assert.equal(revealMediaItem(items, 'C:/p/absent.flac'), null, 'pas encore dans la médiathèque : rien');
});

test('D3 : le contexte du projet expose la table des recettes (état), pour que la puce et ✎ se redessinent', () => {
  const recipes = { 'C:/p/Extrait.flac': {} };
  const context = useProjectContextValue({ project: { rootEntries: [] }, sdStore: { sdSettings: {}, jobs: [] }, xttsStore: { jobs: [] }, readAudioRecipes: () => ({}), audioRecipes: recipes });
  assert.equal(context.audioRecipes, recipes);
});

test('D4 : Valider dans un champ d\'histoire s\'annule en « remplacement du récit / de l\'audio de sélection de X »', () => {
  const undo = (action) => translateHistoryStep(action, 'undo');
  assert.match(undo(audioReplaceAction('audio', 'Hayate')), /^Annulé : remplacement du récit de “Hayate”$/);
  assert.match(undo(audioReplaceAction('itemAudio', 'Hayate')), /remplacement de l’audio de sélection de “Hayate”/);
  assert.match(translateHistoryStep(audioReplaceAction('audio', 'Hayate'), 'redo'), /^Rétabli : remplacement du récit/);
  assert.equal(audioReplaceAction('menuAudio', 'x'), null, 'un autre champ garde son libellé');
});

test('D7 : « Tout voir » cadre aussi un montage court, sans sélection ni plage', () => {
  const recipe = recipeOf([block('a', 0, 0, 2)]);
  const extent = 60;
  const none = { recipe, markIn: null, markOut: null, selection: new Set(), extent };
  const view = zoomView(none);
  assert.ok(view.zoom > 20, `zoom ${view.zoom}`);
  assert.deepEqual(view.anchor, { time: 0, x: 0 });
  assert.deepEqual(zoomView({ ...none, recipe: { ...recipe, length: 0, tracks: [] } }), { zoom: 1, anchor: null }, 'montage vide : zoom le plus large');
});

test('D9 : la durée totale de la fiche s\'arrondit comme la médiathèque', () => {
  assert.equal(formatTotalDuration(1.8), '0:02');
  assert.equal(formatTotalDuration(1.5), formatDuration(1.5));
  assert.equal(formatTotalDuration(0), '—:—');
});

test('D13 : « Extrait créé » nomme le fichier sans extension', () => {
  assert.equal(extractDisplayName('Hayate et la fée Lilipuce — titre.flac'), 'Hayate et la fée Lilipuce — titre');
  assert.equal(extractDisplayName('sans extension'), 'sans extension');
});

// ---- D5 : aimant Maj au dépôt d'un son glissé (panneau Médias ou source) ----

const { planMove, snapDrop, snapSettings } = await import('../src/components/AudioWorkshop/workshopGestures.js');
const { readFileSync } = await import('node:fs');

test('D5 : Maj au dépôt cale le début ou la fin du son sur un repère, comme le déplacement d\'un bloc', () => {
  const recipe = { ...recipeOf([block('a', 6, 0, 2)]), markers: [S(1)] };
  const ppf = 40 / R; // 40 px par seconde : rayon de 9 px = 0,225 s
  const snap = snapSettings({ shiftKey: true, recipe, ppf });
  assert.deepEqual(snapDrop({ atSeconds: 1.1, durationSeconds: 2, rate: R, snap }), { at: 1, snapAt: 1 }, 'début sur le repère');
  const end = snapDrop({ atSeconds: 4.1, durationSeconds: 2, rate: R, snap });
  assert.deepEqual(end, { at: 4, snapAt: 6 }, 'fin sur le bord gauche du bloc a');
  assert.equal(snapSettings({ shiftKey: false, recipe, ppf }), null, 'sans Maj : pas d\'aimant');
  assert.deepEqual(snapDrop({ atSeconds: 1.1, durationSeconds: 2, rate: R, snap: null }), { at: 1.1, snapAt: null });
  assert.deepEqual(snapDrop({ atSeconds: 1.5, durationSeconds: 2, rate: R, snap }), { at: 1.5, snapAt: null }, 'hors du rayon');
  // Même règle que le déplacement d'un bloc posé de même longueur, au même endroit.
  const moving = { ...recipeOf([block('m', 3.5, 0, 2), block('a', 6, 0, 2)]), markers: [S(1)] };
  const moved = planMove({ recipe: moving, ids: ['m'], grabbed: 'm', dx: S(1.1) - S(3.5), laneIndex: 0, snap: snapSettings({ shiftKey: true, recipe: moving, exclude: new Set(['m']), ppf }) });
  assert.equal(moved.moves[0].at, S(1));
  assert.equal(moved.snapAt, S(snapDrop({ atSeconds: 1.1, durationSeconds: 2, rate: R, snap }).snapAt));
});

test('D5 : le dépôt de l\'atelier lit Maj sur l\'événement du pointeur et affiche la ligne d\'aimant', () => {
  const source = readFileSync(new URL('../src/components/AudioWorkshop/AudioWorkshop.jsx', import.meta.url), 'utf8');
  const dropAt = source.slice(source.indexOf('function dropAt('), source.indexOf('async function placeSource('));
  assert.match(dropAt, /snapSettings\(\{\s*shiftKey: event\.shiftKey/);
  assert.match(dropAt, /snapDrop\(/);
  const recipe = recipeOf([block('a', 0, 0, 2)]);
  const calls = paint(recipe, { drop: { laneIndex: 0, at: 3, duration: 1, overwrite: false, label: 'x', snapAt: 3 } });
  assert.ok(calls.some((c) => c.name === 'moveTo' && c.args[0] === 3 * 40 + 0.5 && c.args[1] === RULER_HEIGHT), 'ligne d\'aimant à 3 s');
});
