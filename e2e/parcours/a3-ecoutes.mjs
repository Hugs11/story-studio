// node e2e/run.mjs a3-ecoutes <file|7z|lunii|molette|bips> --fresh
import { unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { createRun } from '../lib/run-context.mjs';
import { parseStepArgs, runSteps } from '../lib/steps.mjs';
import { launchApp } from '../lib/launch.mjs';
import { enterGeneration, generatePack, newProject } from '../lib/actions.mjs';
import { answerNext, dialogLog } from '../lib/dialogs.mjs';
import { dropOnTree, editorCard, treeNodeAction, pickAudioField, pickImageField, saveProjectAs, setPackTitle } from '../lib/c2-helpers.mjs';
import { synthImage } from '../lib/fixtures.mjs';
import { invokeTauri } from '../lib/oracles.mjs';
import { archivesForRole } from '../lib/corpus.mjs';
import { reducedEntries } from '../lib/reduced-corpus.mjs';
import { closeSimulator, waitForSimulator, simulatorClosed, launchSimulatorFromToolbar } from '../lib/simulator.mjs';
import { runPiperGenerate } from '../lib/c5-helpers.mjs';
import { ipcErrors } from '../lib/c4-helpers.mjs';
import { clearWitness, createTone, createTwoTone, isSilent, isTone, witnessAfter, waitPlaying } from '../lib/audio-output-helpers.mjs';

async function sound(ctx, page, label, hz) {
  await page.waitForTimeout(300);
  await clearWitness(page);
  const output = await witnessAfter(page, 600);
  // Sinus FFmpeg à 1/8 de pleine échelle : RMS 0,0884. Deux tons simultanés
  // de même amplitude donneraient 0,125 même si la dominante était la bonne.
  ctx.check(label, hz ? isTone(output, hz) && Math.abs(output.rms - 0.0884) < 0.01 : isSilent(output), { output });
}

async function file(ctx, page, events) {
  const dir = ctx.dir('tons');
  const a = createTone(dir, 'resultat-A', 660);
  const b = createTwoTone(dir, 'resultat-B');
  await newProject(page, 'pack');
  // Seule la synthèse est simulée. La modale, les jobs et le lecteur restent ceux de l'app.
  await page.evaluate(paths => {
    const fetch = window.fetch.bind(window);
    window.fetch = async (input, options) => {
      const command = String(input?.url || input).split('/').pop();
      if (command !== 'piper_ensure_voice' && command !== 'piper_generate_audio') return fetch(input, options);
      return new Response(JSON.stringify(command === 'piper_generate_audio' ? paths.shift() : null), {
        headers: { 'Content-Type': 'application/json', 'Tauri-Response': 'ok' },
      });
    };
  }, [a.path, b.path]);
  for (const text of ['Premier résultat', 'Second résultat']) {
    const result = await runPiperGenerate(page, { text, timeout: 10000 });
    if (!result.ok) throw Error(JSON.stringify(result));
  }
  // La génération vise la carte sélectionnée. Créer le récit indépendant ensuite.
  await dropOnTree(page, createTone(dir, 'champ', 330).path);
  const bar = editorCard(page, "L'histoire").locator('.audio-bar').last();
  const tab = page.locator('.bottom-workspace-tab--ai');
  if (!await tab.isVisible()) await page.locator('.rq-bottombar-btn').filter({ hasText: 'File IA' }).click();
  await tab.click();
  const row = name => page.locator('.sd-job-done').filter({ hasText: name });
  const first = row('resultat-A').locator('.sd-result-play');
  const second = row('resultat-B').locator('.sd-result-play');
  await first.click({ timeout: 8000 });
  await sound(ctx, page, 'file A', 660);
  await second.click();
  await sound(ctx, page, 'file B évince A', 440);
  ctx.check('seul B joue', await page.locator('.sd-result-play.is-playing').count() === 1 && (await second.getAttribute('class')).includes('is-playing'));
  await page.waitForTimeout(3400);
  await sound(ctx, page, 'seconde moitié de B', 880);
  await second.click();
  await sound(ctx, page, 'arrêt B');
  await second.click();
  await sound(ctx, page, 'B repart au début', 440);
  await bar.locator('.play-btn').click();
  await sound(ctx, page, 'champ évince B', 330);
  ctx.check('file au repos', await page.locator('.sd-result-play.is-playing').count() === 0);
  await first.click();
  await sound(ctx, page, 'A évince le champ', 660);
  ctx.check('champ au repos', await waitPlaying(page, bar, false));
  await page.locator('.bottom-workspace-tab--media').click();
  await sound(ctx, page, 'changement d’onglet coupe A');
  await tab.click();
  await first.dblclick();
  await sound(ctx, page, 'double clic coupe A');
  ctx.check('double clic : bouton revenu au repos', !(await first.getAttribute('class')).includes('is-playing'));
  unlinkSync(a.path);
  await first.click();
  await sound(ctx, page, 'résultat supprimé silencieux');
  await ctx.shot(page, 'resultat-supprime');
  const alerts = await page.locator('.sd-job-done').filter({ has: page.locator('[aria-label*="resultat-A"]') })
    .locator('.sd-audio-preview-error[role=alert]').allTextContents();
  const errors = ipcErrors(events).filter(e => e.cmd === 'audio_output_open_file');
  ctx.check('résultat supprimé : une erreur lisible sur la ligne et lecteur au repos',
    alerts.length === 1 && /Impossible de lire le son .*resultat-A.*Vérifie que le fichier est toujours là ou remplace-le/.test(alerts[0])
    && errors.length === 1 && errors[0].text.includes('AUDIO_OUTPUT_SOURCE_UNREADABLE')
    && await page.locator('.sd-result-play.is-playing').count() === 0, { alerts, errors });
}

async function preview(ctx, page, events, name) {
  const path = name === '7z' ? archivesForRole('editable', { ext: '7z' })[0]
    : reducedEntries().find(e => e.cases?.includes('enveloppe:zip-brut-lunii') && e.expect.open === 'menus+graphe').absPath;
  await newProject(page, 'pack');
  await dropOnTree(page, path);
  const node = page.locator('.tree-item--zip').last();
  const open = async () => {
    if (!await treeNodeAction(page, node, /Simuler ce pack/)) throw Error('Simuler ce pack absent');
    await waitForSimulator(page);
  };
  await clearWitness(page);
  await open();
  const sim = page.locator('.lunii-sim');
  const output = await witnessAfter(page, 1000);
  const position = Number(await sim.getAttribute('data-audio-position-ms'));
  await ctx.shot(page, 'lecture-' + name);
  ctx.check('aperçu audible et position positive', output?.nonZeroFrames > 0 && position > 0
    && !await sim.getByRole('alert').count(), { output, position });
  await closeSimulator(page);
  ctx.check('simulateur fermé', await simulatorClosed(page));
  await sound(ctx, page, 'silence après fermeture');

  // Retenir uniquement la réponse réelle d’ouverture pour fermer avant sa livraison.
  await page.evaluate(() => {
    const fetch = window.fetch.bind(window);
    window.fetch = async (input, options) => {
      const response = await fetch(input, options);
      if (/audio_output_open_(file|entry)$/.test(String(input?.url || input))) {
        await new Promise(resolve => { window.releaseOpening = resolve; });
      }
      return response;
    };
  });
  const start = events.ipc().length;
  await open();
  await page.waitForFunction(() => !!window.releaseOpening, null, { timeout: 10000 });
  await ctx.shot(page, 'ouverture-' + name);
  await closeSimulator(page);
  await clearWitness(page);
  await page.evaluate(() => window.releaseOpening());
  const after = await witnessAfter(page, 1500);
  const calls = events.ipc().slice(start).map(e => e.cmd);
  ctx.check('fermeture en ouverture : aucune lecture tardive', await simulatorClosed(page)
    && isSilent(after) && !calls.includes('audio_output_play'), { after, calls });
}

// Même préparation par l'interface que c10-recette-0912-editeurs, avec une fréquence par choix.
async function menu(ctx, page, choices) {
  const dir = ctx.dir('sources');
  const image = synthImage(dir, 'couverture.png');
  await newProject(page, 'pack');
  async function fill(card, label, tone) {
    if (!await pickAudioField(page, card, label, tone.path) || !await pickImageField(page, card, image)) throw Error(label);
  }
  await fill(page.locator('.root-identity-card'), 'Titre audio', createTone(dir, 'titre', 330));
  for (const hz of choices) {
    await dropOnTree(page, createTone(dir, 'histoire-' + hz, 550).path);
    await fill(editorCard(page, "L'histoire"), 'Audio de sélection', createTone(dir, 'choix-' + hz, hz));
  }
  if (!await setPackTitle(page, 'Essai audio')) throw Error('Titre absent');
}

async function molette(ctx, page) {
  await menu(ctx, page, [440, 880]);
  await launchSimulatorFromToolbar(page);
  await waitForSimulator(page);
  const sim = page.locator('.lunii-sim');
  await sound(ctx, page, 'titre', 330);
  await sim.locator('.lunii-btn-ok').click();
  await sound(ctx, page, 'premier choix', 440);
  const key = await sim.getAttribute('data-stage-key');
  const right = sim.locator('.lunii-wheel-right');
  for (let i = 0; i < 5; i++) await right.click();
  await sound(ctx, page, 'cinq crans : second choix', 880);
  ctx.check('écran changé et lecture en cours', key !== await sim.getAttribute('data-stage-key')
    && Number(await sim.getAttribute('data-audio-position-ms')) > 0);
  await ctx.shot(page, 'molette');
  await closeSimulator(page);
  await sound(ctx, page, 'aucune lecture résiduelle');
}

async function bips(ctx, page, events) {
  await menu(ctx, page, [440]);
  const project = join(ctx.dir('projet'), 'Bips.mbah');
  await saveProjectAs(page, project);
  // Les deux rendus passent par la file réelle. Rapprocher uniquement la livraison
  // des deux notifications pour imposer le chevauchement malgré le temps d'encodage.
  await page.evaluate(() => {
    const fetch = window.fetch.bind(window);
    window.signals = [];
    window.fetch = async (input, options) => {
      if (String(input?.url || input).endsWith('/audio_output_notify')) {
        await new Promise(resolve => window.signals.push(resolve));
      }
      return fetch(input, options);
    };
  });
  for (const index of [1, 2]) {
    const result = await generatePack(page, ctx.dir('sortie-' + index), { events, timeout: 45000 });
    if (!ctx.check('rendu ' + index, !!result.zip, { result })) return;
    await page.waitForFunction(n => window.signals.length === n, index, { timeout: 10000 });
  }
  // Destination devenue inaccessible : le chemin passe par un fichier.
  const outDir = join(project, 'sortie');
  await answerNext(page, 'open', outDir);
  const dialogCount = (await dialogLog(page)).length;
  await page.keyboard.press('Control+g');
  await enterGeneration(page, { dialogCount, outDir });
  await page.waitForFunction(() => window.signals.length === 3, null, { timeout: 15000 });
  const bar = editorCard(page, "L'histoire").locator('.audio-bar').last();
  await bar.locator('.play-btn').click();
  await sound(ctx, page, 'récit avant pause', 550);
  await bar.locator('.play-btn').click();
  await sound(ctx, page, 'silence avant bips');
  const loadId = events.ipc().findLast(e => e.cmd === 'audio_output_play').body.loadId;
  const state = async () => (await invokeTauri(page, 'audio_output_state', { loadId })).state;
  const before = await state();
  await clearWitness(page);
  await page.evaluate(() => window.signals[0]());
  await page.waitForTimeout(120);
  const middle = await state();
  await page.evaluate(() => window.signals[1]());
  const output = await witnessAfter(page, 800);
  const after = await state();
  const calls = events.ipc().filter(e => e.cmd === 'audio_output_notify').map(e => e.body.notification);
  const frames = after.signalFrames - before.signalFrames;
  const single = Math.round(output.sampleRate * 0.46);
  ctx.check('deux bips de succès, le second remplace le premier', calls.join() === 'done,done'
    && middle.signalFrames > before.signalFrames && frames > single && frames < 2 * single
    && output.nonZeroFrames > 0, { calls, frames, single, output });
  ctx.check('position en pause inchangée à la trame près', before.positionFrames > 0
    && [before, middle, after].every(s => s.status === 'paused' && s.positionFrames === before.positionFrames),
    { before, middle, after });
  await bar.locator('.play-btn').click();
  await sound(ctx, page, 'reprise avant bip d’erreur', 550);
  const playing = await state();
  await clearWitness(page);
  await page.evaluate(() => window.signals[2]());
  const mix = await witnessAfter(page, 700);
  const continued = await state();
  const elapsed = (continued.positionFrames - playing.positionFrames) / playing.timelineRate;
  ctx.check('bip d’erreur pendant la lecture sans saut ni interruption',
    events.ipc().findLast(e => e.cmd === 'audio_output_notify').body.notification === 'error'
    && continued.signalFrames - playing.signalFrames === Math.round(mix.sampleRate * 0.41)
    && continued.generation === playing.generation && continued.status === 'playing'
    && Math.abs(elapsed - mix.recordedFrames / mix.sampleRate) < 0.1 && isTone(mix, 550), { playing, continued, mix, elapsed });
  await ctx.shot(page, 'apres-bips');
}

export async function run(args) {
  const ctx = createRun('a3-ecoutes');
  const [name] = parseStepArgs(args).rest;
  const exercise = { file, '7z': preview, lunii: preview, molette, bips }[name];
  if (!exercise) throw Error('Étape attendue : file, 7z, lunii, molette, bips');
  const summary = await runSteps(ctx, [{ name, timeoutMs: 220000, async run() {
    const app = await launchApp({ runDir: ctx.runDir, fresh: true, workspaceDir: ctx.dir('workspace') });
    try {
      app.events.setStep(name);
      await exercise(ctx, app.page, app.events, name);
      const faults = app.events.faults();
      ctx.check('aucune exception console', !faults.length, { faults });
    } catch (error) {
      await ctx.shot(app.page, 'interruption').catch(() => {});
      throw error;
    } finally {
      const stopped = await app.stop();
      ctx.check('workspace personnel intact', stopped.polluted.length === 0, { polluted: stopped.polluted });
    }
  } }], { args, variant: name });
  return { ...summary, passed: !ctx.steps.some(step => step.ok === false) };
}
