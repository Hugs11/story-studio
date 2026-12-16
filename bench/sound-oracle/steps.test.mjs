import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { run } from './process.mjs';
import { ANALYSIS_PAIR, waitForDecoding, cancellationTrigger, analysisCancelCriteria, buildReport, buildSteps, generatorCancelCriteria, memoryCases, busyPercent, checkCaptureFormat, deriveRemap, executeSteps, exitCode, loadReferenceFingerprints, makeDecide, redoCommands, referenceMismatches, sideWorkload, unsatisfied, workloadsFor } from './steps.mjs';
import { memoryVerdict, runPairs } from './paired.mjs';

const make = (name, needs, fn, extra = {}) => ({ name, needs, timeoutMin: 1, run: fn, ...extra });

async function play(steps, state, options = {}) {
  const log = [];
  const summary = await executeSteps(steps, { state, save: () => {}, log: line => log.push(line), ...options });
  return { summary, log };
}

test('une relance saute les étapes faites et les étapes échouées', async () => {
  const calls = [];
  const steps = [
    make('a', [], async () => { calls.push('a'); return {}; }),
    make('b', ['a'], async () => { calls.push('b'); throw new Error('panne'); }),
  ];
  const state = {};
  await play(steps, state);
  assert.deepEqual(calls, ['a', 'b']);
  assert.equal(state.a.status, 'done');
  assert.equal(state.b.status, 'failed');
  const again = await play(steps, state);
  assert.deepEqual(calls, ['a', 'b'], 'rien n\'est rejoué');
  assert.deepEqual(again.summary.skipped, ['a', 'b']);
  assert.deepEqual(redoCommands(state), ['b']);
});

test('--redo ne rejoue que l\'étape nommée', async () => {
  const calls = [];
  const steps = [make('a', [], async () => { calls.push('a'); return {}; }), make('b', ['a'], async () => { calls.push('b'); return {}; })];
  const state = {};
  await play(steps, state);
  await play(steps, state, { redo: new Set(['b']) });
  assert.deepEqual(calls, ['a', 'b', 'b']);
});

test('un prérequis échoué bloque ses dépendants', async () => {
  const calls = [];
  const steps = [
    make('build', [], async () => { throw new Error('compilation'); }),
    make('setup', ['build'], async () => { calls.push('setup'); return {}; }),
    make('capture', ['setup'], async () => { calls.push('capture'); return {}; }),
  ];
  const state = {};
  const { summary } = await play(steps, state);
  assert.deepEqual(calls, []);
  assert.deepEqual(summary.blocked.map(b => b.step), ['setup', 'capture']);
  assert.equal(exitCode(state, summary), 2);
});

test('une capture rejouée rend le rejeu périmé', async () => {
  const calls = [];
  const steps = [
    make('capture:menus', [], async () => { calls.push('capture'); return {}; }),
    make('replay', ['capture:menus'], async () => { calls.push('replay'); return {}; }),
  ];
  const state = {};
  await play(steps, state);
  await play(steps, state, { redo: new Set(['capture:menus']) });
  assert.equal(state.replay, undefined, 'la preuve de rejeu est invalidée');
  await play(steps, state);
  assert.deepEqual(calls, ['capture', 'replay', 'capture', 'replay']);
});

test('un critère manqué ou indécis rend l\'étape unqualified, conservée à la relance', async () => {
  const steps = [make('noise', [], async () => ({ criteria: [{ name: 'bruit', verdict: 'manqué' }, { name: 'autre', verdict: 'ok' }] }))];
  const state = {};
  const { summary } = await play(steps, state);
  assert.equal(state.noise.status, 'unqualified');
  assert.deepEqual(unsatisfied(state.noise.result).map(c => c.name), ['bruit']);
  assert.equal(exitCode(state, summary), 2);
  assert.deepEqual((await play(steps, state)).summary.skipped, ['noise']);
});

