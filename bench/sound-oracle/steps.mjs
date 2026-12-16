// Étapes du pilote de l'oracle des sons, et exécuteur reprenable.
//
// L'exécuteur (`executeSteps`) ne connaît ni cargo ni ffmpeg : il applique l'état par étape, les prérequis, le délai et
// `--redo`. Les étapes (`buildSteps`) lancent le binaire de test directement, avec les réglages dans l'environnement.
import { createHash } from 'node:crypto';
import { createReadStream, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, copyFileSync, writeFileSync } from 'node:fs';
import { cpus, hostname, release as osRelease } from 'node:os';
import { basename, join, relative } from 'node:path';
import { spawnSync } from 'node:child_process';
import { compareDirectories, readJsonl } from './compare.mjs';
import { coverageOf } from './coverage.mjs';
import { ffmpegGoneAfter, startSampler } from './memory.mjs';
import { differenceInterval, MEMORY_LIMIT_MB, SHORT_TITLE_ABSOLUTE_MS, memoryVerdict, noiseVerdict, pairOrder, runPairs, verdict } from './paired.mjs';
import { deadline, run, stageStatus, start } from './process.mjs';

export const MIN = 60_000;
export const ROUTES = ['menus', 'simple', 'graphe', 'agregat', 'envoi-catalogue', 'envoi-projet', 'pastille', 'verificateur'];
const AUDIO = /\.(mp3|wav|flac|m4a|ogg|webm)$/i;

// ---------------------------------------------------------------------------------------------------------------------
// Exécuteur reprenable.

// Un critère manqué ou indécis rend l'étape « unqualified » : son résultat est conservé, le code de sortie vaut 2.
export function unsatisfied(result) {
  return (result?.criteria ?? []).filter(c => !['passé', 'ok'].includes(c.verdict));
}

export function selectSteps(steps, { only, redo = new Set() } = {}) {
  return steps.filter(s => (!only || s.name === only) && (!redo.size || redo.has(s.name)));
}

// Joue les étapes dans l'ordre. `state` est l'objet persistant, `save` l'écrit. Rend le bilan.
export async function executeSteps(steps, { state, save, redo = new Set(), log = () => {}, only } = {}) {
  for (const step of steps.filter(s => s.preflight)) {
    const result = await step.run(); // Un refus ne modifie jamais l'identité enregistrée.
    state[step.name] = { status: 'done', result };
    save();
  }
  const selected = selectSteps(steps.filter(s => !s.preflight), { only, redo });
  const summary = { ran: [], skipped: [], blocked: [], failed: [] };
  for (const step of selected) {
    const { blocked, previous } = step.always ? {} : stageStatus(state, step.name, step.needs ?? [], redo.has(step.name));
    if (blocked) {
      log(`${step.name} bloquée par ${blocked.join(', ')}`);
      summary.blocked.push({ step: step.name, by: blocked });
      continue;
    }
    if (previous) {
      log(`${step.name} ${previous} (conservé)`);
      summary.skipped.push(step.name);
      continue;
    }
    log(`${step.name} début, délai ${step.timeoutMin} min`);
    const started = Date.now();
    const controller = new AbortController();
    let partial;
    controller.signal.checkpoint = result => {
      if (controller.signal.aborted) return;
      partial = { ...result, incomplete: true };
      state[step.name] = { status: 'running', result: partial };
      save();
    };
    try {
      const result = await deadline(step.run(controller.signal), step.timeoutMin * MIN,
        `délai de ${step.timeoutMin} min dépassé (${step.name})`);
      const seconds = Math.round((Date.now() - started) / 1000);
      state[step.name] = { status: unsatisfied(result).length ? 'unqualified' : 'done', seconds, result };
      // Une capture rejouée rend périmée la preuve de rejeu : elle se refera à la prochaine relance.
      if (step.name.startsWith('capture:')) delete state.replay;
      log(`${step.name} ${state[step.name].status}`);
      summary.ran.push(step.name);
    } catch (error) {
      controller.abort();
      state[step.name] = { status: 'failed', result: partial, error: String(error?.message ?? error).slice(0, 2000) };
      log(`${step.name} ÉCHEC ${state[step.name].error.split('\n')[0]}`);
      summary.failed.push(step.name);
    }
    save();
  }
  return summary;
}

// Étapes à rejouer par `--redo`, dans l'ordre de l'état.
export function redoCommands(state) {
  return Object.entries(state).filter(([, e]) => ['failed', 'unqualified'].includes(e.status)).map(([name]) => name);
}

export function exitCode(state, summary) {
  const bad = Object.values(state).some(e => ['failed', 'unqualified'].includes(e.status));
  return bad || summary.blocked.length || summary.failed.length ? 2 : 0;
}

// ---------------------------------------------------------------------------------------------------------------------
// Entrées : projets et références audio (le comptage et la réécriture des chemins sont faits par le harnais Rust).

// Empreintes de témoins d'une référence : un dossier d'oracle (witness-fingerprints.json) ou ce fichier lui-même.
export function loadReferenceFingerprints(path, exists = existsSync) {
  const file = exists(join(path, 'witness-fingerprints.json')) ? join(path, 'witness-fingerprints.json') : path;
  if (!exists(file) || statSync(file).isDirectory()) throw new Error(`empreintes de référence introuvables : ${path}`);
  return JSON.parse(readFileSync(file, 'utf8'));
}

// Témoins de la référence dont l'empreinte diffère ou manque dans la séance (les témoins nouveaux sont permis ;
// `partial` : la fumée n'en génère que trois, les absents ne comptent pas).
export function referenceMismatches(reference, current, { partial = false } = {}) {
  return Object.keys(reference).filter(id => (partial && !(id in current) ? false : current[id] !== reference[id])).sort();
}

export function sha256File(file) {
  return createHash('sha256').update(readFileSync(file)).digest('hex');
}

const normalizePath = p => p.replace(/^\\\\\?\\/, '').replace(/\\/g, '/');

export function auditReferences(file) {
  const project = JSON.parse(readFileSync(file, 'utf8'));
  const refs = [];
  (function walk(value, key) {
    if (Array.isArray(value)) return value.forEach(v => walk(v, key));
    if (value && typeof value === 'object') return Object.entries(value).forEach(([k, v]) => walk(v, k));
    if (typeof value === 'string' && /audio/i.test(key ?? '') && AUDIO.test(value)) refs.push(value);
  })({ rootAudio: project.rootAudio, nightModeAudio: project.nightModeAudio, rootEntries: project.rootEntries });
  return refs;
}

