import test from 'node:test';
import assert from 'node:assert/strict';

import { revisionOf } from '../src/store/fileRevision.js';

test('révision : même taille et même date = même révision ; l’un des deux change = nouvelle', () => {
  const base = { exists: true, size: 10, mtimeMs: 1000 };
  assert.equal(revisionOf(base), revisionOf({ ...base }));
  assert.notEqual(revisionOf(base), revisionOf({ ...base, size: 11 }));
  assert.notEqual(revisionOf(base), revisionOf({ ...base, mtimeMs: 2000 }));
});

test('révision : fichier absent distinct d’un fichier présent ; constat indéterminé = aucune révision', () => {
  assert.notEqual(revisionOf({ exists: false, size: null, mtimeMs: null }), revisionOf({ exists: true, size: null, mtimeMs: null }));
  assert.equal(revisionOf({ exists: null, size: null, mtimeMs: null }), null);
  assert.equal(revisionOf(null), null);
});