test('l\'étape qui dépasse son délai échoue et libère l\'exécuteur', async () => {
  const steps = [make('lente', [], () => new Promise(() => {}), { timeoutMin: 0.001 })];
  const state = {};
  await play(steps, state);
  assert.equal(state.lente.status, 'failed');
  assert.match(state.lente.error, /délai/);
});

test('un délai tue l\'arbre de processus, petits-enfants compris', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'oracle-kill-'));
  const pidFile = join(dir, 'grandchild.pid');
  const grandchild = 'setInterval(() => {}, 1000)';
  const parent = `const { spawn } = require('node:child_process');
    const child = spawn(process.execPath, ['-e', ${JSON.stringify(grandchild)}], { stdio: 'ignore' });
    require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));
    setInterval(() => {}, 1000);`;
  await assert.rejects(run(process.execPath, ['-e', parent], {}, 1500), /délai/);
  const pid = Number(readFileSync(pidFile, 'utf8'));
  const alive = () => { try { process.kill(pid, 0); return true; } catch { return false; } };
  for (let i = 0; i < 40 && alive(); i += 1) await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(alive(), false, 'le petit-enfant doit être mort');
});

test('le contrôle de format refuse un chemin absolu et une clé dupliquée', () => {
  const dir = mkdtempSync(join(tmpdir(), 'oracle-format-'));
  const good = { input: 't:x', family: 'temoin', route: 'menus', settings: 's', role: 'all', outcome: 'ok', refusal: null, notices: [], members: [{ path: 'a', sha256: 'a'.repeat(64), size: 1 }], measures: {} };
  mkdirSync(join(dir, 'capture'));
  writeFileSync(join(dir, 'capture', 'menus.jsonl'), `${JSON.stringify(good)}\n`);
  assert.deepEqual(checkCaptureFormat(join(dir, 'capture'), { requireInputs: ['t:x'] }).problems, []);
  const leaky = { ...good, input: 't:y', measures: { path: 'C:\\Users\\x\\Temp\\a' } };
  writeFileSync(join(dir, 'capture', 'menus.jsonl'), `${JSON.stringify(good)}\n${JSON.stringify(leaky)}\n${JSON.stringify(good)}\n`);
  const problems = checkCaptureFormat(join(dir, 'capture')).problems;
  assert.ok(problems.some(p => /chemin absolu/.test(p)));
  assert.ok(problems.some(p => /dupliquée/.test(p)));
});

test('les références d\'un projet se retrouvent dans le corpus par préfixe', () => {
  const present = new Set(['D:/corpus/fichiers-importes/a.mp3']);
  const exists = p => present.has(p);
  const remap = deriveRemap(['C:\\Users\\x\\story-studio\\fichiers-importes\\a.mp3'], 'D:/corpus', exists, () => ['fichiers-importes', 'sauvegardes']);
  assert.deepEqual(remap, [['C:/Users/x/story-studio', 'D:/corpus']]);
});

test('la charge CPU se calcule sur deux relevés', () => {
  const before = [{ idle: 100, total: 200 }, { idle: 100, total: 200 }];
  const after = [{ idle: 150, total: 300 }, { idle: 190, total: 300 }];
  assert.equal(busyPercent(before, after), 30);
});

// Contexte minimal : aucun fichier produit par une étape n'existe (oracle vierge, pas de manifeste).
const bareContext = (extra = {}) => ({
  log() {}, repo: '.', platform: 'windows-x86_64', smoke: false, release: false, oracle: join(tmpdir(), 'oracle-absent'),
  runDir: '.', binDir: '.', scratch: '.', binary: 'a.exe', ffmpeg: 'ffmpeg', rayon: 4, corpusEnv: {}, projects: [], packs: [],
  inputsFile: join(tmpdir(), 'oracle-absent', 'inputs.json'), witnessDir: '.', timeouts: { build: 1, smoke: 1, probes: 1, constat: 1, replay: 1, memory: 1, cancel: 1 },
  minPairs: 10, maxPairs: 30, maxLoad: 25, samplePeriodMs: 100, memoryPairs: 3, ...extra,
});