// Préfixe d'une référence absente à remplacer par le corpus : le chemin qui précède le premier dossier du corpus.
export function deriveRemap(refs, corpus, exists = existsSync, list = d => readdirSync(d)) {
  const top = new Set(list(corpus));
  const prefixes = new Set();
  for (const ref of refs) {
    const normal = normalizePath(ref);
    if (exists(normal)) continue;
    const parts = normal.split('/');
    const at = parts.findIndex(part => top.has(part));
    if (at > 0) prefixes.add(parts.slice(0, at).join('/'));
  }
  return [...prefixes].map(from => [from, normalizePath(corpus)]);
}

export function findProjects(corpus, names = ['toudou', 'mon-projet', 'la petite histoire de la musique classique']) {
  const found = [];
  const walk = (dir, depth) => {
    if (depth > 3 || !existsSync(dir)) return;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path, depth + 1);
      else if (/\.mbah$/i.test(entry.name) && names.includes(entry.name.replace(/\.mbah$/i, '').toLowerCase())) found.push(path);
    }
  };
  walk(corpus, 0);
  return found.sort();
}

// ---------------------------------------------------------------------------------------------------------------------
// Contrôle du format d'une capture : champs, types, absence de fuite de chemin.

const LEAK = /[A-Za-z]:[\\/]|\\\\\?\\|\/(home|Users|tmp|var)\//;

export function checkCaptureFormat(dir, { requireInputs } = {}) {
  const problems = [];
  const seen = new Set();
  const counts = {};
  if (!existsSync(dir)) return { problems: [`dossier de capture absent : ${dir}`], counts };
  for (const name of readdirSync(dir).filter(n => n.endsWith('.jsonl'))) {
    const raw = readFileSync(join(dir, name), 'utf8').split(/\r?\n/).filter(Boolean);
    for (const [index, line] of raw.entries()) {
      const where = `${name}:${index + 1}`;
      let record;
      try { record = JSON.parse(line); } catch { problems.push(`${where} : JSON invalide`); continue; }
      for (const field of ['input', 'family', 'route', 'settings', 'role', 'outcome']) {
        if (typeof record[field] !== 'string') problems.push(`${where} : champ ${field} absent`);
      }
      if (!['ok', 'refused'].includes(record.outcome)) problems.push(`${where} : outcome inattendu`);
      if ((record.outcome === 'refused') !== (record.refusal !== null)) problems.push(`${where} : refus incohérent`);
      if (!Array.isArray(record.members) || !Array.isArray(record.notices)) problems.push(`${where} : members/notices`);
      for (const member of record.members ?? []) {
        if (!/^[0-9a-f]{64}$/.test(member.sha256 ?? '')) problems.push(`${where} : empreinte invalide`);
      }
      if (LEAK.test(line)) problems.push(`${where} : chemin absolu ou temporaire dans l'enregistrement`);
      const key = [record.input, record.route, record.settings, record.role].join('|');
      if (seen.has(key)) problems.push(`${where} : clé dupliquée ${key}`);
      seen.add(key);
      counts[record.route] = (counts[record.route] ?? 0) + 1;
    }
  }
  for (const input of requireInputs ?? []) {
    if (![...seen].some(key => key.startsWith(`${input}|`))) problems.push(`entrée sans enregistrement : ${input}`);
  }
  return { problems, counts };
}

// ---------------------------------------------------------------------------------------------------------------------
// Machine au repos.

export function cpuSnapshot() {
  return cpus().map(c => ({ idle: c.times.idle, total: Object.values(c.times).reduce((a, b) => a + b, 0) }));
}

export function busyPercent(before, after) {
  let idle = 0;
  let total = 0;
  after.forEach((cpu, i) => { idle += cpu.idle - before[i].idle; total += cpu.total - before[i].total; });
  return total > 0 ? Math.round((1 - idle / total) * 1000) / 10 : 0;
}

export async function cpuBusy(ms = 1000) {
  const before = cpuSnapshot();
  await new Promise(resolve => setTimeout(resolve, ms));
  return busyPercent(before, cpuSnapshot());
}

async function prime(file) {
  if (!file || !existsSync(file)) return;
  await new Promise(resolve => { const s = createReadStream(file); s.on('data', () => {}); s.on('end', resolve); s.on('error', resolve); });
}

// ---------------------------------------------------------------------------------------------------------------------
// Étapes.

const BENCH = /^ORACLE-BENCH (.*)$/;
const CANCEL = /^ORACLE-CANCEL (.*)$/;
const CANCEL_AT = /^ORACLE-CANCEL-AT (\d+)$/;

// Charges du banc apparié, décidées avant toute exécution : « mon-projet » pour les générateurs quand il est donné,
// un témoin corrigible pour le vérificateur (analyse et correction acceptées toutes deux : un pack déjà conforme ne
// mesure pas la correction et sa correction refusée fait échouer le banc). La présence de l'entrée est vérifiée au
// lancement de l'étape.
// Une charge « paire de routes » (`routes: [A, B]`) compare deux chemins d'un MÊME binaire : A = routes[0] (référence),
// B = routes[1]. Le verdict est celui du banc apparié (B contre A), sans `--binary-b`. `informative` : rapporté, sans critère.
export const ANALYSIS_PAIR = ['analyse-avant', 'analyse'];

