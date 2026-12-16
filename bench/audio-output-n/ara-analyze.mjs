// Analyse de la validation acoustique : concordance entre l'instant de présentation annoncé par le pilote et le son réellement
// capturé (boucle acoustique, un même périphérique USB). Fonctions pures, testées par ara-analyze.test.mjs.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { coversWindow, percentiles, readEvents, readJson } from './analyze.mjs';

// Seuil de concordance : p95 de |capturé − annoncé| sur chaque geste. 10 ms laisse au moins 5 fois de marge sous le plus
// serré des seuils de porte (arrêt : 50 ms) et couvre le trajet acoustique casque → micro et la mise en tampon USB.
export const CONCORDANCE_LIMIT_MS = 10;
export const MIN_VALID_TRIALS = 20;

export function loadAraCapture(dir) {
  const summary = readJson(join(dir, 'summary.json'));
  const bytes = readFileSync(join(dir, 'capture.f32'));
  const samples = new Float32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 4);
  const chunks = readFileSync(join(dir, 'capture.csv'), 'utf8').trim().split(/\r?\n/).map(l => l.split(',').map(Number));
  return { rate: summary.captureRate, samples, chunks, packets: capturePackets(chunks), summary };
}

const capturePackets = chunks => chunks.map(([t, index, count]) => [index, count, t]);

// Instant (unités de 100 ns) d'un rang d'échantillon, et l'inverse.
export function instantAt(cap, index) {
  let lo = 0, hi = cap.chunks.length;
  while (lo + 1 < hi) { const mid = (lo + hi) >> 1; if (cap.chunks[mid][1] <= index) lo = mid; else hi = mid; }
  const [t, first] = cap.chunks[lo];
  return t + (index - first) * 1e7 / cap.rate;
}

export function indexAt(cap, instant) {
  let lo = 0, hi = cap.chunks.length;
  while (lo + 1 < hi) { const mid = (lo + hi) >> 1; if (cap.chunks[mid][0] <= instant) lo = mid; else hi = mid; }
  const [t, first, frames] = cap.chunks[lo];
  const offset = Math.round((instant - t) * cap.rate / 1e7);
  return first + Math.max(0, Math.min(frames, offset));
}

const peakOf = (samples, from, to) => {
  let p = 0;
  for (let i = Math.max(0, from); i < Math.min(samples.length, to); i++) p = Math.max(p, Math.abs(samples[i]));
  return p;
};

// Première montée du ton : le seuil est franchi et le ton s'installe dans les 50 ms qui suivent (un parasite isolé ne compte pas).
export function onsetIndex(samples, from, to, threshold, plateau) {
  const settle = 2204;
  for (let i = Math.max(0, from); i < Math.min(samples.length, to); i++) {
    if (Math.abs(samples[i]) >= threshold && peakOf(samples, i + settle / 2, i + settle) >= 0.5 * plateau) return i;
  }
  return null;
}

// Dernier échantillon du ton avant le silence : le dernier échantillon au-dessus du seuil dans la fenêtre.
export function offsetIndex(samples, from, to, threshold) {
  let last = null;
  for (let i = Math.max(0, from); i < Math.min(samples.length, to); i++) if (Math.abs(samples[i]) >= threshold) last = i;
  return last;
}

// Rampe d'extinction du moteur (linéaire, 4 ms) : l'instant annoncé pour un arrêt est celui de sa dernière trame non
// nulle, au bout de la rampe, alors que la capture date le dernier échantillon au-dessus d'un seuil relatif. La
// trame annoncée à comparer est donc celle où la rampe passe sous ce même seuil.
export const STOP_RAMP_MS = 4;

// Un essai : { announced, captured } en unités de 100 ns, ou null si l'essai est inexploitable. Pour un arrêt,
// `announced` est corrigé de la fin de la rampe (voir STOP_RAMP_MS).
export function trialTimes(cap, event, threshold, plateau) {
  const raw = event.kind === 'stop' ? event.lastPresented : event.firstPresented;
  if (!Number.isFinite(raw) || !(raw > 0)) return null;
  const announced = event.kind === 'stop' ? raw - STOP_RAMP_MS * 1e4 * Math.min(1, threshold / plateau) : raw;
  const ms = cap.rate / 1000;
  const endMs = event.kind === 'stop' ? 250 : 400;
  const packets = cap.packets ?? capturePackets(cap.chunks);
  if (!coversWindow({ rate: cap.rate, packets }, announced / 1e4 - 60, announced / 1e4 + endMs)) return null;
  const at = indexAt(cap, announced);
  if (event.kind === 'stop') {
    // Du ton jusqu'à l'annonce, du silence après.
    if (peakOf(cap.samples, at - Math.round(60 * ms), at - Math.round(30 * ms)) < 0.5 * plateau) return null;
    const end = indexAt(cap, announced + endMs * 1e4);
    if (end > cap.samples.length) return null;
    const last = offsetIndex(cap.samples, at - Math.round(40 * ms), end, threshold);
    if (last === null || end - last < Math.round(80 * ms)) return null;
    return { announced, captured: instantAt(cap, last) };
  }
  // Le silence précède l'annonce, le ton la suit.
  if (peakOf(cap.samples, at - Math.round(60 * ms), at - Math.round(20 * ms)) >= threshold) return null;
  const end = indexAt(cap, announced + endMs * 1e4);
  if (end > cap.samples.length) return null;
  const first = onsetIndex(cap.samples, at - Math.round(20 * ms), end, threshold, plateau);
  return first === null ? null : { announced, captured: instantAt(cap, first) };
}

