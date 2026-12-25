// Écoute de la recette dans l'atelier audio : navette J/K/L, pré-écoute des flèches, indicateur.
// Source : un son à deux tons (440 Hz de 0 à 4 s, 880 Hz de 4 à 8 s) : le sens de lecture, la vitesse et la
// position s'entendent au ton, lu à la sortie témoin du moteur (`clearWitness` juste avant chaque geste,
// `witnessAfter`). Remplace la couverture de la navette de l'éditeur 0.9.13, qui n'en avait aucune.
// Usage : node e2e/run.mjs c14-atelier-navette   (une seule instance, écran 1, hors des mesures de temps ; ~3 à 4 min)
// Relance isolée : ajouter navette ou fermeture-navette.
//
// Preuves 0.9.13 : `useShuttlePlayback.js` (`bumpShuttle`, `nudgeWithScrub`, `stopShuttle`) @5948eb8f.
import { existsSync, renameSync } from 'node:fs';
import { launchApp } from '../lib/launch.mjs';
import { createRun } from '../lib/run-context.mjs';
import { fileHolders, isLockError } from '../lib/file-holders.mjs';
import { newProject, returnHome } from '../lib/actions.mjs';
import { dropOnTree } from '../lib/c2-helpers.mjs';
import { clearWitness, witnessAfter, witnessSummary, createTone, createTwoTone, isTone, isSilent } from '../lib/audio-output-helpers.mjs';
import { workshop, sourcePanel, sourceWave, ipcPosition, firstPrelisten } from '../lib/workshop.mjs';

const LABEL = 'Ouvrir dans l’atelier audio…';
const STEM = 'source-navette';
const LONG_STEM = 'source-longue';
const TOTAL = 8;

const timeCell = (page) => sourcePanel(page).locator('.tr .tcode');
const indicator = (page) => sourcePanel(page).locator('.aw-shuttle');
const playButton = (page) => sourcePanel(page).getByRole('button', { name: /^Lecture \/ pause(?: \(.+\))?$/ });

// L’IPC n’émet pas de commande à l’arrivée au début et ne décrit pas la dérive
// après K : observation DOM invisible autorisée, arrondie à l’échantillon.
async function readTime(page) {
  const value = await timeCell(page).getAttribute('data-time');
  if (value === null || !Number.isFinite(Number(value))) throw new Error('Position source précise absente du DOM');
  return Math.round(Number(value) * 44100) / 44100;
}

async function isPlayingNow(page) {
  return (await playButton(page).getAttribute('aria-pressed')) === 'true';
}

/** Attend que le texte de l'indicateur satisfasse `test` (null = absent). */
async function waitIndicator(page, test, timeout = 1_500) {
  const deadline = Date.now() + timeout;
  let last = null;
  while (Date.now() < deadline) {
    last = await indicator(page).count() ? (await indicator(page).first().innerText()).trim() : null;
    if (test(last)) return { ok: true, text: last };
    await page.waitForTimeout(40);
  }
  return { ok: false, text: last };
}

async function clickWave(page, seconds) {
  const wave = sourceWave(page);
  const box = await wave.boundingBox();
  await wave.click({ position: { x: Math.max(1, box.width * seconds / TOTAL), y: box.height / 2 } });
  await page.waitForTimeout(200);
}

async function waitExact(ctx, page, label, timeout = 120_000) {
  const ws = workshop(page);
  await ws.waitFor({ timeout: 30_000 });
  await sourceWave(page).waitFor({ timeout: 60_000 });
  const exact = await page.waitForFunction(
    () => document.querySelector('.audio-workshop .src-sec')?.getAttribute('data-listen') === 'exact',
    null,
    { timeout },
  ).then(() => true, () => false);
  ctx.check(`${label} : l'écoute passe à la source exacte (data-listen="exact")`, exact);
  return ws;
}

async function openFromTreeMenu(page, storyNode) {
  await storyNode.click({ button: 'right' });
  const menu = page.locator('.ctx-menu');
  await menu.waitFor({ timeout: 5_000 });
  await menu.getByRole('menuitem', { name: LABEL, exact: true }).click();
}

