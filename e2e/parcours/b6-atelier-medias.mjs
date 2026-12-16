// Atelier et médiathèque : Nouveau montage (médiathèque vide, avis de l'atelier, prise du micro,
// avertissement de fermeture, refus de supprimer une source), #8 nom déduit à la fusion, assembler deux histoires
// du même fichier, fermer l'atelier pendant la mesure d'un long son puis #19 renommer (F2).
// Étapes indépendantes (aucune ne dépend d'une autre) : `node e2e/run.mjs b6-atelier-medias <étape> [--redo <étape>]`
// ne joue que les étapes nommées ; sans nom, toutes (~4 min au total, à lancer étape par étape).
// Textes relus dans src/locales/fr/{workshop,media,tree}.json (apostrophes typographiques U+2019).
import { existsSync, mkdirSync, readdirSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { config } from '../lib/config.mjs';
import { createRun } from '../lib/run-context.mjs';
import { defineSteps, parseStepArgs } from '../lib/steps.mjs';
import { newProject } from '../lib/actions.mjs';
import { dropOnTree, dropOnMediaExplorer, openMediaExplorer, setCopyImportedFilesPreference } from '../lib/c2-helpers.mjs';
import { until, settledGesture, hash } from '../lib/c10-helpers.mjs';
import { createTone } from '../lib/audio-output-helpers.mjs';
import { ffmpeg, measureAudio } from '../lib/audio-oracles.mjs';
import { createStepRoot } from '../lib/step-root.mjs';
import { withFileHolders } from '../lib/file-holders.mjs';
import { mediaTile, visibleTileNames, openDeleteDialog, answerDeleteDialog } from '../lib/media-library.mjs';
import { workshop, sourcePanel, montagePanel, clockSeconds, openInSource, pose, saveAsNewSound, parseCreatedNotice } from '../lib/workshop.mjs';
import { waitMontageReady } from '../lib/workshop-field.mjs';
import { installNoticeLog, noticeMark, noticesSince, waitNotice } from '../lib/workshop-fades.mjs';
import { recordModal, waitForPermissionOutcome } from '../lib/c5-helpers.mjs';
import { clickButton } from '../lib/actions.mjs';
import { SOURCE_CANCELLATION_ALLOW } from '../lib/ipc-allow.mjs';

const NAME = 'b6-atelier-medias';

// Fermer l'atelier pendant l'inspection ou le calcul de forme d'onde d'une source (prise du micro tout juste chargée, long son de C9) : l'interface
// annule elle-même la requête (`audio_source_cancel` sur son jeton), le moteur répond FILES_TASK_ABANDONED, sans
// carte à l'écran. Seule cette forme est admise : même jeton, annulation postérieure à l'appel et antérieure à l'erreur.
function cancelledOnClose(event, { ipc }) {
  if (!['audio_workshop_inspect_source', 'audio_waveform_peaks'].includes(event.cmd) || !event.requestId) return false;
  try { if (JSON.parse(event.text).code !== 'FILES_TASK_ABANDONED') return false; } catch { return false; }
  const journal = ipc.filter(call => call.step === event.step);
  const call = journal.find(entry => entry.cmd === event.cmd && entry.body?.requestId === event.requestId);
  const cancel = journal.find(entry => entry.cmd === 'audio_source_cancel' && entry.body?.requestId === event.requestId);
  return Boolean(call && cancel) && call.at <= cancel.at && cancel.at <= Date.parse(event.at);
}
const ALLOW = [...SOURCE_CANCELLATION_ALLOW, {
  match: cancelledOnClose,
  reason: 'Inspection annulée par l’interface à la fermeture de l’atelier (A2, 13/12/2026 : prise du micro, long son C9).',
}];
const TOL = 0.15;

// Un projet jamais enregistré range ses médias dans le dossier de session de l'app (profil e2e effacé à chaque
// lancement « fresh ») ; le workspace de l'étape est aussi parcouru.
function mediaRoots(workspace) {
  const sessions = join(process.env.LOCALAPPDATA ?? '', 'com.hugs11.story-studio.e2e', 'sessions');
  const folders = existsSync(sessions) ? readdirSync(sessions, { withFileTypes: true }).filter(e => e.isDirectory()).map(e => join(sessions, e.name)) : [];
  return [workspace, ...folders];
}
function filesNamed(roots, test) {
  const found = [];
  const walk = dir => {
    if (!existsSync(dir)) return;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (test(entry.name)) found.push(path);
    }
  };
  for (const root of roots) walk(root);
  return found.sort();
}
const duration = (ctx, path, label) => measureAudio(path, ctx.dir(`mesure-${label}`)).duration;
const stories = page => page.locator('[data-media-node-type="story"]');
const treePanel = page => page.locator('[data-os-drop-zone="treepanel"]');
const saveNewButton = page => workshop(page).getByRole('button', { name: 'Enregistrer comme nouveau son', exact: true });

