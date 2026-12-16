import assert from 'node:assert/strict';
import childProcess, { spawn } from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { closeSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { once } from 'node:events';
import test from 'node:test';
import { fileHolders, isLockError, withFileHolders } from './file-holders.mjs';
import { config, E2E_DIR } from './config.mjs';
import { runWithReport } from './run-context.mjs';

const expected = [
  { pid: 123, name: 'node.exe', appName: 'Node', commandLine: 'node test', parentPid: 12, parentName: 'pwsh.exe', created: '2026-12-05T10:00:00Z' },
  { pid: 456, name: 'ffmpeg.exe', appName: 'ffmpeg', commandLine: 'ffmpeg -i son.wav', parentPid: 123, parentName: 'node.exe', created: '2026-12-05T10:01:00Z' },
];

function tempDir() {
  const root = join(E2E_DIR, 'artifacts', 'holder-tests');
  mkdirSync(root, { recursive: true });
  return mkdtempSync(join(root, 'test-'));
}

test('sonde : JSON, parents, chemins uniquement dans environnement et un seul appel', () => {
  const paths = ['C:\\sons\\été $() \' ;.wav', 'C:\\autre\\son.wav'];
  let calls = 0;
  const run = (exe, args, options) => {
    calls++;
    assert.equal(exe, 'powershell.exe');
    assert.deepEqual(args.slice(0, 3), ['-NoProfile', '-NonInteractive', '-Command']);
    assert.equal(args.length, 4);
    for (const path of paths) assert.ok(args.every(arg => !arg.includes(path)));
    assert.deepEqual(JSON.parse(options.env.SS_E2E_HOLDER_PATHS), paths);
    assert.equal(options.timeout, 321);
    return { status: 0, stdout: JSON.stringify(expected) };
  };
  assert.deepEqual(fileHolders(paths, { platform: 'win32', run, timeoutMs: 321 }), expected);
  assert.equal(calls, 1);
});

test('sonde : hors Windows, aucun appel', () => {
  assert.equal(fileHolders([], { platform: 'linux', run: () => assert.fail('appel interdit') }), null);
});

test('sonde : statut, JSON illisible, timeout et exception restent des diagnostics', () => {
  for (const result of [
    { status: 1, stderr: 'refus' }, { status: 0, stdout: 'illisible' },
    { status: 0, stdout: '{}' }, { error: new Error('ETIMEDOUT') },
  ]) {
    assert.equal(typeof fileHolders([], { platform: 'win32', run: () => result }).error, 'string');
  }
  assert.deepEqual(fileHolders([], { platform: 'win32', run: () => { throw new Error('spawn'); } }), { error: 'spawn' });
});

test('withFileHolders : conserve erreur et retour, synchrone et asynchrone', async t => {
  t.mock.method(childProcess, 'spawnSync', () => ({ status: 0, stdout: JSON.stringify(expected) }));
  syncBuiltinESMExports();
  try {
    for (const code of ['EBUSY', 'EPERM', 'ENOENT']) {
      assert.equal(isLockError({ code }), code !== 'ENOENT');
      for (const async of [false, true]) {
        const error = Object.assign(new Error(code), { code, path: 'source', dest: 'destination' });
        const fn = () => { if (async) return Promise.reject(error); throw error; };
        const check = caught => {
          assert.equal(caught, error);
          assert.deepEqual(caught.holders, code === 'ENOENT' ? undefined : process.platform === 'win32' ? expected : null);
          return true;
        };
        if (async) await assert.rejects(() => withFileHolders(fn), check);
        else assert.throws(() => withFileHolders(fn), check);
      }
    }
    assert.equal(withFileHolders(() => 42), 42);
    assert.equal(await withFileHolders(async () => 42), 42);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});

test('runWithReport : EPERM sondé avant cleanup, détail écrit et diagnostic existant conservé', async () => {
  const workDir = tempDir();
  const previous = config.workDir;
  config.workDir = workDir;
  try {
    const order = [];
    const error = Object.assign(new Error('rename EPERM'), { code: 'EPERM', path: 'source', dest: 'destination' });
    const result = await runWithReport('holders', async () => { throw error; }, async () => { order.push('cleanup'); }, {
      holders: paths => { order.push('holders'); assert.deepEqual(paths, ['source', 'destination']); return expected; },
    });
    assert.deepEqual(order, ['holders', 'cleanup']);
    const saved = JSON.parse(readFileSync(join(result.runDir, 'result.json'), 'utf8'));
    assert.equal(saved.steps[0].label, 'parcours interrompu');
    assert.deepEqual(saved.steps[0].holders, expected);
    await runWithReport('existing', async () => { throw error; }, async () => {}, { holders: () => assert.fail('déjà relevé') });
    const absent = await runWithReport('non-windows', async () => {
      throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
    }, async () => {}, { holders: () => null });
    assert.equal('holders' in absent.steps[0], false);
  } finally {
    config.workDir = previous;
    rmSync(workDir, { recursive: true, force: true });
  }
});

test('Windows : détenteur réel identifié par Restart Manager', { skip: process.platform !== 'win32', timeout: 60_000 }, async t => {
  const dir = tempDir();
  const path = join(dir, 'son.wav');
  writeFileSync(path, 'test');
  let fd = openSync(path, 'r');
  let child;
  try {
    let start = Date.now();
    let holders = fileHolders([path]);
    let duration = Date.now() - start;
    t.diagnostic(`descripteur Node : ${duration} ms${duration > 5000 ? ' (> 5 s)' : ''}`);
    assert.ok(Array.isArray(holders), JSON.stringify(holders));
    if (holders.some(holder => holder.pid === process.pid)) {
      t.diagnostic(`variante retenue : fs.openSync, PID ${process.pid}`);
      return;
    }
    closeSync(fd); fd = null;
    const script = join(dir, 'hold.ps1');
    writeFileSync(script, "param([string]$Path)\n$f = [IO.File]::Open($Path, 'Open', 'Read', 'None')\ntry { [Console]::WriteLine('READY'); [Console]::Out.Flush(); [Console]::ReadLine() | Out-Null } finally { $f.Dispose() }\n");
    child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-File', script, path], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    const pid = child.pid;
    let timer;
    try {
      await Promise.race([
        once(child.stdout, 'data').then(([data]) => assert.match(data.toString(), /READY/)),
        once(child, 'error').then(([error]) => { throw error; }),
        new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('ouverture enfant : délai dépassé')), 10_000); }),
      ]);
    } finally { clearTimeout(timer); }
    start = Date.now();
    holders = fileHolders([path]);
    duration = Date.now() - start;
    t.diagnostic(`variante retenue : PowerShell enfant, PID ${pid}, sonde ${duration} ms${duration > 5000 ? ' (> 5 s)' : ''}`);
    assert.ok(Array.isArray(holders), JSON.stringify(holders));
    assert.ok(holders.some(holder => holder.pid === pid), JSON.stringify(holders));
  } finally {
    if (fd !== null) closeSync(fd);
    if (child && child.exitCode === null) {
      const exited = once(child, 'exit');
      child.kill();
      await exited;
    }
    rmSync(dir, { recursive: true, force: true });
  }
});