async function openWorkshopOn(ctx, page, source, label, { timeout } = {}) {
  await newProject(page, 'pack');
  await dropOnTree(page, source.path);
  const storyNode = page.locator('[data-media-node-type="story"]').first();
  await storyNode.waitFor({ timeout: 30_000 });
  await openFromTreeMenu(page, storyNode);
  return waitExact(ctx, page, label, timeout);
}

/** Entre `low` et `high` trames non nulles (en secondes de son) à la fréquence `hz` : la pré-écoute de 60 ms. */
function isPrelisten(summary, hz, low = 0.04, high = 0.12) {
  if (!summary?.sampleRate) return false;
  const seconds = summary.nonZeroFrames / summary.sampleRate;
  return seconds >= low && seconds <= high && Math.abs(summary.dominantHz - hz) <= hz * 0.08;
}

// -- Étapes --------------------------------------------------------------------------------------

async function shuttle(ctx, page, events, source) {
  await openWorkshopOn(ctx, page, source, 'atelier');
  await ctx.shot(page, 'atelier-exact');

  // 2. Espace depuis 0 : 440 Hz, temps croissant ; Espace : silence.
  await clearWitness(page);
  await page.keyboard.press(' ');
  await page.waitForTimeout(400);
  await clearWitness(page);
  const t1 = await readTime(page);
  const playing = await witnessAfter(page, 600);
  const t2 = await readTime(page);
  ctx.check('Espace depuis 0 : 440 Hz au témoin', isTone(playing, 440, { windowMs: 600 }), { playing });
  ctx.check('Espace : le temps croît', t2 > t1, { t1, t2 });
  await page.keyboard.press(' ');
  await page.waitForTimeout(300);
  await clearWitness(page);
  ctx.check('Espace : silence', isSilent(await witnessAfter(page, 500)));

  // 3. Aiguille à ≈ 6 s, J : 880 Hz, temps décroissant, puis 440 Hz après ≈ 2,5 s (arrière réel).
  await clickWave(page, 6);
  const start = await readTime(page);
  ctx.check('aiguille à ≈ 6 s', Math.abs(start - 6) < 0.3, { start });
  await clearWitness(page);
  await page.keyboard.press('j');
  await page.waitForTimeout(400);
  const reverseA = await readTime(page);
  await clearWitness(page);
  const reverseTone = await witnessAfter(page, 500);
  const reverseB = await readTime(page);
  ctx.check('J : 880 Hz au témoin', isTone(reverseTone, 880, { windowMs: 500 }), { reverseTone });
  ctx.check('J : le temps décroît', reverseB < reverseA && reverseA < start, { start, reverseA, reverseB });
  const reverseLabel = await waitIndicator(page, (text) => /Arrière ×1/.test(text ?? ''));
  ctx.check('J : indicateur « Arrière ×1 »', reverseLabel.ok, reverseLabel);
  await page.waitForTimeout(1_700);
  await clearWitness(page);
  const lowTone = await witnessAfter(page, 400);
  const lowTime = await readTime(page);
  ctx.check('J : après ≈ 2,5 s le ton est 440 Hz (arrière réel)', isTone(lowTone, 440, { windowMs: 400 }), { lowTone, lowTime });

  // 5. K : silence, temps figé, indicateur absent.
  await page.keyboard.press('k');
  await page.waitForTimeout(300);
  const frozenA = await readTime(page);
  await clearWitness(page);
  const quiet = await witnessAfter(page, 500);
  const frozenB = await readTime(page);
  ctx.check('K : silence', isSilent(quiet), { quiet });
  ctx.check('K : temps figé', frozenA === frozenB, { frozenA, frozenB });
  ctx.check('K : indicateur absent', (await indicator(page).count()) === 0);

  // 4. J ×1 puis ×2 : dominante ≈ 2 × le ton de la zone ; L : avant ×1, indicateur absent.
  await clickWave(page, 7.5);
  await page.keyboard.press('j');
  await page.waitForTimeout(150);
  await page.keyboard.press('j');
  await page.waitForTimeout(250);
  await clearWitness(page);
  const doubled = await witnessAfter(page, 450);
  ctx.check('J puis J : arrière ×2, ton 1760 Hz (2 × 880)', isTone(doubled, 1760, { windowMs: 450 }), { doubled });
  const label2 = await waitIndicator(page, (text) => /Arrière ×2/.test(text ?? ''));
  ctx.check('J puis J : indicateur « Arrière ×2 »', label2.ok, label2);
  await page.keyboard.press('l');
  const forward = await waitIndicator(page, (text) => text === null);
  ctx.check('L après J : avant ×1, indicateur absent', forward.ok && await isPlayingNow(page), forward);
  await page.keyboard.press('k');
  await page.waitForTimeout(200);

  // L ×5 depuis ≈ 0,5 s : vitesse plafonnée à ×8.
  await clickWave(page, 0.5);
  for (let press = 0; press < 5; press += 1) {
    await page.keyboard.press('l');
    await page.waitForTimeout(100);
  }
  const capped = await waitIndicator(page, (text) => /Avant ×8/.test(text ?? ''), 1_000);
  ctx.check('5 × L : indicateur plafonné à « Avant ×8 »', capped.ok, capped);
  await page.keyboard.press('k');
  await page.waitForTimeout(300);

  // 6. Arrière jusqu'au début : 0:00.00, silence, pas d'état de fin.
  await clickWave(page, 1.5);
  await page.keyboard.press('j');
  await page.waitForTimeout(2_800);
  const atStart = await readTime(page);
  await clearWitness(page);
  const atStartQuiet = await witnessAfter(page, 400);
  ctx.check('arrière jusqu\'au début : temps 00:00.00', atStart <= 0.02, { atStart });
  ctx.check('arrière jusqu\'au début : silence', isSilent(atStartQuiet), { atStartQuiet });
  ctx.check('arrière jusqu\'au début : lecture arrêtée, aucune erreur', !await isPlayingNow(page) && await workshop(page).locator('.aw-error').count() === 0);

  // 7. Flèches en pause : ±50 ms, pré-écoute de 60 ms à 880 Hz, puis silence, aiguille revenue au point.
  for (const [key, delta, label] of [['ArrowRight', 0.05, '→'], ['ArrowLeft', -0.05, '←']]) {
    if (key === 'ArrowRight') await clickWave(page, 5);
    const before = ipcPosition(events.ipc());
    await clearWitness(page);
    const ipcStart = events.ipc().length;
    await page.keyboard.press(key);
    const prelisten = await witnessAfter(page, 500);
    const range = firstPrelisten(events.ipc().slice(ipcStart));
    const after = range.time;
    ctx.check(`${label} : temps = ${delta > 0 ? '+' : '-'}0,05 s`, Math.abs(after - (before + delta)) <= 0.015, { before, after });
    ctx.check(`${label} : pré-écoute de 60 ms à 880 Hz`, isPrelisten(prelisten, 880), { prelisten });
    await clearWitness(page);
    ctx.check(`${label} : silence ensuite, aiguille revenue au point`, isSilent(await witnessAfter(page, 400)) && range.returnTo === 'start' && Math.abs(await readTime(page) - after) <= 0.015);
  }

  // 8. → pendant une lecture : lecture arrêtée, pré-écoute, temps au point déplacé.
  await clickWave(page, 5);
  await page.keyboard.press(' ');
  await page.waitForTimeout(400);
  const running = await readTime(page);
  await clearWitness(page);
  const runningIpcStart = events.ipc().length;
  await page.keyboard.press('ArrowRight');
  const mixed = await witnessAfter(page, 800);
  const stopped = firstPrelisten(events.ipc().slice(runningIpcStart)).time;
  ctx.check('→ pendant une lecture : la lecture est arrêtée', !await isPlayingNow(page));
  // La fenêtre du témoin s'ouvre avant l'arrêt effectif : elle garde la queue (≈ 15 ms, même ton 880 Hz) de la
  // lecture interrompue, puis un silence, puis la pré-écoute. La fréquence dominante du témoin compte les
  // franchissements de zéro sur tout l'intervalle, silence compris : on la ramène aux seules trames sonores.
  const spanFrames = (mixed.lastNonZeroFrame ?? -1) + 1;
  const toneHz = mixed.nonZeroFrames > 0 && spanFrames > 0 ? mixed.dominantHz * spanFrames / mixed.nonZeroFrames : NaN;
  const closeTo880 = (hz) => Number.isFinite(hz) && Math.abs(hz - 880) <= 880 * 0.08;
  ctx.check('→ pendant une lecture : pré-écoute brève à 880 Hz',
    mixed.nonZeroFrames >= 0.05 * mixed.sampleRate && mixed.nonZeroFrames / mixed.sampleRate <= 0.25
      && (closeTo880(mixed.dominantHz) || closeTo880(toneHz)), { mixed, toneHz });
  ctx.check('→ pendant une lecture : temps au point déplacé (≈ position + 0,05 s)', stopped > running && stopped < running + 0.4, { running, stopped });
  await clearWitness(page);
  ctx.check('→ pendant une lecture : silence ensuite', isSilent(await witnessAfter(page, 400)));
}

