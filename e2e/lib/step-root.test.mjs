import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { config } from './config.mjs';
import { createStepRoot } from './step-root.mjs';
import { B1_IPC_ALLOW } from './b1-audio.mjs';
import { SOURCE_CANCELLATION_ALLOW } from './ipc-allow.mjs';

function fixture(t, options = {}) {
  const artifacts = resolve('e2e/artifacts');
  mkdirSync(artifacts, { recursive: true });
  const workDir = mkdtempSync(join(artifacts, 'step-root-'));
  const oldWorkDir = config.workDir;
  config.workDir = workDir;
  t.after(() => {
    config.workDir = oldWorkDir;
    rmSync(workDir, { recursive: true, force: true });
  });
  const checks = [];
  const ctx = { name: 'harnais', runDir: workDir, provenance: {}, steps: [],
    dir: (...parts) => join(workDir, 'runs', ...parts),
    check(label, ok, detail) { checks.push({ label, ok, detail }); },
    shot: async () => {},
  };
  const root = join(workDir, 'recette');
  mkdirSync(root);
  return { workDir, root, checks, harness: createStepRoot(ctx, {
    name: ctx.name, root, folders: ['projet', 'workspace', { name: 'sortie', optional: true }], ...options,
  }) };
}

test('garde : hors racine et racine refusés, fichier accepté (h2-c), lien refusé', t => {
  const { workDir, root, harness } = fixture(t);
  assert.throws(() => harness.guard(join(workDir, 'ailleurs')), /hors racine/);
  assert.throws(() => harness.guard(root), /hors racine/);
  const file = join(root, 'fichier.flac');
  writeFileSync(file, 'audio');
  assert.doesNotThrow(() => harness.guard(file));
  const target = join(root, 'cible');
  mkdirSync(target);
  const link = join(root, 'lien');
  symlinkSync(target, link, process.platform === 'win32' ? 'junction' : 'dir');
  try {
    assert.throws(() => harness.guard(link), /jonction interdite/);
    assert.throws(() => harness.guard(join(link, 'fichier')), /jonction interdite/);
  } finally { rmSync(link); }
});

test('ancien instantané purgé avant restauration, même si celle-ci échoue', async t => {
  const { root, harness } = fixture(t, { launch: () => assert.fail('aucun lancement attendu') });
  const destination = join(root, 'instantanes', 'monter');
  mkdirSync(destination, { recursive: true });
  writeFileSync(join(destination, 'ancien'), 'ancien');
  await assert.rejects(harness.step('monter', 'absent', () => {}).run({ record() {} }), /instantané absent/);
  assert.equal(existsSync(destination), false);
});

test('variante vide : aucun préfixe ; reprise, relance et journal final sans app', async t => {
  t.mock.method(console, 'log', () => {});
  const launches = [], stepNames = [], stops = [], opened = [];
  let root;
  const { workDir, checks, harness, root: ownRoot } = fixture(t, {
    launchTimeoutMs: 1234,
    async launch(options) {
      launches.push(options);
      return { page: {}, events: { all: () => [], ipc: () => [], setStep: name => stepNames.push(name) },
        stop: async options => { stops.push(options); return { closedGracefully: true }; } };
    },
    open: async ({ previous }) => {
      opened.push(previous);
      assert.equal(readFileSync(join(root, 'projet', 'son'), 'utf8'), 'source');
    },
  });
  root = ownRoot;
  harness.check('contrôle', true);
  const first = harness.step('preparer', null, async () => writeFileSync(join(root, 'projet', 'son'), 'source'));
  const second = harness.step('rouvrir', 'preparer', async () => {
    assert.equal((await harness.stop({ graceful: true })).closedGracefully, true);
    await harness.relaunch({ fresh: false, label: 'rouvrir' });
    assert(harness.app());
  });
  assert.equal(first.name, 'preparer');
  assert.deepEqual(second.needs, ['preparer']);
  const result = await harness.run([first, second], ['--fresh']);
  assert.deepEqual(result.done, ['preparer', 'rouvrir']);
  assert.deepEqual(opened, ['preparer']);
  assert.deepEqual(stepNames, ['preparer', 'rouvrir', 'rouvrir']);
  assert.deepEqual(launches.map(o => o.fresh), [true, true, false]);
  assert(launches.every(o => o.timeoutMs === 1234 && o.workspaceDir === join(root, 'workspace')));
  assert.equal(launches[2].runDir, join(workDir, 'runs', 'rouvrir-relance'));
  assert.equal(stops.length, 3);
  assert.equal(harness.app(), null);
  assert(existsSync(join(root, 'instantanes', 'rouvrir', 'projet', 'son')));
  assert(!existsSync(join(root, 'instantanes', 'rouvrir', 'sortie')));
  assert(existsSync(join(workDir, 'state', 'harnais.json')));
  assert.deepEqual(checks.filter(c => c.label.includes('ipc.error')).map(c => c.label), [
    'preparer : aucune ipc.error hors liste blanche', 'rouvrir : aucune ipc.error hors liste blanche',
    'course : aucune ipc.error hors liste blanche',
  ]);
  assert.equal(checks[0].label, 'contrôle');
  assert.equal(B1_IPC_ALLOW, SOURCE_CANCELLATION_ALLOW);
});

