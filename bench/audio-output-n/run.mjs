// Banc commun W / N, mode N, sous Windows. Reprenable, état par étape, `--redo <étape>`, délai par étape.
//
//   node bench/audio-output-n/run.mjs --smoke              essai court (≈ 3 min hors compilation)
//   node bench/audio-output-n/run.mjs                      série complète (≈ 55 min, voir LISEZMOI.md)
//   node bench/audio-output-n/run.mjs --only gestures      une étape
//   node bench/audio-output-n/run.mjs --redo gestures      refaire une étape faite ou échouée
//
// Même étalonnage et même capture que le banc W : `calibrate-loopback.ps1` et `loopback.ps1` sont repris du
// patch du banc (`qualif.patch`) et extraits dans <racine>/p1. Ici le moteur joue lui-même (cpal), les instants
// de geste sont lus à la même horloge QPC que la capture.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync, rmSync, appendFileSync, renameSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as A from './analyze.mjs';
import { campaignDirectory, defaultFfmpeg, loopbackCommand, processUsage, readPsSample, run, stageStatus, withLoopback } from './process.mjs';

const args = process.argv.slice(2);
const flag = name => args.includes(`--${name}`);
const option = (name, fallback) => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : fallback; };
const repo = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const root = resolve(option('root', join(homedir(), 'ss-qualif-n')));
const p1 = join(root, 'p1', 'bench', 'preview-p1');
const isWindows = process.platform === 'win32';
// Patch de qualification du banc W : `--patch <fichier>` ou `SS_QUALIF_PATCH`, sinon <racine>/qualif.patch.
const patch = option('patch', process.env.SS_QUALIF_PATCH ?? join(root, 'qualif.patch'));
const ffmpeg = option('ffmpeg', process.env.STORY_STUDIO_FFMPEG_PATH ?? defaultFfmpeg(repo));
// Hors Windows : périphérique de capture natif (sous-chaîne du nom ; à défaut le moniteur PipeWire ou BlackHole).
const captureDevice = option('capture-device', process.env.SS_CAPTURE_DEVICE);
const smoke = flag('smoke');
// Essai court : profil de développement (cache chaud) ; série complète : release, sauf --debug.
const profile = flag('debug') || (smoke && !flag('release')) ? [] : ['--release'];
const runDir = campaignDirectory(root, smoke, profile.length > 0);
const only = option('only');
const worker = option('worker');
const redo = new Set(args.flatMap((a, i) => a === '--redo' ? [args[i + 1]] : []));
const statePath = join(runDir, 'state.json');
mkdirSync(runDir, { recursive: true });
const state = existsSync(statePath) ? JSON.parse(readFileSync(statePath, 'utf8')) : {};
const save = () => {
  const temp = statePath + '.tmp';
  writeFileSync(temp, JSON.stringify(state, null, 2));
  renameSync(temp, statePath);
};
const log = line => { const text = `${new Date().toISOString()} ${line}`; console.log(text); appendFileSync(join(runDir, 'run.log'), text + '\n'); };
const MIN = 60_000;

function sh(command, argv, options = {}) {
  const r = spawnSync(command, argv, { encoding: 'utf8', windowsHide: true, ...options });
  if (r.status !== 0) throw new Error(`${command} ${argv.join(' ')} : ${r.status} ${r.stderr?.slice(-800)}`);
  return r.stdout;
}

const wait = ms => new Promise(r => setTimeout(r, ms));

// La capture est armée avant le banc et a une durée maximale : si cargo doit compiler ou attendre un verrou après
// l'armement, la capture s'arrête avant la fin de la mesure. On rend donc le binaire de test à jour avant d'armer.
let built = false;
async function ensureBuilt() {
  if (built) return;
  await run('cargo', ['test', '--lib', ...profile, '--no-run'], { cwd: join(repo, 'src-tauri') }, 40 * MIN);
  built = true;
}

