import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { config } from './config.mjs';
import { createRun, runWithReport } from './run-context.mjs';
import { launchApp, stopLaunchedApps } from './launch.mjs';

for (const verdict of [false, true]) {
  test(`harnais : verdict ${verdict} prioritaire sur le ok opposé du détail`, t => {
    const workDir = mkdtempSync(join(import.meta.dirname, 'check-verdict-'));
    const previous = config.workDir;
    config.workDir = workDir;
    const lines = [];
    t.mock.method(console, 'log', line => lines.push(line));
    try {
      const ctx = createRun('b1-atelier-champ');
      const label = 'contre-épreuve : B/C inversés rejetés';
      const detail = { ok: !verdict, mismatches: [{ expected: '880', actual: '660' }] };
      assert.equal(ctx.check(label, verdict, detail), verdict);
      ctx.finish();
      const saved = JSON.parse(readFileSync(join(ctx.runDir, 'result.json'), 'utf8'));
      assert.equal(saved.passed, verdict);
      assert.deepEqual(saved.failed, verdict ? [] : [label]);
      assert.deepEqual(saved.steps, [{ label, mismatches: detail.mismatches, detailOk: !verdict, ok: verdict }]);
      assert.equal(detail.ok, !verdict);
      assert.equal(lines[0], `${verdict ? 'OK ' : 'KO '} ${label}`);
      assert.match(lines.at(-1), verdict ? /PARCOURS OK/ : /PARCOURS KO \(1\)/);
    } finally {
      config.workDir = previous;
      rmSync(workDir, { recursive: true, force: true });
    }
  });
}

test('harnais : deux non-concluants sont cités sans changer passed', t => {
  const workDir = mkdtempSync(join(tmpdir(), 'e2e-inconclusive-'));
  const previous = config.workDir;
  config.workDir = workDir;
  const lines = [];
  t.mock.method(console, 'log', line => lines.push(line));
  try {
    const ctx = createRun('c4-invariants');
    ctx.check('invariant vérifié', true);
    ctx.check('multi-sélection', null, { reason: 'survol absent' });
    ctx.check('déplacement', null, { reason: 'coordonnées absentes' });
    const result = ctx.finish();
    const saved = JSON.parse(readFileSync(join(result.runDir, 'result.json'), 'utf8'));
    assert.equal(saved.passed, true);
    assert.deepEqual(saved.inconclusive, ['multi-sélection', 'déplacement']);
    assert.equal(saved.steps[1].reason, 'survol absent');
    assert.match(lines.at(-1), /PARCOURS OK \(2 non concluants\)/);
    ctx.check('invariant violé', false);
    assert.equal(ctx.finish().passed, false);
  } finally {
    config.workDir = previous;
    rmSync(workDir, { recursive: true, force: true });
  }
});

test('harnais : timeout non attrapé conserve les faits et écrit result.json après nettoyage', async () => {
  const workDir = mkdtempSync(join(tmpdir(), 'e2e-report-'));
  const previous = config.workDir;
  config.workDir = workDir;
  try {
    let cleaned = false;
    const result = await runWithReport('c6-disposition-simulateur', async () => {
      const ctx = createRun('c6-disposition-simulateur');
      ctx.check('menus : géométrie conservée', true);
      throw new Error('locator.click: Timeout 30000ms exceeded — File de rendu');
    }, async () => { cleaned = true; });
    assert.ok(cleaned);
    const saved = JSON.parse(readFileSync(join(result.runDir, 'result.json'), 'utf8'));
    assert.equal(saved.passed, false);
    assert.equal(saved.steps[0].ok, true);
    assert.equal(saved.steps[1].label, 'parcours interrompu');
    assert.match(saved.steps[1].error, /Timeout 30000ms/);
    assert.match(saved.steps[1].stack, /File de rendu/);

    const early = await runWithReport('autre-parcours', async () => {
      throw new Error('échec avant createRun');
    }, async () => {});
    assert.equal(early.name, 'autre-parcours');
    assert.equal(early.passed, false);
    assert.match(readFileSync(join(early.runDir, 'result.json'), 'utf8'), /échec avant createRun/);

    const cleanup = await runWithReport('nettoyage', async () => createRun('nettoyage').finish(), async () => {
      throw new Error('arrêt app impossible');
    });
    assert.equal(cleanup.passed, false);
    assert.match(readFileSync(join(cleanup.runDir, 'result.json'), 'utf8'), /arrêt app impossible/);
  } finally {
    config.workDir = previous;
    rmSync(workDir, { recursive: true, force: true });
  }
});

test('harnais : oracle du nettoyage enregistré avec le contexte implicite et les métadonnées du parcours', async t => {
  const workDir = mkdtempSync(join(import.meta.dirname, 'notice-report-'));
  const previous = config.workDir;
  config.workDir = workDir;
  t.mock.method(console, 'log', () => {});
  try {
    const result = await runWithReport('oracle-nettoyage', async () => {
      const ctx = createRun('oracle-nettoyage');
      ctx.check('fait acquis', true);
      await launchApp({ waitReady: false }, { launch: async () => ({
        page: { locator: () => ({ count: async () => 0 }), addLocatorHandler: async () => {},
          evaluate: async fn => fn.name === 'installInPage' ? true : { activeMs: 20_000, cards: [{
            text: 'Son créé : pluie.flac', severity: 'success', surface: 'atelier',
            autoCloseMs: 6000, visibleMs: 20_000, open: true,
          }] },
        }, stop: async () => {},
      }) });
      return ctx.finish({ fixtures: { count: 3 } });
    }, stopLaunchedApps);
    const saved = JSON.parse(readFileSync(join(result.runDir, 'result.json'), 'utf8'));
    assert.equal(result.passed, false);
    assert.equal(saved.passed, false);
    assert.equal(saved.steps.length, 2);
    assert.match(saved.steps[1].label, /cartes success\/info fermées seules \(8 s réelles\).*pluie.flac/);
    assert.deepEqual(saved.fixtures, { count: 3 });
  } finally {
    config.workDir = previous;
    rmSync(workDir, { recursive: true, force: true });
  }
});