test('la liste des étapes se construit sans manifeste, sans omettre aucune charge', () => {
  for (const smoke of [false, true]) {
    const names = buildSteps(bareContext({ smoke })).map(step => step.name);
    assert.ok(names.includes('noise:menus'), 'noise:menus');
    if (!smoke) {
      assert.ok(names.includes('noise:verificateur'), 'noise:verificateur');
      assert.ok(names.includes('noise:envoi-projet'), 'noise:envoi-projet');
      assert.equal(names.filter(name => name.startsWith('capture:')).length, 8);
    }
  }
  const withB = buildSteps(bareContext({ binaryB: 'b.exe' })).map(step => step.name);
  assert.ok(withB.includes('bench:menus') && withB.includes('bench:verificateur'));
});

test("les charges des générateurs viennent des projets donnés ; le vérificateur prend toujours un témoin corrigible", () => {
  assert.equal(workloadsFor(bareContext()).menus.input, 'p:mon-projet');
  assert.equal(workloadsFor(bareContext()).verificateur.input, 't:wav-stereo-44k');
  const given = workloadsFor(bareContext({ projects: [{ name: 'mon-projet' }], packs: [{ name: 'reel', file: 'x.zip' }] }));
  assert.equal(given.menus.input, 'p:mon-projet');
  // Attente changée volontairement : un pack donné peut être déjà conforme (correction refusée, banc en échec) ;
  // le témoin mesure l'analyse et la correction.
  assert.equal(given.verificateur.input, 't:wav-stereo-44k');
});

test("une charge absente du manifeste fait échouer l'étape au lieu de la sauter", async () => {
  const dir = mkdtempSync(join(tmpdir(), 'oracle-workload-'));
  writeFileSync(join(dir, 'inputs.json'), JSON.stringify({ inputs: [{ id: 't:autre', path: 'x' }] }));
  const noise = buildSteps(bareContext({ inputsFile: join(dir, 'inputs.json') })).find(step => step.name === 'noise:menus');
  await assert.rejects(noise.run(), /absente du manifeste/);
  const missing = buildSteps(bareContext()).find(step => step.name === 'noise:menus');
  await assert.rejects(missing.run(), /manifeste des entrées illisible/);
});

test('les empreintes de référence : un témoin qui diffère ou manque est nommé', () => {
  const reference = { 'opus-48k': 'aaa', 'wav-mono-44k': 'bbb', 'flac-stereo-44k': 'ccc' };
  assert.deepEqual(referenceMismatches(reference, { 'opus-48k': 'aaa', 'wav-mono-44k': 'bbb', 'flac-stereo-44k': 'ccc', nouveau: 'x' }), []);
  assert.deepEqual(referenceMismatches(reference, { 'opus-48k': 'zzz', 'wav-mono-44k': 'bbb' }), ['flac-stereo-44k', 'opus-48k']);
});

test('en fumée, les témoins absents ne comptent pas mais un témoin présent qui diffère échoue', () => {
  const reference = { a: '1', b: '2', c: '3' };
  assert.deepEqual(referenceMismatches(reference, { a: '1' }, { partial: true }), []);
  assert.deepEqual(referenceMismatches(reference, { a: 'x' }, { partial: true }), ['a']);
});

test('loadReferenceFingerprints lit un dossier d’oracle ou un fichier', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ref-'));
  writeFileSync(join(dir, 'witness-fingerprints.json'), JSON.stringify({ a: '1' }));
  assert.deepEqual(loadReferenceFingerprints(dir), { a: '1' });
  assert.deepEqual(loadReferenceFingerprints(join(dir, 'witness-fingerprints.json')), { a: '1' });
  assert.throws(() => loadReferenceFingerprints(join(dir, 'absent')), /introuvable/);
});