/** Nom exact de la tuile dont le nom contient `stem` (copie gérée éventuellement préfixée). */
async function tileNameLike(page, stem, timeout = 30_000) {
  let found = null;
  await until(page, `tuile contenant ${stem}`, async () => {
    found = (await visibleTileNames(page)).find(name => name.includes(stem)) ?? null;
    return Boolean(found);
  }, timeout);
  return found;
}

/** Sélectionne des histoires de l'arbre (clic puis Ctrl+clic) et ouvre leur menu contextuel ; rend les libellés. */
async function storyMenu(page, indexes) {
  await stories(page).nth(indexes[0]).click();
  for (const index of indexes.slice(1)) await stories(page).nth(index).click({ modifiers: ['Control'] });
  await stories(page).nth(indexes.at(-1)).click({ button: 'right' });
  const menu = page.locator('.ctx-menu');
  await menu.waitFor({ timeout: 5_000 });
  return { menu, items: (await menu.getByRole('menuitem').allInnerTexts()).map(text => text.trim()) };
}

export async function run(args = []) {
  const ctx = withFileHolders(() => createRun(NAME));
  const result = await runParcours(ctx, args);
  ctx.finish({ resume: result.resume, stepRuns: result.stepRuns });
  return { ...result, passed: !ctx.steps.some(step => step.ok === false) };
}

