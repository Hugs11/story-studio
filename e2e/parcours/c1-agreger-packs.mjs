// « Agréger des packs » : deux petites archives du corpus fusionnées en
// un projet, généré puis relu (app + STUdio). Annulation dès la collecte :
// rien n'est écrit.
import { copyFileSync, existsSync, readdirSync, readFileSync, renameSync, unlinkSync } from 'node:fs';
import { clearWitness, createTwoTone, isSilent, isTone, witnessAfter } from '../lib/audio-output-helpers.mjs';
import { sessionsDir } from '../lib/c5-helpers.mjs';
import { createHash } from 'node:crypto';
import { extname, join } from 'node:path';
import { launchApp } from '../lib/launch.mjs';
import { createRun } from '../lib/run-context.mjs';
import { closeFunnel, goHome, returnHome } from '../lib/actions.mjs';
import { answerNext } from '../lib/dialogs.mjs';
import { dropFiles } from '../lib/drop.mjs';
import { archivesForRole } from '../lib/corpus.mjs';
import { extractFixtureMedia, synthTone } from '../lib/fixtures.mjs';
import { readbackPack, inventory, inventoryDiff } from '../lib/oracles.mjs';
import { until } from '../lib/c10-helpers.mjs';
import { workshop, fadeFirstBlock, decodedAudioHash, audioWindowRms } from '../lib/workshop.mjs';

import { extractArchive, measureAudio } from '../lib/audio-oracles.mjs';
import { rampCheck, toneTimeline } from '../lib/tone-oracle.mjs';
import { f10PackDurationChecks, F10_FADE_SEC } from '../lib/f10-pack-oracle.mjs';

async function chooseAggregateImage(page, image) {
  await answerNext(page, 'open', image);
  await page.getByRole('button', { name: /Choisir une image/ }).click();
}

async function generateAggregatePack(ctx, page, generateButton, outDir, shot) {
  await answerNext(page, 'open', outDir);
  await generateButton.click();
  const done = await page.getByText('Pack généré', { exact: true }).first()
    .waitFor({ timeout: 300_000 }).then(() => true, () => false);
  await ctx.shot(page, shot);
  const zipName = done ? readdirSync(outDir).find((name) => name.endsWith('.zip')) : null;
  return { done, zip: zipName ? join(outDir, zipName) : null };
}

function measureF10Pack(ctx, zip, validatedAudio) {
  const dir = ctx.dir('f10-pack-extrait');
  const story = extractArchive(zip, dir);
  // src-tauri/src/native_pack/builder/core.rs:53,138-140 : rootAudio est
  // l'audio du stage squareOne.
  // Les noms des écrans importés peuvent être dupliqués : pas de packVerdict().stories.
  const root = story.stageNodes.find(stage => stage.squareOne === true);
  const mp3 = join(dir, 'assets', root.audio);
  const timeline = toneTimeline(mp3, { freqs: [440] });
  const content = timeline.filter(segment => segment.label !== 'silence');
  ctx.check('F10 pack : un seul segment 440 Hz hors silences de bord',
    content.length === 1 && content[0].label === '440', { mp3, timeline });
  const measured = measureAudio(mp3, join(dir, 'racine'));
  const start = measured.leading;
  const ramp = rampCheck(mp3, start, start + 0.8, 'up');
  ctx.check('F10 pack : fondu d’entrée présent après le silence de bord', ramp.ok, { start, ramp });
  const original = join(ctx.dir('f10'), 'agregateur.wav');
  const counter = rampCheck(original, start, start + 0.8, 'up');
  ctx.check('F10 pack : la contre-épreuve sans fondu est refusée', !counter.ok, { original, start, counter });
  const validated = measureAudio(validatedAudio, join(dir, 'flac-valide'));
  // Le seuil RMS adaptatif peut rogner la partie faible du fondu d'entrée.
  // f10-pack-oracle.mjs cite le seuil, la durée et la loi du fondu : borne
  // de repli FLAC − fondu, plutôt qu'une durée totale supposée inchangée.
  const durationChecks = f10PackDurationChecks(measured, validated);
  const details = { measured, validated, minContent: validated.duration - F10_FADE_SEC, maxContent: validated.duration + 0.05 };
  ctx.check('F10 pack : silence de début à 0,4 s ±0,05 s', durationChecks.leading, details);
  ctx.check('F10 pack : silence de fin à 0,4 s ±0,05 s', durationChecks.trailing, details);
  ctx.check('F10 pack : contenu borné par le FLAC validé et son fondu', durationChecks.content, details);
}

