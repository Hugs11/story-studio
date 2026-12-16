import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import fr from '../src/locales/fr/workshop.json' with { type: 'json' };
import en from '../src/locales/en/workshop.json' with { type: 'json' };
import it from '../src/locales/it/workshop.json' with { type: 'json' };
import meta from '../src/locales/_meta/workshop.json' with { type: 'json' };
import {
  WORKSHOP_REFUSAL_GENERIC_KEY, WORKSHOP_REFUSAL_REASONS, workshopRefusal,
} from '../src/components/AudioWorkshop/workshopRefusal.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const RUST = resolve(ROOT, 'src-tauri/src/commands/audio_workshop.rs');

// Les motifs viennent de la source Rust (`fn gesture_reason`), jamais d'une copie JS.
function reasonsOf(source) {
  const start = source.indexOf('fn gesture_reason');
  assert.ok(start >= 0, 'fn gesture_reason introuvable');
  const body = source.slice(start, source.indexOf('\n}\n', start));
  return [...body.matchAll(/=>\s*"([A-Za-z]+)"/g)].map((match) => match[1]);
}

// Vérifie que chaque motif a une clé de catalogue dans les trois langues, une entrée `_meta`
// et que `workshopRefusal` y mène. Rend les écarts, pour que le test prouve aussi sa détection.
function gaps(reasons, resolveKey = workshopRefusal) {
  const missing = [];
  for (const reason of reasons) {
    const key = resolveKey(reason);
    const name = key.replace(/^workshop:/, '');
    if (key === WORKSHOP_REFUSAL_GENERIC_KEY || key !== `workshop:refusal.${reason}`) missing.push(`${reason}: pas de clé propre`);
    for (const [language, catalogue] of [['fr', fr], ['en', en], ['it', it]]) {
      if (typeof catalogue[name] !== 'string' || !catalogue[name].trim()) missing.push(`${language}:${name}`);
    }
    if (!meta[name]) missing.push(`_meta:${name}`);
  }
  return missing;
}

test('les 14 motifs de refus de geste de Rust ont chacun une clé FR/EN/IT et une entrée _meta', () => {
  const reasons = reasonsOf(readFileSync(RUST, 'utf8'));
  assert.equal(new Set(reasons).size, 14, `motifs trouvés : ${reasons.join(', ')}`);
  assert.equal(reasons.length, 14);
  assert.deepEqual(gaps(reasons), []);
  // La table de l'interface couvre exactement la liste de Rust.
  assert.deepEqual([...WORKSHOP_REFUSAL_REASONS].sort(), [...reasons].sort());
});

test('un motif ajouté côté Rust sans clé d\'interface fait échouer le test (mutation en mémoire)', () => {
  const source = readFileSync(RUST, 'utf8');
  const mutated = source.replace('GestureError::SourceConflict => "sourceConflict",',
    'GestureError::SourceConflict => "sourceConflict",\n        GestureError::Nouvelle => "nouveauMotif",');
  assert.notEqual(mutated, source);
  const reasons = reasonsOf(mutated);
  assert.equal(reasons.length, 15);
  assert.ok(gaps(reasons).some((gap) => gap.startsWith('nouveauMotif')));
});

test('un motif inconnu mène à la clé générique, qui existe dans les trois langues', () => {
  for (const unknown of ['nouveauMotif', '', undefined, null, 42, '__proto__', 'toString']) {
    assert.equal(workshopRefusal(unknown), WORKSHOP_REFUSAL_GENERIC_KEY);
  }
  const name = WORKSHOP_REFUSAL_GENERIC_KEY.replace(/^workshop:/, '');
  for (const catalogue of [fr, en, it]) assert.ok(catalogue[name]?.trim());
  assert.ok(meta[name]);
});

test('N4b : titre court, détail multiligne complet et gravité du refus conservés', async () => {
  const { workshopErrorNotice } = await import('../src/components/AudioWorkshop/workshopErrors.js');
  const legacy = workshopErrorNotice('Première ligne\nCause complète\nChemin technique');
  assert.equal(legacy.text, 'Première ligne');
  assert.equal(legacy.detail, 'Première ligne\nCause complète\nChemin technique');
  assert.equal(legacy.severity, 'error');
  const refusal = workshopErrorNotice({ code: 'AUDIO_WORKSHOP_GESTURE_REFUSED', params: { reason: 'sourceConflict' }, detail: 'Cause native\nComplète' });
  assert.equal(refusal.severity, 'warning');
  assert.ok(refusal.detail.includes('Cause native\nComplète'));
  const local = workshopErrorNotice({ key: 'workshop:error.unknown' });
  assert.equal(local.detail, '', 'une référence locale ne devient pas un détail JSON');
});

test('C8 : le titre composé ne répète pas la cause Rust dans le détail', async () => {
  const { workshopErrorNotice, presentWorkshopError } = await import('../src/components/AudioWorkshop/workshopErrors.js');
  const error = { code: 'AUDIO_WORKSHOP_CHECK_FAILED', params: {}, detail: 'cause lisible' };
  const reason = presentWorkshopError(error);
  const notice = workshopErrorNotice(error, `Extrait : ${reason}`);
  assert.equal(notice.detail, 'cause lisible');
  assert.equal(workshopErrorNotice({ ...error, detail: undefined }, `Extrait : ${reason}`).detail, '');
});

test('C8 : les motifs de fichier sont présentés en FR/EN/IT sans enveloppe interne', async () => {
  const { presentUserMessage } = await import('../src/i18n/userMessage.js');
  const { workshopErrorNotice, presentWorkshopError } = await import('../src/components/AudioWorkshop/workshopErrors.js');
  const expected = {
    fr: ['Fichier introuvable.', 'Accès au fichier refusé.'],
    en: ['File not found.', 'File access denied.'],
    it: ['File non trovato.', 'Accesso al file negato.'],
  };
  for (const [language, texts] of Object.entries(expected)) {
    const catalogue = JSON.parse(readFileSync(resolve(ROOT, `src/locales/${language}/rust.json`), 'utf8'));
    const metadata = JSON.parse(readFileSync(resolve(ROOT, 'src/locales/_meta/rust.json'), 'utf8'));
    for (const [index, code] of ['AUDIO_WORKSHOP_FILE_NOT_FOUND', 'AUDIO_WORKSHOP_ACCESS_DENIED'].entries()) {
      assert.ok(metadata[code]);
      const error = { code: 'AUDIO_WORKSHOP_CHECK_FAILED', params: {}, detail: JSON.stringify({ code, params: {} }) };
      const presented = presentUserMessage(error, { language, t: key => catalogue[key.replace('rust:', '')] });
      assert.equal(presented.technicalDetail, texts[index]);
      assert.equal(presented.fallback, false);
      if (language === 'fr') {
        const title = `Extrait : ${presentWorkshopError(error)}`;
        assert.equal(workshopErrorNotice(error, title).detail, texts[index]);
      }
    }
  }
});