export function workloadsFor(ctx) {
  const verifier = 't:wav-stereo-44k';
  if (ctx.smoke) {
    return {
      ...(ctx.attributionSession ? attributionWorkloads(ctx) : {}),
      menus: { route: 'menus', input: 't:wav-stereo-48k' },
      'analyse-court': { routes: ANALYSIS_PAIR, input: 't:wav-stereo-48k', absoluteMs: SHORT_TITLE_ABSOLUTE_MS },
    };
  }
  return {
    ...(ctx.attributionSession ? attributionWorkloads(ctx) : {}),
    menus: { route: 'menus', input: 'p:mon-projet' },
    'menus-short': { route: 'menus', input: 't:short-350ms-edges', absoluteMs: SHORT_TITLE_ABSOLUTE_MS },
    simple: { route: 'simple', input: 't:long-4min-mono-44k' },
    graphe: { route: 'graphe', input: 't:long-4min-mono-44k' },
    // Charge d'environ 200 ms : la gigue entre deux passages identiques (± 20 ms) rend un seuil de ± 3 % indécidable.
    agregat: { route: 'agregat', input: 't:wav-stereo-48k', absoluteMs: SHORT_TITLE_ABSOLUTE_MS },
    'envoi-catalogue': { route: 'envoi-catalogue', input: 't:long-4min-mono-44k' },
    'envoi-projet': { route: 'envoi-projet', input: 't:long-4min-mono-44k' },
    // Charge de ~115 ms : 3 % valent 3,5 ms, moins que la gigue d'un processus froid (mesurée ±10 ms au bruit) ; seuil absolu comme le titre court.
    'pastille-2s': { route: 'pastille', input: 't:wav-mono-44k', absoluteMs: SHORT_TITLE_ABSOLUTE_MS },
    'pastille-4min': { route: 'pastille', input: 't:long-4min-mono-44k' },
    'pastille-15min': { route: 'pastille', input: 't:long-15min-stereo-44k' },
    'pastille-25min': { route: 'pastille', input: 't:long-25min-stereo-48k' },
    verificateur: { route: 'verificateur', input: verifier },
    // Analyse d'un son : un décodage (passe A avec enveloppe, puis passe B) contre les commandes d'aujourd'hui en séquence.
    'analyse-4min': { routes: ANALYSIS_PAIR, input: 't:long-4min-mono-44k' },
    'analyse-25min': { routes: ANALYSIS_PAIR, input: 't:long-25min-stereo-48k' },
    'mono-bruit-25min': { routes: ['analyse-a-sans-mono', 'analyse-a-sans-mono'], input: 't:long-25min-stereo-48k', relative: 1.02, noise: true },
    'mono-25min': { routes: ['analyse-a-sans-mono', 'analyse-a'], input: 't:long-25min-stereo-48k', relative: 1.02, prerequisite: 'bench:mono-bruit-25min' },
    'mono-bruit-4min': { routes: ['analyse-a-sans-mono', 'analyse-a-sans-mono'], input: 't:long-4min-mono-44k', relative: 1.02, noise: true },
    'mono-4min': { routes: ['analyse-a-sans-mono', 'analyse-a'], input: 't:long-4min-mono-44k', relative: 1.02, prerequisite: 'bench:mono-bruit-4min' },
    // Informatif : la passe A complète contre l'enveloppe seule d'aujourd'hui (le surcoût que paieront les menus).
    'analyse-surcout-4min': { routes: ['enveloppe', 'analyse-a'], input: 't:long-4min-mono-44k', informative: true },
    ...(ctx.withToudou ? { 'menus-toudou': { route: 'menus', input: 'p:toudou' } } : {}),
  };
}

export function attributionWorkloads(ctx = {}) {
  const loads = {
    'a-residuel-4min': { routes: ['enveloppe', 'analyse-a-sans-mono'], informative: true },
    'clip-4min': { routes: ['diagnostic-sans-clip', 'diagnostic-clip'], informative: true },
  };
  for (const route of ['pastille', 'menus']) {
    loads[route + '-r-hmoins'] = { route, mono: { B: false } };
    loads[route + '-hmoins-hplus'] = { route, headOnly: true, mono: { A: false, B: true } };
  }
  return Object.fromEntries(Object.entries(loads).map(([name, load]) => [name, {
    input: load.route === 'menus' ? 'p:mon-projet' : ctx.attributionSmoke ? 't:wav-stereo-48k' : 't:long-4min-mono-44k', coldPriority: load.route === 'menus', ...load,
  }]));
}

// Annulation d'une analyse : chaque essai doit être annulé, rendre la main sous la borne (t0 = annulation posée après
// l'événement « décodage commencé ») et ne laisser aucun ffmpeg.
export const ANALYSIS_CANCEL_BOUND_MS = 500;
export const ANALYSIS_CANCEL_ATTEMPTS = 10;
export const ANALYSIS_CANCEL_CODE = 'ORACLE_ANALYSIS_CANCELLED';
// `attempts` : nombre d'essais lancés ; un essai sans ligne rapportée (plantage, panique) est un manque, jamais écarté.
export function analysisCancelCriteria(rows, attempts = ANALYSIS_CANCEL_ATTEMPTS, boundMs = ANALYSIS_CANCEL_BOUND_MS) {
  if (!rows.length) return [{ name: "annulation de l'analyse", verdict: 'manqué', detail: ['aucun essai'] }];
  const detail = [];
  if (rows.length !== attempts) detail.push(`${rows.length} essai(s) rapporté(s) sur ${attempts} lancés`);
  rows.forEach((row, index) => {
    if (!row.cancelled) detail.push(`essai ${index} : non annulé`);
    else if (row.refusal !== ANALYSIS_CANCEL_CODE) detail.push(`essai ${index} : refus ${row.refusal ?? 'absent'} au lieu de ${ANALYSIS_CANCEL_CODE}`);
    else if (!(row.latencyMs < boundMs)) detail.push(`essai ${index} : retour en ${Math.round(row.latencyMs)} ms (borne ${boundMs} ms)`);
    else if (row.goneMs === null || row.goneMs === undefined) detail.push(`essai ${index} : ffmpeg encore présent après l'annulation`);
  });
  return [{ name: `annulation de l'analyse sous ${boundMs} ms`, verdict: detail.length ? 'manqué' : 'passé', detail }];
}

// Annulation des générateurs contre la référence : porte du côté B seul (A reste informatif). Par route : chaque essai
// annulé, retour de la fonction et dernier ffmpeg disparu sous la borne stricte,
// aucun temporaire du moteur laissé. Un essai sans ligne rapportée est un manque.
export const GENERATOR_CANCEL_BOUND_MS = 500;
// Le signal part dans le callback du premier relevé avec un enfant ffmpeg.
export function cancellationTrigger(request) {
  let observedAt = null;
  let requestedAt = null;
  let ready;
  const promise = new Promise(resolve => { ready = resolve; });
  return {
    ready: promise,
    get observedAt() { return observedAt; },
    get requestedAt() { return requestedAt; },
    observe(sample) {
      if (observedAt !== null || sample.ffmpegCount < 1) return;
      observedAt = sample.at;
      requestedAt = Date.now();
      request();
      ready();
    },
  };
}