async function previewAggregate(ctx, page) {
  const { path } = createTwoTone(ctx.dir('ecoute'), 'menu');
  await answerNext(page, 'open', path);
  await page.getByRole('button', { name: /Choisir un audio/ }).click();
  const play = page.locator('.aggregate-play-btn');
  async function listen(hz) {
    await play.click();
    await page.locator('.aggregate-play-btn[aria-label*="pause"]').waitFor({ timeout: 5000 });
    await page.waitForTimeout(300);
    await clearWitness(page);
    const sound = await witnessAfter(page, 600);
    ctx.check(`agrégateur : ${hz} Hz`, isTone(sound, hz), { sound });
  }
  await listen(440);
  await page.waitForTimeout(3400);
  await play.click();
  await page.waitForTimeout(200);
  await clearWitness(page);
  const quiet = await witnessAfter(page, 500);
  ctx.check('agrégateur : pause et silence', await play.getAttribute('aria-label') === 'Lire l’audio' && isSilent(quiet), { quiet });
  await listen(880);
  await ctx.shot(page, 'reprise-agregateur');
  await page.locator('.aggregate-play-btn[aria-label="Lire l’audio"]').waitFor({ timeout: 5000 });
  await clearWitness(page);
  const end = await witnessAfter(page, 500);
  ctx.check('agrégateur : fin naturelle au repos', isSilent(end), { end });

  // Le choix seul ne crée pas de session. Ouvrir puis quitter l’atelier sans modifier.
  const sessions = () => existsSync(sessionsDir()) ? readdirSync(sessionsDir()) : [];
  const before = sessions();
  await page.getByRole('button', { name: 'Édition audio', exact: true }).click();
  const ws = workshop(page);
  await ws.waitFor();
  const added = sessions().filter(name => !before.includes(name));
  ctx.check('agrégateur : session créée', added.length === 1, { added });
  await ws.getByRole('button', { name: 'Fermer', exact: true }).click();
  await ws.waitFor({ state: 'hidden' });
  await listen(440);
  const replacement = synthTone(ctx.dir('ecoute'), 'autre.wav', 660, 8);
  await answerNext(page, 'open', replacement);
  await page.getByRole('button', { name: /Choisir un audio/ }).click();
  await page.waitForTimeout(200);
  await clearWitness(page);
  const changed = await witnessAfter(page, 500);
  ctx.check('agrégateur : changer de fichier coupe le précédent', isSilent(changed)
    && await play.getAttribute('aria-label') === 'Lire l’audio', { changed });
  await listen(660);
  await closeFunnel(page);
  await page.locator('.funnel-head-title').waitFor({ state: 'detached', timeout: 15000 });
  renameSync(replacement, replacement + '.old');
  unlinkSync(replacement + '.old');
  await clearWitness(page);
  const closed = await witnessAfter(page, 600);
  ctx.check('agrégateur : fermeture, renommage, suppression et silence', isSilent(closed), { closed });
  const removed = await until(page, 'suppression session', () => added.every(name => !sessions().includes(name)), 5000).catch(() => false);
  ctx.check('agrégateur : session supprimée', added.length === 1 && removed, { added });
}

async function workshopF10(ctx, page) {
  // Un son assez long pour sélectionner son bloc même à l’étendue minimale de 60 s de l’atelier.
  const audio = synthTone(ctx.dir('f10'), 'agregateur.wav', 440, 4);
  await answerNext(page, 'open', audio);
  await page.getByRole('button', { name: /Choisir un audio/ }).click();
  const originalHash = createHash('sha256').update(readFileSync(audio)).digest('hex');
  const originalSound = decodedAudioHash(audio);
  const edit = page.getByRole('button', { name: 'Édition audio', exact: true });
  await edit.click();
  const ws = workshop(page);
  await ws.waitFor({ timeout: 30_000 });
  await fadeFirstBlock(page);
  // Le premier Échap retire la sélection, le second demande la fermeture (AudioWorkshop.close).
  await page.keyboard.press('Escape');
  await until(page, 'F10 sélection retirée', () => ws.getByRole('button', { name: 'Fondu d’entrée', exact: true }).isDisabled());
  await page.keyboard.press('Escape');
  const discard = ws.getByRole('button', { name: 'Fermer quand même', exact: true });
  ctx.check('F10 : Échap sur un montage modifié demande confirmation', await discard.waitFor({ timeout: 5_000 }).then(() => true, () => false));
  await ws.getByRole('button', { name: 'Continuer', exact: true }).click();
  ctx.check('F10 : refuser l’abandon garde atelier et agrégateur ouverts', await ws.isVisible() && await page.locator('.aggregate-audio-card').isVisible());
  const validate = ws.getByRole('button', { name: 'Valider', exact: true });
  await until(page, 'F10 montage prêt', async () => !await validate.isDisabled(), 60_000);
  await validate.click();
  await ws.waitFor({ state: 'hidden', timeout: 60_000 });
  const path = await page.locator('.aggregate-audio-card .aggregate-selected-file').getAttribute('title');
  ctx.check('F10 : Valider affecte un nouveau fichier existant', path !== audio && !!path && existsSync(path), { path });
  const rendered = decodedAudioHash(path);
  ctx.check('F10 : le son validé diffère du son initial', rendered !== originalSound);
  const measured = measureAudio(path, join(ctx.dir('f10'), 'fondu'));
  const beginning = audioWindowRms(path, 0, 0.1);
  const middle = audioWindowRms(path, 2, 0.1);
  ctx.check('F10 : durée 4 s et fondu audible au début', Math.abs(measured.duration - 4) <= 0.1
    && middle > 0 && beginning < middle / 2, { measured, beginning, middle });
  ctx.check('F10 : l’original est intact', createHash('sha256').update(readFileSync(audio)).digest('hex') === originalHash);

  await edit.click();
  await ws.waitFor({ timeout: 30_000 });
  await until(page, 'F10 recette rouverte', async () => !await validate.isDisabled(), 60_000);
  await ctx.shot(page, 'f10-recette-rouverte');
  await validate.click();
  await ws.waitFor({ state: 'hidden', timeout: 60_000 });
  const reopened = await page.locator('.aggregate-audio-card .aggregate-selected-file').getAttribute('title');
  ctx.check('F10 : rouvrir puis valider restitue le même son, sans doubler le fondu', decodedAudioHash(reopened) === rendered, { path, reopened });
}

