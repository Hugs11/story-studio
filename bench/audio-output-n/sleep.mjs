// Veilles commandées à la main (Windows, Linux, macOS). Chaque cycle conserve sa prise de capture et son verdict.
// Capture : WASAPI loopback sous Windows, capture native `cpal` ailleurs (`--capture-device` pour choisir l'entrée).
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { loadCapture, readJson, rearmedSleepEvidence } from './analyze.mjs';
import { countSleepCycles, defaultFfmpeg, deadline, isQualifiedSleep, loopbackCommand, run, sleepCycles, start, withSleepCaptures } from './process.mjs';

const args = process.argv.slice(2);
const option = (name, fallback) => {
  const index = args.indexOf('--' + name);
  return index < 0 ? fallback : args[index + 1];
};
const repo = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const root = resolve(option('root', join(homedir(), 'ss-qualif-n')));
const dir = join(root, 'run', 'release', 'sleep');
const script = join(root, 'p1', 'bench', 'preview-p1', 'loopback.ps1');
const media = join(root, 'media', 'multi.wav');
const ffmpeg = option('ffmpeg', process.env.STORY_STUDIO_FFMPEG_PATH ?? defaultFfmpeg(repo));
const captureDevice = option('capture-device', process.env.SS_CAPTURE_DEVICE);
const isWindows = process.platform === 'win32';
const cycles = Number(option('cycles', 10));
const worker = option('worker');
const redo = new Set(args.flatMap((arg, index) => arg === '--redo' ? [Number(args[index + 1]) - 1] : []));
const statePath = join(dir, 'resultats.json');
const folder = cycle => join(dir, 'cycle-' + (cycle + 1));

async function sleepCycle(cycle) {
  const path = folder(cycle);
  const cwd = join(repo, 'src-tauri');
  // Le banc et la capture native doivent pouvoir tourner en même temps sans verrou Cargo.
  let testBinary;
  await run('cargo', ['test', '--lib', '--release', '--no-run', '--message-format=json'], {
    cwd, stdoutLine: line => {
      const artifact = JSON.parse(line);
      if (artifact.reason === 'compiler-artifact' && artifact.profile.test && artifact.executable) {
        testBinary = artifact.executable;
      }
    },
  }, 40 * 60_000);
  if (!testBinary) throw new Error('binaire du banc introuvable');
  const take = (name, seconds) => {
    const dir = join(path, name);
    mkdirSync(dir, { recursive: true });
    return { dir, spec: loopbackCommand({ script, dir, seconds, repo, device: captureDevice, ffmpeg, testBinary }) };
  };
  const before = take('avant', 235), after = take('apres', 100);
  let bench;
  try {
    const waitForWake = async () => {
      bench = start(testBinary, ['bench_step', '--ignored', '--nocapture'], {
        cwd, env: { ...process.env, STORY_STUDIO_FFMPEG_PATH: ffmpeg, SS_BENCH_STEP: 'sleep',
          SS_BENCH_OUT: path, SS_BENCH_MEDIA: media, SS_BENCH_CYCLE: String(cycle) },
      });
      const lines = createInterface({ input: bench.child.stdout });
      try {
        const wake = new Promise(resolve => lines.on('line', line => {
          if (line.endsWith(`SLEEP_NOW ${cycle}`)) {
            console.log(`Cycle ${cycle + 1}/${cycles} — mets le PC en veille, attends 10 s, puis réveille-le et déverrouille-le.`);
          }
          const woke = /\bWOKE (\d+) (true|false)$/.exec(line);
          if (woke && Number(woke[1]) === cycle) resolve(woke[2] === 'true');
        }));
        return await Promise.race([wake, bench.done.then(() => { throw new Error('banc terminé avant le repère de réveil'); })]);
      } finally {
        lines.close();
      }
    };
    const observe = async signal => {
      const abort = () => { void bench.kill(); };
      signal.addEventListener('abort', abort, { once: true });
      try {
        writeFileSync(join(path, 'go-' + cycle), '');
        console.log('Capture réarmée. Observation pendant 20 s, puis Play automatique.');
        await deadline(bench.done, 45_000, 'observation ou Play hors délai');
      } finally {
        signal.removeEventListener('abort', abort);
        await bench.kill();
      }
    };
    const captureStatus = await withSleepCaptures(before, after, waitForWake, observe);
    if (captureStatus.afterError) writeFileSync(join(path, 'capture-failed'), '');
    await deadline(bench.done, 20_000, 'fermeture du banc hors délai').catch(error => {
      if (!captureStatus.afterError) throw error;
    });
    const row = readJson(join(path, 'summary.json')) ?? { cycle };
    const load = (take, label) => {
      if (!existsSync(join(take.dir, 'loopback.csv'))) return null;
      try { return loadCapture(take.dir); }
      catch (error) {
        captureStatus[label] ??= error.message;
        return null;
      }
    };
    const evidence = rearmedSleepEvidence(load(before, 'beforeError'), load(after, 'afterError'), row);
    writeFileSync(join(path, 'verdict.json'), JSON.stringify({
      ...row, ...evidence, ...captureStatus, ok: evidence.ok && !captureStatus.afterError,
    }, null, 2));
  } finally {
    await bench?.kill();
  }
}

