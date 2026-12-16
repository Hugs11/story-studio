// Analyses du banc N (Windows) : capture loopback WASAPI (QPC, 100 ns) contre les événements du
// moteur (même horloge) et la prise du rappel (`tap.*`). Fonctions pures, testées par analyze.test.mjs.
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';

export const THRESHOLD = 0.002;

export function percentiles(values) {
  const sorted = values.filter(Number.isFinite).sort((a, b) => a - b);
  const rank = p => sorted[Math.ceil(sorted.length * p) - 1] ?? null;
  return { n: sorted.length, p50: rank(.5), p95: rank(.95), p99: rank(.99), max: sorted.at(-1) ?? null };
}

export function loadCapture(dir) {
  const lines = readFileSync(join(dir, 'loopback.csv'), 'utf8').trim().split(/\r?\n/);
  const [rate, channels] = lines.shift().split(',').map(Number);
  const bytes = readFileSync(join(dir, 'loopback.f32'));
  const pcm = new Float32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 4);
  const frames = pcm.length / channels;
  const packets = lines.map(l => l.split(',').map(Number));
  if (!Number.isInteger(rate) || rate <= 0 || !Number.isInteger(channels) || channels <= 0 ||
      !Number.isInteger(frames) || !packets.length || packets[0][0] !== 0 ||
      packets.some(([index, count, qpc], i) => !Number.isInteger(index) || !Number.isInteger(count) ||
        count <= 0 || !(qpc > 0) || (i > 0 && (index !== packets[i - 1][0] + packets[i - 1][1] || qpc < packets[i - 1][2]))) ||
      packets.at(-1)[0] + packets.at(-1)[1] !== frames) {
    throw new Error('capture incomplète');
  }
  return { rate, channels, pcm, frames, packets };
}

// Instant QPC (ms) d'un index de trame, et l'inverse.
export function timeline(cap) {
  const step = cap.rate / 1000;
  const before = (value, col) => {
    let lo = 0, hi = cap.packets.length;
    while (lo + 1 < hi) { const mid = (lo + hi) >> 1; if (cap.packets[mid][col] <= value) lo = mid; else hi = mid; }
    return cap.packets[lo];
  };
  return {
    msAt(index) { const [start, , qpc] = before(index, 0); return qpc / 1e4 + (index - start) / step; },
    indexAt(ms) {
      const [index, length, qpc] = before(ms * 1e4, 2);
      return index + Math.max(0, Math.min(length, Math.round((ms - qpc / 1e4) * step)));
    },
  };
}

// QPC peut varier légèrement d'un paquet à l'autre. La position du périphérique
// et les indicateurs WASAPI signalent aussi les pertes de trames dans cette marge.
export function coversWindow(cap, fromMs, toMs) {
  if (!(toMs > fromMs)) return false;
  let previousEnd, previous;
  for (const packet of cap.packets) {
    const [, count, qpc, , flags] = packet;
    const start = qpc / 1e4;
    const end = start + count * 1000 / cap.rate;
    if (end <= fromMs) continue;
    if (flags & 4) return false;
    if (previousEnd === undefined ? start > fromMs :
      packetIncident(previous, packet, cap.rate) || start > previousEnd + 1) return false;
    if (end >= toMs) return true;
    previousEnd = end;
    previous = packet;
  }
  return false;
}

function packetIncident(prior, packet, rate) {
  const [index, count, priorQpc, priorPosition] = prior;
  const [nextIndex, , qpc, position, flags] = packet;
  if (position !== undefined) return Boolean(flags & 5) || position !== priorPosition + count;
  return nextIndex !== index + count || qpc / 1e4 > priorQpc / 1e4 + count * 1000 / rate + 1;
}

const peakAt = (cap, i) => {
  let p = 0;
  for (let c = 0; c < cap.channels; c++) p = Math.max(p, Math.abs(cap.pcm[i * cap.channels + c]));
  return p;
}

// Premier son à partir de `fromMs` : index de la première trame au-dessus du seuil.
export function onsetAfter(cap, tl, fromMs, searchMs = 6000) {
  const start = tl.indexAt(fromMs);
  const end = Math.min(cap.frames, tl.indexAt(fromMs + searchMs));
  for (let i = start; i < end; i++) if (peakAt(cap, i) >= THRESHOLD) return tl.msAt(i);
  return null;
}

