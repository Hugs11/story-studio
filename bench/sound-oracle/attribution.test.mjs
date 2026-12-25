import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { attributionSteps, attributionSummary } from './seance-plan.mjs';
import { attributionWorkloads, buildSteps, makeDecide, sideWorkload } from './steps.mjs';
import { summarizeMenuTrace } from './menu-inventory.mjs';

const ctx = extra => ({ repo: resolve('.'), runDir: '.', oracle: '.', scratch: '.', binDir: '.',
  inputsFile: '.', witnessDir: '.', log() {}, timeouts: {}, ...extra });

test('R ne reçoit aucun drapeau ; H− et H+ ont les bons côtés', () => {
  const loads = attributionWorkloads();
  for (const route of ['menus', 'pastille']) {
    const residual = loads[`${route}-r-hmoins`];
    assert.equal(residual.routes, undefined);
    assert.equal(sideWorkload(residual, 'A').monoEnabled, undefined);
    assert.equal(sideWorkload(residual, 'B').monoEnabled, false);
    const pcm = loads[`${route}-hmoins-hplus`];
    assert.equal(pcm.headOnly, true);
    assert.equal(sideWorkload(pcm, 'A').monoEnabled, false);
    assert.equal(sideWorkload(pcm, 'B').monoEnabled, true);
  }
});

test('séance ordonnée, états séparés, portes de bruit et délais', () => {
  const binary = process.execPath;
  const steps = attributionSteps(ctx({ binary, referenceBinary: binary }));
  const names = steps.map(s => s.name);
  assert.ok(names.indexOf('noise:menus') < names.indexOf('bench:mono-4min'));
  assert.ok(names.indexOf('bench:mono-4min') < names.indexOf('bench:pastille-r-hmoins'));
  assert.ok(names.indexOf('bench:pastille-hmoins-hplus') < names.indexOf('bench:menus-r-hmoins'));
  assert.equal(names.length, new Set(names).size);
  for (const step of steps.filter(s => /-(r-hmoins|hmoins-hplus)$/.test(s.name))) {
    assert.ok(step.needs.includes('noise:menus'));
    assert.ok(step.needs.includes('bench:mono-bruit-4min'));
    assert.equal(step.timeoutMin, 12);
  }
});

test('mon-projet absent : erreur explicite avant tout processus', async () => {
  // Absent d'un clone où rien n'a encore été compilé.
  mkdirSync(resolve('src-tauri/target'), { recursive: true });
  const dir = mkdtempSync(join(resolve('src-tauri/target'), 'attribution-test-'));
  try {
    writeFileSync(join(dir, 'inputs.json'), JSON.stringify({ inputs: [] }));
    const steps = buildSteps(ctx({ attributionSession: true, inputsFile: join(dir, 'inputs.json'), binaryB: 'head', binary: 'ref' }));
    await assert.rejects(steps.find(s => s.name === 'bench:menus-r-hmoins').run(), /p:mon-projet.*absente/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('ms appariées, médianes, IC et seuils conservés', () => {
  const pairs = Array.from({ length: 10 }, () => ({ a: 100, b: 102.5, warmA: 80, warmB: 82 }));
  const result = makeDecide({}, true)(pairs);
  assert.equal(result.cold.verdict, 'passé');
  assert.equal(result.cold.differenceMs.median, 2.5);
  assert.equal(result.cold.differenceMs.low, 2.5);
  assert.equal(makeDecide({ relative: 1.02 }, true)(pairs).cold.verdict, 'régression');
  const line = attributionSummary({ 'bench:x': { result: { result } } });
  assert.match(line, /médiane ratio.*IC95 ratio.*2.500 ms.*IC95 Δ moyen/);
});

test('relevé par contenu : sources mutualisées, sortie, canaux et lancements', () => {
  const report = summarizeMenuTrace([
    { input: 'w/snapshots/a', sha256: 'a', bytes: 10, success: true, args: ['astats@clip'], stderr: 'Audio: pcm, 44100 Hz, mono' },
    { input: 'w/outputs/b', sha256: 'b', bytes: 8, success: true, args: ['ebur128'], stderr: 'Audio: mp3, 44100 Hz, mono' },
  ], [{ sha256: 'a', bytes: 10 }, { sha256: 'a', bytes: 10 }], [{ size: 8 }]);
  assert.equal(report.contents[0].copiedBytes, 20);
  assert.equal(report.contents[0].sourcePasses, 1);
  assert.equal(report.contents[1].outputPasses, 1);
  assert.equal(report.outputFingerprintBytes, 8);
  assert.deepEqual(report.contents[0].channels, ['mono']);
});