async function withCapture(dir, seconds, work) {
  // Chaque étape ne réécrit que ses propres preuves dans son profil.
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  await ensureBuilt();
  const capture = loopbackCommand({ script: join(p1, 'loopback.ps1'), dir, seconds, repo, profile, device: captureDevice, ffmpeg });
  return withLoopback(capture, dir, seconds, work);
}
function benchEnv(dir, step, extra = {}) {
  return { ...process.env, STORY_STUDIO_FFMPEG_PATH: ffmpeg, SS_BENCH_STEP: step, SS_BENCH_OUT: dir, ...extra };
}

const cargoBench = (dir, step, extra, timeoutMs, signal) => run('cargo',
  ['test', '--lib', ...profile, 'bench_step', '--', '--ignored', '--nocapture'],
  { cwd: join(repo, 'src-tauri'), env: benchEnv(dir, step, extra), signal }, timeoutMs);

// Échantillonne CPU et mémoire du processus de banc (1 Hz) pendant `work`.
async function sampleProcess(dir, work) {
  const file = `${dir}-process.csv`;
  writeFileSync(file, 't,cpuSeconds,workingSetMb\n');
  let stop = false;
  const errors = new Set();
  const sampler = (async () => {
    while (!stop) {
      const pidFile = join(dir, 'pid.txt');
      if (existsSync(pidFile)) {
        const pid = Number(readFileSync(pidFile, 'utf8').trim());
        // Windows : Get-Process ; Linux et macOS : `ps` (temps CPU cumulé et RSS), sans interpolation dans un shell.
        try {
          const out = isWindows
            ? sh('powershell.exe', ['-NoProfile', '-Command',
              `$p=Get-Process -Id ${pid} -ErrorAction Stop; [string]::Format([cultureinfo]::InvariantCulture,'{0},{1}',$p.CPU,($p.WorkingSet64/1MB))`]).trim()
            : readPsSample(pid);
          if (out) appendFileSync(file, `${Date.now()},${out}\n`);
        } catch (error) {
          if (!errors.has(error.message)) log(error.message);
          errors.add(error.message);
        }
      }
      await wait(1000);
    }
  })();
  try { return await work(); } finally { stop = true; await sampler; }
}

function processStats(dir) {
  const rows = readFileSync(`${dir}-process.csv`, 'utf8').trim().split('\n').slice(1).map(l => l.split(',').map(Number));
  return processUsage(rows);
}

// ---------------------------------------------------------------------------------------------------------------------

function makeMedia() {
  const media = join(root, 'media');
  mkdirSync(media, { recursive: true });
  const gen = (name, argv) => {
    const destination = join(media, name);
    if (existsSync(destination)) return;
    const partial = join(media, '.partial-' + name);
    sh(ffmpeg, ['-v', 'error', '-y', ...argv, partial]);
    renameSync(partial, destination);
  };
  // 10 s de silence puis 10 s de ton, en alternance (gestes et arrêts) : 4 min.
  gen('alt.wav', ['-f', 'lavfi', '-i', 'aevalsrc=if(lt(mod(t\\,20)\\,10)\\,0\\,0.25*sin(2*PI*440*t)):s=44100:d=240', '-ac', '1', '-c:a', 'pcm_s16le']);
  // Ton continu à plusieurs fréquences (raccords, continuité, curseur) : 12 min, stéréo décorrélée.
  gen('multi.wav', ['-f', 'lavfi', '-i', 'aevalsrc=0.12*sin(2*PI*220*t)+0.08*sin(2*PI*1330*t)+0.05*sin(2*PI*5120*t)|0.12*sin(2*PI*277*t)+0.08*sin(2*PI*1710*t)+0.05*sin(2*PI*6010*t):s=44100:d=720', '-c:a', 'pcm_s16le']);
  // MP3 de 30 min (froid) et trois autres pour 4 sources ; un titre court de 20 s.
  const mp3 = (name, hz, seconds) => gen(name, ['-f', 'lavfi', '-i', `sine=f=${hz}:d=${seconds}:r=44100`, '-af', 'volume=0.5', '-ac', '1', '-c:a', 'libmp3lame', '-b:a', '128k']);
  mp3('long-1.mp3', 300, 1800); mp3('long-2.mp3', 410, 1800); mp3('long-3.mp3', 520, 1800); mp3('long-4.mp3', 630, 1800);
  mp3('short.mp3', 440, 20);
  return media;
}