// ---------------------------------------------------------------------------------------------------------------------
// Paire de routes d'un même binaire (l'analyse d'un son), sur des données fabriquées.

test('les charges de l\'analyse sont des paires de routes, l\'informative sans critère', () => {
  const loads = workloadsFor({ projects: [] });
  for (const name of ['analyse-4min', 'analyse-25min']) {
    assert.deepEqual(loads[name].routes, ANALYSIS_PAIR);
    assert.equal(loads[name].informative, undefined);
  }
  assert.equal(loads['analyse-25min'].input, 't:long-25min-stereo-48k');
  assert.deepEqual(loads['analyse-surcout-4min'].routes, ['enveloppe', 'analyse-a']);
  assert.equal(loads['analyse-surcout-4min'].informative, true);
  assert.deepEqual(workloadsFor({ smoke: true })['analyse-court'].routes, ANALYSIS_PAIR);
});

test('la liste des étapes porte la paire de routes, avec ou sans second binaire', () => {
  for (const binaryB of [undefined, 'b.exe']) {
    const names = buildSteps(bareContext({ binaryB })).map(step => step.name);
    for (const name of ['bench:analyse-4min', 'bench:analyse-25min', 'bench:analyse-surcout-4min', 'memory-analyse', 'cancel-analyse']) {
      assert.ok(names.includes(name), `${name} (binaryB : ${binaryB})`);
    }
    assert.ok(!names.includes('noise:analyse-4min'), 'une paire de routes n\'a pas d\'essai de bruit');
  }
  const smoke = buildSteps(bareContext({ smoke: true })).map(step => step.name);
  for (const name of ['bench:analyse-court', 'memory-analyse', 'cancel-analyse']) assert.ok(smoke.includes(name), name);
});

test('chaque côté d\'une paire mesure sa route ; une charge ordinaire reste la même des deux côtés', () => {
  const pair = { routes: ['analyse-avant', 'analyse'], input: 't:x' };
  assert.equal(sideWorkload(pair, 'A').route, 'analyse-avant');
  assert.equal(sideWorkload(pair, 'B').route, 'analyse');
  assert.equal(sideWorkload(pair, 'B').input, 't:x');
  const plain = { route: 'menus', input: 't:y' };
  assert.equal(sideWorkload(plain, 'A'), plain);
  assert.equal(sideWorkload(plain, 'B'), plain);
});

// Mesure fabriquée : A = route d'avant, B = route de l'analyse, avec une gigue déterministe.
async function fakePairs(ratio, { workload = { routes: ANALYSIS_PAIR, input: 't:x' } } = {}) {
  const decide = makeDecide(workload, true);
  let tick = 0;
  const jitter = () => 1 + (((tick += 7) % 11) - 5) / 400;
  return runPairs(async () => {
    const a = 1000 * jitter();
    const warmA = 900 * jitter();
    return { a, b: a * ratio * jitter(), warmA, warmB: warmA * ratio * jitter() };
  }, decide, { min: 10, max: 30 });
}

test('le verdict apparié passe quand l\'analyse est plus rapide et refuse une régression', async () => {
  const faster = await fakePairs(0.4);
  assert.equal(faster.result.cold.verdict, 'passé');
  assert.equal(faster.result.warm.verdict, 'passé');
  const slower = await fakePairs(1.2);
  assert.equal(slower.result.cold.verdict, 'régression');
  assert.equal(slower.pairs.length >= 10, true);
});

test('le seuil absolu d\'une charge courte s\'applique à la paire de routes', async () => {
  const short = { routes: ANALYSIS_PAIR, input: 't:x', absoluteMs: 20 };
  const decide = makeDecide(short, true);
  const pairs = Array.from({ length: 10 }, (_, i) => ({ a: 100 + i, b: 105 + i, warmA: 90, warmB: 92 }));
  assert.equal(decide(pairs).cold.verdict, 'passé', '+5 ms reste sous 20 ms');
  const late = pairs.map(p => ({ ...p, b: p.a + 60 }));
  assert.equal(decide(late).cold.verdict, 'régression');
});

