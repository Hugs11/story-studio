import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { basename, extname, join } from 'node:path';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { archivesForRole } from './corpus.mjs';

test('agrégateur : le second pack .7z ne devient pas pack-b.zip au dépôt', t => {
  const base = join(import.meta.dirname, '..', 'artifacts', 'archive-copy-tests');
  mkdirSync(base, { recursive: true });
  const dir = mkdtempSync(join(base, 'case-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const entries = ['source.zip', 'source.7z'].map((file, i) => {
    const absPath = join(dir, file);
    // EOCD d'un ZIP vide, puis signature 7z : le format des octets est distinct.
    writeFileSync(absPath, i === 0 ? Buffer.from('504b0506000000000000000000000000000000000000', 'hex')
      : Buffer.from('377abcaf271c', 'hex'));
    return {
      file, absPath, sizeBytes: i + 1, kind: 'pack',
      expect: { open: 'menus+graphe', generate: 'ok' }, cases: ['identite:non-officielle'],
    };
  });
  const script = readFileSync(new URL('../parcours/c1-agreger-packs.mjs', import.meta.url), 'utf8');
  // Exécuter la préparation réelle du parcours, sans démarrer l'app ni un parcours.
  const preparation = script.slice(script.indexOf('    const [sourceA, sourceB]'),
    script.indexOf('    const { image, audio }'));
  assert.ok(preparation.includes('copyFileSync(sourceB, packB)'));
  const inputDir = join(dir, 'entrées');
  mkdirSync(inputDir);
  const copied = runInNewContext(`${preparation}\n[packA, packB];`, {
    archivesForRole: (role, options) => archivesForRole(role, { ...options, entries }),
    ctx: { dir: () => inputDir }, join, extname, copyFileSync,
  });
  assert.deepEqual(Array.from(copied, path => basename(path)), ['pack-a.zip', 'pack-b.7z']);
  for (let i = 0; i < copied.length; i++) {
    assert.deepEqual(readFileSync(copied[i]), readFileSync(entries[i].absPath));
  }
});