const steps = [];
const step = (name, timeoutMin, fn) => steps.push({ name, timeoutMin, fn });

step('setup', 10, async () => {
  if (isWindows && !existsSync(join(p1, 'loopback.cs'))) {
    mkdirSync(join(root, 'p1'), { recursive: true });
    sh('git', ['apply', '--include=bench/preview-p1/*', patch], { cwd: join(root, 'p1') });
  }
  makeMedia();
  return { ffmpeg, profile: profile[0] ?? 'debug' };
});

step('build', 40, async () => {
  await run('cargo', ['test', '--lib', ...profile, '--no-run'], { cwd: join(repo, 'src-tauri') }, 40 * MIN);
  return {};
});

// Étalonnage : clics WASAPI natifs capturés par la même boucle ; le biais sépare la capture de l'instant attendu.
step('calib', 5, async () => {
  const dir = join(runDir, 'calib');
  rmSync(dir, { recursive: true, force: true });
  const clicks = smoke ? 10 : 40;
  if (!isWindows) {
    // La sonde vérifie la capture et relève les périphériques. Aucun clic étalon n'est émis.
    mkdirSync(dir, { recursive: true });
    await ensureBuilt();
    await run('cargo', ['test', '--lib', ...profile, 'native_probe', '--', '--ignored', '--nocapture'],
      { cwd: join(repo, 'src-tauri'), env: { ...process.env, SS_BENCH_OUT: dir, ...(captureDevice ? { SS_CAPTURE_DEVICE: captureDevice } : {}) } }, 5 * MIN);
    const device = readFileSync(join(dir, 'device.txt'), 'utf8').trim();
    return A.uncalibratedCapture(device);
  }
  const out = sh('powershell.exe', ['-NoProfile', '-File', join(p1, 'calibrate-loopback.ps1'), '-Root', dir, '-Clicks', String(clicks)]);
  const json = JSON.parse(out.trim().split('\n').at(-1));
  const device = sh('powershell.exe', ['-NoProfile', '-File', join(p1, 'device.ps1')]).trim();
  const result = { biasMs: json.captureMinusExpectedMs, detected: json.detected, clicks: json.clicks, device };
  A.calibrate(result, clicks);
  return result;
});

// Fréquence du mélangeur système (relevée à l'étalonnage) : les raccords se mesurent à cette fréquence.
const mixRate = () => Number(/rate=(\d+)/.exec(state.calib?.result?.device ?? '')?.[1]);
const bias = () => isWindows ? A.calibrate(state.calib.result, smoke ? 10 : 40) : null;
const trials = n => String(smoke ? Math.min(n, 5) : n);
const alt = () => join(root, 'media', 'alt.wav');

step('gestures', 20, async () => {
  const dir = join(runDir, 'gestures');
  await withCapture(dir, 900, signal => cargoBench(dir, 'gestures', { SS_BENCH_MEDIA: alt(), SS_BENCH_TRIALS: trials(25) }, 18 * MIN, signal));
  // Mesure principale : horloge de présentation du pilote. La capture loopback (≈ 128 ms de biais) reste informative.
  const n = Number(trials(25));
  const driver = A.driverLatencies(dir, ['play', 'seek', 'j', 'l'], 'firstPresented');
  const gestures = Object.fromEntries(Object.entries(driver).map(([k, v]) => [k, { ...v,
    p95Verdict: A.driverVerdict(v, n, 'p95', 100), p99Verdict: A.driverVerdict(v, n, 'p99', 150) }]));
  const loopback = A.latencies(dir, ['play', 'seek', 'j', 'l'], 'onset', bias(), 650);
  return { basis: A.DRIVER_CLOCK_LABEL, limits: 'p95 ≤ 100 ms, p99 ≤ 150 ms', gestures,
    loopbackInformatif: { biasMs: bias(), gestures: Object.fromEntries(Object.entries(loopback).map(([k, v]) => [k, { raw: v.raw, corrected: v.corrected }])) } };
});