export function waitForDecoding(trigger, done, timeoutMs = 30_000) {
  return deadline(Promise.race([
    trigger.ready,
    done.then(() => { throw new Error('fin du processus sans ffmpeg enfant observé'); }),
  ]), timeoutMs, `aucun ffmpeg enfant observé sous ${timeoutMs} ms`);
}
// Code de refus d'une annulation, par route (la référence le rend ainsi) : un autre refus n'est pas une annulation.
export const GENERATOR_CANCEL_CODES = { menus: 'GENERATION_CANCELLED', simple: 'GENERATION_CANCELLED', graphe: 'export-cancelled' };
// Au-delà, le relevé est trop lent pour dater la disparition de ffmpeg : l'essai est manqué au lieu d'élargir la borne.
export const GENERATOR_MAX_SAMPLER_PERIOD_MS = 200;
export function generatorCancelCriteria(rows, { attempts, routes, boundMs = GENERATOR_CANCEL_BOUND_MS }) {
  return routes.map(route => {
    const mine = rows.filter(row => row.side === 'B' && row.route === route);
    const detail = [];
    if (mine.length !== attempts) detail.push(`${mine.length} essai(s) rapporté(s) sur ${attempts} lancés`);
    mine.forEach((row, index) => {
      const period = row.samplerPeriodMs ?? 0;
      const goneBound = boundMs;
      if (!row.cancelled) detail.push(`essai ${index} : non annulé`);
      else if (row.refusal !== GENERATOR_CANCEL_CODES[route]) detail.push(`essai ${index} : refus ${row.refusal ?? 'absent'} au lieu de ${GENERATOR_CANCEL_CODES[route]}`);
      else if (!(period <= GENERATOR_MAX_SAMPLER_PERIOD_MS)) detail.push(`essai ${index} : relevé trop lent (période ${Math.round(period)} ms, plafond ${GENERATOR_MAX_SAMPLER_PERIOD_MS} ms)`);
      else if (!Number.isFinite(row.latencyMs) || !(row.latencyMs < boundMs)) detail.push(`essai ${index} : retour en ${Math.round(row.latencyMs)} ms (borne ${boundMs} ms)`);
      else if (row.ffmpegSeenBeforeRequest !== true) detail.push(`essai ${index} : aucun ffmpeg enfant observé avant l'annulation`);
      else if (row.childTrigger !== true) detail.push(`essai ${index} : binaire sans signal après observation (recompiler B)`);
      else if (row.goneMs === null || row.goneMs === undefined) detail.push(`essai ${index} : ffmpeg encore présent après l'annulation`);
      else if (!(row.goneMs < goneBound)) detail.push(`essai ${index} : dernier ffmpeg disparu en ${Math.round(row.goneMs)} ms (borne ${goneBound} ms)`);
      else if (!Number.isFinite(row.tempCleanedAfterReturnMs) || row.latencyMs + row.tempCleanedAfterReturnMs >= boundMs) detail.push(`essai ${index} : effacement des temporaires hors borne`);
      else if (row.tempEntriesLeft !== 0) detail.push(`essai ${index} : ${row.tempEntriesLeft ?? 'nombre inconnu de'} temporaire(s) restant(s)`);
    });
    return { name: `annulation ${route} sous ${boundMs} ms (B)`, verdict: detail.length ? 'manqué' : 'passé', detail };
  });
}

// Cas de la mesure mémoire : le 25 min en menus et en graphe, et Toudou s'il est donné ; en fumée, la charge courte.
export function memoryCases(ctx, workloads, toudou) {
  if (ctx.smoke) return [workloads.menus];
  return [{ route: 'menus', input: 't:long-25min-stereo-48k' }, { route: 'graphe', input: 't:long-25min-stereo-48k' },
    ...(toudou ? [{ route: 'menus', input: 'p:toudou' }] : [])];
}

// Le côté A (référence) ou B d'une charge : la route correspondante d'une paire de routes, sinon la charge elle-même.
export function sideWorkload(workload, side) {
  if (!workload.routes && !workload.mono) return workload;
  return { ...workload, ...(workload.routes ? { route: workload.routes[side === 'A' ? 0 : 1] } : {}), monoEnabled: workload.mono?.[side] };
}

// Décision d'une série de paires (froid et chaud) : verdict apparié de B contre A, ou essai de bruit (A contre lui-même).
export function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

export function makeDecide(workload, compare) {
  const options = { ...(workload.relative === undefined ? {} : { relative: workload.relative }),
    ...(workload.absoluteMs === undefined ? {} : { absoluteMs: workload.absoluteMs }) };
  return pairs => {
    const cold = pairs.map(p => ({ a: p.a, b: p.b }));
    const warm = pairs.map(p => ({ a: p.warmA, b: p.warmB }));
    const judge = compare ? verdict : noiseVerdict;
    const c = judge(cold, options);
    const w = judge(warm, options);
    const describe = rows => ({ ...differenceInterval(rows), median: median(rows.map(p => p.b - p.a)) });
    return { cold: { ...c, differenceMs: describe(cold), medianRatio: median(cold.map(p => p.b / p.a)) },
      warm: { ...w, differenceMs: describe(warm), medianRatio: median(warm.map(p => p.b / p.a)) }, extend: c.extend || (!workload.coldPriority && w.extend) };
  };
}

// Réglages d'environnement d'une capture : rapide (fumée) ou complète.
export function captureSettings(quick) {
  return quick ? { SOUND_ORACLE_SMOKE: '1', SOUND_ORACLE_SETTINGS: 'default' } : { SOUND_ORACLE_SETTINGS: 'all' };
}