// Première fenêtre de `windowMs` sous le seuil après `fromMs` (le ton passe par zéro : on
// regarde la crête sur toute la fenêtre) : retour = début de la fenêtre.
export function silenceAfter(cap, tl, fromMs, windowMs = 4, searchMs = 2000) {
  const start = tl.indexAt(fromMs);
  const win = Math.max(1, Math.round(windowMs * cap.rate / 1000));
  const end = Math.min(cap.frames, tl.indexAt(fromMs + searchMs));
  let quiet = 0;
  for (let i = start; i < end; i++) {
    if (peakAt(cap, i) < THRESHOLD) { quiet++; if (quiet >= win) return tl.msAt(i - win + 1); } else quiet = 0;
  }
  return null;
}

export function readEvents(dir) {
  return readFileSync(join(dir, 'events.jsonl'), 'utf8').trim().split(/\r?\n/).filter(Boolean).map(l => JSON.parse(l));
}

// Verdict à trois valeurs (méthode de qualif) : brut ≤ seuil tenu ; corrigé > seuil manqué ; sinon indéterminé.
export function verdict(rawP, correctedP, limit) {
  if (!Number.isFinite(rawP) || !Number.isFinite(correctedP)) return 'non mesuré';
  if (rawP <= limit) return 'tenu';
  if (correctedP != null && correctedP > limit) return 'manqué';
  return 'indéterminé';
}

export function calibrate(result, expected = result.clicks) {
  const { clicks, detected, biasMs } = result;
  if (!Number.isInteger(clicks) || clicks <= 0 || clicks !== expected || detected !== clicks ||
      !Number.isFinite(biasMs?.p50) || biasMs.p50 <= -20 || biasMs.p50 >= 1000) {
    throw new Error('étalonnage incomplet ou invalide');
  }
  return biasMs.p50;
}

export function uncalibratedCapture(device) {
  return { status: 'non étalonné', clicks: 0, detected: 0, biasMs: null, device };
}

export function latencyVerdict(result, expected, rank, limit) {
  if (result.raw.n !== expected || result.missing || result.markers !== expected) return 'non mesuré';
  return verdict(result.raw[rank], result.corrected[rank], limit);
}