if (worker !== undefined) {
  await sleepCycle(Number(worker));
} else {
  if (!Number.isInteger(cycles) || cycles < 1 || cycles > 10 ||
      [...redo].some(index => !Number.isInteger(index) || index < 0 || index >= cycles)) {
    throw new Error('cycles ou numéro de reprise invalides');
  }
  const release = JSON.parse(readFileSync(join(root, 'run', 'release', 'state.json'), 'utf8'));
  if ((isWindows && !existsSync(script)) || !existsSync(media) || release.setup?.status !== 'done' || release.build?.status !== 'done') {
    throw new Error('Préparer d’abord le banc release avec --only setup puis --only build');
  }
  mkdirSync(dir, { recursive: true });
  const state = existsSync(statePath) ? JSON.parse(readFileSync(statePath, 'utf8')).cycles : {};
  const save = () => {
    const ok = countSleepCycles(state, cycles);
    const result = { ok, requested: cycles, qualified: cycles === 10 && ok === 10, cycles: state };
    writeFileSync(statePath + '.tmp', JSON.stringify(result, null, 2));
    renameSync(statePath + '.tmp', statePath);
    return ok;
  };
  for (const cycle of sleepCycles(cycles, state, redo)) {
    const path = folder(cycle);
    rmSync(path, { recursive: true, force: true });
    mkdirSync(path, { recursive: true });
    const child = start(process.execPath, [fileURLToPath(import.meta.url), ...args, '--worker', String(cycle)],
      { stdio: 'inherit', env: { ...process.env, SS_BENCH_WORKER: '1' } });
    const cancel = () => { void child.kill(); };
    process.once('SIGINT', cancel);
    try {
      await deadline(child.done, 245_000, 'délai maximal du cycle dépassé');
      state[cycle] = JSON.parse(readFileSync(join(path, 'verdict.json'), 'utf8'));
    } catch (error) {
      state[cycle] = { cycle, ok: false, error: error.message };
    } finally {
      process.removeListener('SIGINT', cancel);
      await child.kill();
      save();
    }
    const row = state[cycle];
    const ok = isQualifiedSleep(row);
    if (row.wakeBlindMs > 0) console.log(`Réveil non couvert jusqu’à la nouvelle prise (intervalle à vérifier de ${row.wakeBlindMs.toFixed(1)} ms).`);
    console.log('Cycle ' + (cycle + 1) + (ok ? ' conforme.' : ' en échec. Reprendre avec --redo ' + (cycle + 1)));
    if (!ok) break;
  }
  const ok = save();
  console.log(ok + '/' + cycles + ' cycles conformes. ' + (cycles === 10 ? '' : 'Essai court.'));
  if (ok !== cycles) process.exitCode = 2;
}