test('le banc mono exige 2 %, le bruit préalable et le même binaire', () => {
  const loads = workloadsFor({ projects: [] });
  const mono = loads['mono-25min'];
  assert.deepEqual(mono.routes, ['analyse-a-sans-mono', 'analyse-a']);
  assert.equal(mono.relative, 1.02);
  assert.equal(loads['mono-bruit-25min'].noise, true);
  const step = buildSteps(bareContext()).find(s => s.name === 'bench:mono-25min');
  assert.ok(step.needs.includes(mono.prerequisite));
  const pairs = Array.from({ length: 10 }, () => ({ a: 1000, b: 1025, warmA: 1000, warmB: 1025 }));
  assert.equal(makeDecide(mono, true)(pairs).cold.verdict, 'régression');
  assert.equal(makeDecide(mono, true)(pairs).warm.verdict, 'régression');
});

test('la charge mono de 4 min compare sans/avec sommes à 2 %, après son propre bruit', () => {
  const loads = workloadsFor(bareContext({ binaryB: 'lot.exe' }));
  const mono = loads['mono-4min'];
  const noise = loads['mono-bruit-4min'];
  assert.equal(mono.input, 't:long-4min-mono-44k');
  assert.equal(noise.input, mono.input);
  assert.deepEqual(mono.routes, ['analyse-a-sans-mono', 'analyse-a']);
  assert.deepEqual(noise.routes, ['analyse-a-sans-mono', 'analyse-a-sans-mono']);
  assert.equal(mono.relative, 1.02);
  assert.equal(noise.relative, 1.02);
  assert.equal(noise.noise, true);
  assert.equal(mono.prerequisite, 'bench:mono-bruit-4min');
  const steps = buildSteps(bareContext({ binaryB: 'lot.exe' }));
  assert.ok(steps.find(s => s.name === 'bench:mono-4min').needs.includes(mono.prerequisite));
  assert.ok(steps.some(s => s.name === mono.prerequisite));
  const pairs = ratio => Array.from({ length: 10 }, () => ({ a: 1000, b: 1000 * ratio, warmA: 1000, warmB: 1000 * ratio }));
  for (const temperature of ['cold', 'warm']) {
    assert.equal(makeDecide(mono, true)(pairs(1.015))[temperature].verdict, 'passé');
    assert.equal(makeDecide(mono, true)(pairs(1.025))[temperature].verdict, 'régression');
  }
});

test('la mémoire de la paire se juge sur l\'écart des pics', () => {
  const pairs = delta => [0, 1, 2].map(i => ({ a: 900 + i * 3, b: 900 + i * 3 + delta }));
  assert.equal(memoryVerdict(pairs(10)).verdict, 'passé');
  assert.equal(memoryVerdict(pairs(150)).verdict, 'régression');
});

test("l'annulation de l'analyse exige annulée, sous la borne, sans ffmpeg restant", () => {
  const good = { cancelled: true, refusal: 'ORACLE_ANALYSIS_CANCELLED', latencyMs: 80, goneMs: 40 };
  assert.equal(analysisCancelCriteria([good, { ...good, latencyMs: 450 }], 2)[0].verdict, 'passé');
  for (const bad of [{ ...good, cancelled: false }, { ...good, latencyMs: 600 }, { ...good, goneMs: null },
    { ...good, refusal: 'ORACLE_ANALYSIS_FAILED' }, { ...good, refusal: null }]) {
    const [criterion] = analysisCancelCriteria([good, bad], 2);
    assert.equal(criterion.verdict, 'manqué');
    assert.equal(criterion.detail.length, 1);
  }
  assert.equal(analysisCancelCriteria([], 2)[0].verdict, 'manqué');
});

