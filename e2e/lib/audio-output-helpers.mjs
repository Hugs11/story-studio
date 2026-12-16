// Lecture de la sortie témoin du transport audio natif (binaire E2E seulement, profil `.e2e`).
//
// Le moteur écrit, à la place de la carte son, dans un témoin qui enregistre ce que le rappel audio a
// livré. `audio_output_witness_summary` en rend un résumé ; `reset: true` ouvre une fenêtre fraîche.
// Le témoin cesse d'enregistrer à son plafond (10 s par fenêtre) : un résumé lu longtemps après le
// geste ne prouve rien. Règle de ces aides : **remettre la fenêtre à zéro juste avant chaque geste**
// (`clearWitness`), laisser passer une durée courte, lire (`witnessAfter`).
import { existsSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { invokeTauri } from './oracles.mjs';
import { ffmpeg } from './audio-oracles.mjs';
import { withFileHolders } from './file-holders.mjs';

/** Résumé du témoin (`null` avant le premier `claim` du moteur ou hors binaire E2E). */
export async function witnessSummary(page, reset = false) {
  return invokeTauri(page, 'audio_output_witness_summary', { reset });
}

/** Ouvre une fenêtre fraîche : ce qui précède n'est plus compté. */
export async function clearWitness(page) {
  await witnessSummary(page, true);
}

/** Laisse passer `ms`, puis lit et referme la fenêtre. */
export async function witnessAfter(page, ms) {
  await page.waitForTimeout(ms);
  return witnessSummary(page, true);
}

/** Ton pur écrit en WAV 16 bits mono 44,1 kHz ; rend `{ path, hz, seconds }`. */
export function createTone(dir, name, hz, seconds = 8) {
  const path = join(dir, `${name}.wav`);
  ffmpeg(['-f', 'lavfi', '-i', `sine=frequency=${hz}:sample_rate=44100:duration=${seconds}`, '-c:a', 'pcm_s16le', path]);
  return { path, name, hz, seconds };
}

/** 440 Hz de 0 à 4 s, puis 880 Hz de 4 à 8 s (WAV) : l'oracle d'un sens de lecture ou d'une position par le ton entendu. */
export function createTwoTone(dir, name) {
  const low = createTone(dir, `${name}-bas`, 440, 4);
  const high = createTone(dir, `${name}-haut`, 880, 4);
  const path = join(dir, `${name}.wav`);
  ffmpeg(['-i', low.path, '-i', high.path, '-filter_complex', '[0][1]concat=n=2:v=0:a=1', '-c:a', 'pcm_s16le', path]);
  return { path, name, seconds: 8 };
}

/** Vrai si la fenêtre contient assez de trames non nulles et que leur fréquence dominante est `hz`. */
export function isTone(summary, hz, { windowMs = 600, tolerance = 0.04 } = {}) {
  if (!summary?.sampleRate) return false;
  const enough = summary.nonZeroFrames >= 0.3 * summary.sampleRate * (windowMs / 1000);
  return enough && Number.isFinite(summary.dominantHz) && Math.abs(summary.dominantHz - hz) <= hz * tolerance;
}

/** Vrai si le témoin existe et n'a reçu aucune trame non nulle dans la fenêtre. */
export function isSilent(summary) {
  return !!summary && summary.nonZeroFrames === 0;
}

/** Temps affiché par une barre : `{ current, total }` en secondes (`m:ss / m:ss`). */
export async function readBarTime(bar) {
  const text = (await bar.locator('.audio-duration').innerText()).trim();
  const [current, total] = text.split('/').map((part) => {
    const match = /(\d+):(\d{2})/.exec(part);
    return match ? Number(match[1]) * 60 + Number(match[2]) : Number.NaN;
  });
  return { current, total, text };
}

export async function isPlaying(bar) {
  return (await bar.getAttribute('class')).split(/\s+/).includes('is-playing');
}

/** Attend l'état de lecture de la barre (`.is-playing`), vrai si atteint avant le délai. */
export async function waitPlaying(page, bar, expected, timeout = 8_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await isPlaying(bar) === expected) return true;
    await page.waitForTimeout(50);
  }
  return false;
}

/** Saut dans la forme d'onde, à `ratio` de sa largeur (même geste qu'un auteur). */
export async function seekBar(bar, ratio) {
  const wave = bar.locator('button.wave');
  const box = await wave.boundingBox();
  await wave.click({ position: { x: Math.max(1, box.width * ratio), y: box.height / 2 } });
}

/** Supprime le fichier source et toute copie gérée du même nom sous `roots` ; rend la liste supprimée. */
// Sous Windows, la sonde ffmpeg (`-i`) et la mesure de niveau lancées à l'import
// tiennent le fichier ouvert quelques centaines de millisecondes : on retente
// l'EBUSY au lieu de supprimer en course avec elles. Le fichier doit bien disparaître.
const REMOVE_OPTIONS = { force: true, maxRetries: 50, retryDelay: 100 };

export function deleteEverywhere(sourcePath, name, roots) {
  const removed = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.isFile() && (entry.name === name || entry.name.endsWith(`__${name}`))) {
        withFileHolders(() => rmSync(path, REMOVE_OPTIONS), [path]);
        removed.push(path);
      }
    }
  };
  for (const root of roots) if (existsSync(root)) walk(root);
  if (existsSync(sourcePath)) {
    withFileHolders(() => rmSync(sourcePath, REMOVE_OPTIONS), [sourcePath]);
    removed.push(sourcePath);
  }
  return removed;
}
