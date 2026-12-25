// Écoute des champs audio sur le transport natif (menus et graphe), vérifiée à la sortie témoin du moteur.
// Deux tons (440 et 880 Hz) distinguent les champs ; la fenêtre du témoin est remise à zéro avant chaque geste.
// Usage : node e2e/run.mjs c12-ecoute-champs
//
// Gestes vérifiés, dans chaque éditeur : ▶ -> ton au témoin ; ▶ (pause) -> plus aucune trame non nulle ;
// saut dans la forme d'onde -> position affichée ; ▶ sur un second champ -> le premier s'arrête (menus : deux champs
// dans une carte ; graphe : un champ par Écran, le champ inspecté précédent est démonté) ; fichier supprimé -> message
// typé AUDIO_OUTPUT_SOURCE_UNREADABLE, une seule fois ; menus : l'éditeur audio ouvert coupe le son.
import { copyFileSync, renameSync } from 'node:fs';
import { dirname } from 'node:path';
import { launchApp } from '../lib/launch.mjs';
import { createRun } from '../lib/run-context.mjs';
import { fileHolders, isLockError } from '../lib/file-holders.mjs';
import { newProject, returnHome } from '../lib/actions.mjs';
import { dropOnTree, dropOnMediaExplorer, assignMediaToGraphStage, pickAudioField, editorCard, treeRoot } from '../lib/c2-helpers.mjs';
import { createGraphStage, renameSelectedNode, selectGraphNode } from '../lib/c4-helpers.mjs';
import {
  clearWitness, witnessAfter, witnessSummary, createTone, isTone, isSilent, readBarTime, waitPlaying, seekBar,
  deleteEverywhere,
} from '../lib/audio-output-helpers.mjs';

const WINDOW_MS = 600;

// ▶ / pause / saut d'un champ, avec la preuve du témoin à chaque geste. Le champ reste en lecture à la fin.
async function exerciseField(ctx, page, label, bar, source) {
  const hz = source.hz;
  const play = bar.locator('.play-btn');
  await clearWitness(page);
  await play.click();
  ctx.check(`${label} : ▶ passe en lecture`, await waitPlaying(page, bar, true));
  await page.waitForTimeout(300);
  await clearWitness(page);
  const tone = await witnessAfter(page, WINDOW_MS);
  ctx.check(`${label} : ton ${hz} Hz au témoin`, isTone(tone, hz, { windowMs: WINDOW_MS }), { tone });

  await clearWitness(page);
  await play.click();
  ctx.check(`${label} : ▶ suivant met en pause`, await waitPlaying(page, bar, false));
  await page.waitForTimeout(500);
  await clearWitness(page);
  const quiet = await witnessAfter(page, WINDOW_MS);
  ctx.check(`${label} : plus aucune trame non nulle après la pause`, isSilent(quiet), { quiet });
  // Le moteur ne tient aucun descripteur d'un champ en pause (décodeur tué) : le fichier se renomme puis revient.
  const moved = `${source.path}.deplace`;
  let renamed = true;
  let holders;
  try { renameSync(source.path, moved); renameSync(moved, source.path); } catch (error) {
    renamed = String(error);
    if (isLockError(error)) holders = fileHolders([error.path, error.dest].filter(Boolean));
  }
  ctx.check(`${label} : en pause, le fichier se renomme sans erreur`, renamed === true, { renamed, ...(holders == null ? {} : { holders }) });
  const paused = await readBarTime(bar);
  ctx.check(`${label} : durée connue dans la barre`, paused.total >= 7 && paused.total <= 9, { paused });

  await play.click();
  ctx.check(`${label} : reprise`, await waitPlaying(page, bar, true));
  await seekBar(bar, 0.5);
  await page.waitForTimeout(400);
  const jumped = await readBarTime(bar);
  ctx.check(`${label} : saut à mi-course -> position affichée`, jumped.current >= 3 && jumped.current <= 7, { jumped });
  await clearWitness(page);
  const resumed = await witnessAfter(page, WINDOW_MS);
  ctx.check(`${label} : le ton continue après le saut`, isTone(resumed, hz, { windowMs: WINDOW_MS }), { resumed });
}

async function pause(ctx, page, label, bar) {
  await clearWitness(page);
  await bar.locator('.play-btn').click();
  await waitPlaying(page, bar, false);
  await page.waitForTimeout(500);
  await clearWitness(page);
  const quiet = await witnessAfter(page, WINDOW_MS);
  ctx.check(`${label} : silence après la pause`, isSilent(quiet), { quiet });
}

