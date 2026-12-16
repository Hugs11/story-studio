// Mémoire de l'arbre de processus (binaire de test et ses enfants ffmpeg), échantillonnée à période fixe.
// L'adaptateur par OS est confiné ici : Windows lit les processus par PowerShell (un seul PowerShell qui
// émet une ligne JSON par relevé), les autres systèmes par `ps`. Même méthode des deux côtés d'une comparaison ;
// la période réelle est notée. Un ffmpeg plus bref qu'une période peut échapper au relevé (accepté).
import { spawn, spawnSync } from 'node:child_process';

// Lignes `{pid, ppid, name, rssKb}` -> descendants de `rootPid` (racine comprise).
export function treeOf(rows, rootPid) {
  const children = new Map();
  for (const row of rows) {
    if (!children.has(row.ppid)) children.set(row.ppid, []);
    children.get(row.ppid).push(row);
  }
  const byPid = new Map(rows.map(row => [row.pid, row]));
  const out = [];
  const seen = new Set();
  const queue = byPid.has(rootPid) ? [byPid.get(rootPid)] : [];
  while (queue.length) {
    const row = queue.shift();
    if (seen.has(row.pid)) continue;
    seen.add(row.pid);
    out.push(row);
    queue.push(...(children.get(row.pid) ?? []));
  }
  return out;
}

export function summarizeTree(rows, rootPid, knownPids = new Set()) {
  const tree = treeOf(rows, rootPid);
  // Un ffmpeg déjà observé reste suivi si son parent finit avant lui.
  const present = new Set(tree.map(row => row.pid));
  for (const row of rows) {
    if (knownPids.has(row.pid) && !present.has(row.pid)) tree.push(row);
  }
  for (const row of tree) knownPids.add(row.pid);
  const ffmpeg = tree.filter(row => /^ffmpeg(\.exe)?$/i.test(row.name));
  return {
    rssKb: tree.reduce((sum, row) => sum + row.rssKb, 0),
    ffmpegKb: ffmpeg.reduce((sum, row) => sum + row.rssKb, 0),
    ffmpegCount: ffmpeg.length,
    processCount: tree.length,
  };
}

// Sortie de `ps -A -o pid=,ppid=,rss=,comm=`.
export function parsePs(text) {
  return text.split(/\r?\n/).flatMap(line => {
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.+?)\s*$/.exec(line);
    if (!match) return [];
    const name = match[4].split(/[\\/]/).pop();
    return [{ pid: Number(match[1]), ppid: Number(match[2]), rssKb: Number(match[3]), name }];
  });
}

// Une ligne JSON du script PowerShell : tableau de `{ProcessId, ParentProcessId, Name, WorkingSetSize}`.
export function parseWindowsSample(text) {
  let data;
  try { data = JSON.parse(text); } catch { return []; }
  return (Array.isArray(data) ? data : [data]).map(row => ({
    pid: Number(row.ProcessId), ppid: Number(row.ParentProcessId), name: String(row.Name ?? ''),
    rssKb: Math.round(Number(row.WorkingSetSize ?? 0) / 1024),
  }));
}

export function peakOf(samples) {
  return {
    samples: samples.length,
    peakMb: Math.max(0, ...samples.map(s => s.rssKb)) / 1024,
    peakFfmpegMb: Math.max(0, ...samples.map(s => s.ffmpegKb)) / 1024,
    peakFfmpegCount: Math.max(0, ...samples.map(s => s.ffmpegCount)),
    peakProcessCount: Math.max(0, ...samples.map(s => s.processCount)),
  };
}

const WINDOWS_SCRIPT = periodMs => `
$ErrorActionPreference = 'SilentlyContinue'
while ($true) {
  $rows = Get-CimInstance Win32_Process | Select-Object ProcessId, ParentProcessId, Name, WorkingSetSize
  [Console]::Out.WriteLine(($rows | ConvertTo-Json -Compress))
  Start-Sleep -Milliseconds ${periodMs}
}`;

// Démarre l'échantillonnage de l'arbre de `rootPid()` (appelé à chaque relevé : le processus peut ne pas exister
// encore). `stop()` rend le résumé du pic, la période réelle et les relevés datés (`at`, horloge murale en ms).
export function startSampler(rootPid, { periodMs = 100, platform = process.platform, onSample } = {}) {
  const samples = [];
  const knownPids = new Set();
  const times = [];
  let markReady;
  const ready = new Promise(resolve => { markReady = resolve; });
  const record = rows => {
    markReady();
    const pid = rootPid();
    if (!pid) return;
    const at = Date.now();
    const sample = { ...summarizeTree(rows, pid, knownPids), at };
    samples.push(sample);
    times.push(at);
    onSample?.(sample);
  };
  let stopSampler;
  if (platform === 'win32') {
    const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', WINDOWS_SCRIPT(periodMs)],
      { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
    let buffer = '';
    child.stdout.on('data', data => {
      buffer += data;
      let at;
      while ((at = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, at).trim();
        buffer = buffer.slice(at + 1);
        if (line) record(parseWindowsSample(line));
      }
    });
    stopSampler = () => { spawnSync('taskkill.exe', ['/pid', String(child.pid), '/t', '/f'], { windowsHide: true }); };
  } else {
    const timer = setInterval(() => {
      const out = spawnSync('ps', ['-A', '-o', 'pid=,ppid=,rss=,comm='], { encoding: 'utf8' });
      if (out.status === 0) record(parsePs(out.stdout));
    }, periodMs);
    stopSampler = () => clearInterval(timer);
    markReady();
  }
  return {
    ready,
    stop() {
      stopSampler();
      const gaps = times.slice(1).map((t, i) => t - times[i]);
      const realPeriodMs = gaps.length ? gaps.reduce((a, b) => a + b, 0) / gaps.length : null;
      return { ...peakOf(samples), requestedPeriodMs: periodMs, realPeriodMs, samples };
    },
  };
}

// Premier relevé vide après la dernière présence à partir de `t0` (horloge murale en ms) : borne haute, à une période près,
// de l'instant où le dernier ffmpeg a disparu. `goneMs` vaut null si aucun relevé postérieur n'est sans ffmpeg.
export function ffmpegGoneAfter(samples, t0) {
  const after = samples.filter(sample => sample.at >= t0);
  const lastPresence = after.findLastIndex(sample => sample.ffmpegCount > 0);
  const gone = after.slice(lastPresence + 1).find(sample => sample.ffmpegCount === 0);
  return { goneMs: gone ? gone.at - t0 : null, ffmpegSeenAfterRequest: after.some(sample => sample.ffmpegCount > 0), samplesAfterRequest: after.length };
}
