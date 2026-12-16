// Oracle de tons synthétiques, indépendant de l'interface et de la recette.
// 8 kHz suffit aux tons de test ; les fenêtres de 20 ms localisent les coupes
// à ±25 ms (FLAC), ±60 ms (MP3 : trames et bruit de reconstruction).
// RMS < -50 dBFS distingue le silence du ton et du bruit de bord MP3.
// Présence = 20 % de l'énergie dominante : rejette les fuites spectrales,
// mais conserve deux tons audibles. Le segment mixte mesure ce seuil, pas
// toute la durée mathématique d'un fondu (notamment avec une rampe linéaire).
// Les fréquences listées doivent expliquer >=80 % de l'énergie de chaque
// fenêtre non silencieuse (énergie sinusoïdale = 2 * Goertzel / N), sinon inconnu.
// Une fenêtre inconnue isolée entre labels différents est partagée entre les bords.
// Les segments <60 ms sont absorbés, sauf les autres inconnus et silences intérieurs.
// Les silences courts aux bords gardent la tolérance de reconstruction.
// Rampes : fenêtres RMS de 50 ms, écart total >=10 dB, ondulation <=0,25 dB
// (phase du ton / quantification), avec au plus une fenêtre intérieure aberrante
// à <=3 dB de la tendance interpolée entre ses deux voisines.
import { spawnSync } from 'node:child_process';
import { mediaTool } from './media-tools.mjs';
import { audioWindowRms } from './workshop.mjs';

export { decodedAudioHash as pcmHash } from './workshop.mjs';
export const FLAC_EDGE_TOL = 0.025;
export const MP3_EDGE_TOL = 0.06;

export function decodePcm(path, { rate = 8000 } = {}) {
  const result = spawnSync(mediaTool('ffmpeg'), [
    '-v', 'error', '-i', path, '-ac', '1', '-ar', String(rate), '-f', 'f32le', '-',
  ], { maxBuffer: 64 * 1024 * 1024 });
  if (result.status !== 0 || !result.stdout.length) {
    throw new Error(`Décodage impossible : ${path} (${result.error || result.stderr})`);
  }
  const pcm = new Float32Array(result.stdout.length / 4);
  for (let i = 0; i < pcm.length; i++) pcm[i] = result.stdout.readFloatLE(i * 4);
  return pcm;
}

function rmsDb(pcm, start, end) {
  let energy = 0;
  for (let i = start; i < end; i++) energy += pcm[i] ** 2;
  return 10 * Math.log10(energy / (end - start));
}

function goertzel(pcm, start, end, hz, rate) {
  const coefficient = 2 * Math.cos(2 * Math.PI * hz / rate);
  let previous = 0;
  let beforePrevious = 0;
  for (let i = start; i < end; i++) {
    const current = pcm[i] + coefficient * previous - beforePrevious;
    beforePrevious = previous;
    previous = current;
  }
  return Math.max(0, previous ** 2 + beforePrevious ** 2 - coefficient * previous * beforePrevious);
}