test("l'annulation de l'analyse manque si un essai n'a rapporté aucune ligne", () => {
  const good = { cancelled: true, refusal: 'ORACLE_ANALYSIS_CANCELLED', latencyMs: 80, goneMs: 40 };
  const nine = Array.from({ length: 9 }, () => good);
  const [criterion] = analysisCancelCriteria(nine, 10);
  assert.equal(criterion.verdict, 'manqué');
  assert.match(criterion.detail[0], /9 essai/);
  assert.equal(analysisCancelCriteria([...nine, good], 10)[0].verdict, 'passé');
});

// Annulation des générateurs contre la référence : seules les lignes du côté B portent la porte.
const CODES = { menus: 'GENERATION_CANCELLED', simple: 'GENERATION_CANCELLED', graphe: 'export-cancelled' };
const goodRow = (route, extra = {}) => ({ side: 'B', route, cancelled: true, refusal: CODES[route], childTrigger: true, ffmpegSeenBeforeRequest: true, tempCleanedAfterReturnMs: 0, latencyMs: 300, goneMs: 400, samplerPeriodMs: 60, tempEntriesLeft: 0, ...extra });
const routesOf = ['menus', 'simple', 'graphe'];
const fullRows = (n, extra) => routesOf.flatMap(route => Array.from({ length: n }, () => goodRow(route, extra)));

test("l'annulation des générateurs : une porte par route, côté B seul", () => {
  const rows = [...fullRows(2), { ...goodRow('graphe'), side: 'A', latencyMs: 440, goneMs: 516, tempEntriesLeft: 3 }];
  const criteria = generatorCancelCriteria(rows, { attempts: 2, routes: routesOf });
  assert.equal(criteria.length, 3);
  assert.ok(criteria.every(c => c.verdict === 'passé'), 'la ligne de A ne compte pas');
});

test("l'annulation des générateurs : latence, disparition de ffmpeg (période de relevé tolérée), temporaires, essai manquant", () => {
  const cases = [
    ['nettoyage a 500 ms', { tempCleanedAfterReturnMs: 200 }], ['nettoyage tardif', { tempCleanedAfterReturnMs: 201 }], ['nettoyage inconnu', { tempCleanedAfterReturnMs: undefined }], ['ancien binaire', { childTrigger: false }], ['latence', { latencyMs: 500 }], ['non annulé', { cancelled: false }], ['ffmpeg resté', { goneMs: null }],
    ['disparition trop tardive', { goneMs: 501 }], ['temporaires restants', { tempEntriesLeft: 1 }], ['latence absente', { latencyMs: null }],
    ['refus d un autre code', { refusal: 'GENERATION_AUDIO_FAILED' }], ['refus absent', { refusal: null }], ['aucun ffmpeg vu', { ffmpegSeenBeforeRequest: false }],
    ['disparition NaN', { goneMs: NaN }], ['temporaires inconnus', { tempEntriesLeft: undefined }], ['relevé trop lent', { samplerPeriodMs: 201, goneMs: 600 }],
  ];
  for (const [label, bad] of cases) {
    const rows = [...fullRows(2).filter(r => r.route !== 'simple'), goodRow('simple'), goodRow('simple', bad)];
    const verdicts = generatorCancelCriteria(rows, { attempts: 2, routes: routesOf });
    assert.deepEqual(verdicts.map(c => c.verdict), ['passé', 'manqué', 'passé'], label);
    assert.equal(verdicts[1].detail.length, 1, label);
  }
  assert.equal(generatorCancelCriteria(fullRows(1, { samplerPeriodMs: 200, goneMs: 500 }), { attempts: 1, routes: routesOf })[0].verdict, 'manqué', '500 ms exclus');
  assert.equal(generatorCancelCriteria(fullRows(1, { samplerPeriodMs: undefined, goneMs: 500 }), { attempts: 1, routes: routesOf })[0].verdict, 'manqué', 'période absente : borne stricte');
  assert.equal(generatorCancelCriteria(fullRows(1, { samplerPeriodMs: undefined, goneMs: 501 }), { attempts: 1, routes: routesOf })[0].verdict, 'manqué');
  assert.equal(generatorCancelCriteria(fullRows(1, { goneMs: 500 }), { attempts: 1, routes: routesOf })[0].verdict, 'manqué', 'limite 500 exclue');
  assert.equal(generatorCancelCriteria(fullRows(1, { goneMs: 501 }), { attempts: 1, routes: routesOf })[0].verdict, 'manqué');
  // Borne stricte de 500 ms, sans ajout de la periode de releve.
  assert.equal(generatorCancelCriteria(fullRows(1, { goneMs: 499 }), { attempts: 1, routes: routesOf })[0].verdict, 'passé');
  const missing = generatorCancelCriteria(fullRows(2).slice(1), { attempts: 2, routes: routesOf });
  assert.equal(missing[0].verdict, 'manqué');
  assert.match(missing[0].detail[0], /1 essai/);
  assert.equal(generatorCancelCriteria([], { attempts: 2, routes: routesOf }).every(c => c.verdict === 'manqué'), true);
});