step('stops', 20, async () => {
  const dir = join(runDir, 'stops');
  await withCapture(dir, 900, signal => cargoBench(dir, 'stops', { SS_BENCH_MEDIA: alt(), SS_BENCH_TRIALS: trials(25) }, 18 * MIN, signal));
  // Arrêt : instant de présentation de la dernière trame non nulle (rampe de 4 ms comprise).
  const n = Number(trials(25));
  const driver = A.driverLatencies(dir, ['stop', 'k', 'invalidate'], 'lastPresented');
  const stops = Object.fromEntries(Object.entries(driver).map(([k, v]) => [k, { ...v, p95Verdict: A.driverVerdict(v, n, 'p95', 50) }]));
  const loopback = A.latencies(dir, ['stop', 'k', 'invalidate'], 'silence', bias(), 800);
  return { basis: A.DRIVER_CLOCK_LABEL, limits: 'p95 ≤ 50 ms', stops,
    loopbackInformatif: { biasMs: bias(), stops: Object.fromEntries(Object.entries(loopback).map(([k, v]) => [k, { raw: v.raw, corrected: v.corrected }])) } };
});

// Deux prises continues donnent le plancher de la boucle à chaque fréquence testée.
step('joins', 8, async () => {
  const seconds = smoke ? 8 : 30;
  const continuous = (seconds + 2) * 44100;
  const rms = Math.hypot(.12, .08, .05) / Math.sqrt(2);
  const run = async (name, chunk, rate) => {
    const dir = join(runDir, name);
    const extra = {
      SS_BENCH_MEDIA: join(root, 'media', 'multi.wav'), SS_BENCH_SECONDS: String(seconds),
      SS_BENCH_CHUNK: String(chunk), ...(rate ? { SS_BENCH_RATE: String(rate) } : {}),
    };
    await withCapture(dir, 150, signal => cargoBench(dir, 'joins', extra, 5 * MIN, signal));
    return dir;
  };
  const rate = mixRate();
  if (!Number.isFinite(rate) || rate <= 0) throw new Error('fréquence du mélangeur inconnue');
  const seam = Math.round(2205 * rate / 44100);
  const measure = async (name, forcedRate) => {
    const a = await run(name + '-continu-1', continuous, forcedRate);
    const b = await run(name + '-continu-2', continuous, forcedRate);
    const cut = await run(name + '-50ms', 2205, forcedRate);
    const rates = [a, b, cut].map(dir => A.readJson(join(dir, 'summary.json'))?.deviceRate);
    const deviceRate = rates[0];
    if (!Number.isFinite(deviceRate) || rates.some(rate => rate !== deviceRate)) {
      throw new Error('fréquence du flux instable entre les prises');
    }
    if (forcedRate && deviceRate !== forcedRate) return { deviceRate, verdict: 'non mesuré' };
    const capture = A.loadCapture(a);
    if (capture.rate !== rate) throw new Error('fréquence de capture différente de l’étalonnage');
    const reference = Array(capture.channels).fill(rms);
    const floor = A.joins(a, b, seam, seconds, reference);
    const seams = A.joins(a, cut, seam, seconds, reference);
    return { deviceRate, captureRate: capture.rate, floor, seams,
      verdict: floor.peakDb > -80 ? 'indéterminé' : seams.seamPeakDb <= -80 ? 'tenu' : 'manqué' };
  };
  return { limitDbfs: -80, seamFrames: seam, normal: await measure('normal'),
    rust: rate === 44100 ? 'non mesuré' : await measure('rust', rate) };
});
// Continuité 10 min : 0 sous-alimentation, 0 trame perdue ou doublée (rappel et capture), curseur, mémoire et charge.
step('continuity', 15, async () => {
  const dir = join(runDir, 'continuity');
  const seconds = smoke ? 20 : 600;
  await withCapture(dir, seconds + 60, signal => sampleProcess(dir, () => cargoBench(dir, 'continuous',
    { SS_BENCH_MEDIA: join(root, 'media', 'multi.wav'), SS_BENCH_SECONDS: String(seconds) }, (seconds / 60 + 5) * MIN, signal)));
  const summary = JSON.parse(readFileSync(join(dir, 'summary.json'), 'utf8'));
  const events = A.readEvents(dir);
  const t0 = events.find(e => e.kind === 'play').t / 1e4, t1 = events.find(e => e.kind === 'stop').t / 1e4;
  const cap = A.loadCapture(dir);
  const markers = A.captureMarkers(cap, t0, seconds);
  const capturePacketIncidents = A.captureIncidents(cap, t0 + 500, t1 - 500);
  const captureSilentGaps3ms = A.silenceGapsDuringTone(dir, t0 + 500, t1 - 500);
  const callback = A.continuity(dir);
  const cursorErrorMs = A.cursorDriver(dir);
  const cursorLoopbackErrorMs = A.cursor(dir, markers, bias());
  const continuity = summary.underrunFrames || summary.driverXruns || callback.callbackSequenceBreaks ||
    summary.markerErrors || capturePacketIncidents || captureSilentGaps3ms || markers.length !== seconds
    ? 'manqué' : summary.markerCheckedFrames === seconds * 44100 ? 'tenu' : 'non mesuré';
  return { ...callback, driverXruns: summary.driverXruns, markerCheckedFrames: summary.markerCheckedFrames,
    markerErrors: summary.markerErrors, capturePacketIncidents, captureSilentGaps3ms, markers, continuity, cursorErrorMs,
    cursorBasis: A.DRIVER_CLOCK_LABEL + ' : ancre contre instant de présentation du tampon',
    cursorVerdict: A.driverCursorVerdict(cursorErrorMs), cursorLoopbackInformatifMs: cursorLoopbackErrorMs,
    process: processStats(dir) };
});