// Écart (ms) capturé − annoncé, ou null.
export function trialDelta(cap, event, threshold, plateau) {
  const t = trialTimes(cap, event, threshold, plateau);
  return t && (t.captured - t.announced) / 1e4;
}

export function judge(deltasByKind, trials = 25, limitMs = CONCORDANCE_LIMIT_MS) {
  const kinds = {};
  let worst = 0, complete = true;
  for (const [kind, deltas] of Object.entries(deltasByKind)) {
    const valid = deltas.filter(Number.isFinite);
    const stats = { trials: deltas.length, valid: valid.length, signedMs: percentiles(valid), absMs: percentiles(valid.map(Math.abs)) };
    kinds[kind] = stats;
    if (deltas.length !== trials || valid.length < MIN_VALID_TRIALS) complete = false;
    else worst = Math.max(worst, stats.absMs.p95);
  }
  if (!complete) return { verdict: 'non mesuré', text: `capture inexploitable (moins de ${MIN_VALID_TRIALS} essais valides sur ${trials} pour un geste)`, kinds };
  return worst <= limitMs
    ? { verdict: 'concorde', limitMs, toleranceMs: worst, text: `concorde à ± ${worst.toFixed(1)} ms`, kinds }
    : { verdict: 'ne concorde pas', limitMs, toleranceMs: worst, text: `ne concorde pas (écart p95 ${worst.toFixed(1)} ms > ${limitMs} ms)`, kinds };
}

// Règle d'arrêt (porte 0, contre-avis) : la tolérance de concordance (±10 ms) est plus large que la marge d'arrêt
// mesurée sous Windows (3 à 5 ms) ; la concordance valide la méthode, pas le seuil. Le verdict de seuil se lit donc,
// pour chaque geste, sur le plus défavorable de deux nombres : la latence acoustique mesurée (son capturé − geste) et
// la latence annoncée par le pilote augmentée du biais signé médian (capturé − annoncé) mesuré par la boucle acoustique.
export const GATE_LIMITS_MS = {
  play: { p95: 100, p99: 150 },
  seek: { p95: 100, p99: 150 },
  stop: { p95: 50 },
};
const GATE_TRIALS = 25;

// `rows` : [{ acoustic, driver, delta }] en ms, NaN si l'essai est inexploitable.
export function gateVerdict(rows, limits, trials = GATE_TRIALS) {
  const valid = rows.filter(row => [row.acoustic, row.driver, row.delta].every(Number.isFinite));
  const acoustic = percentiles(valid.map(row => row.acoustic));
  const driver = percentiles(valid.map(row => row.driver));
  const signedBiasMs = percentiles(valid.map(row => row.delta)).p50;
  const ranks = {};
  const enough = trials >= GATE_TRIALS && rows.length === trials && valid.length === trials;
  let verdict = enough ? 'tenu' : 'non mesuré';
  for (const [rank, limit] of Object.entries(limits)) {
    const augmented = driver[rank] + signedBiasMs;
    const worst = Math.max(acoustic[rank], augmented);
    ranks[rank] = { limitMs: limit, acousticMs: acoustic[rank], driverMs: driver[rank], augmentedMs: augmented, worstMs: worst,
      verdict: enough && Number.isFinite(worst) ? (worst <= limit ? 'tenu' : 'manqué') : 'non mesuré' };
    if (enough && ranks[rank].verdict !== 'tenu') verdict = ranks[rank].verdict;
  }
  return { verdict, valid: valid.length, trials: rows.length, signedBiasMs, ranks };
}

export function gates(dir, cap, threshold, plateau, trials) {
  const rows = { play: [], seek: [], stop: [] };
  for (const event of readEvents(dir)) {
    if (event.step !== 'ara' || !(event.kind in rows)) continue;
    const t = trialTimes(cap, event, threshold, plateau);
    const raw = event.kind === 'stop' ? event.lastPresented : event.firstPresented;
    rows[event.kind].push(t ? { acoustic: (t.captured - event.t) / 1e4, driver: (raw - event.t) / 1e4,
      delta: (t.captured - t.announced) / 1e4 } : { acoustic: NaN, driver: NaN, delta: NaN });
  }
  return Object.fromEntries(Object.entries(rows).map(([kind, list]) => [kind, gateVerdict(list, GATE_LIMITS_MS[kind], trials)]));
}

export function analyzeAra(dir) {
  const cap = loadAraCapture(dir);
  const { noiseRms, plateauPeak } = cap.summary;
  const threshold = Math.max(8 * noiseRms, 0.03 * plateauPeak);
  const deltas = { play: [], seek: [], stop: [] };
  const acoustic = { play: [], seek: [], stop: [] };
  for (const event of readEvents(dir)) {
    if (event.step !== 'ara' || !(event.kind in deltas)) continue;
    const t = trialTimes(cap, event, threshold, plateauPeak);
    deltas[event.kind].push(t && (t.captured - t.announced) / 1e4);
    // Latence acoustique réelle (son capturé − geste) : le critère de porte, sans horloge du pilote.
    acoustic[event.kind].push(t ? (t.captured - event.t) / 1e4 : NaN);
  }
  const gate = gates(dir, cap, threshold, plateauPeak, cap.summary.trials);
  const gateStates = Object.values(gate).map(g => g.verdict);
  return { threshold, ...judge(deltas, cap.summary.trials), gate,
    gateVerdict: gateStates.includes('manqué') ? 'manqué' : gateStates.includes('non mesuré') ? 'non mesuré' : 'tenu',
    acousticLatencyMs: Object.fromEntries(Object.entries(acoustic).map(([kind, values]) => [kind, percentiles(values)])) };
}
