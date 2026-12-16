import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import test from 'node:test';
import { config } from './config.mjs';
import { B1_STEP_NAMES, b1VariantPlan } from './b1-variants.mjs';
import { createRun } from './run-context.mjs';
import { DEFAULT_STEP_TIMEOUT_MS, DEFAULT_TIMEOUT_DIAGNOSTIC_MS, GENERATION_STEP_TIMEOUT_MS, defineSteps, parseStepArgs, runSteps } from './steps.mjs';

function fixture(t) {
  mkdirSync(resolve('e2e/artifacts'), { recursive: true });
  const dir = mkdtempSync(resolve('e2e/artifacts/steps-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  t.mock.method(console, 'log', () => {});
  const stateFile = join(dir, 'state.json');
  const makeCtx = (provenance = { head: 'head', diffSha256: 'diff' }) => ({
    name: 'b1-test', runDir: join(dir, 'run'), provenance, steps: [],
    check(label, ok, detail = {}) { this.steps.push({ label, ok, ...detail }); return ok; },
    finish(extra) { this.result = { ...extra, passed: !this.steps.some(step => step.ok === false) }; },
  });
  return { dir, stateFile, makeCtx, read: () => JSON.parse(readFileSync(stateFile, 'utf8')) };
}

test('arguments : options répétées et reste intact, valeurs manquantes refusées', () => {
  assert.deepEqual(parseStepArgs(['menus', '--redo', 'a', '--option', 'deux mots', '--from', 'b', '--redo', 'c', '--fresh']),
    { redo: ['a', 'c'], from: 'b', fresh: true, rest: ['menus', '--option', 'deux mots'] });
  assert.throws(() => parseStepArgs(['--redo']), /manquante/);
  assert.throws(() => parseStepArgs(['--from', '--fresh']), /manquante/);
  assert.equal(DEFAULT_STEP_TIMEOUT_MS, 300_000);
  assert.equal(GENERATION_STEP_TIMEOUT_MS, 720_000);
  assert.equal(DEFAULT_TIMEOUT_DIAGNOSTIC_MS, 20_000);
});

test('noms préfixés : arguments et reprise exacte sans modifier les noms simples', async t => {
  const f = fixture(t), calls = [];
  const steps = ['menus:monter', 'graphe:monter'].map(name => ({ name, run: () => calls.push(name) }));
  await runSteps(f.makeCtx(), steps, { stateFile: f.stateFile });
  calls.length = 0;
  await runSteps(f.makeCtx(), steps, { stateFile: f.stateFile, args: ['tout', '--redo', 'graphe:monter'] });
  assert.deepEqual(calls, ['graphe:monter']);
  assert.deepEqual(Object.keys(f.read().steps), ['menus:monter', 'graphe:monter']);
  assert.deepEqual(parseStepArgs(['tout', '--from', 'graphe:monter']),
    { redo: [], from: 'graphe:monter', fresh: false, rest: ['tout'] });
});

test('B1 : tout partage les états des variantes seules, redo et from traversent les groupes', async t => {
  const f = fixture(t), calls = [];
  const previous = config.workDir;
  config.workDir = f.dir;
  t.after(() => { config.workDir = previous; });
  async function play(args) {
    for (const group of b1VariantPlan(args)) {
      const steps = B1_STEP_NAMES.map(name => ({ name: `${group.variant}:${name}`, run: () => calls.push(`${group.variant}:${name}`) }));
      await runSteps(f.makeCtx(), steps, { variant: group.variant, args: group.args });
    }
  }
  await play(['menus']);
  await play(['graphe']);
  calls.length = 0;
  await play(['tout']);
  assert.deepEqual(calls, []);
  await play(['tout', '--redo', 'graphe:monter']);
  assert.deepEqual(calls, ['graphe:monter']);
  calls.length = 0;
  await play(['tout', '--from', 'menus:generer']);
  assert.deepEqual(calls, ['menus:generer', ...B1_STEP_NAMES.map(name => `graphe:${name}`)]);
  calls.length = 0;
  await play(['graphe', '--redo', 'monter']);
  assert.deepEqual(calls, ['graphe:monter']);
  calls.length = 0;
  await play(['tout', '--fresh']);
  assert.deepEqual(calls, ['menus', 'graphe'].flatMap(variant => B1_STEP_NAMES.map(name => `${variant}:${name}`)));
  for (const args of [['tout', '--redo', 'monter'], ['menus', '--redo', 'graphe:monter'], ['inconnu']]) {
    assert.throws(() => b1VariantPlan(args));
  }
});

test('B1 : expiration menus conserve le KO mais laisse démarrer le groupe graphe', async t => {
  const f = fixture(t), ctx = f.makeCtx();
  let expire, report;
  const runCtx = { ...ctx, finish(extra) { report = extra; } };
  const first = runSteps(runCtx, [
    { name: 'menus:monter', run: () => new Promise(() => {}) },
    { name: 'menus:ecouter', needs: ['menus:monter'], run() { assert.fail('menus arrêté'); } },
  ], { stateFile: f.stateFile, args: ['tout'], timers: { set(fn) { expire = fn; return 1; }, clear() {} } });
  expire();
  const menus = await first;
  const menusReport = report;
  let started = false;
  const graphState = join(f.dir, 'graphe.json');
  const graphe = await runSteps(runCtx, [{ name: 'graphe:preparer', run() { started = true; } }],
    { stateFile: graphState, args: ['tout'] });
  assert.equal(started, true);
  assert.deepEqual(menus.failed, ['menus:monter']);
  assert.deepEqual(menus.pending, ['menus:ecouter']);
  assert.deepEqual(graphe.done, ['graphe:preparer']);
  assert.equal(f.read().steps['menus:monter'].status, 'failed');
  assert.deepEqual(menusReport.resume, [
    'node e2e/run.mjs b1-test tout --redo menus:monter',
    'node e2e/run.mjs b1-test tout --from menus:ecouter',
  ]);
  assert.ok(ctx.steps.some(step => step.ok === false));
});

test('définition : doublons, besoins inconnus, futurs et auto-dépendance refusés immédiatement', () => {
  assert.throws(() => defineSteps([{ name: 'a' }, { name: 'a' }]), /dupliquée/);
  for (const needs of [['inconnu'], ['b'], ['a']]) {
    assert.throws(() => defineSteps([{ name: 'a', needs }, { name: 'b' }]), /besoin antérieur/);
  }
  const steps = [{ name: 'a' }, { name: 'b', needs: ['a'] }];
  assert.equal(defineSteps(steps), steps);
});

test('première course : état atomique après chaque étape, artefacts fusionnés, durées et rapport', async t => {
  const f = fixture(t), ctx = f.makeCtx();
  const file = join(f.dir, 'son.flac');
  let time = 0;
  const result = await runSteps(ctx, defineSteps([
    { name: 'a', run: ({ record }) => { writeFileSync(file, 'audio'); record('son', file); time = 12; } },
    { name: 'b', needs: ['a'], run: ({ artifacts }) => {
      assert.deepEqual(artifacts, { son: file });
      assert.equal(f.read().steps.a.status, 'done');
      assert.equal(existsSync(`${f.stateFile}.tmp`), false);
      time = 30;
    } },
  ]), { stateFile: f.stateFile, now: () => time });
  assert.deepEqual(result, { done: ['a', 'b'], failed: [], skipped: [], pending: [], resume: [] });
  assert.deepEqual(f.read().steps.a, { status: 'done', startedAt: new Date(0).toISOString(), durationMs: 12,
    artifacts: { son: file }, provenance: ctx.provenance, runDir: ctx.runDir });
  assert.deepEqual(ctx.result.stepRuns, [
    { name: 'a', status: 'done', startedAt: new Date(0).toISOString(), durationMs: 12, reprise: false },
    { name: 'b', status: 'done', startedAt: new Date(12).toISOString(), durationMs: 18, reprise: false },
  ]);
  assert.deepEqual(ctx.result.resume, []);
});

test('relance : aucune étape rejouée, reprise verte et runDir originel, artefacts conservés', async t => {
  const f = fixture(t);
  const file = join(f.dir, 'projet');
  writeFileSync(file, 'projet');
  let calls = 0;
  const steps = [{ name: 'a', run: ({ record }) => { calls++; record('projet', file); } }];
  const original = f.makeCtx();
  await runSteps(original, steps, { stateFile: f.stateFile });
  const ctx = f.makeCtx(); ctx.runDir += '-autre';
  const result = await runSteps(ctx, [...steps, { name: 'b', needs: ['a'], run: ({ artifacts }) => {
    assert.equal(artifacts.projet, file);
  } }], { stateFile: f.stateFile });
  assert.equal(calls, 1);
  assert.deepEqual(result.skipped, ['a']);
  assert.deepEqual(result.done, ['a', 'b']);
  assert.equal(ctx.steps[0].ok, true);
  assert.equal(ctx.steps[0].reprise, true);
  assert.equal(ctx.steps[0].runDir, original.runDir);
  assert.equal(ctx.result.stepRuns[0].reprise, true);
});

test('exception : échec persisté, relance KO sans appel, redo répare', async t => {
  const f = fixture(t);
  let calls = 0;
  const steps = [{ name: 'a', run: () => { if (++calls === 1) throw new Error('cassé'); } }];
  const first = await runSteps(f.makeCtx(), steps, { stateFile: f.stateFile });
  assert.deepEqual(first.failed, ['a']);
  assert.match(f.read().steps.a.error, /cassé/);
  const ctx = f.makeCtx();
  const second = await runSteps(ctx, steps, { stateFile: f.stateFile });
  assert.equal(calls, 1);
  assert.deepEqual(second.failed, ['a']);
  assert.equal(ctx.result.passed, false);
  assert.match(ctx.steps[0].label, /échouée lors d'une course précédente/);
  const third = await runSteps(f.makeCtx(), steps, { stateFile: f.stateFile, args: ['--redo', 'a'] });
  assert.equal(calls, 2);
  assert.deepEqual(third.done, ['a']);
  assert.equal(f.read().steps.a.status, 'done');
  const emptyError = await runSteps(f.makeCtx(), [{ name: 'a', run() { throw new Error(''); } }],
    { stateFile: f.stateFile, args: ['--redo', 'a'] });
  assert.deepEqual(emptyError.failed, ['a']);
  assert.equal(f.read().steps.a.status, 'failed');
});

test('contrôle faux sans exception : étape failed et parcours KO', async t => {
  const f = fixture(t), ctx = f.makeCtx();
  const result = await runSteps(ctx, [{ name: 'a', run: () => ctx.check('oracle', false) }], { stateFile: f.stateFile });
  assert.deepEqual(result.failed, ['a']);
  assert.equal(f.read().steps.a.status, 'failed');
  assert.equal(ctx.result.passed, false);
});

test('from : rejoue exactement le suffixe demandé', async t => {
  const f = fixture(t), calls = [];
  const steps = ['a', 'b', 'c'].map(name => ({ name, run: () => calls.push(name) }));
  await runSteps(f.makeCtx(), steps, { stateFile: f.stateFile });
  calls.length = 0;
  await runSteps(f.makeCtx(), steps, { stateFile: f.stateFile, args: ['--from', 'b'] });
  assert.deepEqual(calls, ['b', 'c']);
});

test('fresh : ignore et réécrit tout état, même les anciennes étapes retirées', async t => {
  const f = fixture(t);
  await runSteps(f.makeCtx(), [{ name: 'ancien', run() {} }], { stateFile: f.stateFile });
  let calls = 0;
  const steps = [{ name: 'a', run: () => calls++ }];
  await runSteps(f.makeCtx(), steps, { stateFile: f.stateFile });
  await runSteps(f.makeCtx(), steps, { stateFile: f.stateFile, args: ['--fresh'] });
  assert.equal(calls, 2);
  assert.deepEqual(Object.keys(f.read().steps), ['a']);
});

test('needs : non faite donne null sans appel, les indépendantes continuent', async t => {
  const f = fixture(t), ctx = f.makeCtx();
  let dependent = 0, independent = 0;
  const result = await runSteps(ctx, [
    { name: 'a', run() { throw new Error('KO'); } },
    { name: 'b', needs: ['a'], run: () => dependent++ },
    { name: 'c', run: () => independent++ },
  ], { stateFile: f.stateFile });
  assert.equal(dependent, 0);
  assert.equal(independent, 1);
  assert.equal(ctx.steps.find(step => /non exécutée : a non faite/.test(step.label)).ok, null);
  assert.deepEqual(result.pending, ['b']);
  assert.deepEqual(result.resume, ['node e2e/run.mjs b1-test --redo a', 'node e2e/run.mjs b1-test --from b']);
});

test('délai : minuterie injectée, diagnostic, KO, arrêt et commandes exactes affichées et rapportées', async t => {
  const f = fixture(t), ctx = f.makeCtx(), lines = [];
  t.mock.method(console, 'log', line => lines.push(line));
  let fire, cleared, diagnostic, next = 0, time = 0;
  const promise = runSteps(ctx, [
    { name: 'lent', timeoutMs: 42, run: () => new Promise(() => {}) },
    { name: 'suite', run: () => next++ },
  ], { stateFile: f.stateFile, args: ['menus', 'deux mots', "l'été"], now: () => time,
    timers: { set(fn, ms) {
      assert.equal(ms, fire ? 20_000 : 42);
      if (!fire) fire = fn;
      return 123;
    }, clear(id) { cleared = id; } },
    onTimeout: ({ step }) => { diagnostic = step.name; },
  });
  time = 42; fire();
  const result = await promise;
  assert.equal(cleared, 123);
  assert.equal(diagnostic, 'lent');
  assert.equal(next, 0);
  assert.equal(ctx.steps.find(step => /étape lent : délai 42 dépassé/.test(step.label)).ok, false);
  assert.deepEqual(result.failed, ['lent']);
  assert.deepEqual(result.pending, ['suite']);
  assert.equal(f.read().steps.lent.status, 'failed');
  assert.equal(f.read().steps.lent.durationMs, 42);
  assert.deepEqual(result.resume, [
    "node e2e/run.mjs b1-test menus 'deux mots' 'l''été' --redo lent",
    "node e2e/run.mjs b1-test menus 'deux mots' 'l''été' --from suite",
  ]);
  assert.deepEqual(lines, result.resume);
  assert.deepEqual(ctx.result.resume, result.resume);
  assert.equal(ctx.result.passed, false);
});

test('délai par défaut : cinq minutes et minuterie libérée après succès', async t => {
  const f = fixture(t);
  let cleared;
  await runSteps(f.makeCtx(), [{ name: 'a', run() {} }], { stateFile: f.stateFile,
    timers: { set(_fn, ms) { assert.equal(ms, 300_000); return 7; }, clear(id) { cleared = id; } },
  });
  assert.equal(cleared, 7);
});

test('artefact absent : échec malgré retour normal, chemin déclaré absolu', async t => {
  const f = fixture(t);
  const path = join(f.dir, 'absent');
  const result = await runSteps(f.makeCtx(), [{ name: 'a', run: ({ record }) => record('son', relative(process.cwd(), path)) }], { stateFile: f.stateFile });
  assert.deepEqual(result.failed, ['a']);
  assert.match(f.read().steps.a.error, /artefact absent/);
  assert.equal(f.read().steps.a.artifacts.son, resolve(path));
});

test('artefact supprimé : une étape faite est rejouée', async t => {
  const f = fixture(t), file = join(f.dir, 'son');
  let calls = 0;
  const steps = [{ name: 'a', run: ({ record }) => { calls++; writeFileSync(file, 'son'); record('son', file); } }];
  await runSteps(f.makeCtx(), steps, { stateFile: f.stateFile });
  rmSync(file);
  const result = await runSteps(f.makeCtx(), steps, { stateFile: f.stateFile });
  assert.equal(calls, 2);
  assert.deepEqual(result.skipped, []);
  assert.equal(existsSync(file), true);
});

test('autre provenance : head ou diff donne null, jamais vert ni besoin satisfait', async t => {
  const f = fixture(t);
  let calls = 0;
  const steps = [{ name: 'a', run: () => calls++ }];
  await runSteps(f.makeCtx(), steps, { stateFile: f.stateFile });
  for (const provenance of [{ head: 'autre', diffSha256: 'diff' }, { head: 'head', diffSha256: 'autre' }]) {
    const ctx = f.makeCtx(provenance);
    const result = await runSteps(ctx, [...steps, { name: 'b', needs: ['a'], run: () => calls++ }], { stateFile: f.stateFile });
    assert.equal(ctx.steps[0].ok, null);
    assert.match(ctx.steps[0].label, /faite sur un autre code/);
    assert.deepEqual(result.done, []);
    assert.deepEqual(result.pending, ['b']);
  }
  assert.equal(calls, 1);
});

test('nom inconnu : redo et from refusés avant tout appel et toute écriture', async t => {
  const f = fixture(t);
  let calls = 0;
  for (const option of ['--redo', '--from']) {
    await assert.rejects(runSteps(f.makeCtx(), [{ name: 'a', run: () => calls++ }],
      { stateFile: f.stateFile, args: [option, 'inconnue', '--fresh'] }), /Étape inconnue/);
  }
  assert.equal(calls, 0);
  assert.equal(existsSync(f.stateFile), false);
});

test('chemin par défaut : état sous workDir/state, variante isolée du run', async t => {
  const f = fixture(t), previous = config.workDir;
  config.workDir = f.dir;
  t.after(() => { config.workDir = previous; });
  await runSteps(f.makeCtx(), [{ name: 'a', run() {} }], { variant: 'menus' });
  assert.equal(existsSync(join(f.dir, 'state', 'b1-test-menus.json')), true);
  assert.equal(existsSync(join(f.dir, 'run', 'state.json')), false);
});

test('contexte réel : startedAt, durée du parcours, provenance et extras écrits dans result.json', async t => {
  const f = fixture(t), previous = config.workDir;
  config.workDir = f.dir;
  t.after(() => { config.workDir = previous; });
  let time = 1000;
  t.mock.method(Date, 'now', () => time);
  const ctx = createRun('test-duree');
  const provenance = JSON.parse(readFileSync(join(ctx.runDir, 'provenance.json'), 'utf8'));
  assert.deepEqual(ctx.provenance, { head: provenance.head, diffSha256: provenance.diffSha256,
    untrackedSha256: createHash('sha256').update(JSON.stringify(provenance.untrackedSha256)).digest('hex') });
  time = 1234;
  await runSteps(ctx, [{ name: 'a', run() {} }], { stateFile: f.stateFile });
  const saved = JSON.parse(readFileSync(join(ctx.runDir, 'result.json'), 'utf8'));
  assert.equal(saved.startedAt, new Date(1000).toISOString());
  assert.equal(saved.durationMs, 234);
  assert.deepEqual(saved.resume, []);
  assert.equal(saved.stepRuns[0].name, 'a');
});

test('non suivi modifié entre deux courses : reprise null, jamais verte', async t => {
  const f = fixture(t), previous = config.workDir;
  config.workDir = f.dir;
  t.after(() => { config.workDir = previous; });
  const source = join(import.meta.dirname, `untracked-${process.pid}.tmp`);
  t.after(() => rmSync(source, { force: true }));
  writeFileSync(source, 'première version');
  const first = createRun('test-untracked-avant');
  const steps = [{ name: 'a', run() {} }];
  await runSteps(first, steps, { stateFile: f.stateFile });
  writeFileSync(source, 'version corrigée');
  const second = createRun('test-untracked-apres');
  assert.equal(first.provenance.head, second.provenance.head);
  assert.equal(first.provenance.diffSha256, second.provenance.diffSha256);
  assert.notEqual(first.provenance.untrackedSha256, second.provenance.untrackedSha256);
  await runSteps(second, steps, { stateFile: f.stateFile });
  assert.equal(second.steps[0].ok, null);
  assert.ok(second.steps.every(step => step.ok !== true));
});

test('diagnostic bloqué : état failed avant appel, délai injecté, fin KO et reprise listée', async t => {
  const f = fixture(t), ctx = f.makeCtx();
  const callbacks = [], cleared = [];
  let entered;
  const started = new Promise(resolve => { entered = resolve; });
  const promise = runSteps(ctx, [
    { name: 'lent', timeoutMs: 42, run: () => new Promise(() => {}) },
    { name: 'suite', run() { assert.fail('course arrêtée'); } },
  ], { stateFile: f.stateFile, diagnosticTimeoutMs: 7,
    timers: { set(fn, ms) { callbacks.push({ fn, ms }); return callbacks.length; }, clear(id) { cleared.push(id); } },
    onTimeout() {
      assert.equal(f.read().steps.lent.status, 'failed');
      assert.equal(f.read().steps.lent.error, 'délai 42 dépassé');
      entered();
      return new Promise(() => {});
    },
  });
  callbacks[0].fn();
  await started;
  assert.deepEqual(callbacks.map(timer => timer.ms), [42, 7]);
  callbacks[1].fn();
  const result = await promise;
  assert.deepEqual(cleared, [1, 2]);
  assert.equal(f.read().steps.lent.status, 'failed');
  assert.equal(ctx.result.passed, false);
  assert.deepEqual(result.failed, ['lent']);
  assert.deepEqual(result.pending, ['suite']);
  assert.deepEqual(result.resume, ['node e2e/run.mjs b1-test --redo lent', 'node e2e/run.mjs b1-test --from suite']);
  assert.ok(ctx.steps.some(check => check.ok === false && /diagnostic de délai en échec/.test(check.label)
    && /délai diagnostic 7 dépassé/.test(check.error)));
});
