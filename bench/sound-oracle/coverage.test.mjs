import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { PRECONDITION_CODE, checkCoverage, coverageOf, isExpectedRefusal, loadExpectedRefusals } from './coverage.mjs';
import { captureSettings } from './steps.mjs';

const record = (route, input, role, refusalCode, family = 'temoin') => ({
  route, input, family, role, settings: 's', outcome: refusalCode ? 'refused' : 'ok',
  refusal: refusalCode ? { code: refusalCode, params: {} } : null, members: [], notices: [],
});
const rules = [
  { route: 'menus', inputs: ['t:empty-0b'], codes: ['GENERATION_AUDIO_CONTENT_REFUSED'] },
  { route: 'verificateur', extensions: ['flac'], family: 'corpus', roles: ['corriger'], codes: ['CHECKER_AUDIO_CORRECTION_FAILED'] },
];
const inputs = [{ id: 't:a', family: 'temoin', kind: 'sound' }];

test('une route entièrement refusée est signalée', () => {
  const records = ['t:a', 't:b'].map(id => record('agregat', id, 'included', 'VALIDATION_STAGE_PLAY_TARGET_MISSING'));
  const { problems } = checkCoverage({ records, inputs, routes: ['agregat'], rules });
  assert.ok(problems.some(p => /refus non attendu : agregat VALIDATION_STAGE_PLAY_TARGET_MISSING x2/.test(p)));
  assert.ok(problems.some(p => /aucun enregistrement « ok » : route\|famille\|rôle agregat\|temoin\|included/.test(p)));
});

test('un refus listé passe, un refus de précondition jamais', () => {
  const ok = record('menus', 't:a', 'menu', null);
  const expected = record('menus', 't:empty-0b', 'menu', 'GENERATION_AUDIO_CONTENT_REFUSED');
  assert.deepEqual(checkCoverage({ records: [ok, expected], inputs, routes: ['menus'], rules }).problems, []);
  const wrongCode = record('menus', 't:empty-0b', 'menu', 'AUTRE_CODE');
  assert.equal(isExpectedRefusal(rules, wrongCode), false);
  const precondition = record('menus', 't:empty-0b', 'menu', PRECONDITION_CODE);
  const permissive = [{ route: 'menus', inputs: ['t:empty-0b'], codes: [PRECONDITION_CODE] }];
  assert.equal(isExpectedRefusal(permissive, precondition), false);
});

test('un groupe uniquement fait de refus attendus (rôle pair) n\'exige pas de « ok »', () => {
  const pairRules = [{ route: 'menus', inputs: ['t:pair-refused'], codes: ['GENERATION_AUDIO_CONTENT_REFUSED'] }];
  const records = [record('menus', 't:a', 'menu', null), record('menus', 't:pair-refused', 'pair', 'GENERATION_AUDIO_CONTENT_REFUSED')];
  assert.deepEqual(checkCoverage({ records, inputs, routes: ['menus'], rules: pairRules }).problems, []);
});

test('le défaut connu du vérificateur se liste par extension, rôle et code', () => {
  const failing = record('verificateur', 'c:fichiers-importes/x.flac', 'corriger', 'CHECKER_AUDIO_CORRECTION_FAILED', 'corpus');
  assert.equal(isExpectedRefusal(rules, failing), true);
  assert.equal(isExpectedRefusal(rules, { ...failing, input: 'c:fichiers-importes/x.mp3' }), false);
  assert.equal(isExpectedRefusal(rules, { ...failing, role: 'analyse' }), false);
});

test('une famille déclarée sans enregistrement, ou un pack donné sans enregistrement, échoue', () => {
  const declared = [...inputs, { id: 'k:leo', family: 'pack', kind: 'pack' }, { id: 'p:toudou', family: 'projet', kind: 'project' }];
  const records = [record('verificateur', 't:a', 'analyse', null)];
  const { problems } = checkCoverage({ records, inputs: declared, routes: ['verificateur', 'menus'], rules });
  assert.ok(problems.some(p => /entrée donnée sans enregistrement : k:leo dans verificateur/.test(p)));
  assert.ok(problems.some(p => /famille déclarée sans enregistrement : projet dans menus/.test(p)));
  assert.ok(!problems.some(p => /projet dans simple/.test(p)));
});

test('la fumée ne vérifie que les entrées capturées, sans relâcher les refus ni les « ok »', () => {
  const declared = [...inputs, { id: 'k:leo', family: 'pack', kind: 'pack' }, { id: 'p:toudou', family: 'projet', kind: 'project' }, { id: 'c:x.mp3', family: 'corpus', kind: 'sound' }];
  const records = [record('verificateur', 't:a', 'analyse', null)];
  assert.deepEqual(checkCoverage({ records, inputs: declared, routes: ['verificateur', 'menus'], rules, presence: false }).problems, []);
  const refused = [record('menus', 't:a', 'menu', 'AUTRE_CODE')];
  assert.ok(checkCoverage({ records: refused, inputs: declared, routes: ['menus'], rules, presence: false }).problems.length >= 2);
  const dir = mkdtempSync(join(tmpdir(), 'oracle-coverage-'));
  writeFileSync(join(dir, 'menus.jsonl'), `${JSON.stringify(record('menus', 't:a', 'menu', null))}
`);
  assert.deepEqual(coverageOf(dir, declared, ['menus'], rules, { presence: false }).problems, []);
  assert.ok(coverageOf(dir, declared, ['menus'], rules).problems.length > 0);
});

test('coverageOf lit un répertoire de capture', () => {
  const dir = mkdtempSync(join(tmpdir(), 'oracle-coverage-'));
  writeFileSync(join(dir, 'menus.jsonl'), `${JSON.stringify(record('menus', 't:a', 'menu', null))}\n`);
  assert.deepEqual(coverageOf(dir, inputs, ['menus'], rules).problems, []);
  mkdirSync(join(dir, 'vide'));
  assert.ok(coverageOf(join(dir, 'vide'), inputs, ['menus'], rules).problems.some(p => /famille déclarée sans enregistrement/.test(p)));
});

test('le fichier versionné des refus attendus est bien formé', () => {
  const list = loadExpectedRefusals();
  assert.ok(list.length > 0);
  for (const rule of list) {
    assert.ok(typeof rule.route === 'string' && Array.isArray(rule.codes) && rule.codes.length, JSON.stringify(rule));
    assert.ok(rule.inputs?.length || rule.extensions?.length, JSON.stringify(rule));
    assert.ok(typeof rule.raison === 'string' && rule.raison.length > 10, `raison absente : ${JSON.stringify(rule)}`);
    assert.ok(!rule.codes.includes(PRECONDITION_CODE));
  }
  assert.ok(list.some(rule => /conteneur|extension/.test(rule.raison) && rule.route === 'verificateur'), 'défaut produit du vérificateur nommé');
});

test('l\'étape smoke hors --smoke capture les trois entrées au réglage par défaut', () => {
  assert.deepEqual(captureSettings(true), { SOUND_ORACLE_SMOKE: '1', SOUND_ORACLE_SETTINGS: 'default' });
  assert.deepEqual(captureSettings(false), { SOUND_ORACLE_SETTINGS: 'all' });
});
