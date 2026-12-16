// Lancement de processus avec délai qui tue l'arbre, repris par copie du banc audio (ce dossier est indépendant).
import { spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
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

// `stdoutLine` reçoit chaque ligne de sortie standard ; `tailChars` borne la fin de journal gardée pour l'erreur.
export function start(command, args, options = {}) {
  const { stdoutLine, ...spawnOptions } = options;
  const detached = process.platform !== 'win32';
  const child = spawn(command, args, { windowsHide: true, detached, ...spawnOptions });
  if (stdoutLine) createInterface({ input: child.stdout }).on('line', stdoutLine);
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
  void done.catch(() => {});
  let killing;
  const kill = () => killing ??= killTree();
  async function killTree() {
    if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
    if (process.platform === 'win32') {
      const killer = spawn('taskkill.exe', ['/pid', String(child.pid), '/t', '/f'], { windowsHide: true, stdio: 'ignore' });
      await new Promise(resolve => { killer.once('error', resolve); killer.once('exit', resolve); });
      if (child.exitCode === null) child.kill();
    } else {
      try { process.kill(detached ? -child.pid : child.pid, 'SIGKILL'); }
      catch (error) { if (error.code !== 'ESRCH') throw error; }
    }
    await done.catch(() => {});
  }
  return { child, done, kill };
}

// Lance, attend au plus `ms`, tue l'arbre dans tous les cas (délai, annulation, fin normale).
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

export function stageStatus(state, name, dependencies, redo) {
  const blocked = dependencies.filter(key => !['done', 'blocked'].includes(state[key]?.status));
  if (blocked.length) return { blocked };
  return { previous: redo ? undefined : state[name]?.status };
}

// ffmpeg du banc : outils embarqués du dépôt, puis le PATH.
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

export function platformName(platform = process.platform, architecture = arch()) {
  const os = platform === 'win32' ? 'windows' : platform === 'darwin' ? 'macos' : 'linux';
  return `${os}-${architecture === 'arm64' ? 'arm64' : 'x86_64'}`;
}
