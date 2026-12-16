import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expectedMontage, invertedMontage } from './b1-audio.mjs';
import { toneTimeline, expectTimeline, FLAC_EDGE_TOL } from './tone-oracle.mjs';
import { createTone } from './audio-output-helpers.mjs';

const position = seconds => ({ seconds, frames: Math.round(seconds * 44100) });
// Marques de monter : B [1 ; 3] garde 1 s avant la coupe ; A garde 2 s de queue.
// La jonction est à 2 s, le fondu dure 1 s et C commence à 4 s.
function recipe() {
  return { recipe: { timelineRate: 44100 }, blocks: [
    { at: position(0), in: position(0), out: position(2), gainDb: 0 },
    { at: position(2), in: position(1), out: position(3), gainDb: 0, crossfadeIn: position(1) },
    { at: position(4), in: position(0.5), out: position(1.5), gainDb: -6 },
  ] };
}

test('b1 : attente dérivée de la recette confrontée à du PCM à puissance constante', () => {
  const expected = expectedMontage(recipe());
  // Signal indépendant à 8 kHz, jonction centrée [1,5 ; 2,5], sinus/cosinus.
  const pcm = Float32Array.from({ length: 5 * 8000 }, (_, i) => {
    const time = i / 8000;
    const low = 0.125 * Math.sin(2 * Math.PI * 440 * time);
    const high = 0.125 * Math.sin(2 * Math.PI * 880 * (time - 1.5));
    if (time < 1.5) return low;
    if (time < 2.5) {
      const angle = (time - 1.5) * Math.PI / 2;
      return low * Math.cos(angle) + high * Math.sin(angle);
    }
    if (time < 4) return high;
    return 0.125 * 10 ** (-6 / 20) * Math.sin(2 * Math.PI * 660 * (time - 3.5));
  });
  const actual = toneTimeline(pcm, { freqs: [440, 880, 660] });
  const verdict = expectTimeline(actual, expected.timeline, { edgeTol: FLAC_EDGE_TOL });
  assert(verdict.ok, JSON.stringify({ actual, expected, verdict }));
  assert.throws(() => expectedMontage({ ...recipe(), blocks: recipe().blocks.map(block => ({ ...block, crossfadeIn: undefined })) }), /fondu enchaîné absent/);
});

test('b1 : vrai FLAC B/C inversés rejeté à FLAC_EDGE_TOL', () => {
  const base = join(dirname(fileURLToPath(import.meta.url)), '..', 'artifacts');
  mkdirSync(base, { recursive: true });
  const dir = mkdtempSync(join(base, 'b1-audio-'));
  try {
    const tones = [createTone(dir, 'A', 440, 4), createTone(dir, 'B', 880, 3), createTone(dir, 'C', 660, 2)];
    const expected = expectedMontage(recipe());
    const path = join(dir, 'inverse.flac');
    invertedMontage(path, tones, expected);
    const actual = toneTimeline(path, { freqs: [440, 880, 660] });
    assert(actual.some(segment => segment.label === '660'));
    assert(actual.at(-1).label === '880');
    assert.equal(expectTimeline(actual, expected.timeline, { edgeTol: FLAC_EDGE_TOL }).ok, false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