export function latencies(dir, kinds, mode, biasMs, searchMs = 6000) {
  const cap = loadCapture(dir);
  const tl = timeline(cap);
  const rows = readEvents(dir).filter(e => Number.isFinite(e.t) && e.t > 0);
  const raw = Object.fromEntries(kinds.map(kind => [kind, []]));
  for (const [i, e] of rows.entries()) {
    if (!kinds.includes(e.kind)) continue;
    const t0 = e.t / 1e4;
    const next = rows[i + 1]?.t / 1e4;
    const end = Math.min(Number.isFinite(next) ? next : Infinity, t0 + searchMs);
    const before = t0 - 40;
    let at = null;
    if (t0 < tl.msAt(cap.frames) && end > t0) {
      if (mode === 'onset' && onsetAfter(cap, tl, before, 40) === null) {
        at = onsetAfter(cap, tl, t0, end - t0);
      } else if (mode === 'silence' && coversWindow(cap, before, end)) {
        at = silenceAfter(cap, tl, before, 4, end - before);
        // Une extinction suivie de son dans la fenêtre du geste ne suffit pas.
        if (at !== null && (at < t0 || at + 20 > end || onsetAfter(cap, tl, at + 4, end - at - 4) !== null)) at = null;
      }
    }
    raw[e.kind].push(at == null ? NaN : at - t0);
  }
  return Object.fromEntries(Object.entries(raw).map(([kind, values]) => [kind, {
    markers: values.length, missing: values.filter(v => !Number.isFinite(v)).length,
    raw: percentiles(values), corrected: percentiles(values.map(v =>
      Number.isFinite(biasMs) ? v - biasMs : NaN)),
  }]));
}
// Raccords : soustraction de deux captures de la même lecture (morceaux de 50 ms contre morceaux de 2 s), comme le
// banc W. La chaîne d'effets du système (volume, effets du pilote) agit de la même façon sur les deux : elle
// s'annule ; une jonction de morceau mal raccordée ressort en pic autour de `seamFrames` (en trames livrées).
// La capture B est alignée sur A par canal (décalage entier puis fractionnaire, sinc fenêtré de Blackman).
export function joins(dirA, dirB, seamFrames, seconds, referenceRms) {
  const load = dir => {
    const cap = loadCapture(dir);
    const tl = timeline(cap);
    const play = readEvents(dir).find(e => e.kind === 'play');
    const heard = play && onsetAfter(cap, tl, play.t / 1e4);
    if (heard == null) throw new Error('repère ou son absent');
    const onset = tl.indexAt(heard);
    if (onset < 85 || cap.frames - onset < Math.round((seconds - 0.25) * cap.rate)) {
      throw new Error('prise de raccord tronquée');
    }
    return { cap, onset };
  };
  const a = load(dirA), b = load(dirB);
  if (a.cap.channels !== b.cap.channels || a.cap.rate !== b.cap.rate) throw new Error('formats de capture différents');
  const channels = a.cap.channels;
  const SIZE = 20;
  const kernel = shift => {
    const weights = [];
    let sum = 0;
    for (let k = -SIZE; k <= SIZE; k++) {
      const x = k - shift;
      const sinc = x === 0 ? 1 : Math.sin(Math.PI * x) / (Math.PI * x);
      weights.push(sinc * (.42 + .5 * Math.cos(Math.PI * x / (SIZE + 1)) + .08 * Math.cos(2 * Math.PI * x / (SIZE + 1))));
      sum += weights.at(-1);
    }
    return weights.map(w => w / sum);
  };
  const shifted = (cap, ch, index, w) => {
    let s = 0;
    const base = (index - SIZE) * cap.channels + ch;
    for (let k = 0; k <= 2 * SIZE; k++) s += cap.pcm[base + k * cap.channels] * w[k];
    return s;
  };
  // Seulement la lecture elle-même : on garde 1 s de marge avant l'arrêt (geste à un instant propre à chaque essai).
  const usable = Math.round((seconds - 1) * a.cap.rate);
  if (usable < 22000) throw new Error('prise trop courte pour aligner les raccords');
  const channelRms = (sample, ch) => {
    const window = Math.round(sample.cap.rate * .05);
    let energy = 0;
    for (let start = 0; start < usable; start += window) {
      const end = Math.min(usable, start + window);
      let local = 0;
      for (let i = start; i < end; i++) local += sample.cap.pcm[(sample.onset + i) * channels + ch] ** 2;
      if (!Number.isFinite(local) || Math.sqrt(local / (end - start)) < THRESHOLD) {
        throw new Error('ton de raccord muet, interrompu ou invalide');
      }
      energy += local;
    }
    return Math.sqrt(energy / usable);
  };
  const cost = (ch, lag, shift, count) => {
    const w = kernel(shift);
    let num = 0, den = 0, cc = 0;
    for (let i = 0; i < count; i++) {
      const x = shifted(b.cap, ch, b.onset + lag + i, w), y = a.cap.pcm[(a.onset + i) * a.cap.channels + ch];
      num += x * y; den += x * x; cc += y * y;
    }
    return { gain: den ? num / den : 1, residual: cc - (den ? num * num / den : 0) };
  };
  const border = Math.round(a.cap.rate * .002);
  const db = v => {
    if (!Number.isFinite(v)) throw new Error('résidu de raccord invalide');
    return v === 0 ? -Infinity : 20 * Math.log10(v);
  };
  let peak = 0, seamPeak = 0, sumSq = 0, n = 0;
  const perChannel = [];
  for (let ch = 0; ch < channels; ch++) {
    const rms = channelRms(a, ch);
    channelRms(b, ch);
    const captureGain = referenceRms == null ? 1 : referenceRms[ch] === undefined ? NaN : rms / referenceRms[ch];
    if (!(captureGain > 0) || !Number.isFinite(captureGain)) throw new Error('gain de capture invalide');
    let bestLag = 0, bestCost = Infinity;
    for (let l = -64; l <= 64; l++) { const r = cost(ch, l, 0, 4000).residual; if (r < bestCost) { bestCost = r; bestLag = l; } }
    let left = -.5, right = .5;
    for (let it = 0; it < 14; it++) {
      const p = (2 * left + right) / 3, q = (left + 2 * right) / 3;
      if (cost(ch, bestLag, p, 8000).residual < cost(ch, bestLag, q, 8000).residual) right = q; else left = p;
    }
    const candidate = (left + right) / 2;
    const shift = cost(ch, bestLag, 0, 8000).residual <= cost(ch, bestLag, candidate, 8000).residual ? 0 : candidate;
    const { gain } = cost(ch, bestLag, shift, 20000);
    const w = kernel(shift);
    let chPeak = 0;
    for (let i = 0; i < usable; i++) {
      const e = Math.abs(a.cap.pcm[(a.onset + i) * a.cap.channels + ch] - gain * shifted(b.cap, ch, b.onset + bestLag + i, w)) / captureGain;
      chPeak = Math.max(chPeak, e); sumSq += e * e; n++;
      const m = i % seamFrames;
      if (m < border || seamFrames - m < border) seamPeak = Math.max(seamPeak, e);
    }
    peak = Math.max(peak, chPeak);
    perChannel.push({ lag: bestLag + shift, gain, captureGain, peakDb: db(chPeak) });
  }
  return { channels: perChannel, peak, seamPeak, peakDb: db(peak), seamPeakDb: db(seamPeak), rmsDb: db(Math.sqrt(sumSq / n)), frames: usable };
}
// Chaque seconde porte un mot de 10 bits, précédé d'une synchro à 2200 Hz.
// Le ton de fond joue aussi entre les mots.
export function captureMarkers(cap, playMs, seconds) {
  const tl = timeline(cap);
  const onset = onsetAfter(cap, tl, playMs);
  if (onset === null) return [];
  const stride = 4;
  const width = Math.round(cap.rate * .005 / stride);
  const kernels = [2200, 1000, 1600].map(frequency =>
    Array.from({ length: width }, (_, i) => {
      const phase = i * stride * 2 * Math.PI * frequency / cap.rate;
      return [Math.cos(phase), Math.sin(phase)];
    }));
  const energy = (index, tone) => {
    let real = 0, imaginary = 0;
    for (let i = 0; i < width; i++) {
      const value = cap.pcm[(index + i * stride) * cap.channels];
      real += value * kernels[tone][i][0];
      imaginary += value * kernels[tone][i][1];
    }
    return Math.hypot(real, imaginary) / width;
  };
  const markers = [];
  for (let second = 0; second < seconds; second++) {
    const prediction = onset + second * 1000 + 100;
    const left = tl.indexAt(prediction - 80), right = tl.indexAt(prediction + 80);
    const hop = Math.round(cap.rate * .001);
    let index = left;
    for (; index < right; index += hop) {
      const sync = energy(index, 0);
      if (sync >= THRESHOLD && sync > 2 * Math.max(energy(index, 1), energy(index, 2)) &&
          energy(index + 8 * hop, 0) >= sync) break;
    }
    if (index >= right || index + 220 * hop >= cap.frames) continue;
    let word = 0, complete = true;
    for (let bit = 0; bit < 10; bit++) {
      const at = index + (29 + bit * 20) * hop;
      const off = energy(at, 1), on = energy(at, 2);
      if (Math.max(off, on) < THRESHOLD || Math.max(off, on) <= 2 * Math.min(off, on)) complete = false;
      if (on > off) word |= 1 << bit;
    }
    if (complete && word === second) markers.push({ qpcMs: tl.msAt(index) + 2, frame: 44100 * second + 4410 });
  }
  return markers;
}

