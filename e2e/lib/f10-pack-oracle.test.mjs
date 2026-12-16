import assert from 'node:assert/strict';
import test from 'node:test';
import { f10PackDurationChecks } from './f10-pack-oracle.mjs';

// Mesures du result.json c1-agreger-packs-2026-12-06T14-28-39-881Z,
// étape atelier-f10-pack : FLAC 4 s, MP3 4,63 s après rognage de l'attaque.
const validated = { duration: 4 };
const observed = { duration: 4.63, leading: 0.4, trailing: 0.3959640000000002, content: 3.8340359999999993 };

test('F10 : accepte le signal observé après normalisation du fondu', () => {
  assert.deepEqual(f10PackDurationChecks(observed, validated), { leading: true, trailing: true, content: true });
});

test('F10 : refuse chaque bord hors de 0,4 s ± 0,05 indépendamment du contenu', () => {
  for (const edge of ['leading', 'trailing']) {
    for (const seconds of [0.35, 0.45]) {
      assert.equal(f10PackDurationChecks({ ...observed, [edge]: seconds }, validated)[edge], true);
    }
    for (const seconds of [0.349, 0.451]) {
      assert.equal(f10PackDurationChecks({ ...observed, [edge]: seconds }, validated)[edge], false);
    }
  }
});

test('F10 : refuse un contenu prolongé au-delà du FLAC + 0,05 s', () => {
  assert.equal(f10PackDurationChecks({ ...observed, content: 4.051 }, validated).content, false);
  assert.equal(f10PackDurationChecks({ ...observed, content: 4.05 }, validated).content, true);
});

test('F10 : un B tronqué sous FLAC moins le fondu reste refusé même avec les bons bords', () => {
  for (const content of [2, 2.99, 2.999999]) {
    assert.deepEqual(f10PackDurationChecks({ ...observed, content }, validated), { leading: true, trailing: true, content: false });
  }
  assert.equal(f10PackDurationChecks({ ...observed, content: 3 }, validated).content, true);
});