// 9. Fermer pendant une navette : silence immédiat, source renommable aussitôt (critère Windows : sans réessai).
async function closeDuringShuttle(ctx, page, source) {
  const ws = await openWorkshopOn(ctx, page, source, 'source longue', { timeout: 240_000 });
  const opened = await sourcePanel(page).locator('.zh .zn').getAttribute('title');
  ctx.check('source longue : chemin de la source lu dans l\'en-tête', !!opened && existsSync(opened), { opened });
  await page.keyboard.press('l');
  await page.waitForTimeout(800);
  await clearWitness(page);
  const playing = await witnessAfter(page, 500);
  ctx.check('source longue : la navette sonne (440 Hz)', isTone(playing, 440, { windowMs: 500 }), { playing });
  await ws.getByRole('button', { name: 'Fermer', exact: true }).click();
  ctx.check('fermeture pendant la navette : l\'atelier se ferme', await ws.waitFor({ state: 'hidden', timeout: 30_000 }).then(() => true, () => false));
  // Critère du plan : le moteur libère la source sous 300 ms (ffmpeg arrêté, sortie attendue) ; un seul essai ensuite.
  await page.waitForTimeout(300);
  const moved = `${opened}.deplace`;
  let renamed = false;
  let restored = false;
  let failure = null;
  let holders;
  try {
    renameSync(opened, moved);
    renamed = true;
    renameSync(moved, opened);
    restored = true;
  } catch (error) {
    failure = String(error);
    if (isLockError(error)) holders = fileHolders([error.path, error.dest].filter(Boolean));
  }
  ctx.check('fermeture pendant la navette : la source se renomme aussitôt, puis revient', renamed && restored, { failure, ...(holders == null ? {} : { holders }) });
  await clearWitness(page);
  const silence = await witnessAfter(page, 300);
  ctx.check('fermeture pendant la navette : silence', isSilent(silence), { silence });
}