export function cursor(dir, markers, biasMs) {
  const rows = readFileSync(join(dir, 'cursor.csv'), 'utf8').trim().split(/\r?\n/).map(l => l.split(',').map(Number));
  const errors = [];
  if (!markers.length || !Number.isFinite(biasMs)) return percentiles(errors);
  let k = 0;
  for (const [t, position] of rows) {
    const ms = t / 1e4 + biasMs;
    while (k + 1 < markers.length && markers[k + 1].qpcMs <= ms) k++;
    const { qpcMs, frame } = markers[k];
    const offsetMs = ms - qpcMs;
    if (offsetMs < 0 || offsetMs >= 1000 || position < 22050) continue;
    errors.push(Math.abs(position - frame - offsetMs * 44.1) / 44.1);
  }
  return percentiles(errors);
}

export function cursorVerdict(errors, markerCount, expectedMarkers) {
  // En deçà de 20 observations, le p95 par rang est toujours le maximum.
  if (markerCount !== expectedMarkers || errors.n < 20) return 'non mesuré';
  return errors.p95 <= 35 ? 'tenu' : 'manqué';
}

export function captureIncidents(cap, fromMs, toMs) {
  let count = 0;
  for (let i = 1; i < cap.packets.length; i++) {
    const packet = cap.packets[i];
    const [, , qpc] = packet;
    if (qpc / 1e4 < fromMs || qpc / 1e4 > toMs) continue;
    if (packetIncident(cap.packets[i - 1], packet, cap.rate)) count++;
  }
  return count;
}

