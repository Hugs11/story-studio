import assert from 'node:assert/strict';
import test from 'node:test';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { assessResult, executeCampaign, executeCampaignWithSignals, extractRunDir, parseArgs, planCampaign, renderReport, summarize, validateList } from './campaign.mjs';
import { findCampaignResult, launchCampaignChild } from './campaign-runner.mjs';

const provenance = { head: 'abc', diffSha256: 'def', untrackedSha256: {} };
const list = validateList([{ name: 'a', timeoutMs: 100 }, { name: 'b', args: ['tout', '--fresh'], timeoutMs: 200 }], ['a', 'b']);
const options = overrides => ({ ...parseArgs(['courte']), ...overrides });
const previous = { provenance, runs: { '1:a': { verdict: 'OK' }, '1:b': { verdict: 'KO' } } };
function fixture(t) {
  const root = join(import.meta.dirname, '..', 'artifacts');
  mkdirSync(root, { recursive: true });
  const dir = mkdtempSync(join(root, 'campaign-fixture-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('validation : noms, arguments, délais, doublons et options refusés', () => {
  for (const entry of [{ name: 'inconnu', timeoutMs: 1 }, { name: 'a', args: 'x', timeoutMs: 1 }, { name: 'a', args: [1], timeoutMs: 1 }, { name: 'a' }]) {
    assert.throws(() => validateList([entry], ['a']));
  }
  assert.throws(() => validateList([list[0], list[0]], ['a']));
  for (const args of [[], ['../x'], ['courte', '--repeat', '0'], ['courte', '--redo'], ['courte', '--autre']]) assert.throws(() => parseArgs(args));
});

test('reprise : faits ET échecs sautés ; autre code, redo, from, fresh', () => {
  const plan = overrides => planCampaign(list, options(overrides), previous, provenance);
  assert.deepEqual(plan().jobs.map(job => job.play), [false, false]);
  assert.deepEqual(plan({ redo: ['b'] }).jobs.map(job => job.play), [false, true]);
  assert.deepEqual(plan({ from: 'a' }).jobs.map(job => job.play), [true, true]);
  assert.deepEqual(plan({ from: 'b' }).jobs.map(job => job.play), [false, true]);
  assert.deepEqual(plan({ fresh: true }).jobs.map(job => job.play), [true, true]);
  for (const changed of [{ ...provenance, head: 'new' }, { ...provenance, diffSha256: 'new' }, { ...provenance, untrackedSha256: { file: 'new' } }]) {
    const result = planCampaign(list, options(), previous, changed);
    assert.equal(result.changed, true);
    assert.ok(result.jobs.every(job => job.play));
  }
  assert.throws(() => plan({ redo: ['inconnu'] }));
  assert.deepEqual(plan({ repeat: 3 }).jobs.map(job => job.play), [false, false, true, true, true, true]);
  assert.deepEqual(previous.runs['1:b'], { verdict: 'KO' });
});

test('runDir : espaces, CRLF, KO et dernière ligne de verdict', () => {
  assert.equal(extractRunDir('bruit\nPARCOURS OK - C:\\un dossier\\a\r\nPARCOURS KO (1) - C:\\échec avec espaces\r\n'), 'C:\\échec avec espaces');
  assert.equal(extractRunDir('sortie 0'), null);
});

test('contre-épreuves : sortie 0 sans résultat, délai et non concluants jamais verts', () => {
  assert.equal(assessResult({ exitCode: 0 }, null).verdict, 'SANS RESULTAT');
  assert.equal(assessResult({ exitCode: 0, timedOut: true }, { passed: true }).verdict, 'DELAI');
  const result = assessResult({ exitCode: 0 }, { passed: true, inconclusive: ['pas mesuré'], durationMs: 42, resume: ['reprise'] });
  assert.equal(result.verdict, 'NON CONCLUANT');
  assert.equal(result.passed, true);
  assert.equal(result.inconclusive, 1);
  assert.equal(result.durationMs, 42);
  assert.equal(assessResult({ exitCode: 1 }, { passed: true }).verdict, 'KO');
  assert.equal(assessResult({ exitCode: 0 }, { passed: false, failed: ['signal observé'] }).firstFailed, 'signal observé');
});

test('trois répétitions séquentielles, état sauvé, instabilité et rapport', async () => {
  const plan = planCampaign(list, options({ repeat: 3 }), null, provenance);
  let active = 0, calls = [], saves = 0;
  const result = await executeCampaign(plan, {
    launch: async job => {
      assert.equal(active++, 0);
      calls.push(job.key);
      assert.deepEqual(job.args, list.find(entry => entry.name === job.name).args);
      await Promise.resolve();
      active--;
      return { exitCode: job.repetition === 2 && job.name === 'a' ? 1 : 0, durationMs: 12 };
    },
    readResult: async () => ({ result: { passed: true, resume: ['node reprise'], durationMs: 10 }, runDir: 'run', captures: ['run/001-echec.png'] }),
    save: async () => { saves++; }, report: async () => {},
  });
  assert.deepEqual(calls, ['1:a', '1:b', '2:a', '2:b', '3:a', '3:b']);
  assert.equal(saves, 6);
  assert.deepEqual(result.unstable, ['a']);
  assert.equal(result.verdict, 'KO');
  const markdown = renderReport({ ...result, provenance, list: 'courte', startedAt: '2026-12-06', quarantine: [] });
  for (const text of ['abc', '001-echec.png', 'répétition 3', 'node reprise', 'node e2e/campaign.mjs courte --redo a', 'Proposition quarantaine']) assert.ok(markdown.includes(text), text);
  let launches = 0;
  await executeCampaign(planCampaign(list, options({ repeat: 3 }), plan.state, provenance), {
    launch: () => { launches++; }, readResult: () => {}, save: () => {}, report: () => {},
  });
  assert.equal(launches, 0);
});

test('quarantaine jamais verte même hors liste ; parcours toujours joué', async () => {
  const quarantine = [{ name: 'a', reason: 'instable', since: '2026-12-06' }];
  let calls = 0;
  const result = await executeCampaign(planCampaign(list, options(), null, provenance), {
    launch: async () => { calls++; return { exitCode: 0 }; },
    readResult: async () => ({ result: { passed: true } }), save: () => {}, report: () => {}, quarantine,
  });
  assert.equal(calls, 2);
  assert.equal(result.verdict, 'KO');
  assert.equal(result.runs[0].verdict, 'QUARANTAINE');
  assert.equal(result.runs[0].observedVerdict, 'OK');
  assert.equal(summarize([{ name: 'b', verdict: 'OK' }], quarantine).verdict, 'KO');
  assert.deepEqual(summarize([
    { name: 'a', verdict: 'QUARANTAINE', observedVerdict: 'OK' },
    { name: 'a', verdict: 'QUARANTAINE', observedVerdict: 'KO' },
    { name: 'a', verdict: 'QUARANTAINE', observedVerdict: 'OK' },
  ], quarantine).unstable, ['a']);
});

test('délai avec arrêt incomplet : état DELAI et rapport sauvegardés, aucun enfant suivant', async () => {
  const plan = planCampaign(list, options(), null, provenance);
  let calls = 0, saved = false, reported = false;
  await assert.rejects(executeCampaign(plan, {
    launch: async () => { calls++; return { timedOut: true, fatal: true, error: 'nettoyage refusé' }; },
    readResult: async () => ({ result: { passed: true } }),
    save: async state => { saved = state.runs['1:a'].verdict === 'DELAI'; },
    report: async runs => { reported = runs[0].verdict === 'DELAI'; },
  }), /Arrêt incomplet/);
  assert.equal(calls, 1);
  assert.equal(saved, true);
  assert.equal(reported, true);
});

test('enfant sorti 0 sans résultat : échec conservé puis sauté à la reprise', async () => {
  const plan = planCampaign([list[0]], options(), null, provenance);
  const result = await executeCampaign(plan, {
    launch: async () => ({ exitCode: 0, durationMs: 20 }),
    readResult: async () => ({ result: null, runDir: null }), save: async () => {}, report: async () => {},
  });
  assert.equal(result.verdict, 'KO');
  assert.equal(result.runs[0].verdict, 'SANS RESULTAT');
  assert.equal(planCampaign([list[0]], options(), plan.state, provenance).jobs[0].play, false);
});

test('résultat : ligne prioritaire, repli récent, anciens résultats exclus et captures récursives', t => {
  const dir = fixture(t);
  const old = join(dir, 'runs', 'a-old');
  const recent = join(dir, 'runs', 'a-new');
  mkdirSync(old, { recursive: true });
  mkdirSync(join(recent, 'captures'), { recursive: true });
  writeFileSync(join(recent, 'result.json'), JSON.stringify({ passed: true }));
  writeFileSync(join(recent, 'captures', '001-echec.png'), 'image');
  const found = findCampaignResult({ name: 'a' }, { started: statSync(recent).birthtimeMs, verdictLine: null }, dir);
  assert.equal(found.runDir, recent);
  assert.equal(found.captures.length, 1);
  assert.equal(findCampaignResult({ name: 'a' }, { started: Date.now() + 1000 }, dir).result, null);
  assert.equal(findCampaignResult({ name: 'a' }, { started: Date.now() + 1000, verdictLine: `PARCOURS OK - ${recent}` }, dir).result.passed, true);
  writeFileSync(join(recent, 'result.json'), '{cassé');
  assert.equal(findCampaignResult({ name: 'a' }, { started: 0, verdictLine: `PARCOURS OK - ${recent}` }, dir).result, null);
});

test('enfant injecté : argv sans shell, PID propre, délai -> arbre puis app ; journal entier et console bornée', async t => {
  const dir = fixture(t), events = [], printed = [];
  const child = new EventEmitter();
  child.pid = 123;
  child.stdout = new PassThrough(); child.stderr = new PassThrough();
  let fire;
  const promise = launchCampaignChild({ name: 'b', repetition: 2, args: ['tout', '--fresh'], timeoutMs: 99 }, dir, {
    spawnChild: (exe, args, settings) => {
      assert.equal(exe, process.execPath);
      assert.deepEqual(args, ['e2e/run.mjs', 'b', 'tout', '--fresh']);
      assert.equal(settings.shell, false);
      assert.equal(settings.env.SS_E2E_PID_FILE, join(dir, '2-b-pids.json'));
      return child;
    },
    timers: { set: (callback, ms) => { assert.equal(ms, 99); fire = callback; return 1; }, clear: () => {} },
    stopTree: async c => { assert.equal(c, child); events.push('arbre'); },
    cleanup: async () => { events.push('app'); child.stdout.end(); child.stderr.end(); child.emit('close', null); },
    print: line => printed.push(line),
  });
  child.stdout.write(Array.from({ length: 60 }, (_, i) => `ligne ${i}\n`).join('') + 'PARCOURS OK - un dossier\n');
  fire();
  const outcome = await promise;
  assert.deepEqual(events, ['arbre', 'app']);
  assert.equal(outcome.timedOut, true);
  assert.equal(extractRunDir(outcome.verdictLine), 'un dossier');
  assert.ok(printed.length <= 22);
  assert.ok(!printed.includes('ligne 0'));
  assert.match(readFileSync(outcome.logFile, 'utf8'), /ligne 0/);
});

test('arrêt refusé et enfant sans close : attente bornée, verdict nommé, aucun suivant', { timeout: 2000 }, async t => {
  const dir = fixture(t), events = [];
  const child = new EventEmitter();
  child.stdout = new PassThrough(); child.stderr = new PassThrough();
  child.unref = () => events.push('unref');
  let fire, calls = 0;
  const plan = planCampaign(list, options(), null, provenance);
  const execution = executeCampaignWithSignals(plan, {
    list: 'courte',
    launch: () => {
      calls++;
      return launchCampaignChild(plan.jobs[0], dir, {
        spawnChild: () => child, closeTimeoutMs: 10, print: () => {},
        timers: { set: callback => { fire = callback; }, clear: () => {} },
        stopTree: async () => { events.push('arbre'); throw new Error('taskkill refusé'); },
        cleanup: async () => { events.push('app'); },
      });
    },
    readResult: async () => ({ result: null }), save: () => {}, report: () => {},
  }, new EventEmitter());
  fire();
  await assert.rejects(execution, /arrêt impossible.*close absent/);
  assert.equal(calls, 1);
  assert.equal(plan.state.runs['1:a'].verdict, 'arrêt impossible');
  assert.deepEqual(events, ['arbre', 'app', 'unref']);
});

for (const name of ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGBREAK']) {
  test(`${name} pendant une étape : arbre et app arrêtés, rapport INTERROMPUE avec reprise`, { timeout: 2000 }, async t => {
    const dir = fixture(t), source = new EventEmitter(), events = [];
    const child = new EventEmitter();
    child.stdout = new PassThrough(); child.stderr = new PassThrough();
    const plan = planCampaign(list, options(), null, provenance);
    let calls = 0;
    const reportFile = join(dir, 'campagne.md');
    const execution = executeCampaignWithSignals(plan, {
      list: 'courte',
      launch: (job, signal) => {
        calls++;
        return launchCampaignChild(job, dir, {
          signal, spawnChild: () => child, print: () => {},
          stopTree: async c => { assert.equal(c, child); events.push('arbre'); },
          cleanup: async file => {
            assert.equal(file, join(dir, '1-a-pids.json'));
            events.push('app'); child.stdout.end(); child.stderr.end(); child.emit('close', null);
          },
        });
      },
      readResult: () => assert.fail('résultat interrompu non lu'),
      save: () => assert.fail('étape interrompue non sauvegardée'),
      report: (runs, summary) => writeFileSync(reportFile, renderReport({
        list: 'courte', provenance, startedAt: '2026-12-06', runs, ...summary,
      })),
    }, source);
    source.emit(name);
    source.emit(name); // Une seconde notification ne relance pas le nettoyage.
    await assert.rejects(execution, new RegExp(name));
    assert.deepEqual(events, ['arbre', 'app']);
    assert.equal(calls, 1);
    assert.equal(source.exitCode, 1);
    assert.equal(source.listenerCount(name), 0);
    assert.deepEqual(plan.state.runs, {});
    const markdown = readFileSync(reportFile, 'utf8');
    for (const text of ['INTERROMPUE', name, 'node e2e/campaign.mjs courte --redo a', 'node e2e/run.mjs a --fresh']) assert.ok(markdown.includes(text), text);
  });
}