export async function run(args = []) {
  const names = ['navette', 'fermeture-navette'];
  if (args.some(name => !names.includes(name))) throw new Error(`Étape inconnue ; choix : ${names.join(', ')}`);
  const ctx = createRun('c14-atelier-navette');
  let app;
  try {
    const dir = ctx.dir('sources');
    const source = createTwoTone(dir, STEM);
    // Plus de 20 min : la copie de travail est encore en cours à la fermeture.
    const long = !args.length || args.includes('fermeture-navette') ? createTone(dir, LONG_STEM, 440, 1500) : null;
    const workspace = ctx.dir('workspace');
    app = await launchApp({ runDir: ctx.runDir, fresh: true, workspaceDir: workspace });
    const { page, events } = app;
    if (!args.length || args.includes('navette')) {
      events.setStep('navette');
      await shuttle(ctx, page, events, source);
      await ctx.shot(page, 'apres-navette');
      // Fermer l'atelier avant de changer de projet.
      await workshop(page).getByRole('button', { name: 'Fermer', exact: true }).click();
      await workshop(page).waitFor({ state: 'hidden', timeout: 30_000 });
      await returnHome(page);
    }
    if (!args.length || args.includes('fermeture-navette')) {
      events.setStep('fermeture-navette');
      await closeDuringShuttle(ctx, page, long);
    }
    ctx.check('aucune exception console', events.faults().length === 0, { faults: events.faults() });
    await witnessSummary(page, true);
  } catch (error) {
    ctx.check('parcours terminé sans interruption', false, { error: String(error.stack || error) });
    if (app) await ctx.shot(app.page, 'interruption').catch(() => {});
  } finally {
    if (app) {
      const stopped = await app.stop();
      ctx.check('workspace personnel intact', stopped.polluted.length === 0, { polluted: stopped.polluted });
    }
  }
  return ctx.finish();
}
