// Analyse de la sonde acoustique (colonnes WebAudio et natif) : Play → son et Stop → silence, mesurés au micro.
// Même analyse pour les deux colonnes, fonctions pures testées par probe-analyze.test.mjs.
//
// Fichiers lus (écrits par `acoustic_probe::run`) : probe-summary.json, probe-gestures.json, capture.f32,
// capture.csv (instant 100 ns du premier échantillon, rang, trames).
//
// Détecteur principal : celui de `ara_probe` : enveloppe RMS par blocs de 10 ms, seuil
// max(0,5 × niveau du ton, 4 × bruit), attaque = début du premier bloc au-dessus du seuil, silence = fin
// du dernier bloc au-dessus. Détecteur de contrôle : à l'échantillon (`ara-analyze.mjs`, seuil
// max(8 × bruit, 3 % du plateau)). Le principal fait foi ; l'écart entre les deux est publié.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { indexAt, instantAt, onsetIndex } from './ara-analyze.mjs';
import { percentiles } from './analyze.mjs';

const NOISE_FLOOR = 2e-5;
const PRE_MS = { play: 150, stop: 200 };
const POST_MS = { play: 800, stop: 700 };
// Calme qui clôt le ton pour le détecteur à l'échantillon d'un Stop : un son plus tardif dans la fenêtre n'est
// plus la fin du ton (mesures sous Windows : une montée à ≈ −88 dBFS, 620 à 700 ms après le geste, sous le
// seuil du détecteur principal) ; il est compté à part (`lateSoundTrials`).
const QUIET_MS = 50;

// Fin du premier passage au-dessus du seuil (dernier échantillon avant `quiet` échantillons de calme) et début
// éventuel d'un son plus tardif dans la fenêtre.
export function toneEnd(samples, from, to, threshold, quiet) {
  let last = null;
  for (let i = Math.max(0, from); i < Math.min(samples.length, to); i++) {
    if (Math.abs(samples[i]) < threshold) continue;
    if (last !== null && i - last > quiet) return { end: last, late: i };
    last = i;
  }
  return { end: last, late: null };
}

