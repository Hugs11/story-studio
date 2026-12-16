import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { campaignDirectory, captureStoppedMessage, defaultFfmpeg, loopbackCommand, parsePsSample, run, sleepCycles, withLoopback } from './process.mjs';

function scratch(t) {
  const parent = fileURLToPath(new URL('../../src-tauri/target/', import.meta.url));
  mkdirSync(parent, { recursive: true });
  const dir = mkdtempSync(join(parent, 'bench-process-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('le délai arrête le worker silencieux et son enfant', async t => {
  const dir = scratch(t);
  const script = join(dir, 'child.cjs');
  const pidFile = join(dir, 'pids');
  const orphan = join(dir, 'orphan');
  writeFileSync(script, [
    'const { spawn } = require("node:child_process");',
    'const { writeFileSync } = require("node:fs");',
    'const child = spawn(process.execPath, ["-e", "setTimeout(() => require(\\"node:fs\\").writeFileSync(process.argv[1], \\"orphan\\"), 1800)", process.argv[3]]);',
    'writeFileSync(process.argv[2], JSON.stringify([process.pid, child.pid]));',
    'setInterval(() => {}, 60000);',
  ].join('\n'));
  const started = Date.now();
  await assert.rejects(run(process.execPath, [script, pidFile, orphan], {}, 650), /délai/);
  assert.ok(Date.now() - started < 1600);
  const pids = JSON.parse(readFileSync(pidFile, 'utf8'));
  for (const pid of pids) {
    // Windows réutilise les PID seulement après la fermeture des handles.
    if (process.platform === 'win32') assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
  }
  await new Promise(resolve => setTimeout(resolve, Math.max(0, 2050 - (Date.now() - started))));
  assert.equal(existsSync(orphan), false);
});

test('un étalonnage précédemment échoué bloque une étape isolée', async t => {
  const root = scratch(t);
  const dir = campaignDirectory(root, false, true);
  mkdirSync(dir, { recursive: true });
  const state = { setup: { status: 'done' }, build: { status: 'done' }, calib: { status: 'failed' } };
  writeFileSync(join(dir, 'state.json'), JSON.stringify(state));
  await assert.rejects(run(process.execPath,
    [fileURLToPath(new URL('./run.mjs', import.meta.url)), '--root', root, '--only', 'gestures'], {}, 5000),
    /gestures bloquée par calib/);
  assert.deepEqual(JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8')), state);
  assert.equal(existsSync(join(dir, 'gestures')), false);
});

test('le lanceur reprend les résultats sans déclarer les critères insatisfaits réussis', async t => {
  const root = scratch(t);
  const dir = campaignDirectory(root, false, true);
  mkdirSync(dir, { recursive: true });
  const result = { stops: { stop: { p95Verdict: 'manqué' }, k: { p95Verdict: 'indéterminé' } } };
  const state = { setup: { status: 'done' }, build: { status: 'done' }, calib: { status: 'done' },
    stops: { status: 'done', result } };
  const statePath = join(dir, 'state.json');
  writeFileSync(statePath, JSON.stringify(state));
  const args = [fileURLToPath(new URL('./run.mjs', import.meta.url)), '--root', root, '--only', 'stops'];
  const checkFailure = error => {
    assert.match(error.message, /\(2\)/);
    assert.match(error.message, /stops\.stop\.p95Verdict.*manqué/);
    assert.match(error.message, /stops\.k\.p95Verdict.*indéterminé/);
    return true;
  };
  for (let i = 0; i < 2; i++) {
    await assert.rejects(run(process.execPath, args, {}, 5000), checkFailure);
    assert.deepEqual(JSON.parse(readFileSync(statePath, 'utf8')).stops, { status: 'unqualified', result });
    assert.equal(existsSync(join(dir, 'stops')), false);
  }

  // Lancer le vrai parent et remplacer uniquement le processus qui jouerait le son.
  const preload = join(root, 'silent-worker.mjs');
  const writeResult = 'require("node:fs").writeFileSync(process.argv[1], process.argv[2])';
  const workerArgs = ['-e', writeResult, join(dir, 'stops-stage-result.json'), JSON.stringify(result)];
  writeFileSync(preload, `
    import childProcess from 'node:child_process';
    import { syncBuiltinESMExports } from 'node:module';
    const spawn = childProcess.spawn;
    childProcess.spawn = (command, args, options) => spawn(command,
      command === process.execPath && args.at(-2) === '--worker' && args.at(-1) === 'stops'
        ? ${JSON.stringify(workerArgs)} : args, options);
    syncBuiltinESMExports();
  `);
  await assert.rejects(run(process.execPath,
    ['--import', pathToFileURL(preload).href, ...args, '--redo', 'stops'], {}, 5000), checkFailure);
  const rerun = JSON.parse(readFileSync(statePath, 'utf8')).stops;
  assert.equal(rerun.status, 'unqualified');
  assert.ok(Number.isInteger(rerun.seconds));
  assert.deepEqual(rerun.result, result);
  assert.equal(existsSync(join(dir, 'stops')), false);
});

test('une fumée release et un lancement debug conservent leurs preuves séparées', t => {
  const root = scratch(t);
  const dirs = [campaignDirectory(root, false, true), campaignDirectory(root, true, true),
    campaignDirectory(root, true, false), campaignDirectory(root, false, false)];
  for (const [i, dir] of dirs.entries()) {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'capture'), String(i));
  }
  assert.deepEqual(dirs.map(dir => readFileSync(join(dir, 'capture'), 'utf8')), ['0', '1', '2', '3']);
});

