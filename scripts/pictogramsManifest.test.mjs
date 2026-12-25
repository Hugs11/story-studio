import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';

// Les pictogrammes sont préparés par scripts/pictograms/generate.py ; ce test vérifie seulement
// que les fichiers versionnés et le manifeste se correspondent, sans relancer le rendu.
const manifestUrl = new URL('../src/pictograms/manifest.json', import.meta.url);
const pngDir = new URL('../public/pictograms/', import.meta.url);
const manifest = JSON.parse(readFileSync(manifestUrl, 'utf8'));
const entries = Object.entries(manifest.pictogrammes);

const expectedGroups = {
  'smileys-emotion': 169,
  'people-body': 343,
  'animals-nature': 152,
  'food-drink': 136,
  'travel-places': 218,
  activities: 86,
  objects: 260,
  symbols: 223,
  flags: 8,
};

function pngChunks(bytes) {
  assert.deepEqual([...bytes.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const chunks = [];
  let offset = 8;
  while (offset < bytes.length) {
    const length = bytes.readUInt32BE(offset);
    const type = bytes.toString('latin1', offset + 4, offset + 8);
    chunks.push({ type, data: bytes.subarray(offset + 8, offset + 8 + length) });
    offset += 12 + length;
  }
  return chunks;
}

test('le manifeste couvre les 1 595 dessins avec des clés ASCII stables', () => {
  assert.equal(manifest.format, 1);
  assert.equal(manifest.nombre, 1595);
  assert.equal(entries.length, 1595);
  assert.match(manifest.source.revision, /^[0-9a-f]{40}$/);
  for (const [key, entry] of entries) {
    assert.match(key, /^[0-9a-f]{4,6}(?:-[0-9a-f]{4,6})*$/, key);
    assert.equal(entry.fichier, `picto-${key}.png`, key);
    assert.match(entry.sha256, /^[0-9a-f]{64}$/, key);
    assert.match(entry.source_sha256, /^[0-9a-f]{64}$/, key);
    assert.match(entry.source, /^assets\/.+\/High Contrast\/[^/]+\.svg$/u, key);
  }
});

test('les neuf groupes ont leurs effectifs attendus', () => {
  const counts = {};
  for (const [, entry] of entries) counts[entry.groupe] = (counts[entry.groupe] ?? 0) + 1;
  assert.deepEqual(counts, expectedGroups);
});

test('chaque PNG versionné correspond au manifeste, opaque en 320 × 240', () => {
  const files = readdirSync(pngDir).sort();
  const expected = entries.map(([, entry]) => entry.fichier).sort();
  assert.deepEqual(files, expected, 'fichiers absents ou orphelins dans public/pictograms');
  for (const [key, entry] of entries) {
    const bytes = readFileSync(new URL(entry.fichier, pngDir));
    assert.equal(createHash('sha256').update(bytes).digest('hex'), entry.sha256, key);
    const chunks = pngChunks(bytes);
    assert.equal(chunks[0].type, 'IHDR', key);
    const ihdr = chunks[0].data;
    assert.deepEqual(
      [ihdr.readUInt32BE(0), ihdr.readUInt32BE(4), ihdr[8], ihdr[9], ihdr[12]],
      [320, 240, 8, 2, 0],
      `${key} : 320 × 240, 8 bits, RGB, non entrelacé`,
    );
    const types = chunks.map((chunk) => chunk.type);
    assert.ok(!types.includes('tRNS') && !types.includes('PLTE'), `${key} : transparence ou palette`);
    assert.equal(types.at(-1), 'IEND', key);
  }
});