export function loadProbe(dir) {
  const summary = JSON.parse(readFileSync(join(dir, 'probe-summary.json'), 'utf8'));
  if (summary.ok !== true) return { summary };
  const bytes = readFileSync(join(dir, 'capture.f32'));
  const samples = new Float32Array(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
  const chunks = readFileSync(join(dir, 'capture.csv'), 'utf8').trim().split(/\r?\n/).map(l => l.split(',').map(Number));
  const gestures = JSON.parse(readFileSync(join(dir, 'probe-gestures.json'), 'utf8'));
  return { summary, cap: { rate: summary.captureRate, samples, chunks }, gestures };
}

const rmsOf = (samples, from, to) => {
  let sum = 0;
  for (let i = from; i < to; i++) sum += samples[i] * samples[i];
  return Math.sqrt(sum / Math.max(1, to - from));
};

// Un essai : { latencyMs, sampleLatencyMs } ou { invalid: motif }.
export function measureGesture(cap, gesture, { noiseRms, signalRms, plateauPeak }) {
  const { kind, t } = gesture;
  const ms = cap.rate / 1000;
  const first = cap.chunks[0][0];
  const last = cap.chunks.at(-1)[0];
  const from = indexAt(cap, t - PRE_MS[kind] * 1e4);
  const to = indexAt(cap, t + POST_MS[kind] * 1e4);
  if (t - PRE_MS[kind] * 1e4 < first || t > last || to > cap.samples.length) return { invalid: 'capture ne couvre pas la fenêtre' };
  const block = Math.round(cap.rate / 100);
  const threshold = Math.max(0.5 * signalRms, 4 * Math.max(noiseRms, NOISE_FLOOR));
  const env = [];
  for (let s = from; s + block <= to; s += block) env.push(rmsOf(cap.samples, s, s + block));
  const timeOf = block_ => instantAt(cap, from + block_ * block);
  const sampleThreshold = Math.max(8 * noiseRms, 0.03 * plateauPeak);
  if (kind === 'play') {
    // Silence avant le geste (marge de 20 ms), puis ton.
    const before = Math.floor((PRE_MS.play - 20) / 10);
    if (env.slice(0, before).some(v => v > threshold)) return { invalid: 'son avant le geste' };
    const onset = env.findIndex(v => v > threshold);
    if (onset < 0) return { invalid: 'aucune attaque' };
    const sample = onsetIndex(cap.samples, from, to, sampleThreshold, plateauPeak);
    return {
      latencyMs: (timeOf(onset) - t) / 1e4,
      sampleLatencyMs: sample === null ? null : (instantAt(cap, sample) - t) / 1e4,
    };
  }
  // Stop : ton avant le geste, silence à la fin de la fenêtre.
  const toneBlocks = env.slice(Math.floor((PRE_MS.stop - 100) / 10), Math.floor((PRE_MS.stop - 20) / 10));
  if (toneBlocks.some(v => v <= threshold)) return { invalid: 'pas de ton avant le geste' };
  const lastLoud = env.reduce((found, v, i) => (v > threshold ? i : found), -1);
  if (lastLoud < 0 || env.length - 1 - lastLoud < 10) return { invalid: 'le son ne s\'arrête pas dans la fenêtre' };
  const { end, late } = toneEnd(cap.samples, from + Math.round(80 * ms), to, sampleThreshold, Math.round(QUIET_MS * ms));
  return {
    latencyMs: (timeOf(lastLoud + 1) - t) / 1e4,
    sampleLatencyMs: end === null ? null : (instantAt(cap, end) - t) / 1e4,
    lateSoundMs: late === null ? null : (instantAt(cap, late) - t) / 1e4,
  };
}

const stats = values => {
  const valid = values.filter(Number.isFinite);
  return { ...percentiles(valid), min: valid.length ? Math.min(...valid) : null };
};

export function analyzeProbe(dir) {
  const { summary, cap, gestures } = loadProbe(dir);
  if (summary.ok !== true) return { verdict: 'refusé', reason: summary.reason, detail: summary.detail };
  const levels = { noiseRms: summary.noiseRms, signalRms: summary.signalRms, plateauPeak: summary.plateauPeak };
  const kinds = {};
  for (const kind of ['play', 'stop']) {
    const rows = gestures.filter(g => g.kind === kind).map(g => ({ g, r: measureGesture(cap, g, levels) }));
    const valid = rows.filter(({ r }) => !r.invalid);
    const gaps = valid.filter(({ r }) => Number.isFinite(r.sampleLatencyMs)).map(({ r }) => Math.abs(r.latencyMs - r.sampleLatencyMs));
    kinds[kind] = {
      trials: rows.length,
      valid: valid.length,
      invalid: rows.filter(({ r }) => r.invalid).map(({ g, r }) => ({ trial: g.trial, reason: r.invalid })),
      latencyMs: stats(valid.map(({ r }) => r.latencyMs)),
      sampleDetectorMs: stats(valid.map(({ r }) => r.sampleLatencyMs)),
      detectorGapMaxMs: gaps.length ? Math.max(...gaps) : null,
      lateSoundTrials: valid.filter(({ r }) => Number.isFinite(r.lateSoundMs)).length,
      gestureBoundMsMax: Math.max(0, ...rows.map(({ g }) => g.boundMs)),
    };
  }
  const complete = Object.values(kinds).every(k => k.trials >= 20 && k.valid >= 0.8 * k.trials);
  return {
    verdict: complete ? 'mesuré' : 'non concluant',
    mode: summary.mode,
    devices: summary.devices,
    amplitude: summary.amplitude,
    signalRms: summary.signalRms,
    signalDb: 20 * Math.log10(Math.max(summary.signalRms, 1e-9)),
    noiseRms: summary.noiseRms,
    driver: summary.driver,
    kinds,
  };
}

const f = v => (Number.isFinite(v) ? v.toFixed(1) : '—');

export function describe(result) {
  if (result.verdict === 'refusé') return [`REFUSÉ : ${result.reason}`];
  const lines = [`${result.mode} sur « ${result.devices?.outputDevice} » (capture : ${result.devices?.inputDevice}), amplitude ${result.amplitude}, ton capté ${f(result.signalDb)} dBFS`];
  for (const [kind, k] of Object.entries(result.kinds)) {
    const s = k.latencyMs;
    lines.push(`${kind.padEnd(5)} ${k.valid}/${k.trials} valides : min ${f(s.min)}  p50 ${f(s.p50)}  p95 ${f(s.p95)}  p99 ${f(s.p99)}  max ${f(s.max)} ms`
      + `  (détecteur échantillon p50 ${f(k.sampleDetectorMs.p50)} ; écart max ${f(k.detectorGapMaxMs)} ; datation du geste ± ${f(k.gestureBoundMsMax)} ms)`
      + (k.lateSoundTrials ? `  [son tardif sous le seuil après le silence : ${k.lateSoundTrials} essais]` : ''));
  }
  if (result.driver?.ipcRoundTripMs) {
    const r = result.driver.ipcRoundTripMs;
    lines.push(`aller-retour IPC (page ↔ moteur) : p50 ${f(r.p50)} ms, p95 ${f(r.p95)} ms, max ${f(r.max)} ms ; dérive des horloges ${f(result.driver.clockOffsetSpreadMs)} ms`);
  }
  return lines;
}

// Les deux colonnes côte à côte : différence WebAudio − natif sur les médianes et les p95, niveaux des tons captés.
export function compare(webaudio, native) {
  const rows = {};
  for (const kind of ['play', 'stop']) {
    const w = webaudio.kinds[kind].latencyMs, n = native.kinds[kind].latencyMs;
    rows[kind] = {
      webaudio: w, native: n,
      deltaP50Ms: w.p50 - n.p50, deltaP95Ms: w.p95 - n.p95,
      // Incertitudes indépendantes : étalement des deux colonnes et datation du geste.
      noiseMs: Math.max(0, w.p95 - w.p50) + Math.max(0, n.p95 - n.p50),
      gestureBoundMs: webaudio.kinds[kind].gestureBoundMsMax + native.kinds[kind].gestureBoundMsMax,
    };
  }
  const levelGapDb = webaudio.signalDb - native.signalDb;
  return { rows, levelGapDb, levelWarning: Math.abs(levelGapDb) > 3 ? `niveaux captés différents de ${f(levelGapDb)} dB : comparer avec prudence` : null,
    sameOutput: webaudio.devices?.outputDevice === native.devices?.outputDevice };
}

export function describeCompare(c) {
  const lines = ['Play/Stop → son/silence au micro (ms) : WebAudio contre natif, même sortie'];
  for (const [kind, r] of Object.entries(c.rows)) {
    lines.push(`${kind.padEnd(5)} WebAudio p50 ${f(r.webaudio.p50)} p95 ${f(r.webaudio.p95)} | natif p50 ${f(r.native.p50)} p95 ${f(r.native.p95)} | écart p50 ${f(r.deltaP50Ms)} ms, p95 ${f(r.deltaP95Ms)} ms (bruit ≈ ${f(r.noiseMs)}, datation ± ${f(r.gestureBoundMs)})`);
  }
  if (!c.sameOutput) lines.push('ATTENTION : les deux colonnes ne portent pas sur la même sortie.');
  if (c.levelWarning) lines.push(`ATTENTION : ${c.levelWarning}`);
  return lines;
}