test('variante : préfixe réservé aux libellés, aucun deux-points dans les chemins', async t => {
  const labels = [];
  const { root, harness } = fixture(t, { variant: 'menus', launch: async options => {
    assert.equal(options.runDir.includes('menus:'), false);
    assert.equal(options.runDir.endsWith(join('menus', 'rouvrir-relance')), true);
    return { events: { setStep: label => labels.push(label) }, stop: async () => {} };
  } });
  assert.equal(harness.step('rouvrir', 'monter', () => {}).name, 'menus:rouvrir');
  assert.deepEqual(harness.step('rouvrir', 'monter', () => {}).needs, ['menus:monter']);
  await harness.relaunch({ fresh: false, label: 'rouvrir' });
  await harness.stop();
  assert.deepEqual(labels, ['menus:rouvrir']);
  assert.equal(root.includes('menus:'), false);
});

test('journal : les erreurs des sessions avant et après relance restent contrôlées dans l’ordre', async t => {
  t.mock.method(console, 'log', () => {});
  let sequence = 0;
  const { checks, harness } = fixture(t, { variant: 'menus', launch: async () => {
    const id = ++sequence;
    return { page: {}, stop: async () => {}, events: {
      setStep() {}, ipc: () => [],
      all: () => [{ kind: 'ipc.error', step: 'menus:rouvrir', cmd: `session-${id}`, text: 'erreur témoin' }],
    } };
  } });
  await harness.run([harness.step('rouvrir', null, async () => {
    await harness.stop();
    await harness.relaunch({ fresh: false, label: 'rouvrir' });
  })], ['--fresh']);
  const ipc = checks.filter(c => c.label.includes('ipc.error'));
  assert.deepEqual(ipc.map(c => c.label), [
    'menus:rouvrir : aucune ipc.error hors liste blanche', 'menus:course : aucune ipc.error hors liste blanche',
  ]);
  for (const check of ipc) {
    assert.equal(check.ok, false);
    assert.deepEqual(check.detail.unexpected.map(e => e.cmd), ['session-1', 'session-2']);
  }
});

test('s2-f : afterRestore et open reçoivent l’étape courante et la précédente, sans préfixe, avant le lancement', async t => {
  t.mock.method(console, 'log', () => {});
  const calls = [];
  const { harness } = fixture(t, {
    variant: 'menus',
    afterRestore: args => calls.push(['afterRestore', args]),
    open: async ({ page, ...args }) => calls.push(['open', args]),
    launch: async () => {
      calls.push(['launch']);
      return { page: {}, events: { all: () => [], ipc: () => [], setStep() {} }, stop: async () => {} };
    },
  });
  await harness.run([
    harness.step('preparer', null, async () => {}),
    harness.step('manquant', 'preparer', async () => {}),
  ], ['--fresh']);
  assert.deepEqual(calls, [
    ['afterRestore', { name: 'preparer', previous: null }], ['launch'],
    ['afterRestore', { name: 'manquant', previous: 'preparer' }], ['launch'],
    ['open', { name: 'manquant', previous: 'preparer' }],
  ]);
});
