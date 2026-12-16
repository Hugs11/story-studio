import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { compareCaptures, compareDirectories, diffRecords, expects, flatten, loadExpectations, recordKey } from './compare.mjs';

test('l\'agrégat couvre seulement les avis du corpus inclus dans un agrégat', () => {
  const rules = loadExpectations(new URL('./ecarts-attendus/E4-4.json', import.meta.url));
  const corpus = record('c:x', 'agregat', { role: 'included' });
  const changed = { ...corpus, notices: [{ code: 'AUDIO_INCLUDED_PACK_CONVERTED', gainDb: 2 }] };
  const result = compareCaptures(capture(corpus), capture(changed), rules.filter(r => r.input === 'c:*'));
  assert.equal(result.ok, true);
  for (const [row, field] of [
    [corpus, 'members.assets/a.mp3.sha256'], [corpus, 'outcome'],
    [{ ...corpus, role: 'story' }, 'notices.0.code'],
    [{ ...corpus, route: 'menus' }, 'notices.0.code'],
    [{ ...corpus, input: 'p:x' }, 'notices.0.code'],
  ]) assert.equal(rules.some(rule => expects(rule, row, field)), false);
});

const record = (input, route, over = {}) => ({
  input, family: 'temoin', route, settings: 'normalize+harm', role: 'all', outcome: 'ok', refusal: null, notices: [],
  members: [{ path: 'assets/a.mp3', sha256: 'a'.repeat(64), size: 10 }], measures: {}, ...over,
});
const capture = (...records) => new Map(records.map(r => [recordKey(r), r]));

test('deux captures identiques : aucun écart', () => {
  const r = compareCaptures(capture(record('t:x', 'menus')), capture(record('t:x', 'menus')));
  assert.equal(r.identical, true);
  assert.equal(r.ok, true);
});

test('un écart non annoncé est un défaut', () => {
  const changed = record('t:x', 'menus', { members: [{ path: 'assets/a.mp3', sha256: 'b'.repeat(64), size: 10 }] });
  const r = compareCaptures(capture(record('t:x', 'menus')), capture(changed));
  assert.equal(r.ok, false);
  assert.equal(r.defects[0].path, 'members.assets/a.mp3.sha256');
});

test('un écart annoncé pour le changement est attendu, pas un défaut', () => {
  const changed = record('t:x', 'menus', { outcome: 'refused', refusal: { code: 'X', params: {} } });
  const expected = [{ input: 't:x', route: 'menus', field: 'outcome' }, { input: 't:x', route: 'menus', field: 'refusal' }];
  const r = compareCaptures(capture(record('t:x', 'menus')), capture(changed), expected);
  assert.equal(r.defects.length, 0);
  assert.ok(r.expected.length >= 2);
  assert.equal(r.ok, true);
  assert.equal(r.identical, false);
});

test("un écart attendu qui n'apparaît pas fait échouer la comparaison", () => {
  const r = compareCaptures(capture(record('t:x', 'menus')), capture(record('t:x', 'menus')), [{ input: 't:x', route: 'menus', field: 'outcome' }]);
  assert.equal(r.ok, false);
  assert.equal(r.missingExpected.length, 1);
});

test("une entrée manquante d'un côté est un défaut, des deux côtés", () => {
  const only = compareCaptures(capture(record('t:x', 'menus'), record('t:y', 'menus')), capture(record('t:x', 'menus')));
  assert.equal(only.defects.length, 1);
  assert.equal(only.defects[0].cote, 'capture');
  const extra = compareCaptures(capture(record('t:x', 'menus')), capture(record('t:x', 'menus'), record('t:z', 'menus')));
  assert.equal(extra.defects[0].cote, 'reference');
});

test('les écarts sont résumés par route et par famille', () => {
  const changed = record('t:x', 'graphe', { measures: { a: 1 } });
  const r = compareCaptures(capture(record('t:x', 'graphe'), record('t:y', 'menus')), capture(changed, record('t:y', 'menus')));
  assert.equal(r.summary.graphe.temoin.defaut, 1);
  assert.equal(r.summary.menus.temoin.identical, 1);
});

test("les membres se comparent par chemin d'archive, pas par rang", () => {
  const a = record('t:x', 'menus', { members: [{ path: 'assets/1.mp3', sha256: '1'.repeat(64), size: 1 }, { path: 'assets/2.mp3', sha256: '2'.repeat(64), size: 2 }] });
  const b = record('t:x', 'menus', { members: [{ path: 'assets/2.mp3', sha256: '2'.repeat(64), size: 2 }, { path: 'assets/1.mp3', sha256: '1'.repeat(64), size: 1 }] });
  assert.deepEqual(diffRecords(a, b), []);
  assert.ok(flatten(a).has('members.assets/1.mp3.sha256'));
});

test('lecture des dossiers et des écarts attendus du changement', () => {
  const root = mkdtempSync(join(tmpdir(), 'oracle-compare-'));
  const [ref, cap] = ['ref/capture', 'cap/capture'].map(d => join(root, d));
  mkdirSync(ref, { recursive: true });
  mkdirSync(cap, { recursive: true });
  mkdirSync(join(root, 'ref', 'ecarts-attendus'), { recursive: true });
  writeFileSync(join(ref, 'menus.jsonl'), JSON.stringify(record('t:x', 'menus')) + '\n');
  writeFileSync(join(cap, 'menus.jsonl'), JSON.stringify(record('t:x', 'menus', { measures: { gain: 1 } })) + '\n');
  writeFileSync(join(root, 'ref', 'ecarts-attendus', 'lot-x.json'), JSON.stringify({ ecarts: [{ input: 't:*', route: 'menus', field: 'measures' }] }));
  const r = compareDirectories(ref, cap, { lot: 'lot-x', out: join(root, 'ref', 'compare', 'x.json') });
  assert.equal(r.ok, true);
  assert.equal(r.counts.expected, 1);
});

test('une règle facultative non produite est permise, une règle exigée absente est un manque', () => {
  const r = compareCaptures(capture(record('t:x', 'menus')), capture(record('t:x', 'menus')),
    [{ input: 't:x', route: 'menus', field: 'outcome', facultatif: true }]);
  assert.equal(r.ok, true);
  const strict = compareCaptures(capture(record('t:x', 'menus')), capture(record('t:x', 'menus')), [{ input: 't:x', route: 'menus', field: 'outcome' }]);
  assert.equal(strict.ok, false);
});

test('les écarts attendus versionnés sont bien formés', async () => {
  const { readdirSync } = await import('node:fs');
  const { dirname } = await import('node:path');
  const { fileURLToPath } = await import('node:url');
  const dir = join(dirname(fileURLToPath(import.meta.url)), 'ecarts-attendus');
  const files = readdirSync(dir).filter(f => f.endsWith('.json'));
  assert.deepEqual(files.sort(), ['E4-1.json', 'E4-2.json', 'E4-2a.json', 'E4-3.json', 'E4-4.json', 'E4-5.json', 'E4-6.json', 'E4-7.json']);
  for (const file of files) {
    const rules = loadExpectations(join(dir, file));
    assert.ok(Array.isArray(rules));
    for (const rule of rules) {
      assert.ok(typeof rule.input === 'string' && typeof rule.field === 'string', `${file} ${JSON.stringify(rule)}`);
      assert.ok(typeof rule.raison === 'string' && rule.raison.length > 10, `${file} : raison absente`);
    }
  }
});
