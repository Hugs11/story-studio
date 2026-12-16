import test from 'node:test';
import assert from 'node:assert/strict';
import { audioDurationLabel } from '../src/components/MediaExplorer/durationLabel.js';

const audio = { kind: 'audio', exists: true, ext: 'mp3' };

test('la durée d\'un son vient de la sonde native', () => {
  assert.equal(audioDurationLabel(audio, { duration_secs: 1200 }), '20:00');
  assert.equal(audioDurationLabel(audio, { duration_secs: 15.4 }), '0:15');
});

test('pas de durée tant que la sonde manque ou échoue', () => {
  assert.equal(audioDurationLabel(audio, null), null);
  assert.equal(audioDurationLabel(audio, { duration_secs: null }), null);
});

test('ni image ni fichier absent n\'ont de durée', () => {
  assert.equal(audioDurationLabel({ kind: 'image', exists: true }, { duration_secs: 3 }), null);
  assert.equal(audioDurationLabel({ ...audio, exists: false }, { duration_secs: 3 }), null);
});
