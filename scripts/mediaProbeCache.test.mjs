import test from 'node:test';
import assert from 'node:assert/strict';
import {
  PROBE_CACHE_TTL_MS,
  isProbeEntryCurrent,
  isProbeEntryFresh,
  partitionProbeResults,
  probeStampOf,
} from '../src/utils/mediaProbeCache.js';
import { createMediaTagLookup } from '../src/store/mediaTags.js';

const NOW = 1_700_000_000_000;
const entry = (over = {}) => ({ ts: NOW - 1000, stamp: { size: 100, mtimeMs: 5000 }, ...over });

test('probeStampOf exige taille et date de modification relevées par le moteur', () => {
  assert.deepEqual(probeStampOf({ size_bytes: 10, mtime_ms: 20 }), { size: 10, mtimeMs: 20 });
  assert.equal(probeStampOf({ size_bytes: 10, mtime_ms: null }), null);
  assert.equal(probeStampOf({ size_bytes: null, mtime_ms: 20 }), null);
  assert.equal(probeStampOf(null), null);
});

test('une entrée dont le fichier est inchangé reste valable', () => {
  assert.equal(isProbeEntryCurrent(entry(), { size: 100, mtimeMs: 5000 }, NOW), true);
});

test('une taille ou une date différente invalide l\'entrée', () => {
  assert.equal(isProbeEntryCurrent(entry(), { size: 101, mtimeMs: 5000 }, NOW), false);
  assert.equal(isProbeEntryCurrent(entry(), { size: 100, mtimeMs: 5001 }, NOW), false);
});

test('une entrée sans empreinte (ancien format) est resondée quand le fichier est lisible', () => {
  assert.equal(isProbeEntryCurrent(entry({ stamp: undefined }), { size: 100, mtimeMs: 5000 }, NOW), false);
});

test('sans empreinte courante, seule la durée de vie décide', () => {
  assert.equal(isProbeEntryCurrent(entry(), null, NOW), true);
  assert.equal(isProbeEntryCurrent(entry({ ts: NOW - PROBE_CACHE_TTL_MS - 1 }), null, NOW), false);
  assert.equal(isProbeEntryFresh(null, NOW), false);
});

test('l\'expiration prime sur une empreinte identique', () => {
  const old = entry({ ts: NOW - PROBE_CACHE_TTL_MS - 1 });
  assert.equal(isProbeEntryCurrent(old, { size: 100, mtimeMs: 5000 }, NOW), false);
});

test('le lecteur d\'étiquettes rend la même liste vide pour tout média sans étiquette', () => {
  const tagsOf = createMediaTagLookup({ '/a.mp3': ['x'] });
  assert.equal(tagsOf('/b.mp3'), tagsOf('/c.mp3'));
  assert.equal(tagsOf(''), tagsOf('/b.mp3'));
  assert.deepEqual(tagsOf('/a.mp3'), ['x']);
});

test('un résultat dont le fichier a changé pendant le vol est écarté, pas publié', () => {
  const key = (p) => p.toLowerCase();
  const results = [{ path: '/A.mp3', duration_secs: 1 }, { path: '/b.mp3', duration_secs: 2 }];
  const { fresh, stale } = partitionProbeResults(results, new Set(['/a.mp3']), key);
  assert.deepEqual(fresh.map((r) => r.path), ['/b.mp3']);
  assert.deepEqual(stale.map((r) => r.path), ['/A.mp3']);
  const none = partitionProbeResults(results, new Set(), key);
  assert.equal(none.stale.length, 0);
  assert.equal(none.fresh.length, 2);
});