test('la veille reprend au cycle 4 et ne rejoue un échec que sur demande', () => {
  const previous = { 0: { ok: true }, 1: { ok: false }, 2: { ok: true } };
  assert.deepEqual(sleepCycles(10, previous, new Set()), [3, 4, 5, 6, 7, 8, 9]);
  assert.deepEqual(sleepCycles(10, previous, new Set([1])), [1]);
});

test('la capture est WASAPI sous Windows et native (cargo) ailleurs, avec le périphérique demandé', () => {
  const base = { script: 'loopback.ps1', dir: '/d', seconds: 150, repo: '/repo', profile: ['--release'] };
  const windows = loopbackCommand({ ...base, platform: 'win32' });
  assert.equal(windows.command, 'powershell.exe');
  assert.deepEqual(windows.args.slice(-4), ['-Root', '/d', '-Seconds', '150']);
  for (const platform of ['linux', 'darwin']) {
    const native = loopbackCommand({ ...base, platform, device: 'BlackHole' });
    assert.equal(native.command, 'cargo');
    assert.deepEqual(native.args, ['test', '--lib', '--release', 'native_capture', '--', '--ignored', '--nocapture']);
    assert.equal(native.options.env.SS_BENCH_OUT, '/d');
    assert.equal(native.options.env.SS_CAPTURE_SECONDS, '150');
    assert.equal(native.options.env.SS_CAPTURE_DEVICE, 'BlackHole');
    assert.ok(native.armSeconds >= 60);
  }
});

test('une capture arrivée au bout de sa durée est dite démarrage tardif du banc, pas panne de capture', () => {
  const capture = { seconds: 150 };
  assert.match(captureStoppedMessage(capture, 150_400), /au bout de sa durée \(150 s\).*trop tard.*cargo/);
  assert.match(captureStoppedMessage(capture, 20_000, 'boom\nligne 2'), /arrêtée au bout de 20 s sur 150 s.*ligne 2/);
});

test('withLoopback explique une capture expirée avant la mesure et une capture morte', async t => {
  const dir = scratch(t);
  const fake = (code, ms, seconds) => ({ command: process.execPath, seconds, armSeconds: 5, options: {}, args: ['-e',
    `require('node:fs').writeFileSync(${JSON.stringify(join(dir, 'loopback.ready'))}, 'ready'); setTimeout(() => process.exit(${code}), ${ms})`] });
  const slow = signal => new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, 5000);
    signal.addEventListener('abort', () => { clearTimeout(timer); reject(new Error('abandon')); });
  });
  await assert.rejects(withLoopback(fake(0, 300, 1), dir, 1, slow), /au bout de sa durée \(1 s\).*trop tard/);
  rmSync(join(dir, 'loopback.ready'), { force: true });
  await assert.rejects(withLoopback(fake(3, 300, 60), dir, 60, slow), /capture arrêtée au bout de 0 s sur 60 s/);
});