async function runParcours(ctx, args) {
  const root = resolve(config.workDir, 'b6');
  const sourcesDir = join(root, 'sources');
  const workspaceDir = join(root, 'workspace');
  const harness = createStepRoot(ctx, { name: NAME, root, folders: ['workspace'], allow: ALLOW, async open() {} });
  const { check, step } = harness;
  const sources = () => { mkdirSync(sourcesDir, { recursive: true }); return sourcesDir; };
  const roots = () => mediaRoots(workspaceDir);

  const all = [
    // Nouveau montage depuis une médiathèque vide, avis de l'atelier, prise du micro, avertissement de
    // fermeture, « Enregistrer comme nouveau son », puis refus de supprimer du disque une source du montage (C5b).
    step('nouveau-montage', null, async page => {
      const a = createTone(sources(), 'A-medias', 440, 2);
      const A_SHA = hash(a.path);
      await newProject(page, 'pack');
      await openMediaExplorer(page);
      const tilesAtStart = await page.locator('.media-explorer [data-media-id]').count();
      const newMontage = page.locator('.media-explorer').getByRole('button', { name: 'Nouveau montage', exact: true });
      const pills = await page.locator('.media-explorer button.media-filter').allInnerTexts();
      check('médiathèque vide : aucune tuile, bouton « Nouveau montage » présent et actif',
        tilesAtStart === 0 && await newMontage.count() === 1 && !await newMontage.isDisabled(), { tilesAtStart, pills });
      await newMontage.click();
      await waitMontageReady(page);
      await installNoticeLog(page);
      const name = await workshop(page).locator('.produce .nmin').inputValue();
      const timeline = await montagePanel(page).innerText();
      const sourceEmpty = ((await sourcePanel(page).getAttribute('class')) ?? '').split(/\s+/).includes('empty');
      check('nouveau montage vide : nom « Montage <date> », « rien posé », source vide, « Enregistrer comme nouveau son » grisé',
        /^Montage \d{4}-\d{2}-\d{2}/.test(name) && timeline.includes('rien posé') && sourceEmpty && await saveNewButton(page).isDisabled(),
        { name, sourceEmpty, timeline: timeline.slice(0, 200) });

      // Avis 1 : poser sans source (warning). Avis 2 : Ctrl+Z sans historique.
      let mark = await noticeMark(page);
      await sourcePanel(page).click({ position: { x: 20, y: 60 } }).catch(() => {});
      await page.keyboard.press('e');
      const noSource = await waitNotice(page, mark, 'Ouvrez d’abord un son dans la source').then(() => true, () => false);
      check('avis : E sans source → « Ouvrez d’abord un son dans la source »', noSource, { notices: await noticesSince(page, mark) });
      mark = await noticeMark(page);
      await page.keyboard.press('Control+z');
      const nothing = await waitNotice(page, mark, 'Rien à annuler dans l’atelier').then(() => true, () => false);
      check('avis : Ctrl+Z sans historique → « Rien à annuler dans l’atelier »', nothing, { notices: await noticesSince(page, mark) });
      const headText = await workshop(page).locator('.at-head').innerText();
      check('avis : en notification, pas dans l’en-tête de l’atelier', !headText.includes('Ouvrez d’abord') && !headText.includes('Rien à annuler'), { headText });

      // Avis 3 : prise du micro depuis le panneau Médias de l'atelier (source synthétique du binaire e2e).
      mark = await noticeMark(page);
      await workshop(page).getByRole('button', { name: 'Enregistrer un son dans les Médias', exact: true }).click();
      const modal = recordModal(page);
      await modal.waitFor({ timeout: 10_000 });
      const permission = await waitForPermissionOutcome(page);
      check('micro : capture accordée (source synthétique e2e)', permission.outcome === 'granted', permission);
      if (permission.outcome === 'granted') {
        await page.waitForTimeout(2000);
        await clickButton(modal, '⏹ Arrêter');
        await modal.locator('.record-preview-icon').first().waitFor({ timeout: 15_000 });
        await modal.locator('.record-name-input').fill('prise-a2');
        await clickButton(modal, '✓ Utiliser');
        await modal.waitFor({ state: 'hidden', timeout: 15_000 });
        const arrived = await waitNotice(page, mark, 'Prise ajoutée aux Médias : « prise-a2 »', 30_000).then(() => true, () => false);
        check('micro : avis « Prise ajoutée aux Médias : « prise-a2 » »', arrived, { notices: await noticesSince(page, mark) });
        const selected = await workshop(page).locator('.wpanel .me-list-row.is-selected, .wpanel .me-list-row[aria-selected="true"]').allInnerTexts();
        check('micro : la prise est sélectionnée dans le panneau Médias', selected.some(text => text.includes('prise-a2')), { selected });
        check('micro : fichier de la prise sur le disque', filesNamed(roots(), n => n.startsWith('prise-a2')).length === 1,
          { files: filesNamed(roots(), n => n.startsWith('prise-a2')) });
      }

      // Fermer un montage vide et non modifié : aucune confirmation.
      await workshop(page).locator('footer').getByRole('button', { name: 'Fermer', exact: true }).click();
      const closedQuietly = await workshop(page).waitFor({ state: 'hidden', timeout: 10_000 }).then(() => true, () => false);
      check('fermeture d’un montage vide : sans confirmation', closedQuietly);
      if (!closedQuietly) await workshop(page).getByRole('button', { name: 'Fermer quand même', exact: true }).click();

      // Médiathèque non vide : A, Nouveau montage, pose de A, avertissement de fermeture, enregistrement.
      await settledGesture(page, () => dropOnMediaExplorer(page, a.path));
      const tileA = await tileNameLike(page, 'A-medias');
      await newMontage.click();
      await waitMontageReady(page);
      await openInSource(page, tileA);
      await pose(page, 'E');
      await workshop(page).locator('footer').getByRole('button', { name: 'Fermer', exact: true }).click();
      const warn = workshop(page).locator('text=Les changements ne sont pas validés, ils seront perdus');
      const warned = await warn.first().waitFor({ timeout: 10_000 }).then(() => true, () => false);
      check('fermeture d’un montage posé : avertissement « Les changements ne sont pas validés, ils seront perdus »', warned);
      if (warned) await workshop(page).getByRole('button', { name: 'Continuer', exact: true }).click();
      check('« Continuer » garde l’atelier ouvert avec le montage', await workshop(page).isVisible()
        && Math.abs((clockSeconds(await montagePanel(page).locator('.zh .tcode').innerText())[0] ?? 0) - 2) <= TOL);
      const banner = await saveAsNewSound(page, 'montage-a2');
      check('enregistrement : avis exact « Son créé : montage-a2.flac »', banner === 'Son créé : montage-a2.flac', { banner });
      const produced = filesNamed(roots(), n => n === parseCreatedNotice(banner));
      check('enregistrement : un seul fichier produit, FLAC de 2 s', produced.length === 1
        && /Audio: flac/.test(ffmpeg(['-i', produced[0], '-f', 'null', '-'])) && Math.abs(duration(ctx, produced[0], 'montage') - 2) <= TOL, { produced });
      await ctx.shot(page, 'b6-nouveau-montage-enregistre');

      // C5b : la source A d'un montage connu ne peut pas être supprimée du disque.
      await openMediaExplorer(page);
      await openDeleteDialog(page, tileA);
      const answer = await answerDeleteDialog(page, { disk: true, confirm: false });
      // Projet jamais enregistré : la médiathèque peut désigner l'original (copie au premier enregistrement).
      const copyA = [a.path, ...filesNamed(roots(), n => n.includes('A-medias'))];
      check('suppression : refus disque de la source A annoncé avant confirmation, nommant le montage',
        answer.diskBlocked && !answer.diskOffered && answer.texts.includes('montage-a2'), { answer });
      check('suppression : A toujours présent (SHA de l’original) et au catalogue', copyA.every(p => existsSync(p) && hash(p) === A_SHA)
        && await mediaTile(page, tileA).count() === 1, { copyA });
    }, 240_000),

    // #8 : deux parties d'une même histoire → nom déduit sans « _assemble ».
    step('fusion-nom', null, async page => {
      const parts = [createTone(sources(), '01 - Hayate et la fée, Pt.1', 440, 2), createTone(sources(), '02 - Hayate et la fée, Pt.2', 880, 2)];
      await newProject(page, 'pack');
      for (const part of parts) await settledGesture(page, () => dropOnTree(page, part.path));
      await until(page, 'deux histoires', async () => await stories(page).count() === 2, 30_000);
      const before = await stories(page).allInnerTexts();
      const { menu, items } = await storyMenu(page, [0, 1]);
      check('fusion : « Fusionner les histoires » proposé', items.includes('Fusionner les histoires'), { items });
      await settledGesture(page, () => menu.getByRole('menuitem', { name: 'Fusionner les histoires', exact: true }).click());
      await until(page, 'fusion : une seule histoire', async () => await stories(page).count() === 1, 60_000);
      const after = (await stories(page).allInnerTexts()).map(text => text.trim());
      check('fusion : histoire nommée « Hayate et la fée » (numéro et partie retirés, sans _assemble)',
        after.length === 1 && after[0].includes('Hayate et la fée') && !/_assemble|Pt\.|^0\d/.test(after[0]), { before, after });
      const produced = filesNamed(roots(), n => /\.flac$/i.test(n));
      check('fusion : fichier « Hayate et la fée.flac » sur le disque, aucun « _assemble »',
        produced.some(p => basename(p) === 'Hayate et la fée.flac') && !produced.some(p => p.includes('_assemble')), { produced });
      const merged = produced.find(p => basename(p) === 'Hayate et la fée.flac');
      if (merged) check('fusion : 4 s (les deux parties entières)', Math.abs(duration(ctx, merged, 'fusion') - 4) <= TOL);
      await openMediaExplorer(page);
      const tiles = await visibleTileNames(page);
      check('fusion : tuile « Hayate et la fée.flac » en médiathèque', tiles.includes('Hayate et la fée.flac'), { tiles });
    }, 180_000),

    // Deux histoires non fusionnables (non consécutives) qui partagent le même fichier → atelier avec deux blocs,
    // puis « Enregistrer comme nouveau son ».
    step('assembler-meme-fichier', null, async page => {
      const x = createTone(sources(), 'X-meme', 440, 2);
      const y = createTone(sources(), 'Y-autre', 880, 1);
      await newProject(page, 'pack');
      await setCopyImportedFilesPreference(page, false);
      for (const tone of [x, y, x]) await settledGesture(page, () => dropOnTree(page, tone.path));
      await until(page, 'trois histoires', async () => await stories(page).count() === 3, 30_000);
      const names = (await stories(page).allInnerTexts()).map(text => text.trim());
      check('préparation : X, Y, X dans l’arbre', names.length === 3, { names });
      const { menu, items } = await storyMenu(page, [0, 2]);
      const assemble = items.find(text => /^Assembler 2 audios…$/.test(text));
      check('menu : « Assembler 2 audios… » (pas de fusion : histoires non consécutives)', Boolean(assemble) && !items.includes('Fusionner les histoires'), { items });
      if (!assemble) throw new Error(`ASSEMBLER_ABSENT : ${items.join(' | ')}`);
      await menu.getByRole('menuitem', { name: assemble, exact: true }).click();
      await workshop(page).waitFor({ timeout: 30_000 });
      const failed = page.locator('.notification-toast__title').filter({ hasText: /ne peut pas être ouvert|impossible/i });
      await until(page, 'assemblage chargé', async () => await failed.count() > 0 || !await saveNewButton(page).isDisabled(), 60_000).catch(() => {});
      const failures = await failed.allInnerTexts();
      const span = clockSeconds(await montagePanel(page).locator('.zh .tcode').innerText())[0] ?? 0;
      check('atelier : ouvert sans échec, montage de 4 s (X deux fois)', failures.length === 0 && Math.abs(span - 4) <= TOL, { failures, span });
      const banner = await saveAsNewSound(page, 'double-x');
      check('enregistrement : avis exact « Son créé : double-x.flac »', banner === 'Son créé : double-x.flac', { banner });
      const produced = filesNamed(roots(), n => n === 'double-x.flac');
      check('enregistrement : double-x.flac sur le disque, 4 s', produced.length === 1 && Math.abs(duration(ctx, produced[0], 'double') - 4) <= TOL, { produced });
      check('arbre inchangé (trois histoires)', await stories(page).count() === 3);
    }, 180_000),

    // C9 : fermer l'atelier pendant l'analyse d'un long son, puis #19 : F2 le renomme aussitôt (fichier libéré).
    step('fermer-mesure-renommer', null, async page => {
      harness.remove(join(sources(), 'long-renomme.wav'));
      const long = createTone(sources(), 'long-c9', 440, 15 * 60);
      await newProject(page, 'pack');
      await settledGesture(page, () => dropOnMediaExplorer(page, long.path));
      const tile = await tileNameLike(page, 'long-c9', 60_000);
      // Projet jamais enregistré : la tuile peut désigner l'original (copie au premier enregistrement).
      const [before] = filesNamed([...roots(), sourcesDir], n => n === tile);
      check('préparation : long son (15 min) en médiathèque, fichier trouvé', Boolean(before), { tile });
      await mediaTile(page, tile).locator('.media-item-name').dblclick();
      await workshop(page).waitFor({ timeout: 30_000 });
      await page.waitForTimeout(800);
      const analysing = await workshop(page).locator('.aw-wave-note').count();
      await workshop(page).locator('footer').getByRole('button', { name: 'Fermer', exact: true }).click();
      const discard = workshop(page).getByRole('button', { name: 'Fermer quand même', exact: true });
      await until(page, 'atelier fermé', async () => {
        if (await discard.isVisible()) await discard.click();
        return !await workshop(page).isVisible();
      }, 30_000);
      check('C9 : atelier fermé pendant l’analyse du long son (relevé)', true, { analysingWhenClosed: analysing });

      // #19 : F2 sur la tuile sélectionnée, juste après la fermeture.
      await openMediaExplorer(page);
      await mediaTile(page, tile).locator('.media-item-name').click();
      await until(page, 'tuile sélectionnée', async () => await mediaTile(page, tile).getAttribute('aria-selected') === 'true');
      await mediaTile(page, tile).press('F2');
      const dialog = page.locator('.media-rename-dialog');
      await dialog.waitFor({ timeout: 10_000 });
      const dialogText = await dialog.innerText();
      check('F2 : fenêtre « Renommer… », extension conservée .wav', dialogText.includes('Renommer…') && dialogText.includes('Extension conservée : .wav'), { dialogText });
      await dialog.locator('input').fill('long-renomme');
      await settledGesture(page, () => dialog.locator('input').press('Enter'));
      const closed = await dialog.waitFor({ state: 'hidden', timeout: 30_000 }).then(() => true, () => false);
      const alert = closed ? null : await dialog.locator('[role="alert"]').innerText().catch(() => null);
      check('F2 : renommage accepté juste après la fermeture (aucun fichier retenu)', closed, { alert });
      if (!closed) await dialog.getByRole('button', { name: 'Annuler', exact: true }).click();
      const renamed = filesNamed([...roots(), sourcesDir], n => n === 'long-renomme.wav');
      check('F2 : fichier renommé sur le disque (extension gardée), ancien nom absent', renamed.length === 1 && !existsSync(before), { renamed, before });
      const tiles = await visibleTileNames(page);
      check('F2 : la médiathèque montre long-renomme.wav', tiles.includes('long-renomme.wav'), { tiles });
    }, 240_000),
  ];

  // Sélection d'étapes par leur nom (arguments libres), comme c13 : chaque étape est indépendante.
  const wanted = parseStepArgs(args).rest;
  const unknown = wanted.filter(name => !all.some(s => s.name === name));
  if (unknown.length) throw new Error(`Étape inconnue : ${unknown.join(', ')} ; choix : ${all.map(s => s.name).join(', ')}`);
  const steps = defineSteps(wanted.length ? all.filter(s => wanted.includes(s.name)) : all);
  // Les noms libres restent dans `rest`, que runSteps ignore.
  return harness.run(steps, args);
}