// La liste des étapes ne dépend d'aucun fichier produit par une étape : tout ce qui vient du manifeste des entrées
// se résout à l'exécution, une fois `setup` fait, et une charge introuvable fait échouer l'étape.
export function buildSteps(ctx) {
  const { log } = ctx;
  const scale = ctx.scale ?? 1;
  const delay = minutes => minutes * MIN * scale;
  const inputsManifest = () => {
    try { return JSON.parse(readFileSync(ctx.inputsFile, 'utf8')); } catch (error) {
      throw new Error(`manifeste des entrées illisible (${ctx.inputsFile}) : ${error.message}`);
    }
  };
  const requireInput = id => {
    if (!inputsManifest().inputs.some(i => i.id === id)) throw new Error(`entrée ${id} absente du manifeste des entrées`);
    return id;
  };
  const test = name => `sound_oracle::driver::${name}`;
  const baseEnv = (extra = {}) => ({
    ...process.env, STORY_STUDIO_FFMPEG_PATH: ctx.ffmpeg, RAYON_NUM_THREADS: String(ctx.rayon),
    SOUND_ORACLE_INPUTS: ctx.inputsFile, SOUND_ORACLE_WITNESSES: ctx.witnessDir,
    ...(ctx.smoke ? { SOUND_ORACLE_SMOKE: '1' } : {}), ...ctx.corpusEnv, ...extra,
  });
  const runTest = (binary, name, env, ms, signal, options = {}) => run(binary, [test(name), '--exact', '--ignored', '--nocapture'],
    { cwd: join(ctx.repo, 'src-tauri'), env, signal, ...options }, ms);
  const ensureDir = d => { mkdirSync(d, { recursive: true }); return d; };
  const redirectTemp = dir => ({ TEMP: dir, TMP: dir, TMPDIR: dir });

  // `quick` : les trois entrées de la fumée sous le réglage par défaut, même hors `--smoke` (étape `smoke`), avec le délai
  // de l'étape ; sinon toutes les entrées du manifeste, tous les réglages, 45 min par route.
  async function captureRoutes(outDir, routes, signal, { quick = ctx.smoke } = {}) {
    const out = ensureDir(outDir);
    for (const route of routes) {
      const work = join(ctx.scratch, `capture-${route}`);
      rmSync(work, { recursive: true, force: true });
      await runTest(ctx.binary, 'capture', baseEnv({ SOUND_ORACLE_OUT: out, SOUND_ORACLE_WORK: work, SOUND_ORACLE_ROUTE: route,
        ...captureSettings(quick) }),
      quick ? delay(ctx.timeouts.smoke) : delay(45), signal);
      rmSync(work, { recursive: true, force: true });
    }
    return { dir: join(out, 'capture') };
  }

  const steps = [];
  const add = (name, needs, timeoutMin, fn) => steps.push({ name, needs, timeoutMin, run: fn });

  add('build', [], ctx.timeouts.build, async signal => {
    const profile = ctx.release ? ['--release'] : [];
    const artifacts = [];
    // Sortie JSON lue en flux, processus asynchrone : le délai de l'étape peut se déclencher et tuer cargo.
    const cargo = start('cargo', ['test', '--lib', ...profile, '--no-run', '--message-format=json'], {
      cwd: join(ctx.repo, 'src-tauri'),
      stdoutLine: line => {
        try {
          const m = JSON.parse(line);
          if (m?.reason === 'compiler-artifact' && m.executable && m.profile?.test && m.target?.name === 'story_studio_lib') artifacts.push(m);
        } catch { /* ligne qui n'est pas du JSON */ }
      },
    });
    signal.addEventListener('abort', () => void cargo.kill(), { once: true });
    try { await deadline(cargo.done, delay(ctx.timeouts.build), 'cargo test --no-run : délai dépassé'); } finally { await cargo.kill(); }
    const exe = artifacts.at(-1)?.executable;
    if (!exe) throw new Error('binaire de test introuvable dans la sortie de cargo');
    ensureDir(ctx.binDir);
    copyFileSync(exe, ctx.binary);
    const digest = sha256File(ctx.binary);
    writeFileSync(join(ctx.binDir, `${basename(ctx.binary)}.sha256`), `${digest}  ${basename(ctx.binary)}\n`);
    return { binary: ctx.binary, sha256: digest, profile: ctx.release ? 'release' : 'debug' };
  });

  add('setup', ['build'], 5, async signal => {
    const version = spawnSync(ctx.ffmpeg, ['-version'], { encoding: 'utf8', windowsHide: true });
    if (version.status !== 0) throw new Error(`ffmpeg inutilisable : ${ctx.ffmpeg}`);
    const git = args => spawnSync('git', args, { cwd: ctx.repo, encoding: 'utf8', windowsHide: true }).stdout?.trim();
    const harness = ['src-tauri/src/sound_oracle', 'src-tauri/src/services/storyteller/oracle_route.rs'].flatMap(p => {
      const full = join(ctx.repo, p);
      if (!existsSync(full)) return [];
      const files = statSync(full).isDirectory() ? walkFiles(full) : [full];
      return files.map(f => `${relative(ctx.repo, f)}:${sha256File(f)}`);
    }).sort();
    ensureDir(ctx.oracle);
    const env = {
      os: ctx.platform, arch: process.arch, uname: spawnSync('uname', ['-m'], { encoding: 'utf8' }).stdout?.trim() ?? null,
      osRelease: osRelease(), host: hostname(), baseCommit: git(['rev-parse', 'HEAD']),
      harnessFingerprint: createHash('sha256').update(harness.join('\n')).digest('hex'),
      ffmpeg: { path: ctx.ffmpeg, sha256: sha256File(ctx.ffmpeg), version: version.stdout.split(/\r?\n/)[0] },
      rayonThreads: ctx.rayon, profile: ctx.release ? 'release' : 'debug', corpus: ctx.corpus ?? null,
      projects: ctx.projects, remap: ctx.remap, date: new Date().toISOString(),
    };
    if (ctx.platform === 'macos-arm64' && env.uname !== 'arm64') throw new Error(`macOS : uname -m = ${env.uname}, arm64 attendu`);
    writeFileSync(join(ctx.runDir, 'env.json'), JSON.stringify(env, null, 2));
    if (!ctx.smoke) writeFileSync(join(ctx.oracle, 'env.json'), JSON.stringify(env, null, 2));
    await runTest(ctx.binary, 'setup', baseEnv({ SOUND_ORACLE_OUT: ctx.runDir }), delay(5), signal);
    const manifest = inputsManifest();
    // Empreintes des témoins : stables d'une séance à l'autre sur un même OS.
    if (ctx.reference) {
      const wrong = referenceMismatches(loadReferenceFingerprints(ctx.reference), manifest.witnessFingerprints, { partial: ctx.smoke });
      if (wrong.length) throw new Error(`témoins différents de la référence ${ctx.reference} : ${wrong.join(', ')}`);
    }
    const known = join(ctx.oracle, 'witness-fingerprints.json');
    const changed = [];
    if (!ctx.smoke) {
      if (existsSync(known)) {
        const previous = JSON.parse(readFileSync(known, 'utf8'));
        for (const [id, digest] of Object.entries(manifest.witnessFingerprints)) if (previous[id] && previous[id] !== digest) changed.push(id);
      } else writeFileSync(known, JSON.stringify(manifest.witnessFingerprints, null, 2));
    }
    return { inputs: manifest.inputs.length, notReproduced: manifest.notReproduced, witnessesChanged: changed,
      criteria: changed.length ? [{ name: 'témoins stables', verdict: 'manqué', detail: changed }] : [] };
  });

  add('smoke', ['setup'], ctx.timeouts.smoke, async signal => {
    const out = ensureDir(join(ctx.runDir, 'smoke'));
    const { dir } = await captureRoutes(out, ROUTES, signal, { quick: true });
    const check = checkCaptureFormat(dir, { requireInputs: ['t:short-350ms-edges', 't:mp3-mono-44k-conforming', 't:wav-stereo-48k'] });
    const missing = ROUTES.filter(r => !check.counts[r]);
    // La fumée ne capture que trois entrées : elle ne réclame ni les familles ni les entrées données.
    const coverage = coverageOf(dir, inputsManifest().inputs, ROUTES, undefined, { presence: false });
    return { counts: check.counts, problems: check.problems, missingRoutes: missing, coverage: coverage.problems,
      criteria: [{ name: 'format de capture', verdict: check.problems.length || missing.length ? 'manqué' : 'ok',
        detail: [...check.problems.slice(0, 10), ...missing.map(r => `route sans enregistrement : ${r}`)] },
      { name: 'couverture de la fumée', verdict: coverage.problems.length ? 'manqué' : 'ok', detail: coverage.problems.slice(0, 10) }] };
  });

  add('probes', ['setup'], ctx.timeouts.probes, async signal => {
    const out = ensureDir(ctx.smoke ? join(ctx.runDir, 'probes') : ctx.oracle);
    await runTest(ctx.binary, 'probes', baseEnv({ SOUND_ORACLE_OUT: out, SOUND_ORACLE_WORK: join(ctx.scratch, 'probes') }), delay(ctx.timeouts.probes), signal);
    const rows = readJsonl(join(out, 'probes.jsonl'));
    const astats = rows.filter(r => r.probe === 'astats-asplit');
    const xerror = rows.filter(r => r.probe === 'xerror-null');
    return { astats: { total: astats.length, envelopeEqual: astats.filter(r => r.envelopeEqual).length, clipEqual: astats.filter(r => r.clipEqual).length },
      xerror: { total: xerror.length, equivalent: xerror.filter(r => r.equivalent).length },
      different: [...astats.filter(r => !r.envelopeEqual || !r.clipEqual), ...xerror.filter(r => !r.equivalent)].map(r => `${r.probe}:${r.input}`) };
  });

  const captureSteps = ctx.smoke ? [] : ROUTES;
  for (const route of captureSteps) {
    const big = ['menus', 'graphe'].includes(route);
    add(`capture:${route}`, ['setup'], big ? 45 : 30, async signal => {
      const { dir } = await captureRoutes(ctx.oracle, [route], signal);
      const check = checkCaptureFormat(dir);
      const coverage = coverageOf(dir, inputsManifest().inputs, [route]);
      return { counts: check.counts, coverage: coverage.problems, criteria: [
        { name: `format ${route}`, verdict: check.problems.length ? 'manqué' : 'ok', detail: check.problems.slice(0, 10) },
        { name: `couverture ${route}`, verdict: coverage.problems.length ? 'manqué' : 'ok', detail: coverage.problems.slice(0, 10) }] };
    });
  }

  add('checker-constat', ['setup'], ctx.timeouts.constat, async signal => {
    const state = join(ctx.scratch, 'checker-state');
    rmSync(state, { recursive: true, force: true });
    const out = ensureDir(ctx.smoke ? join(ctx.runDir, 'constat') : ctx.oracle);
    const passes = [];
    for (let pass = 0; pass <= 3; pass += 1) {
      await runTest(ctx.binary, 'checker_constat', baseEnv({ SOUND_ORACLE_OUT: out, SOUND_ORACLE_WORK: join(ctx.scratch, 'constat'),
        SOUND_ORACLE_CONSTAT_STATE: state, SOUND_ORACLE_CONSTAT_PASS: String(pass) }), delay(12), signal);
      passes.push(...readJsonl(join(out, 'checker-constat', `pass-${pass}.jsonl`)));
    }
    writeFileSync(join(out, 'checker-constat.jsonl'), passes.map(p => JSON.stringify(p)).join('\n') + '\n');
    const byInput = {};
    for (const p of passes) (byInput[p.input] ??= []).push(p);
    const summary = Object.entries(byInput).map(([input, rows]) => ({
      input, atBest: rows.some(r => r.atBest),
      fingerprints: rows.map(r => (r.membersAfter ?? []).map(m => m.sha256.slice(0, 12)).join('+')),
      stable: new Set(rows.slice(1).map(r => (r.membersBefore ?? []).map(m => m.sha256).join('+'))).size <= 1,
    }));
    return { inputs: summary.length, atBest: summary.filter(s => s.atBest).length, unstable: summary.filter(s => !s.stable).map(s => s.input), summary };
  });

  add('replay', ctx.smoke ? ['smoke'] : captureSteps.map(r => `capture:${r}`), ctx.timeouts.replay, async signal => {
    const reference = ctx.smoke ? join(ctx.runDir, 'smoke', 'capture') : join(ctx.oracle, 'capture');
    const { dir } = await captureRoutes(join(ctx.runDir, 'replay'), ROUTES, signal);
    const result = compareDirectories(reference, dir, { out: join(ctx.runDir, 'compare', 'replay.json') });
    const coverage = coverageOf(dir, inputsManifest().inputs, ROUTES);
    return { counts: result.counts, summary: result.summary, coverage: coverage.problems,
      criteria: [{ name: 'deux captures identiques', verdict: result.identical ? 'ok' : 'manqué', detail: result.defects.slice(0, 10).map(d => `${d.key} ${d.path}`) },
        { name: 'couverture du rejeu', verdict: coverage.problems.length ? 'manqué' : 'ok', detail: coverage.problems.slice(0, 10) }] };
  });

  const workloads = workloadsFor(ctx);

  async function benchRun(binary, workload, signal, { passes = 2, sampler = false } = {}) {
    const work = ensureDir(join(ctx.scratch, `bench-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`));
    const temp = ensureDir(join(work, 'tmp'));
    const entry = inputsManifest().inputs.find(i => i.id === workload.input);
    await prime(entry?.path);
    let line;
    const env = baseEnv({ SOUND_ORACLE_OUT: work, SOUND_ORACLE_WORK: join(work, 'w'), SOUND_ORACLE_ROUTE: workload.route,
      SOUND_ORACLE_MONO_ENABLED: workload.monoEnabled === undefined ? undefined : String(workload.monoEnabled),
      SOUND_ORACLE_BENCH_INPUT: workload.input, SOUND_ORACLE_BENCH_PASSES: String(passes), ...redirectTemp(temp) });
    let proc;
    const sample = sampler ? startSampler(() => proc?.child.pid, { periodMs: ctx.samplePeriodMs }) : null;
    let memory;
    try {
      if (sample) await deadline(sample.ready, 30_000, 'échantillonneur de processus non prêt');
      proc = start(binary, [test('bench'), '--exact', '--ignored', '--nocapture'],
        { cwd: join(ctx.repo, 'src-tauri'), env, stdoutLine: l => { const m = BENCH.exec(l); if (m) line = JSON.parse(m[1]); } });
      signal?.addEventListener('abort', () => void proc.kill(), { once: true });
      await deadline(proc.done, delay(40), 'délai de banc dépassé');
    } finally {
      await proc?.kill();
      memory = sample?.stop();
      rmSync(work, { recursive: true, force: true });
    }
    if (!line) throw new Error('aucune ligne ORACLE-BENCH');
    return { ...line, memory };
  }

  async function pairedStep(name, workload, signal, { binaryA, binaryB, compare }) {
    if (workload.noise) compare = false;
    requireInput(workload.input);
    const start0 = await cpuBusy(1000);
    if (start0 > ctx.maxLoad) throw new Error(`machine non au repos : charge CPU ${start0} % au départ (seuil ${ctx.maxLoad} %)`);
    const decide = makeDecide(workload, compare);
    const { pairs, result } = await runPairs(async order => {
      const got = {};
      for (const side of order) {
        got[side] = await benchRun(side === 'A' ? binaryA : binaryB, sideWorkload(workload, side), signal);
      }
      if (name === 'clip-4min' && JSON.stringify(got.A.facts) !== JSON.stringify(got.B.facts)) throw new Error('couples temps/RMS diff?rents');
      return { a: got.A.passesMs[0], b: got.B.passesMs[0], warmA: got.A.passesMs[1], warmB: got.B.passesMs[1],
        ...(workload.headOnly ? { membersA: got.A.members, membersB: got.B.members } : {}) };
    }, decide, { min: ctx.minPairs, max: ctx.maxPairs,
      onPair: (pairs, result) => signal?.checkpoint?.({ workload, pairs: pairs.length, raw: [...pairs], result }) });
    const end = await cpuBusy(1000);
    const labels = compare ? ['cold', 'warm'].map(k => result[k].verdict) : ['cold', 'warm'].map(k => (result[k].quiet ? 'ok' : 'manqué'));
    const criteria = (workload.coldPriority ? ['cold'] : ['cold', 'warm']).map((k, i) => ({ name: `${compare ? 'banc' : 'bruit'} ${name} ${k === 'cold' ? 'froid' : 'chaud'}`, verdict: labels[i] }));
    return { workload, pairs: pairs.length, cpuBusyStartPercent: start0, cpuBusyEndPercent: end, raw: pairs, result, criteria: ctx.smoke || workload.informative ? [] : criteria };
  }

  const binaryB = ctx.binaryB;
  for (const name of Object.keys(workloads)) {
    // Une paire de routes se juge toujours (B contre A, même binaire), avec ou sans `--binary-b` ; les autres charges
    // comparent deux binaires, ou mesurent le bruit (A contre lui-même) sans `--binary-b`.
    const pair = Boolean(workloads[name].routes);
    const stepName = pair || binaryB || workloads[name].headOnly ? `bench:${name}` : `noise:${name}`;
    add(stepName, ['setup', ...(workloads[name].prerequisite ? [workloads[name].prerequisite] : [])], 20 + (name.includes('25min') ? 25 : 0), signal => pairedStep(name, workloads[name], signal,
      pair || workloads[name].headOnly ? { binaryA: workloads[name].headOnly ? (binaryB ?? ctx.binary) : ctx.binary, binaryB: workloads[name].headOnly ? (binaryB ?? ctx.binary) : ctx.binary, compare: true }
        : { binaryA: ctx.binary, binaryB: binaryB ?? ctx.binary, compare: Boolean(binaryB) }));
  }

  // Paires de pics de mémoire d'une charge : A et B alternés, `binaryOf(side)` donne le binaire de chaque côté.
  async function memoryPairsFor(workload, binaryOf, signal) {
    requireInput(workload.input);
    const pairs = [];
    for (let index = 0; index < ctx.memoryPairs; index += 1) {
      const got = {};
      for (const side of pairOrder(index)) {
        got[side] = await benchRun(binaryOf(side), sideWorkload(workload, side), signal, { passes: ctx.smoke ? 8 : 1, sampler: true });
        if (!got[side].memory?.samples) throw new Error('aucun relevé de mémoire : échantillonneur sans effet');
      }
      pairs.push({ a: got.A.memory.peakMb, b: got.B.memory.peakMb, aFfmpeg: got.A.memory.peakFfmpegMb, bFfmpeg: got.B.memory.peakFfmpegMb,
        realPeriodMs: got.A.memory.realPeriodMs });
    }
    return pairs;
  }

  // Mémoire : le pic de l'arbre de processus, A et B alternés (A seul contre lui-même sans `--binary-b`, ce qui mesure le bruit).
  add('memory', ['setup'], ctx.timeouts.memory, async signal => {
    const toudou = (ctx.projects ?? []).some(project => project.name === 'toudou');
    const cases = memoryCases(ctx, workloads, toudou);
    const notRun = ctx.smoke || toudou ? [] : [{ input: 'p:toudou', reason: 'projet absent des projets donnés ou trouvés dans le corpus' }];
    const rows = [];
    for (const workload of cases) {
      const pairs = await memoryPairsFor(workload, side => (side === 'A' ? ctx.binary : (ctx.binaryB ?? ctx.binary)), signal);
      rows.push({ ...workload, pairs, verdict: memoryVerdict(pairs) });
    }
    return { binaryB: Boolean(ctx.binaryB), rayonThreads: ctx.rayon, limitMb: MEMORY_LIMIT_MB, notRun, rows,
      criteria: ctx.binaryB && !ctx.smoke ? rows.map(r => ({ name: `mémoire ${r.route} ${r.input}`, verdict: r.verdict.verdict })) : [] };
  });

  // Mémoire de l'analyse : pic de l'arbre (app + ffmpeg) de `analyse` (B) contre `analyse-avant` (A), même binaire, sur le 25 min.
  add('memory-analyse', ['setup'], ctx.timeouts.memory, async signal => {
    const workload = workloads[ctx.smoke ? 'analyse-court' : 'analyse-25min'];
    const pairs = await memoryPairsFor(workload, () => ctx.binary, signal);
    const result = memoryVerdict(pairs);
    return { rayonThreads: ctx.rayon, limitMb: MEMORY_LIMIT_MB, workload, pairs, verdict: result,
      criteria: ctx.smoke ? [] : [{ name: `mémoire ${workload.input} (analyse contre analyse-avant)`, verdict: result.verdict }] };
  });

  // Annulation : t0 = signal envoyé après observation du décodage ; t1 = enfant disparu et temporaires effacés.
  // La disparition observée est une borne haute à une période près. TEMP propre par essai.
  // `role` restreint les générateurs à un seul rôle (aucun sens pour une route d'analyse).
  async function cancelRows(signal, { routes, input, delayMs, attempts, sides, role }) {
    requireInput(input);
    const rows = [];
    for (const route of routes) {
      for (const [side, binary] of sides) {
        for (let attempt = 0; attempt < attempts; attempt += 1) {
          const work = ensureDir(join(ctx.scratch, `cancel-${route}-${side}-${attempt}`));
          const temp = ensureDir(join(work, 'tmp'));
          let reported;
          let requestedAt;
          let proc;
          const env = baseEnv({ SOUND_ORACLE_OUT: work, SOUND_ORACLE_WORK: join(work, 'w'), SOUND_ORACLE_ROUTE: route,
            ...(role ? { SOUND_ORACLE_ROLE: role } : {}), SOUND_ORACLE_BENCH_INPUT: input, SOUND_ORACLE_CANCEL_DELAY_MS: String(delayMs), ...redirectTemp(temp) });
          const triggerFile = join(work, 'cancel-request');
          rmSync(triggerFile, { force: true });
          if (route !== 'analyse') env.SOUND_ORACLE_CANCEL_FILE = triggerFile;
          const trigger = cancellationTrigger(() => writeFileSync(triggerFile, 'cancel'));
          const sample = startSampler(() => proc?.child.pid, { periodMs: 50, onSample: route !== 'analyse' ? trigger.observe : undefined });
          let observed;
          try {
            await deadline(sample.ready, 30_000, 'échantillonneur de processus non prêt');
            proc = start(binary, [test('cancel'), '--exact', '--ignored', '--nocapture'], { cwd: join(ctx.repo, 'src-tauri'), env,
              stdoutLine: l => {
                const at = CANCEL_AT.exec(l);
                if (at) requestedAt = Number(at[1]);
                const m = CANCEL.exec(l);
                if (m) reported = JSON.parse(m[1]);
              } });
            signal?.addEventListener('abort', () => void proc.kill(), { once: true });
            if (route !== 'analyse') await waitForDecoding(trigger, proc.done);
            await deadline(proc.done, delay(10), "délai de la mesure d'annulation dépassé");
          } finally {
            await proc?.kill();
            // Quelques relevés encore : l'arbre vide qui suit la fin du processus date la disparition des ffmpeg.
            await new Promise(resolve => setTimeout(resolve, 800));
            observed = sample.stop();
            rmSync(work, { recursive: true, force: true });
          }
          if (reported) {
            const t0 = reported.childTrigger ? trigger.requestedAt : requestedAt;
            const gone = t0 ? ffmpegGoneAfter(observed.samples, t0) : {};
            const latencyMs = reported.latencyMs === null ? null : reported.latencyMs + (requestedAt - t0);
            const releasedMs = Number.isFinite(gone.goneMs) && Number.isFinite(latencyMs) && Number.isFinite(reported.tempCleanedAfterReturnMs)
              ? Math.max(gone.goneMs, latencyMs + reported.tempCleanedAfterReturnMs) : null;
            rows.push({ side, ...reported,
              delayMs: reported.childTrigger ? 0 : reported.delayMs,
              latencyMs, releasedMs, requestedAtMs: t0 ?? null, ...gone,
              samplerPeriodMs: observed.realPeriodMs, ffmpegSeenBeforeRequest: trigger.observedAt !== null && trigger.observedAt <= requestedAt });
          }
        }
      }
    }
    return rows;
  }

  const GENERATOR_ROUTES = ['menus', 'simple', 'graphe'];
  const CANCEL_ATTEMPTS = 5;
  const LONG_CANCEL_ATTEMPTS = 3;

  // Référence informative côté A ; avec `--binary-b`, porte du côté B (voir `generatorCancelCriteria`).
  add('cancel', ['setup'], ctx.timeouts.cancel, async signal => {
    const input = ctx.smoke ? 't:wav-stereo-48k' : 't:long-4min-mono-44k';
    const attempts = ctx.smoke ? 1 : CANCEL_ATTEMPTS;
    const routes = ctx.smoke ? ['menus'] : GENERATOR_ROUTES;
    const rows = await cancelRows(signal, {
      routes, input, delayMs: ctx.smoke ? 100 : 1500, attempts,
      sides: [['A', ctx.binary], ...(ctx.binaryB ? [['B', ctx.binaryB]] : [])], role: 'story',
    });
    const gated = Boolean(ctx.binaryB) && !ctx.smoke;
    return { binaryB: Boolean(ctx.binaryB), informational: gated ? 'côté A : référence informative ; côté B : porte' : 'référence : aucune porte ; la latence de retour et celle du dernier ffmpeg sont rapportées ensemble',
      boundMs: GENERATOR_CANCEL_BOUND_MS, rows, criteria: gated ? generatorCancelCriteria(rows, { attempts, routes }) : [] };
  });

  // Annulation après observation d'un enfant ffmpeg sur le 25 min (B seul).
  // N'existe qu'avec `--binary-b` (comme `bench:` face à `noise:`) : une campagne de référence ne la porte pas.
  if (ctx.binaryB && !ctx.smoke) add('cancel-long', ['setup'], ctx.timeouts.cancel, async signal => {
    const rows = await cancelRows(signal, {
      routes: GENERATOR_ROUTES, input: 't:long-25min-stereo-48k', delayMs: 1500, attempts: LONG_CANCEL_ATTEMPTS,
      sides: [['B', ctx.binaryB]], role: 'story',
    });
    return { binaryB: true, boundMs: GENERATOR_CANCEL_BOUND_MS, rows, criteria: generatorCancelCriteria(rows, { attempts: LONG_CANCEL_ATTEMPTS, routes: GENERATOR_ROUTES }) };
  });

  // Annulation de l'analyse (porte de l'analyse) : 100 ms après l'événement « décodage commencé », sur le 25 min.
  add('cancel-analyse', ['setup'], ctx.timeouts.cancel, async signal => {
    const rows = await cancelRows(signal, {
      routes: ['analyse'], input: ctx.smoke ? 't:wav-stereo-48k' : 't:long-25min-stereo-48k', delayMs: 100, attempts: ctx.smoke ? 1 : ANALYSIS_CANCEL_ATTEMPTS,
      sides: [['A', ctx.binary]],
    });
    return { boundMs: ANALYSIS_CANCEL_BOUND_MS, rows, criteria: ctx.smoke ? [] : analysisCancelCriteria(rows, ANALYSIS_CANCEL_ATTEMPTS) };
  });

  add('report', [], 1, async () => ({ criteria: [] }));
  steps.at(-1).always = true;
  const wanted = ctx.smoke ? ['build', 'setup', 'smoke', 'probes', 'checker-constat', 'replay', 'noise:menus', 'bench:menus', 'memory', 'cancel', 'bench:analyse-court', 'memory-analyse', 'cancel-analyse', 'report']
    : null;
  const list = wanted && !ctx.attributionSession ? steps.filter(s => wanted.includes(s.name)) : steps;
  return list;
}

export function walkFiles(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap(e => (e.isDirectory() ? walkFiles(join(dir, e.name)) : [join(dir, e.name)]));
}

// Résumé final : état et critères non tenus de chaque étape.
export function buildReport(state) {
  const lines = [];
  for (const [name, entry] of Object.entries(state)) {
    if (name === 'report') continue;
    lines.push({ step: name, status: entry.status, seconds: entry.seconds ?? null, criteria: unsatisfied(entry.result), reason: entry.reason ?? entry.error ?? null,
      ...(entry.result && 'binaryB' in entry.result ? { binaryB: entry.result.binaryB } : {}) });
  }
  return { steps: lines, unqualified: lines.filter(l => l.status === 'unqualified').map(l => l.step), failed: lines.filter(l => l.status === 'failed').map(l => l.step),
    blockedSteps: lines.filter(l => l.status === 'blocked').map(l => ({ step: l.step })) };
}

