import { spawn, execFile } from 'node:child_process';
import { createWriteStream, existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { REPO_DIR } from './config.mjs';
import { cleanupOwnedAppProcesses } from './campaign-processes.mjs';
import { extractRunDir } from './campaign.mjs';

// Adaptateur natif : taskkill /T sur le PID enfant que nous venons de lancer ;
// POSIX : groupe de processus créé par detached. Jamais de recherche par nom.
export async function stopChildTree(child, platform = process.platform) {
  if (!child.pid) return;
  if (platform === 'win32') {
    await new Promise((resolve, reject) => execFile('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, timeout: 5000 }, error => {
      if (error && child.exitCode === null && child.signalCode === null) reject(error);
      else resolve();
    }));
  } else {
    try { process.kill(-child.pid, 'SIGKILL'); } catch (error) { if (error.code !== 'ESRCH') throw error; }
  }
}

export async function launchCampaignChild(job, campaignDir, {
  spawnChild = spawn, stopTree = stopChildTree, cleanup = cleanupOwnedAppProcesses,
  print = console.log, timers = { set: setTimeout, clear: clearTimeout },
  signal, closeTimeoutMs = 5000,
} = {}) {
  signal?.throwIfAborted();
  const started = Date.now();
  const prefix = join(campaignDir, `${job.repetition}-${job.name}`);
  const pidFile = `${prefix}-pids.json`;
  const logFile = `${prefix}.log`;
  const log = createWriteStream(logFile);
  const logDone = new Promise((resolve, reject) => { log.on('finish', resolve); log.on('error', reject); });
  // Attacher immédiatement un gestionnaire, même si le disque échoue avant close.
  logDone.catch(() => {});
  let tail = [], verdictLine = null, timedOut = false, error = null;
  const consume = line => {
    if (line.startsWith('PARCOURS ')) verdictLine = line;
    tail.push(line);
    tail = tail.slice(-20);
  };
  const child = spawnChild(process.execPath, ['e2e/run.mjs', job.name, ...job.args], {
    cwd: REPO_DIR, env: { ...process.env, SS_E2E_PID_FILE: pidFile },
    shell: false, windowsHide: true, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'],
  });
  for (const stream of [child.stdout, child.stderr]) {
    const decoder = new StringDecoder('utf8');
    let pending = '';
    stream.on('data', data => {
      log.write(data);
      const lines = (pending + decoder.write(data)).split(/\r?\n/);
      pending = lines.pop();
      for (const line of lines) consume(line);
    });
    stream.on('end', () => { const last = pending + decoder.end(); if (last) consume(last); });
  }
  let requestStop;
  const stopRequested = new Promise(resolve => { requestStop = resolve; });
  const onAbort = () => requestStop('signal');
  signal?.addEventListener('abort', onAbort, { once: true });
  const closed = new Promise(resolve => {
    child.on('error', failure => { error = String(failure); });
    child.once('close', code => resolve({ code }));
  });
  const timer = timers.set(() => requestStop('timeout'), job.timeoutMs);
  let exitCode = null, stopImpossible = false;
  try {
    const first = await Promise.race([closed, stopRequested]);
    if (typeof first === 'string') {
      timedOut = first === 'timeout';
      try { await stopTree(child); }
      catch (failure) { error = String(failure); }
      try { await cleanup(pidFile); }
      catch (failure) { error = [error, String(failure)].filter(Boolean).join('; '); }
      let closeTimer;
      const last = await Promise.race([closed, new Promise(resolve => {
        closeTimer = setTimeout(() => resolve(null), closeTimeoutMs);
      })]);
      clearTimeout(closeTimer);
      if (last) exitCode = last.code;
      else {
        stopImpossible = true;
        error = ['arrêt impossible : close absent après ' + closeTimeoutMs + ' ms', error].filter(Boolean).join('; ');
        // Les pipes et le handle ne doivent pas retenir la campagne interrompue.
        child.stdout.destroy(); child.stderr.destroy(); child.unref?.();
      }
    } else exitCode = first.code;
  } finally {
    timers.clear(timer);
    signal?.removeEventListener('abort', onAbort);
  }
  log.end();
  await logDone;
  print(`${job.name} #${job.repetition} — ${stopImpossible ? 'arrêt impossible' : timedOut ? 'DELAI' : `sortie ${exitCode}`}`);
  if (verdictLine) print(verdictLine);
  for (const line of tail) if (line !== verdictLine) print(line);
  // Un nettoyage incomplet interdit de lancer l'app suivante.
  return { exitCode, timedOut, stopImpossible, durationMs: Date.now() - started, started, verdictLine, logFile, error, fatal: stopImpossible || timedOut && Boolean(error) };
}

export function findCampaignResult(job, outcome, workDir) {
  const printed = extractRunDir(outcome.verdictLine ?? '');
  const runsDir = join(workDir, 'runs');
  let runDir = printed;
  if (!runDir || !existsSync(join(runDir, 'result.json'))) {
    runDir = existsSync(runsDir) ? readdirSync(runsDir, { withFileTypes: true })
      .filter(entry => entry.isDirectory() && entry.name.startsWith(`${job.name}-`))
      .map(entry => ({ path: join(runsDir, entry.name), created: statSync(join(runsDir, entry.name)).birthtimeMs }))
      .filter(entry => entry.created >= outcome.started).sort((a, b) => b.created - a.created)[0]?.path ?? null : null;
  }
  let result = null, error = null;
  if (runDir && existsSync(join(runDir, 'result.json'))) {
    try { result = JSON.parse(readFileSync(join(runDir, 'result.json'), 'utf8')); }
    catch (failure) { error = String(failure); }
  }
  const captures = runDir && existsSync(runDir) ? readdirSync(runDir, { recursive: true })
    .filter(file => file.endsWith('-echec.png')).map(file => join(runDir, file)) : [];
  return { result, runDir, captures, error };
}