export function sleepEvidence(cap, row) {
  const absent = { spontaneousResume: null, soundAtFirstPlay: null, ok: false };
  if (!row.wakeDetected || !(row.wakeQpc > 0) || !(row.playQpc > row.wakeQpc) ||
      row.statusAfterWake !== 'interrupted') return absent;
  const wake = row.wakeQpc / 1e4, suspend = row.suspendQpc / 1e4, play = row.playQpc / 1e4;
  const tl = timeline(cap);
  if (!(suspend > tl.msAt(0) && wake > suspend && play >= wake + 19500 &&
      tl.msAt(cap.frames) > play + 100)) return absent;
  // La première prise après le trou de veille peut précéder la notification de réveil.
  let scan;
  for (let i = 1; i < cap.packets.length; i++) {
    const [, n, prior] = cap.packets[i - 1];
    const next = cap.packets[i][2] / 1e4;
    const gap = next - (prior / 1e4 + n * 1000 / cap.rate);
    if (gap > 250 && prior / 1e4 < wake && next >= wake - 2000 && next >= suspend) {
      scan = Math.min(next, wake);
      break;
    }
  }
  if (scan === undefined) return absent;
  const end = Math.min(play + 5000, row.endQpc / 1e4);
  if (!(end > play) || !coversWindow(cap, scan, end)) return absent;
  const spontaneousResume = onsetAfter(cap, tl, scan, play - scan) !== null;
  const soundAtFirstPlay = onsetAfter(cap, tl, play, end - play) !== null;
  return { spontaneousResume, soundAtFirstPlay, ok: !spontaneousResume && soundAtFirstPlay };
}

export function rearmedSleepEvidence(before, after, row) {
  const wake = row.wakeQpc / 1e4;
  const play = row.playQpc / 1e4;
  const end = Math.min(play + 5000, row.endQpc / 1e4);
  const first = after ? after.packets[0][2] / 1e4 : null;
  const seam = Math.max(wake, first);
  const bridged = first !== null && (seam === wake || (before && coversWindow(before, wake, seam)));
  const wakeBlindMs = !row.wakeDetected || first === null ? null : bridged ? 0 : first - wake;
  const absent = { spontaneousResume: null, soundAtFirstPlay: null, wakeBlindMs, ok: false };
  if (!row.wakeDetected || !(row.suspendQpc > 0 && row.suspendQpc < row.wakeQpc) ||
      !before || !(before.packets[0][2] < row.suspendQpc) || row.statusAfterWake !== 'interrupted' ||
      !(row.captureArmedQpc >= row.wakeQpc && play >= row.captureArmedQpc / 1e4 + 20000) ||
      !(play > seam && end > play + 100) || !bridged || !coversWindow(after, seam, end)) return absent;
  const spontaneousResume = (seam > wake && onsetAfter(before, timeline(before), wake, seam - wake) !== null) ||
    onsetAfter(after, timeline(after), seam, play - seam) !== null;
  const soundAtFirstPlay = onsetAfter(after, timeline(after), play, end - play) !== null;
  return { spontaneousResume, soundAtFirstPlay, wakeBlindMs, ok: !spontaneousResume && soundAtFirstPlay };
}
export function continuity(dir) {
  const rows = readFileSync(join(dir, 'cursor.csv'), 'utf8').trim().split(/\r?\n/).map(l => l.split(',').map(Number));
  const last = rows.at(-1);
  const log = readFileSync(join(dir, 'tap.csv'), 'utf8').trim().split(/\r?\n/).map(l => l.split(',').map(Number));
  let gaps = 0;
  for (let i = 1; i < log.length; i++) if (log[i][2] !== log[i - 1][2] + log[i - 1][1]) gaps++;
  return { underrunFrames: last[2], underrunEvents: last[3], callbackSequenceBreaks: gaps, callbacks: log.length };
}