export async function run() {
  const ctx = createRun('c1-agreger-packs');
  const workspaceDir = ctx.dir('workspace');
  const app = await launchApp({ runDir: ctx.runDir, fresh: true, workspaceDir });
  const { page, events } = app;
  const allFaults = [];
  try {
    const [sourceA, sourceB] = archivesForRole('aggregatable', { count: 2 });
    const packA = join(ctx.dir('entrées'), `pack-a${extname(sourceA)}`);
    const packB = join(ctx.dir('entrées'), `pack-b${extname(sourceB)}`);
    copyFileSync(sourceA, packA);
    copyFileSync(sourceB, packB);
    const { image, audio } = extractFixtureMedia(ctx.dir('médias'));

    // --- Annulation dès la collecte : rien n'est écrit. ---
    events.setStep('annulation');
    await goHome(page);
    const beforeCancel = inventory(workspaceDir);
    await page.getByText('Agréger des packs', { exact: true }).click();
    await page.waitForTimeout(500);
    const closed = await closeFunnel(page);
    await goHome(page);
    const afterCancel = inventory(workspaceDir);
    ctx.check('annuler dès la collecte ferme le funnel', closed);
    ctx.check('annuler dès la collecte ne laisse rien dans le workspace', inventoryDiff(beforeCancel, afterCancel).added.length === 0, {
      diff: inventoryDiff(beforeCancel, afterCancel),
    });

    // --- Le funnel aboutit à un projet agrégé, généré et relu. ---
    events.setStep('collecte');
    await page.getByText('Agréger des packs', { exact: true }).click();
    await dropFiles(page, '[data-funnel-drop]', [packA, packB]);
    const listed = await page.getByText(/2 packs? · /).first()
      .waitFor({ timeout: 60_000 }).then(() => true, () => false);
    await ctx.shot(page, 'packs-choisis');
    ctx.check('les 2 archives déposées apparaissent dans la liste', listed);
    const sizes = await page.locator('.aggregate-pack-meta').allTextContents();
    const total = await page.locator('.aggregate-pack-list-foot > span').last().textContent();
    const hasSize = text => /\d+(?:[.,]\d+)?\s*(?:Ko|Mo)/i.test(text ?? '');
    ctx.check('la taille des 2 packs et du total est affichée', sizes.length === 2 && sizes.every(hasSize) && hasSize(total), { sizes, total });

    const continuer = page.locator('.funnel-foot .funnel-btn-primary');

    events.setStep('audio');
    await continuer.click(); // Packs -> Audio
    await answerNext(page, 'open', audio);
    await page.getByRole('button', { name: /Choisir un audio/ }).click();
    await page.waitForTimeout(500);

    events.setStep('image');
    await continuer.click(); // étape Audio → Image
    await chooseAggregateImage(page, image);
    await page.waitForTimeout(500);

    events.setStep('metadonnees');
    await continuer.click(); // étape Image → Métadonnées (actions fixes dans la fiche intégrée)
    // Chunk lazy (React.lazy) chargé à froid par Vite dev à la première ouverture :
    // laisser large avant de conclure que l'étape ne se charge pas.
    const generateButton = page.locator('.pack-meta-footer').getByRole('button', { name: 'Générer le pack', exact: true });
    const metadataReady = await generateButton.waitFor({ timeout: 60_000 }).then(() => true, () => false);
    await ctx.shot(page, 'metadonnees');
    ctx.check('l’étape Métadonnées (PackNameModal embarqué) se charge', metadataReady);

    events.setStep('generation');
    const outDir = ctx.dir('sortie');
    let zip = null;
    let done = false;
    if (metadataReady) {
      ({ done, zip } = await generateAggregatePack(ctx, page, generateButton, outDir, 'apres-generation'));
    }
    ctx.check('le pack agrégé est généré', metadataReady ? Boolean(zip) : null, { done, outDirListing: existsSync(outDir) ? readdirSync(outDir) : [] });
    ctx.check('aucune erreur console pendant l’agrégation', events.faults().length === 0, { faults: events.faults() });

    if (zip) {
      const readback = await readbackPack(page, zip, ctx.dir('studio'));
      ctx.check('le pack agrégé est relu par l’app et accepté par STUdio', readback.ok, { readback });
    }

    // --- Le même brouillon peut être poursuivi dans l’éditeur par menus. ---
    events.setStep('editeur');
    await closeFunnel(page);
    // Attendre que l'assistant précédent soit vraiment fermé : son titre porte le même texte que la tuile.
    await page.locator('.funnel-head-title').waitFor({ state: 'detached', timeout: 15_000 });
    await goHome(page);
    await page.getByText('Agréger des packs', { exact: true }).click();
    await dropFiles(page, '[data-funnel-drop]', [packA, packB]);
    await page.getByText(/2 packs? · /).first().waitFor({ timeout: 60_000 });
    await continuer.click();
    await answerNext(page, 'open', audio);
    await page.getByRole('button', { name: /Choisir un audio/ }).click();
    await continuer.click();
    await chooseAggregateImage(page, image);
    await page.getByRole('button', { name: 'Poursuivre dans l’éditeur par menus', exact: true }).click();
    await page.locator('[data-toolbar-id="project-menu"]').waitFor({ timeout: 60_000 });
    await ctx.shot(page, 'editeur-par-menus');
    await returnHome(page);

    // Extension isolée après tous les oracles du funnel d’origine.
    events.setStep('ecoute-agregateur');
    await page.getByText('Agréger des packs', { exact: true }).click();
    await dropFiles(page, '[data-funnel-drop]', [packA, packB]);
    await page.getByText(/2 packs? · /).first().waitFor({ timeout: 60_000 });
    await continuer.click();
    await previewAggregate(ctx, page);
    await goHome(page);
    events.setStep('atelier-f10');
    try {
      await page.getByText('Agréger des packs', { exact: true }).click();
      await dropFiles(page, '[data-funnel-drop]', [packA, packB]);
      await page.getByText(/2 packs? · /).first().waitFor({ timeout: 60_000 });
      await continuer.click();
      await workshopF10(ctx, page);

      events.setStep('atelier-f10-pack');
      const validatedAudio = await page.locator('.aggregate-audio-card .aggregate-selected-file').getAttribute('title');
      await continuer.click(); // Audio validé → Image
      await chooseAggregateImage(page, image);
      await continuer.click(); // Image → Métadonnées
      await generateButton.waitFor({ timeout: 60_000 });
      const f10OutDir = ctx.dir('sortie-f10');
      const generated = await generateAggregatePack(ctx, page, generateButton, f10OutDir, 'f10-apres-generation');
      ctx.check('F10 pack : le pack agrégé est généré avec le son validé', Boolean(generated.zip), {
        done: generated.done, outDirListing: readdirSync(f10OutDir), validatedAudio,
      });
      if (generated.zip) {
        const readback = await readbackPack(page, generated.zip, ctx.dir('studio-f10'));
        ctx.check('F10 pack : relu par l’app et accepté par STUdio', readback.ok, { readback });
        measureF10Pack(ctx, generated.zip, validatedAudio);
      }
    } catch (error) {
      ctx.check('atelier-f10 terminé sans interruption', false, { error: String(error.stack || error) });
    }
  } catch (error) {
    ctx.check(`parcours interrompu : ${error.message}`, false);
  } finally {
    allFaults.push(...events.faults());
    ctx.check('aucune erreur console ni exception sur tout le parcours', allFaults.length === 0, { faults: allFaults });
    const stop = await app.stop();
    ctx.check('rien d’écrit dans le vrai workspace', stop.polluted.length === 0, { polluted: stop.polluted });
  }
  return ctx.finish();
}