// Le fichier disparaît avant le premier ▶ : une seule alerte typée, le champ reste au repos, rien ne sonne.
async function missingFile(ctx, page, label, field, bar, tone, roots) {
  const removed = deleteEverywhere(tone.path, `${tone.name}.wav`, roots);
  ctx.check(`${label} : fichier supprimé du disque`, removed.length > 0, { removed });
  await clearWitness(page);
  await bar.locator('.play-btn').click();
  const alert = field.locator('[role="alert"].audio-field-error');
  const shown = await alert.first().waitFor({ timeout: 15_000 }).then(() => true, () => false);
  ctx.check(`${label} : message d'erreur affiché`, shown);
  await page.waitForTimeout(800);
  const alerts = await alert.count();
  const code = shown ? await alert.first().getAttribute('data-error-code') : null;
  const text = shown ? await alert.first().innerText() : '';
  ctx.check(`${label} : AUDIO_OUTPUT_SOURCE_UNREADABLE, une seule fois`,
    alerts === 1 && (code === 'AUDIO_OUTPUT_SOURCE_UNREADABLE' || /Impossible de lire le son .*Vérifie que le fichier est toujours là ou remplace-le/.test(text)), { alerts, code, text });
  ctx.check(`${label} : le champ reste au repos`, await waitPlaying(page, bar, false, 2_000));
  const quiet = await witnessAfter(page, WINDOW_MS);
  ctx.check(`${label} : aucune trame non nulle`, isSilent(quiet), { quiet });
}

async function menus(ctx, page, tones, workspace) {
  await newProject(page, 'pack');
  // Le récit déposé (880 Hz) et l'audio de sélection (440 Hz) sont deux champs de la même carte.
  await dropOnTree(page, tones.b.path);
  const card = editorCard(page, "L'histoire");
  if (!await pickAudioField(page, card, 'Audio de sélection', tones.a.path)) throw new Error('Audio de sélection absent');
  const bars = card.locator('.audio-bar');
  await bars.nth(1).waitFor({ timeout: 15_000 });
  const a = bars.nth(0);
  const b = bars.nth(1);
  await ctx.shot(page, 'menus-champs');

  await exerciseField(ctx, page, 'menus champ 1', a, tones.a);
  const summary = await witnessSummary(page, false);
  ctx.check('menus : sortie témoin présente (binaire E2E)', summary !== null, { summary });

  // Éditeur audio : le son s'arrête avant son ouverture.
  await clearWitness(page);
  await a.getByRole('button', { name: 'Éditer l’audio', exact: true }).click();
  const modal = page.locator('.audio-workshop');
  await modal.waitFor({ timeout: 30_000 });
  ctx.check('menus éditeur audio : la barre repasse au repos', await waitPlaying(page, a, false, 5_000));
  await page.waitForTimeout(500);
  await clearWitness(page);
  const editorQuiet = await witnessAfter(page, WINDOW_MS);
  ctx.check('menus éditeur audio : plus aucune trame non nulle', isSilent(editorQuiet), { editorQuiet });
  await modal.getByRole('button', { name: 'Fermer', exact: true }).click();
  await modal.waitFor({ state: 'hidden', timeout: 15_000 });

  // Un second champ : le premier s'arrête, seul le ton du second reste.
  await a.locator('.play-btn').click();
  await waitPlaying(page, a, true);
  await page.waitForTimeout(300);
  await clearWitness(page);
  await b.locator('.play-btn').click();
  ctx.check('menus champ 2 : ▶ passe en lecture', await waitPlaying(page, b, true));
  ctx.check('menus champ 1 : évincé par le second', await waitPlaying(page, a, false, 5_000));
  await page.waitForTimeout(400);
  await clearWitness(page);
  const second = await witnessAfter(page, WINDOW_MS);
  ctx.check('menus : seul le ton du second champ reste au témoin', isTone(second, tones.b.hz, { windowMs: WINDOW_MS }), { second });
  await pause(ctx, page, 'menus champ 2', b);

  // Retouche externe (Audacity...) au même chemin : au retour de focus la session ouverte est périmée,
  // le ▶ suivant joue le nouveau contenu (le ton du champ 2 passe de 880 à 440 Hz).
  const sourcesDir = dirname(tones.b.path);
  const retouched = createTone(sourcesDir, 'ton-retouche', 440);
  const original = createTone(sourcesDir, 'ton-880-copie', 880);
  copyFileSync(retouched.path, tones.b.path);
  await page.waitForTimeout(1_800);
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await page.waitForTimeout(800);
  await clearWitness(page);
  await b.locator('.play-btn').click();
  ctx.check('menus champ 2 retouché : ▶ passe en lecture', await waitPlaying(page, b, true));
  await page.waitForTimeout(300);
  await clearWitness(page);
  const retouchedTone = await witnessAfter(page, WINDOW_MS);
  ctx.check('menus champ 2 retouché : le nouveau contenu (440 Hz) est joué', isTone(retouchedTone, retouched.hz, { windowMs: WINDOW_MS }), { retouchedTone });
  await pause(ctx, page, 'menus champ 2 retouché', b);
  copyFileSync(original.path, tones.b.path);

  // Fichier supprimé : champ « Titre audio » de la racine, jamais lu.
  await treeRoot(page).click();
  const root = page.locator('.root-identity-card').first();
  if (!await pickAudioField(page, root, 'Titre audio', tones.gone.path)) throw new Error('Titre audio racine absent');
  const rootBar = root.locator('.audio-bar').first();
  await rootBar.waitFor({ timeout: 15_000 });
  await missingFile(ctx, page, 'menus racine', root, rootBar, tones.gone, [workspace]);
}