test("cancel-long n'existe qu'avec --binary-b, hors fumée ; cancel existe toujours", () => {
  const names = ctx => buildSteps(bareContext(ctx)).map(step => step.name);
  assert.ok(names({}).includes('cancel') && !names({}).includes('cancel-long'));
  assert.ok(names({ binaryB: 'b.exe' }).includes('cancel-long'));
  assert.ok(!names({ smoke: true, binaryB: 'b.exe' }).includes('cancel-long'));
});

test('la mémoire mesure le 25 min en menus et en graphe, Toudou si donné', () => {
  const loads = workloadsFor({ projects: [] });
  assert.deepEqual(memoryCases({ smoke: false }, loads, false), [
    { route: 'menus', input: 't:long-25min-stereo-48k' }, { route: 'graphe', input: 't:long-25min-stereo-48k' }]);
  assert.deepEqual(memoryCases({ smoke: false }, loads, true).at(-1), { route: 'menus', input: 'p:toudou' });
  assert.deepEqual(memoryCases({ smoke: true }, loads, true), [loads.menus]);
});

test("le rapport rend binaryB des étapes qui le portent, pour qu'un --redo oublié se voie", () => {
  const report = buildReport({ cancel: { status: 'done', result: { binaryB: false, criteria: [] } }, memory: { status: 'done', result: { binaryB: true, criteria: [] } },
    setup: { status: 'done', result: {} } });
  assert.deepEqual(report.steps.map(l => l.binaryB), [false, true, undefined]);
});

test('le signal attend un enfant ffmpeg puis ne part qu une fois', async () => {
 let calls = 0;
 const trigger = cancellationTrigger(() => { calls += 1; });
 trigger.observe({ at: 10, ffmpegCount: 0 });
 assert.equal(calls, 0);
 assert.equal(trigger.observedAt, null);
 trigger.observe({ at: 20, ffmpegCount: 1 });
 await trigger.ready;
 trigger.observe({ at: 30, ffmpegCount: 2 });
 assert.equal(calls, 1);
 assert.equal(trigger.observedAt, 20);
 assert.ok(Number.isFinite(trigger.requestedAt));
});

test('absence de ffmpeg : delai borne et fin prematuree sont des echecs explicites', async () => {
 const trigger = cancellationTrigger(() => assert.fail('signal premature'));
 await assert.rejects(waitForDecoding(trigger, new Promise(() => {}), 5), /aucun ffmpeg enfant/);
 await assert.rejects(waitForDecoding(trigger, Promise.resolve()), /fin du processus sans ffmpeg/);
});