// Froid : 1 MP3 de 30 min à 26:40, cache neuf à chaque essai ; 4 MP3 superposés.
step('cold1', 15, async () => {
  const dir = join(runDir, 'cold1');
  await withCapture(dir, 900, signal => cargoBench(dir, 'cold', { SS_BENCH_MEDIA: join(root, 'media', 'long-1.mp3'), SS_BENCH_START: String(1600 * 44100), SS_BENCH_TRIALS: trials(10) }, 14 * MIN, signal));
  const r = A.latencies(dir, ['play'], 'onset', bias());
  return { limit: 'p95 ≤ 2,5 s', cold: { ...r.play, p95Verdict: A.latencyVerdict(r.play, Number(trials(10)), 'p95', 2500) }, rust: readJson('cold1') };
});
step('cold4', 20, async () => {
  const dir = join(runDir, 'cold4');
  const files = [1, 2, 3, 4].map(n => join(root, 'media', `long-${n}.mp3`)).join(';');
  await withCapture(dir, 1100, signal => cargoBench(dir, 'cold', { SS_BENCH_MEDIA: files, SS_BENCH_LAYERS: '1', SS_BENCH_START: String(1600 * 44100), SS_BENCH_TRIALS: trials(8) }, 18 * MIN, signal));
  const r = A.latencies(dir, ['play'], 'onset', bias());
  return { limit: '≤ 5 s', cold4: { ...r.play, p95Verdict: A.latencyVerdict(r.play, Number(trials(8)), 'p95', 5000) }, rust: readJson('cold4') };
});

