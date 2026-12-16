import { spawn, spawnSync } from 'node:child_process';
import { existsSync, statSync, writeFileSync } from 'node:fs';
import { arch } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

export function deadline(work, ms, message) {
  let timer;
  return Promise.race([
    work,
    new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(message)), ms); }),
  ]).finally(() => clearTimeout(timer));
}

export function start(command, args, options = {}) {
  const { stdoutLine, ...spawnOptions } = options;
  const detached = process.platform !== 'win32' && !process.env.SS_BENCH_WORKER;
  const child = spawn(command, args, { windowsHide: true, detached, ...spawnOptions });
  if (stdoutLine) {
    const lines = createInterface({ input: child.stdout });
    lines.on('line', stdoutLine);
  }
  let tail = '';
  for (const stream of [child.stdout, child.stderr]) {
    stream?.on('data', data => { tail = (tail + data).slice(-4000); });
  }
  const done = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code, signal) => {
      if (code === 0) resolve(tail);
      else reject(new Error(`${command} (${code ?? signal})\n${tail}`));
    });
  });
  // A caller may reach the wait after probing capture readiness.
  void done.catch(() => {});
  let killing;
  const kill = () => killing ??= killTree();
  async function killTree() {
    if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
    if (process.platform === 'win32') {
      const killer = spawn('taskkill.exe', ['/pid', String(child.pid), '/t', '/f'],
        { windowsHide: true, stdio: 'ignore' });
      await new Promise(resolve => {
        killer.once('error', resolve);
        killer.once('exit', resolve);
      });
      if (child.exitCode === null) child.kill();
    } else {
      try { process.kill(detached ? -child.pid : child.pid, 'SIGKILL'); }
      catch (error) { if (error.code !== 'ESRCH') throw error; }
    }
    await done.catch(() => {});
  }
  return { child, done, kill };
}

export async function run(command, args, options, ms) {
  const { signal, ...spawnOptions } = options;
  signal?.throwIfAborted();
  const process = start(command, args, spawnOptions);
  const abort = () => { void process.kill(); };
  signal?.addEventListener('abort', abort, { once: true });
  try {
    return await deadline(process.done, ms, `délai de ${ms} ms dépassé (${command})`);
  } finally {
    signal?.removeEventListener('abort', abort);
    await process.kill();
  }
}

// Commande de la capture « loopback » : WASAPI (PowerShell) sous Windows ; ailleurs, capture native `cpal` du banc
// Rust (`native_capture` : moniteur PipeWire sous Linux, BlackHole sous macOS), qui écrit les mêmes fichiers.
// `armSeconds` : délai laissé à la capture pour s'armer (`loopback.ready`).
export function loopbackCommand({ platform = process.platform, script, dir, seconds, repo, profile = ['--release'], device, ffmpeg, testBinary }) {
  if (platform === 'win32') {
    return { command: 'powershell.exe', args: ['-NoProfile', '-File', script, '-Root', dir, '-Seconds', String(seconds)],
      options: {}, armSeconds: 10, seconds };
  }
  return { command: testBinary ?? 'cargo', args: testBinary ? ['native_capture::native_capture', '--ignored', '--nocapture'] :
    ['test', '--lib', ...profile, 'native_capture', '--', '--ignored', '--nocapture'],
    options: { cwd: join(repo, 'src-tauri'), env: { ...process.env, SS_BENCH_OUT: dir, SS_CAPTURE_SECONDS: String(seconds),
      ...(device ? { SS_CAPTURE_DEVICE: device } : {}), ...(ffmpeg ? { STORY_STUDIO_FFMPEG_PATH: ffmpeg } : {}) } },
    armSeconds: 60, seconds };
}

// Message d'une capture terminée avant la fin de la mesure. La capture a une durée maximale ; si elle s'est écoulée,
// c'est le banc qui a démarré trop tard (compilation ou verrou cargo après l'armement), pas une panne de capture.
export function captureStoppedMessage(capture, elapsedMs, detail = '') {
  const budget = capture.seconds * 1000;
  if (elapsedMs >= budget - 3000) {
    return `capture arrivée au bout de sa durée (${capture.seconds} s) avant la fin de la mesure : le banc a démarré trop ` +
      'tard après l’armement de la capture (compilation ou verrou cargo : relancer l’étape machine au repos, sans autre cargo en cours)';
  }
  return `capture arrêtée au bout de ${Math.round(elapsedMs / 1000)} s sur ${capture.seconds} s, avant la fin de la mesure` +
    (detail ? ' : ' + detail.trim().split(/\r?\n/).slice(-3).join(' | ') : '');
}

function openLoopback(spec, dir, requireFrames = false) {
  const capture = start(spec.command, spec.args, spec.options);
  const ended = capture.done.then(() => 'capture terminée', error => error.message);
  const armed = () => existsSync(join(dir, 'loopback.ready')) &&
    (!requireFrames || statSync(join(dir, 'loopback.f32'), { throwIfNoEntry: false })?.size >= 4);
  return { ended, async ready() {
    const limit = Date.now() + spec.armSeconds * 1000;
    while (!armed()) {
      if (Date.now() >= limit) throw new Error(`capture non armée après ${spec.armSeconds} s${requireFrames ? ' (aucune trame)' : ''}`);
      const reason = await Promise.race([new Promise(resolve => setTimeout(resolve, 50)), ended]);
      if (reason) throw new Error('capture arrêtée avant armement : ' + reason.trim().split(/\r?\n/).slice(-3).join(' | '));
    }
  }, async close() {
    writeFileSync(join(dir, 'loopback.stop'), '');
    try {
      await deadline(capture.done, 15_000, 'capture bloquée à la fermeture');
    } finally {
      await capture.kill();
    }
  } };
}