test('ffmpeg par défaut : outils du dépôt puis PATH, jamais un .exe hors Windows', () => {
  const none = () => false;
  assert.equal(defaultFfmpeg('/r', 'linux', 'x64', none, () => '/usr/bin/ffmpeg'), '/usr/bin/ffmpeg');
  assert.match(defaultFfmpeg('/r', 'linux', 'x64', path => /linux-x86_64[\\/]ffmpeg$/.test(path), () => undefined), /linux-x86_64[\\/]ffmpeg$/);
  assert.match(defaultFfmpeg('/r', 'darwin', 'arm64', path => /macos-aarch64[\\/]ffmpeg$/.test(path), () => undefined), /macos-aarch64/);
  assert.match(defaultFfmpeg('/r', 'win32', 'x64', none, () => 'x'), /ffmpeg\.exe$/);
});

test('l’échantillon de processus POSIX donne secondes CPU et Mio', () => {
  assert.equal(parsePsSample('  0:01.50  20480\n'), '1.5,20');
  assert.equal(parsePsSample('01:02:03 1024'), '3723,1');
  assert.equal(parsePsSample('2-00:00:01 2048'), '172801,2');
  assert.equal(parsePsSample(''), '');
  assert.equal(parsePsSample('pas un échantillon'), '');
});

test('--only et --redo qui s’excluent donnent un message qui nomme la bonne commande', async t => {
  const root = scratch(t);
  await assert.rejects(run(process.execPath,
    [fileURLToPath(new URL('./run.mjs', import.meta.url)), '--root', root, '--only', 'listenWarm', '--redo', 'listen'], {}, 5000),
    /intersection.*--only <étape> seul.*listenWarm/s);
});
test('ps time et rss sur Linux et BSD, commande en échec et faible charge globale', async () => {
  const { readPsSample, processUsage } = await import('./process.mjs');
  const fake = (status, stdout) => (command, args) => {
    assert.equal(command, 'ps');
    assert.deepEqual(args, ['-o', 'time=', '-o', 'rss=', '-p', '42']);
    return { status, stdout, stderr: 'process exited' };
  };
  assert.equal(readPsSample(42, fake(0, '00:00:01 20480')), '1,20');
  assert.equal(readPsSample(42, fake(0, '0:01.25 1024')), '1.25,1');
  assert.throws(() => readPsSample(42, fake(1, '00:00:01 20480')), /ps.*1.*process exited/);
  assert.equal(processUsage([[0, 0, 1], [1000, 1, 2], [100000, 1, 3]]).cpuPercentOfOneCore, 1);
});

test('aucun clic émis produit un état non étalonné et aucun biais', async () => {
  const { uncalibratedCapture } = await import('./analyze.mjs');
  assert.deepEqual(uncalibratedCapture('sortie'), {
    status: 'non étalonné', clicks: 0, detected: 0, biasMs: null, device: 'sortie',
  });
});

test('le réveil réarme une prise morte et attend des trames avant le seul signal de Play', async t => {
  const { withSleepCaptures } = await import('./process.mjs');
  const root = scratch(t);
  const take = (name, body) => {
    const dir = join(root, name);
    mkdirSync(dir);
    const js = `
      const fs = require('node:fs');
      fs.writeFileSync('loopback.ready', '');
      ${body}
    `;
    return { dir, spec: { command: process.execPath, args: ['-e', js], options: { cwd: dir }, armSeconds: 2, seconds: 10 } };
  };
  const before = take('avant', `
    const tick = setInterval(() => {
      if (!fs.existsSync('suspend')) return;
      clearInterval(tick);
      fs.writeFileSync('died', '');
      process.exitCode = 3;
    }, 10);
  `);
  const after = take('apres', `
    setTimeout(() => fs.writeFileSync('loopback.f32', Buffer.alloc(4)), 150);
    const tick = setInterval(() => {
      if (fs.existsSync('loopback.stop')) clearInterval(tick);
    }, 10);
  `);
  let plays = 0;
  const result = await withSleepCaptures(before, after, async () => {
    assert.equal(existsSync(join(after.dir, 'loopback.ready')), false);
    writeFileSync(join(before.dir, 'suspend'), '');
    for (let i = 0; i < 100 && !existsSync(join(before.dir, 'died')); i++) {
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.ok(existsSync(join(before.dir, 'died')));
    return true;
  }, () => {
    assert.equal(readFileSync(join(after.dir, 'loopback.f32')).length, 4);
    plays++;
  });
  assert.match(result.beforeError, /\(3\)/);
  assert.equal(result.afterError, null);
  assert.equal(plays, 1);
});
