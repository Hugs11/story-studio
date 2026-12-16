import assert from 'node:assert/strict';
import test from 'node:test';
import { sequenceTimeline, junctionTimeline } from './montage-oracle.mjs';
import { toneTimeline, expectTimeline, FLAC_EDGE_TOL } from './tone-oracle.mjs';

const RATE = 44100;
const position = seconds => ({ seconds, frames: Math.round(seconds * RATE) });
const block = (hz, at, seconds, extra = {}) => ({ hz, at: position(at), in: position(0), out: position(seconds), gainDb: 0, ...extra });
const labelOf = item => item.hz;
// PCM indépendant à 8 kHz : sinus purs bout à bout, sans passer par le module testé.
const pcm = parts => Float32Array.from(parts.flatMap(([hz, seconds]) =>
  Array.from({ length: seconds * 8000 }, (_, i) => 0.25 * Math.sin(2 * Math.PI * hz * i / 8000))));

test('sequenceTimeline : un segment par bloc, dans l’ordre de at, confronté à du PCM indépendant', () => {
  const info = { blocks: [block(660, 2, 1), block(440, 0, 2)] };
  const expected = sequenceTimeline(info, labelOf);
  assert.deepEqual(expected, [{ label: '440', start: 0, end: 2 }, { label: '660', start: 2, end: 3 }]);
  const freqs = [330, 440, 660, 880];
  assert(expectTimeline(toneTimeline(pcm([[440, 2], [660, 1]]), { freqs }), expected, { edgeTol: FLAC_EDGE_TOL }).ok);
  // Contre-épreuve : 440 → 880 (F1 de b2) n'est pas 440 → 660 (M1).
  assert(!expectTimeline(toneTimeline(pcm([[440, 2], [880, 2]]), { freqs }), expected, { edgeTol: FLAC_EDGE_TOL }).ok);
});

test('junctionTimeline : enchaîné à puissance constante, vide, voisins du même ton ; PCM indépendant', () => {
  const info = {
    recipe: { timelineRate: RATE }, tracks: [{ gainDb: 0 }],
    blocks: [block(440, 0, 2), block(880, 2, 1, { crossfadeIn: position(0.5) }), block(880, 3, 1), block(660, 4.5, 1)],
  };
  const expected = junctionTimeline(info, labelOf);
  assert.deepEqual(expected.map(segment => segment.label), ['440', '440+880', '880', 'silence', '660']);
  // PCM à 8 kHz écrit ici : sin/cos sur [1,75 ; 2,25], 880 continu jusqu'à 4, vide, puis 660.
  const total = 5.5 * 8000;
  const out = new Float32Array(total);
  for (let i = 0; i < total; i++) {
    const t = i / 8000;
    const p = Math.min(1, Math.max(0, (t - 1.75) / 0.5));
    if (t < 2.25) out[i] += 0.25 * Math.sin(2 * Math.PI * 440 * t) * Math.cos(p * Math.PI / 2);
    if (t >= 1.75 && t < 4) out[i] += 0.25 * Math.sin(2 * Math.PI * 880 * t) * (t < 2.25 ? Math.sin(p * Math.PI / 2) : 1);
    if (t >= 4.5) out[i] += 0.25 * Math.sin(2 * Math.PI * 660 * t);
  }
  const freqs = [440, 550, 660, 880];
  const verdict = expectTimeline(toneTimeline(out, { freqs }), expected, { edgeTol: FLAC_EDGE_TOL });
  assert(verdict.ok, verdict.mismatches.join('\n'));
  // Contre-épreuve : sans enchaîné (coupe sèche à 2 s), le segment mixte manque.
  const dry = Float32Array.from(out, (_, i) => {
    const t = i / 8000;
    if (t < 2) return 0.25 * Math.sin(2 * Math.PI * 440 * t);
    if (t < 4) return 0.25 * Math.sin(2 * Math.PI * 880 * t);
    return t >= 4.5 ? 0.25 * Math.sin(2 * Math.PI * 660 * t) : 0;
  });
  assert(!expectTimeline(toneTimeline(dry, { freqs }), expected, { edgeTol: FLAC_EDGE_TOL }).ok);
  assert.throws(() => junctionTimeline({ ...info, blocks: [block(440, 0, 2, { fadeIn: position(0.5) })] }, labelOf), /fondu simple/);
});

test('sequenceTimeline : refuse ce que le modèle bout à bout ne décrit pas', () => {
  assert.throws(() => sequenceTimeline({ blocks: [] }, labelOf));
  assert.throws(() => sequenceTimeline({ blocks: [block(440, 0, 2), block(880, 2.5, 2)] }, labelOf), /non jointifs/);
  assert.throws(() => sequenceTimeline({ blocks: [block(440, 0, 2), block(880, 1.5, 2)] }, labelOf), /non jointifs/);
  assert.throws(() => sequenceTimeline({ blocks: [block(440, 0, 2), block(880, 2, 2, { crossfadeIn: position(1) })] }, labelOf), /fondu/);
  assert.throws(() => sequenceTimeline({ blocks: [block(440, 0, 2, { fadeOut: position(0.5) })] }, labelOf), /fondu/);
  assert.throws(() => sequenceTimeline({ blocks: [block(440, 0, 2, { gainDb: -6 })] }, labelOf), /gain/);
  assert.throws(() => sequenceTimeline({ blocks: [block(440, 0, 2), block(440, 2, 1)] }, labelOf), /indiscernables/);
});
