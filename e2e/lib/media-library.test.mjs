// Preuves pures des calculs de sélecteurs ; aucun geste UI simulé ou exécuté.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mediaNamePattern, mediaFilterPattern, associateRowPattern, DELETE_DIALOG_TITLE } from './media-library.mjs';

test('mediaNamePattern ancre le nom et échappe tous les métacaractères', () => {
  const name = 'Son [1].(a)+?*$^{b}|\\fin.flac';
  const pattern = mediaNamePattern(name);
  assert.ok(pattern.test(name));
  assert.ok(!pattern.test(`autre ${name}`));
  assert.ok(!pattern.test(`${name} autre`));
  assert.ok(!pattern.test('Son 1XaZZfinXflac'));
  for (const char of ['.', '*', '+', '?', '^', '$', '{', '}', '(', ')', '|', '[', ']', '\\']) {
    assert.ok(mediaNamePattern(`a${char}b`).test(`a${char}b`), char);
    assert.ok(!mediaNamePattern(`a${char}b`).test('aXb'), char);
  }
});

test('mediaNamePattern traite les apostrophes ASCII et U+2019 comme editorCard', () => {
  for (const name of ["L'histoire d'été.flac", 'L’histoire d’été.flac']) {
    const pattern = mediaNamePattern(name);
    assert.ok(pattern.test("L'histoire d'été.flac"));
    assert.ok(pattern.test('L’histoire d’été.flac'));
    assert.ok(!pattern.test('Lhistoire dété.flac'));
  }
});

test('mediaFilterPattern isole le libellé du compteur et reste littéral', () => {
  assert.ok(mediaFilterPattern('Non utilisés').test('Non utilisés2'));
  assert.ok(mediaFilterPattern('Non utilisés').test('Non utilisés 12'));
  assert.ok(!mediaFilterPattern('Non utilisés').test('Non utilisés'));
  assert.ok(!mediaFilterPattern('Audio').test('Autre Audio2'));
  assert.ok(!mediaFilterPattern('Audio').test('Audio2 suite'));
  assert.ok(mediaFilterPattern("L'audio [1]+").test('L’audio [1]+3'));
  assert.ok(!mediaFilterPattern('Audio [1]+').test('Audio 1113'));
});

test('associateRowPattern lit la ligne « histoire — champ » suivie de sa sous-ligne', () => {
  const pattern = associateRowPattern('Histoire 1', 'Récit');
  for (const sub of ['champ vide', 'remplace « A_2.wav »', 'déjà associé', 'champ remplacé par l’atelier']) {
    assert.ok(pattern.test(`Histoire 1 — Récit${sub}`), sub);
  }
  assert.ok(!pattern.test('Histoire 10 — Récitchamp vide'));
  assert.ok(!pattern.test('Histoire 1 — Audio de sélectionchamp vide'));
  assert.ok(!pattern.test('Histoire 1 — Récit'));
  assert.ok(associateRowPattern("L'été (1)", 'Audio de l’Écran').test('L’été (1) — Audio de l’Écrandéjà associé'));
  assert.ok(!associateRowPattern('A.b', 'Récit').test('AXb — Récitchamp vide'));
});

test('DELETE_DIALOG_TITLE reconnaît les quatre titres du dialogue de suppression', () => {
  for (const title of ['Retirer de l’onglet Médias', 'Supprimer définitivement', 'Média encore utilisé', '1 média encore utilisé', '3 médias encore utilisés']) {
    assert.ok(DELETE_DIALOG_TITLE.test(title), title);
  }
  for (const title of ['Retirer de l\'onglet Médias ?', 'Renommer', 'Médias encore utilisés :']) {
    assert.ok(!DELETE_DIALOG_TITLE.test(title), title);
  }
});
