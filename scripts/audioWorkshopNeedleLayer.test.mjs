// Tête de lecture sur un calque à part (sans quoi l'aiguille saccade, surtout au zoom). Pendant la
// lecture, seule l'aiguille bouge : la forme d'onde du fond ne doit plus être repeinte à chaque image.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { paintNeedle, paintSource } from '../src/components/AudioWorkshop/workshopPaint.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (path) => readFileSync(join(ROOT, path), 'utf8');

/** Contexte 2D factice : journal des appels ; `fillStyle`/`strokeStyle` relevés à chaque tracé. */
function recordingContext() {
  const calls = [];
  const state = { fillStyle: '', strokeStyle: '', lineWidth: 1, globalAlpha: 1, font: '', textAlign: '', textBaseline: '' };
  return new Proxy(state, {
    get(target, key) {
      if (key === 'calls') return calls;
      if (key in target) return target[key];
      if (key === 'measureText') return (text) => ({ width: String(text).length * 6 });
      return (...args) => { calls.push({ op: key, args, fill: target.fillStyle, stroke: target.strokeStyle, lineWidth: target.lineWidth }); };
    },
    set(target, key, value) { target[key] = value; return true; },
  });
}

const view = { width: 400, height: 120, scrollLeft: 0, pixelsPerSecond: 40 };
const peaks = null;
// Trait de l'aiguille : épaisseur 1,3 px (`drawNeedle`), unique dans le dessin de la source.
const needleStrokes = (calls) => calls.filter((call) => call.op === 'stroke' && call.lineWidth === 1.3);

test('le fond de la source dessiné sans position ne contient pas l’aiguille', () => {
  const withNeedle = recordingContext();
  paintSource(withNeedle, view, { peaks, duration: 10, markIn: null, markOut: null, time: 2, active: true, decimal: ',' });
  assert.equal(needleStrokes(withNeedle.calls).length, 1, 'témoin : avec une position, l’aiguille est tracée');
  const background = recordingContext();
  paintSource(background, view, { peaks, duration: 10, markIn: null, markOut: null, time: null, active: true, decimal: ',' });
  assert.equal(needleStrokes(background.calls).length, 0);
});

test('le calque de l’aiguille s’efface puis ne trace que l’aiguille, à sa position', () => {
  const layer = recordingContext();
  paintNeedle(layer, view, { time: 2, active: true });
  assert.equal(layer.calls[0].op, 'clearRect');
  assert.deepEqual(layer.calls[0].args, [0, 0, 400, 120]);
  assert.equal(needleStrokes(layer.calls).length, 1);
  const moveTo = layer.calls.find((call) => call.op === 'moveTo');
  assert.equal(moveTo.args[0], Math.round(2 * 40) + 0.5, 'x = position × pixels par seconde');
  assert.equal(layer.calls.some((call) => call.op === 'fillRect'), false, 'aucune forme d’onde sur le calque');
});

test('source et ligne de temps : la position ne fait plus partie du dessin de fond, elle passe par le calque', () => {
  for (const file of ['src/components/AudioWorkshop/SourcePanel.jsx', 'src/components/AudioWorkshop/TimelinePanel.jsx']) {
    const code = read(file);
    assert.match(code, /time: null,/, `${file} : fond dessiné sans position`);
    assert.match(code, /paintOverlay=\{paintOverlay\}/, `${file} : calque branché`);
    const background = code.slice(code.indexOf('const paint = useCallback'), code.indexOf('const paintOverlay'));
    assert.doesNotMatch(background, /transport\.time/, `${file} : le fond ne dépend plus de transport.time`);
  }
  const canvas = read('src/components/AudioWorkshop/WaveformCanvas.jsx');
  assert.match(canvas, /if \(canvas\.width !== width\) canvas\.width = width;/, 'le calque n’est réalloué que si sa taille change');
});
