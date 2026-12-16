// Preuves pures uniquement ; aucun navigateur ni parcours lancé.
import test from 'node:test';
import assert from 'node:assert/strict';
import { parseSharedCount, parseCreatedNotice } from './workshop-library.mjs';

test('parseSharedCount lit le nombre du bouton partagé', () => {
  assert.equal(parseSharedCount('Mettre à jour les 2 endroits'), 2);
  assert.equal(parseSharedCount('Mettre à jour les 12 endroits'), 12);
});

test('parseSharedCount refuse les autres boutons et les nombres absents', () => {
  for (const text of ['Valider', 'Seulement ici', 'Mettre à jour les endroits', 'Mettre à jour les 2 endroits ailleurs']) {
    assert.throws(() => parseSharedCount(text), /Nombre d’endroits absent/);
  }
});

test('parseCreatedNotice extrait le nom littéral, extension comprise', () => {
  assert.equal(parseCreatedNotice('Son créé : M1.flac'), 'M1.flac');
  assert.equal(parseCreatedNotice('Son créé : L’été [1]+.flac'), 'L’été [1]+.flac');
});

test('parseCreatedNotice refuse un avis vide ou collectif', () => {
  for (const text of ['Son créé : ', '2 sons créés', 'M1.flac']) {
    assert.throws(() => parseCreatedNotice(text), /Notification de création absente/);
  }
});