export async function withLoopback(spec, dir, seconds, work, requireFrames = false) {
  const capture = openLoopback(spec, dir, requireFrames);
  const controller = new AbortController();
  let measure;
  let failed = false;
  try {
    await capture.ready();
    const readyAt = Date.now();
    measure = work(controller.signal);
    return await Promise.race([
      measure,
      capture.ended.then(reason => { throw new Error(captureStoppedMessage(spec, Date.now() - readyAt, reason)); }),
    ]);
  } catch (error) {
    failed = true;
    throw error;
  } finally {
    controller.abort();
    await measure?.catch(() => {});
    await capture.close().catch(error => { if (!failed) throw error; });
  }
}

export async function withSleepCaptures(before, after, waitForWake, observe) {
  const capture = openLoopback(before.spec, before.dir);
  let closing;
  const closeBefore = () => closing ??= capture.close().then(() => null, error => error.message);
  try {
    await capture.ready();
    if (!await waitForWake()) return { beforeError: await closeBefore(), afterError: null };
    try {
      await withLoopback(after.spec, after.dir, after.spec.seconds, async signal => {
        // La première prise peut couvrir le réveil jusqu'à la première trame de la seconde.
        void closeBefore();
        await observe(signal);
      }, true);
      return { beforeError: await closeBefore(), afterError: null };
    } catch (error) {
      return { beforeError: await closeBefore(), afterError: error.message };
    }
  } finally {
    await closeBefore();
  }
}

export function campaignDirectory(root, smoke, release) {
  const profile = release ? 'release' : 'debug';
  return join(root, 'run', smoke ? `smoke-${profile}` : profile);
}

export function stageStatus(state, name, dependencies, redo) {
  const blocked = dependencies.filter(key => state[key]?.status !== 'done');
  if (blocked.length) return { blocked };
  return { previous: redo ? undefined : state[name]?.status };
}

export function sleepCycles(total, state, redo) {
  return Array.from({ length: total }, (_, cycle) => cycle)
    .filter(cycle => redo.size ? redo.has(cycle) : !Object.hasOwn(state, cycle));
}

export function isQualifiedSleep(row) {
  return row.ok === true && row.spontaneousResume === false && row.soundAtFirstPlay === true;
}

export function countSleepCycles(state, total) {
  return Object.values(state).filter(row => row.cycle >= 0 && row.cycle < total && isQualifiedSleep(row)).length;
}

// ffmpeg du banc : outils embarqués du dépôt, puis le PATH (la variable d'environnement est lue par l'appelant).
export function defaultFfmpeg(repo, platform = process.platform, architecture = arch(), exists = existsSync, which = whichFfmpeg) {
  const tools = join(repo, 'src-tauri', 'tools');
  const name = platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg';
  const folder = platform === 'win32' ? 'windows' : platform === 'darwin' ? 'macos' : 'linux';
  const candidates = [join(tools, name), join(tools, `${folder}-${architecture === 'arm64' ? 'aarch64' : 'x86_64'}`, name)];
  return candidates.find(exists) ?? (platform === 'win32' ? candidates[0] : which() ?? candidates[0]);
}

function whichFfmpeg() {
  const out = spawnSync(process.platform === 'win32' ? 'where.exe' : 'which', ['ffmpeg'], { encoding: 'utf8', windowsHide: true });
  return out.status === 0 ? out.stdout.split(/\r?\n/)[0].trim() || undefined : undefined;
}

// Sortie de `ps -o time= -o rss=` : « [[jj-]hh:]mm:ss[.cc] <rss en Kio> » devient « secondes CPU,Mio ».
export function parsePsSample(text) {
  const match = /^\s*(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+(?:\.\d+)?)\s+(\d+)\s*$/.exec(text ?? '');
  if (!match) return '';
  const [, days = 0, hours = 0, minutes, seconds, rss] = match;
  const cpu = Number(days) * 86400 + Number(hours) * 3600 + Number(minutes) * 60 + Number(seconds);
  return `${cpu},${Number(rss) / 1024}`;
}

export function readPsSample(pid, spawn = spawnSync) {
  const out = spawn('ps', ['-o', 'time=', '-o', 'rss=', '-p', String(pid)], { encoding: 'utf8' });
  if (out.status !== 0) throw new Error(`ps (${out.status ?? out.signal}): ${out.error?.message ?? out.stderr.trim()}`);
  const sample = parsePsSample(out.stdout);
  if (!sample) throw new Error('ps : relevé CPU/RSS illisible');
  return sample;
}

export function processUsage(rows) {
  if (rows.length < 2) return null;
  const first = rows[0], last = rows.at(-1);
  const elapsed = (last[0] - first[0]) / 1000;
  if (!(elapsed > 0)) return null;
  return { cpuPercentOfOneCore: (last[1] - first[1]) / elapsed * 100,
    workingSetMbMax: Math.max(...rows.map(r => r[2])), workingSetMbMin: Math.min(...rows.map(r => r[2])), samples: rows.length };
}