// Écoute simple, titre court (fichier). L'entrée ZIP n'a pas de fournisseur dans 2a : non mesurée ici.
step('listen', 8, async () => {
  const dir = join(runDir, 'listen');
  await withCapture(dir, 400, signal => cargoBench(dir, 'listen', { SS_BENCH_MEDIA: join(root, 'media', 'short.mp3'), SS_BENCH_TRIALS: trials(20) }, 7 * MIN, signal));
  const n = Number(trials(20));
  const driver = A.driverLatencies(dir, ['play'], 'firstPresented').play;
  const r = A.latencies(dir, ['play'], 'onset', bias());
  return { basis: A.DRIVER_CLOCK_LABEL, limit: 'p95 ≤ 150 ms (ouverture du périphérique comprise)', listenFile: { ...driver, p95Verdict: A.driverVerdict(driver, n, 'p95', 150) },
    loopbackInformatif: { raw: r.play.raw, corrected: r.play.corrected }, rust: readJson('listen'), zip: 'non mesuré : aucun fournisseur ZIP dans ce banc' };
});

// Même mesure, flux déjà ouvert : sépare le coût d'ouverture du périphérique (chaque essai de `listen` le rouvre)
// du démarrage de la source. Le critère de porte relève de 4a ; les deux chiffres disent où est le temps.
step('listenWarm', 8, async () => {
  const dir = join(runDir, 'listenWarm');
  await withCapture(dir, 400, signal => cargoBench(dir, 'listen', { SS_BENCH_MEDIA: join(root, 'media', 'short.mp3'), SS_BENCH_TRIALS: trials(20), SS_BENCH_KEEP_STREAM: '1' }, 7 * MIN, signal));
  const n = Number(trials(20));
  const driver = A.driverLatencies(dir, ['play'], 'firstPresented').play;
  return { basis: A.DRIVER_CLOCK_LABEL, limit: 'p95 ≤ 150 ms (flux déjà ouvert)', listenFileOpenStream: { ...driver, p95Verdict: A.driverVerdict(driver, n, 'p95', 150) } };
});

// Charge : quatre sources superposées pendant 60 s, mémoire et CPU du processus, 0 sous-alimentation.
step('load', 8, async () => {
  const dir = join(runDir, 'load');
  const files = [1, 2, 3, 4].map(n => join(root, 'media', `long-${n}.mp3`)).join(';');
  const seconds = smoke ? 15 : 90;
  const stats = await sampleProcess(dir, () => withCapture(dir, seconds + 120, signal => cargoBench(dir, 'load', { SS_BENCH_MEDIA: files, SS_BENCH_LAYERS: '1', SS_BENCH_SECONDS: String(seconds) }, 7 * MIN, signal)));
  const summary = JSON.parse(readFileSync(join(dir, 'summary.json'), 'utf8'));
  return { underrunFrames: summary.underrunFrames, process: processStats(dir), limits: '0 sous-alimentation ; mémoire ≤ +128 Mio ; charge ≤ +50 % (référence W à relever dans le rapport P1b)' };
});

function readJson(name) { try { return JSON.parse(readFileSync(join(runDir, name, 'summary.json'), 'utf8')); } catch { return null; } }

// ---------------------------------------------------------------------------------------------------------------------

const smokeSet = new Set(['setup', 'calib', 'gestures', 'stops', 'joins', 'continuity']);
const prerequisites = name => {
  if (name === 'setup') return [];
  if (name === 'build' || name === 'calib') return ['setup'];
  return smoke ? ['setup', 'calib'] : ['setup', 'build', 'calib'];
};
const resultPath = name => join(runDir, name + '-stage-result.json');

function unsatisfiedCriteria(result, path = []) {
  if (result === 'manqué' || result === 'indéterminé') return [{ criterion: path.join('.'), verdict: result }];
  if (!result || typeof result !== 'object' || Array.isArray(result)) return [];
  return Object.entries(result).flatMap(([key, value]) => unsatisfiedCriteria(value, [...path, key]));
}

