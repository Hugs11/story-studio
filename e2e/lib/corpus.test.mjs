import assert from 'node:assert/strict';
import test from 'node:test';
import { archivesForRole } from './corpus.mjs';

const pack = (file, sizeBytes, open = 'menus+graphe', cases = []) => ({
  file, absPath: `corpus/${file}`, sizeBytes, kind: 'pack', expect: { open }, cases,
});
const entries = [
  pack('grand.zip', 80), pack('petit.7z', 10), pack('petit.zip', 20),
  pack('graphe.zip', 1, 'graphe'), pack('autre.zip', 40),
  { ...pack('projet.zip', 2), kind: 'projet' },
];

test('rôle éditable : menus ET graphe, taille et extension préservées, sources distinctes', () => {
  assert.deepEqual(archivesForRole('editable', { count: 2, entries }), ['corpus/petit.7z', 'corpus/petit.zip']);
  assert.deepEqual(archivesForRole('editable', { count: 2, ext: 'zip', entries }), ['corpus/petit.zip', 'corpus/autre.zip']);
  assert.equal(archivesForRole('editable', { count: null, entries }).length, 4);
});

test('rôle manquant : erreur claire sans repli sur une autre nature de pack', () => {
  assert.throws(() => archivesForRole('editable', { entries: [pack('seul.zip', 1, 'graphe')] }), /rôle « editable ».*0 archive.*reducedCorpusFile/);
  assert.throws(() => archivesForRole('editable', { count: 2, ext: '7z', entries }), /editable.*7z.*1 archive.*2 demandée/);
});

test('rôle agrégeable : menus, génération possible et identité non officielle qualifiée', () => {
  const aggregatable = (file, sizeBytes) => ({
    ...pack(file, sizeBytes, 'menus+graphe', ['identite:non-officielle']),
    expect: { open: 'menus+graphe', generate: 'ok' },
  });
  const entries = [
    aggregatable('grand.zip', 80), aggregatable('petit.zip', 20),
    { ...aggregatable('non-qualifie.zip', 1), cases: [] },
    { ...aggregatable('graphe.zip', 2), expect: { open: 'graphe', generate: 'ok' } },
    { ...aggregatable('bloque.zip', 3), expect: { open: 'menus+graphe', generate: 'bloque' } },
    { ...aggregatable('sans-generation.zip', 4), expect: { open: 'menus+graphe' } },
    { ...aggregatable('projet.zip', 5), kind: 'projet' },
  ];
  assert.deepEqual(archivesForRole('aggregatable', { count: 2, entries }), ['corpus/petit.zip', 'corpus/grand.zip']);
  assert.throws(() => archivesForRole('aggregatable', { count: 3, entries }), /aggregatable.*2 archive.*3 demandée/);
});

test('enveloppe, erreur de compression et candidat de correction sont des rôles distincts', () => {
  const entries = [pack('bundle.zip', 1, 'refus:enveloppe-multi-pack'), pack('illisible.zip', 1, 'refus', ['enveloppe:zip-lzma']), pack('candidat.zip', 1, 'graphe', ['verificateur:correction-auto'])];
  assert.deepEqual(archivesForRole('envelope', { entries }), ['corpus/bundle.zip']);
  assert.deepEqual(archivesForRole('unreadable', { entries }), ['corpus/illisible.zip']);
  assert.deepEqual(archivesForRole('checker-fix-candidate', { entries }), ['corpus/candidat.zip']);
  assert.throws(() => archivesForRole('checker-fix-candidate', { entries: [
    pack('roundtrip.zip', 1, 'graphe', ['classement:lecture-seule-roundtrip']),
    pack('hierarchie.zip', 2, 'graphe', ['structure:hierarchie-simple']),
    { ...pack('projet.zip', 3, 'menus+graphe', ['verificateur:correction-auto']), kind: 'projet' },
  ] }), /rôle « checker-fix-candidate ».*insuffisant/);
});