async function graph(ctx, page, events, tones, workspace) {
  await newProject(page, 'advanced');
  await selectGraphNode(page, 'Écran 1', 'stage');
  await renameSelectedNode(page, 'Son A');
  for (const name of ['Son B', 'Son C']) {
    if (!await createGraphStage(page)) throw new Error('Création Écran impossible');
    await renameSelectedNode(page, name);
  }
  const placed = [['Son A', tones.a], ['Son B', tones.b], ['Son C', tones.gone]];
  for (const [stageName, tone] of placed) {
    await dropOnMediaExplorer(page, tone.path);
    const assigned = await assignMediaToGraphStage(page, events, { fileStem: tone.name, stageName });
    if (!assigned.via) throw new Error(`Audio non posé sur ${stageName} : ${JSON.stringify(assigned)}`);
  }
  const inspector = page.locator('.advanced-panel-slot--advanced-inspector');
  const barOf = async (stageName) => {
    if (!await selectGraphNode(page, stageName, 'stage')) throw new Error(`Écran introuvable : ${stageName}`);
    const bar = inspector.locator('.audio-bar').first();
    await bar.waitFor({ timeout: 15_000 });
    return bar;
  };

  const a = await barOf('Son A');
  await ctx.shot(page, 'graphe-champ');
  await exerciseField(ctx, page, 'graphe Son A', a, tones.a);

  // Un seul champ inspecté à la fois : passer à Son B démonte le champ de Son A, qui se tait.
  await clearWitness(page);
  const b = await barOf('Son B');
  await page.waitForTimeout(600);
  await clearWitness(page);
  const afterSwitch = await witnessAfter(page, WINDOW_MS);
  ctx.check('graphe : changer d’Écran coupe le son du précédent', isSilent(afterSwitch), { afterSwitch });
  ctx.check('graphe Son B : champ au repos', !(await b.getAttribute('class')).includes('is-playing'));
  await exerciseField(ctx, page, 'graphe Son B', b, tones.b);
  await pause(ctx, page, 'graphe Son B', b);

  const c = await barOf('Son C');
  await missingFile(ctx, page, 'graphe Son C', inspector, c, tones.gone, [workspace]);
}

export async function run() {
  const ctx = createRun('c12-ecoute-champs');
  let app;
  try {
    const dir = ctx.dir('sources');
    const tones = {
      a: createTone(dir, 'ton-440', 440),
      b: createTone(dir, 'ton-880', 880),
      gone: createTone(dir, 'ton-supprime', 660),
    };
    const workspace = ctx.dir('workspace');
    app = await launchApp({ runDir: ctx.runDir, fresh: true, workspaceDir: workspace });
    const { page, events } = app;
    events.setStep('menus');
    await menus(ctx, page, tones, workspace);
    await returnHome(page);
    // Le fichier supprimé du premier éditeur est recréé pour le second.
    tones.gone = createTone(dir, 'ton-supprime-graphe', 660);
    events.setStep('graphe');
    await graph(ctx, page, events, tones, workspace);
    ctx.check('aucune exception console', events.faults().length === 0, { faults: events.faults() });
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
