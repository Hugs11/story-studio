// Sélecteurs lus dans SourcePanel, TimelinePanel et AudioWorkshop : les deux zones ont leur transport.
import { until, settledGesture } from './c10-helpers.mjs';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mediaTool } from './media-tools.mjs';

export { openFromLibrary, saveAsNewSound, reopenFromSource, parseSharedCount, parseCreatedNotice } from './workshop-library.mjs';

export {
  nudgePlan, timelineGeometry, gainDragY, openFromField, waitMontageReady, activateZone,
  openInSource, setMarks, pose, seekMontage, splitAt, clickBlock, deleteSelected,
  closeNextGap, crossfadeSelected, blockGain, validate, closeDiscard,
} from './workshop-field.mjs';

export const workshop = page => page.locator('.audio-workshop');
export const sourcePanel = page => workshop(page).locator('.src-sec');
export const sourceWave = page => sourcePanel(page).locator('.aw-src-wave');
export const montagePanel = page => workshop(page).locator('.tl-sec');

// formatClock / formatSpan : m:ss,d en français ; l'ancien affichage avait des centièmes.
export function clockSeconds(text) {
  return [...text.matchAll(/(\d+):(\d{2})(?:[,.](\d+))?/g)]
    .map((match) => Number(match[1]) * 60 + Number(match[2]) + Number(`0.${match[3] || 0}`));
}

// Comparaison indépendante des conteneurs et de leurs métadonnées, pour les nouvelles étapes F10.
export function decodedAudioHash(path) {
  const result = spawnSync(mediaTool('ffmpeg'), ['-v', 'error', '-i', path, '-ac', '1', '-ar', '44100', '-f', 's16le', '-'], { maxBuffer: 64 * 1024 * 1024 });
  if (result.status !== 0 || !result.stdout.length) throw new Error(`Décodage impossible : ${path} (${result.error || result.stderr})`);
  return createHash('sha256').update(result.stdout).digest('hex');
}

export function audioWindowRms(path, start, duration) {
  const result = spawnSync(mediaTool('ffmpeg'), ['-v', 'error', '-i', path, '-ss', String(start), '-t', String(duration), '-ac', '1', '-ar', '44100', '-f', 'f32le', '-']);
  if (result.status !== 0 || !result.stdout.length) throw new Error(`Fenêtre audio absente : ${path}`);
  let squares = 0;
  for (let offset = 0; offset < result.stdout.length; offset += 4) squares += result.stdout.readFloatLE(offset) ** 2;
  return Math.sqrt(squares / (result.stdout.length / 4));
}

// Positions commandées au moteur, en trames de ligne de temps à 44 100 Hz
// (positionClock.js). Aucune valeur issue du texte formaté au dixième.
export function ipcPosition(entries) {
  for (const entry of entries.toReversed()) {
    const frame = entry.cmd === 'audio_output_seek' ? entry.body?.frame
      : entry.cmd === 'audio_output_play_range' ? entry.body?.fromFrame : null;
    if (Number.isSafeInteger(frame) && frame >= 0) return frame / 44100;
  }
  throw new Error('Position source absente du journal IPC (seek / play_range).');
}

export function firstPrelisten(entries) {
  const entry = entries.find(entry => entry.cmd === 'audio_output_play_range');
  if (!entry || !Number.isSafeInteger(entry.body?.fromFrame) || !Number.isSafeInteger(entry.body?.toFrame)) {
    throw new Error('Pré-écoute absente du journal IPC (play_range).');
  }
  return { ...entry.body, time: entry.body.fromFrame / 44100 };
}

export async function fadeFirstBlock(page, fade = 'in') {
  const montage = montagePanel(page);
  await montage.locator('.aw-tl-wave').waitFor({ timeout: 60_000 });
  await until(page, 'montage chargé', async () => !await montage.locator('.aw-wave-note').count(), 60_000);
  // Première piste : règle de 26 px (workshopTimeline.js), puis corps du bloc.
  // Hauteur minimale 32 px (workshopSizes.js / workshopTimeline.js) : y=42 reste dans la piste.
  await montage.locator('.aw-tl-wave').click({ position: { x: 30, y: 42 } });
  const button = montage.getByRole('button', { name: fade === 'in' ? 'Fondu d’entrée' : 'Fondu de sortie', exact: true });
  await until(page, 'bloc sélectionné', async () => !await button.isDisabled());
  await settledGesture(page, () => button.click());
}
