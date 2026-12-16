import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { checkToneWindows, MERGE_TONE_WINDOWS } from '../parcours/c13-extraits.mjs';

// WAV PCM indépendant du moteur testé : A = 330 Hz, 3 s ; B = 660 Hz, 5 s.
function wav(segments) {
  const rate = 44100;
  const frames = segments.reduce((sum, [, seconds]) => sum + seconds * rate, 0);
  const data = Buffer.alloc(44 + frames * 2);
  data.write('RIFF'); data.writeUInt32LE(data.length - 8, 4); data.write('WAVEfmt ', 8);
  data.writeUInt32LE(16, 16); data.writeUInt16LE(1, 20); data.writeUInt16LE(1, 22);
  data.writeUInt32LE(rate, 24); data.writeUInt32LE(rate * 2, 28);
  data.writeUInt16LE(2, 32); data.writeUInt16LE(16, 34);
  data.write('data', 36); data.writeUInt32LE(frames * 2, 40);
  let cursor = 44;
  for (const [hz, seconds] of segments) {
    for (let frame = 0; frame < seconds * rate; frame++, cursor += 2) {
      data.writeInt16LE(Math.round(10000 * Math.sin(2 * Math.PI * hz * frame / rate)), cursor);
    }
  }
  return data;
}

test('oracle d’ordre de fusion : accepte A+B, rejette A+A et B+A indépendamment de la durée', t => {
  const base = join(import.meta.dirname, '..', 'artifacts', 'merge-tests');
  mkdirSync(base, { recursive: true });
  const dir = mkdtempSync(join(base, 'case-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const A = [330, 3];
  const B = [660, 5];
  for (const [name, segments, expected] of [['AB', [A, B], true], ['AA', [A, A], false], ['BA', [B, A], false]]) {
    const output = join(dir, `${name}.wav`);
    writeFileSync(output, wav(segments));
    const checks = [];
    checkToneWindows({
      dir(name) { const path = join(dir, name); mkdirSync(path, { recursive: true }); return path; },
      check(_label, ok) { checks.push(ok); },
    }, output, MERGE_TONE_WINDOWS, name);
    assert.equal(checks.length, 2);
    assert.equal(checks.every(Boolean), expected, name);
  }
});