export function silenceGapsDuringTone(dir, fromMs, toMs, gapMs = 3) {
  const cap = loadCapture(dir);
  const tl = timeline(cap);
  const a = tl.indexAt(fromMs), b = Math.min(cap.frames, tl.indexAt(toMs));
  const win = Math.round(gapMs * cap.rate / 1000);
  let quiet = 0, gaps = 0;
  for (let i = a; i < b; i++) {
    if (peakAt(cap, i) < THRESHOLD) { quiet++; if (quiet === win) gaps++; } else quiet = 0;
  }
  return gaps;
}

export function readJson(path) { return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : null; }

// ---------------------------------------------------------------------------------------------------------------------
// Mesure principale de latence : horloge de présentation du pilote (cpal `OutputCallbackInfo::timestamp()`, `callback` et
// `playback`). Le banc relève, dans la base de temps du geste, l'instant de présentation prévu de la première trame
// non silencieuse (`firstPresented`) et de la dernière trame non nulle, rampe comprise (`lastPresented`). Base de temps :
// QPC sous Windows ; ailleurs, horloge monotone du processus (le pilote ne fournit que des écarts : « maintenant + délai
// annoncé »), valable sous CoreAudio et ALSA / PipeWire. À valider par la boucle acoustique tant que la concordance n'est pas faite.
export const DRIVER_CLOCK_LABEL = 'horloge du pilote, à valider par la boucle acoustique';

export function driverLatencies(dir, kinds, field) {
  const raw = Object.fromEntries(kinds.map(kind => [kind, []]));
  for (const e of readEvents(dir)) {
    if (!kinds.includes(e.kind) || !(e.t > 0)) continue;
    const at = e[field];
    raw[e.kind].push(Number.isFinite(at) && at >= e.t ? (at - e.t) / 1e4 : NaN);
  }
  return Object.fromEntries(Object.entries(raw).map(([kind, values]) => [kind,
    { markers: values.length, missing: values.filter(v => !Number.isFinite(v)).length, presented: percentiles(values) }]));
}

export function driverVerdict(result, expected, rank, limit) {
  if (result.markers !== expected || result.missing || result.presented.n !== expected) return 'non mesuré';
  return result.presented[rank] <= limit ? 'tenu' : 'manqué';
}

// Curseur contre l'instant de présentation : à l'instant t de la lecture d'état, la trame réellement présentée est celle
// du tampon `tap.csv` (présentation, trames, rang) qui encadre t. `originFrame` : rang, dans le flux livré, de la trame
// de début du son ; le curseur est en trames à 44,1 kHz.
export function cursorAgainstDriver(rows, tap, deviceRate, originFrame, startFrame) {
  const errors = [];
  if (!tap.length || !(deviceRate > 0)) return percentiles(errors);
  for (const [t, position] of rows) {
    let lo = 0, hi = tap.length;
    while (lo + 1 < hi) { const mid = (lo + hi) >> 1; if (tap[mid][0] <= t) lo = mid; else hi = mid; }
    const [present, frames, before] = tap[lo];
    const into = (t - present) * deviceRate / 1e7;
    if (into < 0 || into >= frames || before + into < originFrame || position <= startFrame) continue;
    const truth = startFrame + (before + into - originFrame) * 44100 / deviceRate;
    errors.push(Math.abs(position - truth) / 44.1);
  }
  return percentiles(errors);
}

export function cursorDriver(dir) {
  const rows = readFileSync(join(dir, 'cursor.csv'), 'utf8').trim().split(/\r?\n/).map(l => l.split(',').map(Number));
  const tap = readFileSync(join(dir, 'tap.csv'), 'utf8').trim().split(/\r?\n/).map(l => l.split(',').map(Number));
  const summary = readJson(join(dir, 'summary.json'));
  return cursorAgainstDriver(rows, tap, summary.deviceRate, summary.markerOrigin ?? summary.firstSoundFrame, summary.startFrame ?? 0);
}

export function driverCursorVerdict(errors, expectedMin = 20) {
  if (errors.n < expectedMin) return 'non mesuré';
  return errors.p95 <= 35 ? 'tenu' : 'manqué';
}