if (worker) {
  const selected = steps.find(s => s.name === worker);
  if (!selected) throw new Error('étape inconnue ' + worker);
  const result = await selected.fn();
  writeFileSync(resultPath(worker), JSON.stringify(result));
} else {
  const selected = steps.filter(s => (!only || s.name === only) &&
    (!redo.size || redo.has(s.name)) && (!smoke || smokeSet.has(s.name)));
  if (!selected.length) {
    const known = steps.map(s => s.name).join(', ');
    throw new Error('aucune étape correspondante' + (only && redo.size
      ? ` : --only ${only} et --redo ${[...redo].join(',')} se combinent par intersection ; pour une étape jamais jouée, ` +
        'utilise --only <étape> seul, pour en rejouer une, --redo <étape> seul'
      : '') + ` (étapes : ${known})`);
  }
  const legacy = Object.values(state).filter(entry => entry.status === 'done' && unsatisfiedCriteria(entry.result).length);
  for (const entry of legacy) entry.status = 'unqualified';
  if (legacy.length) save();

  let failed = false;
  for (const s of selected) {
    const { blocked, previous } = stageStatus(state, s.name, prerequisites(s.name), redo.has(s.name));
    if (blocked) {
      failed = true;
      log(s.name + ' bloquée par ' + blocked.join(', '));
      break;
    }
    if (previous) {
      log(s.name + (previous === 'unqualified' ? ' exécutée, critères insatisfaits (conservé)' : ` ${previous} (conservé)`));
      if (previous === 'failed') {
        failed = true;
        if (['setup', 'build', 'calib'].includes(s.name)) break;
      }
      continue;
    }
    log(s.name + ' début, délai ' + s.timeoutMin + ' min');
    const started = Date.now();
    try {
      await run(process.execPath, [fileURLToPath(import.meta.url), ...args, '--worker', s.name],
        { env: { ...process.env, SS_BENCH_WORKER: '1' } }, s.timeoutMin * MIN);
      const result = JSON.parse(readFileSync(resultPath(s.name), 'utf8'));
      const hasFailures = unsatisfiedCriteria(result).length > 0;
      state[s.name] = { status: hasFailures ? 'unqualified' : 'done', seconds: Math.round((Date.now() - started) / 1000), result };
      log(s.name + (hasFailures ? ' exécutée, critères insatisfaits' : ' exécutée'));
    } catch (error) {
      state[s.name] = { status: 'failed', error: String(error.message ?? error).slice(0, 2000) };
      failed = true;
      log(s.name + ' ÉCHEC ' + state[s.name].error.split('\n')[0]);
    }
    save();
    if (state[s.name].status === 'failed' && ['setup', 'build', 'calib'].includes(s.name)) break;
  }
  const criteriaFailures = Object.entries(state).flatMap(([stage, entry]) =>
    unsatisfiedCriteria(entry.result).map(criterion => ({ stage, ...criterion })));
  writeFileSync(join(runDir, 'resultats.json'), JSON.stringify({ ...state, criteriaFailures, nonMesure: {
    etatVisible100Ms: 'non mesuré',
    fichierEcouteOctetsLusEtRssCumule: 'non mesuré',
    zip: 'non mesuré',
    campagneWContemporaine: 'non mesuré',
    delaiChaudPendantPicsEtRendu: 'non mesuré',
    memoireSurcout128Mio: 'non mesuré',
    quotaCache3GioEtOctetsOuverture: 'non mesuré',
    ffmpegOrphelinsApres1Seconde: 'non mesuré',
    sonPerimeSurCarte: 'non mesuré',
  } }, null, 2));
  for (const { stage, criterion, verdict } of criteriaFailures) log(`${stage} — ${criterion} ${verdict}`);
  const failures = Object.entries(state).filter(([, value]) => value.status !== 'done').map(([name]) => name);
  for (const name of failures) log('Reprendre avec --redo ' + name);
  if (failed || criteriaFailures.length) process.exitCode = 2;
}