export function toneTimeline(pathOrPcm, {
  freqs, rate = 8000, windowMs = 20, silenceDb = -50, presence = 0.2, minSegmentMs = 60,
} = {}) {
  const pcm = pathOrPcm instanceof Float32Array ? pathOrPcm : decodePcm(pathOrPcm, { rate });
  const frequencies = [...new Set(freqs)].sort((a, b) => a - b);
  const size = Math.max(1, Math.round(rate * windowMs / 1000));
  const segments = [];
  for (let start = 0; start < pcm.length; start += size) {
    const end = Math.min(start + size, pcm.length);
    let hz = [];
    let label = 'silence';
    const db = rmsDb(pcm, start, end);
    if (db >= silenceDb) {
      const energies = frequencies.map(hz => goertzel(pcm, start, end, hz, rate));
      const strongest = Math.max(...energies);
      const totalEnergy = (end - start) * 10 ** (db / 10);
      const explained = 2 * energies.reduce((sum, energy) => sum + energy, 0) / (end - start);
      if (explained >= 0.8 * totalEnergy) {
        hz = frequencies.filter((_, i) => energies[i] > presence * strongest);
      }
      label = hz.length ? hz.join('+') : 'inconnu';
    }
    if (segments.at(-1)?.label === label) segments.at(-1).end = end / rate;
    else segments.push({ label, hz, start: start / rate, end: end / rate });
  }
  for (let i = 1; i < segments.length - 1; i++) {
    const segment = segments[i];
    const previous = segments[i - 1];
    const next = segments[i + 1];
    if (segment.label === 'inconnu' && previous.label !== next.label
      && Math.abs(segment.end - segment.start - size / rate) < 1e-9) {
      // Une coupe hors grille laisse une fenêtre mixte : frontière au milieu,
      // puis comparaison avec la tolérance de bord habituelle.
      previous.end = next.start = (segment.start + segment.end) / 2;
      segments.splice(i, 1);
    }
  }
  for (let i = 0; i < segments.length && segments.length > 1;) {
    const segment = segments[i];
    const protectedSegment = segment.label === 'inconnu'
      || (segment.label === 'silence' && i > 0 && i < segments.length - 1);
    if (!protectedSegment && (segment.end - segment.start) * 1000 < minSegmentMs - 1e-9) {
      if (i === 0) segments[1].start = segment.start;
      else segments[i - 1].end = segment.end;
      segments.splice(i, 1);
      // L'absorption d'un parasite peut réunir deux segments du même ton.
      if (i > 0 && segments[i]?.label === segments[i - 1].label) {
        segments[i - 1].end = segments[i].end;
        segments.splice(i, 1);
      }
      i = Math.max(0, i - 1);
    } else i++;
  }
  return segments;
}

export function expectTimeline(actual, expected, { edgeTol = FLAC_EDGE_TOL } = {}) {
  const mismatches = [];
  for (let i = 0; i < Math.max(actual.length, expected.length); i++) {
    const found = actual[i];
    const wanted = expected[i];
    if (found?.label !== wanted?.label || !found || !wanted) {
      mismatches.push(`segment ${i}: label attendu ${wanted?.label ?? '(absent)'}, obtenu ${found?.label ?? '(absent)'}`);
    }
    if (!found || !wanted) continue;
    for (const field of ['start', 'end', 'duration']) {
      if (wanted[field] === undefined) continue;
      const value = field === 'duration' ? found.end - found.start : found[field];
      const delta = value - wanted[field];
      if (!Number.isFinite(delta) || Math.abs(delta) > edgeTol + 1e-9) {
        mismatches.push(`segment ${i} (${wanted.label}): ${field} attendu ${wanted[field]} s, obtenu ${value} s, écart ${delta.toFixed(6)} s (tolérance ${edgeTol} s)`);
      }
    }
  }
  return { ok: mismatches.length === 0, mismatches };
}

export function levelDb(path, start, end) {
  return 20 * Math.log10(audioWindowRms(path, start, end - start));
}

export function rampCheck(path, start, end, direction, { windowMs = 50, minRiseDb = 10 } = {}) {
  if (!['up', 'down'].includes(direction)) throw new Error(`Direction de fondu inconnue : ${direction}`);
  if (!(end > start) || start < 0 || !(windowMs > 0)) throw new Error('Fenêtre de fondu invalide');
  const rate = 8000;
  const pcm = decodePcm(path, { rate });
  const size = Math.max(1, Math.round(rate * windowMs / 1000));
  const levels = [];
  const stop = Math.min(pcm.length, Math.round(end * rate));
  for (let offset = Math.round(start * rate); offset < stop; offset += size) {
    levels.push(Math.max(-120, rmsDb(pcm, offset, Math.min(offset + size, stop))));
  }
  const sign = direction === 'up' ? 1 : -1;
  const monotone = values => values.every((value, i) => i === 0 || sign * (value - values[i - 1]) >= -0.25);
  const rise = sign * (levels.at(-1) - levels[0]);
  const smooth = monotone(levels) || levels.some((_, i) => i > 0 && i < levels.length - 1
    && Math.abs(levels[i] - (levels[i - 1] + levels[i + 1]) / 2) <= 3
    && monotone(levels.filter((_, j) => j !== i)));
  return { ok: levels.length >= 2 && rise >= minRiseDb && smooth, levels };
}
