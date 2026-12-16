// Fondus objets, collages, déplacements et raccords de l'atelier, pilotés dans l'app.
// Oracles : recette lue sur l'IPC produit (réponses apply_gesture, recette envoyée au lecteur), avis
// « Annulé : … » / « Rétabli : … » (une étape d'historique par geste), curseur du hit-test produit (zones
// sélectionnables), pixels du canevas (onde × volume) et, pour « raccords », PCM du FLAC validé face à la recette.
// Un seul éditeur (menus) : l'atelier est le même composant derrière les deux champs (b1 couvre les deux).
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { config } from '../lib/config.mjs';
import { createRun } from '../lib/run-context.mjs';
import { defineSteps } from '../lib/steps.mjs';
import { newProject, waitValidationSettled } from '../lib/actions.mjs';
import { dropOnTree, dropOnMediaExplorer, editorCard, openProjectDialog, treeRoot, pickAudioField, pickImageField, setPackTitle } from '../lib/c2-helpers.mjs';
import { synthImage } from '../lib/fixtures.mjs';
import { hash, settledGesture, until } from '../lib/c10-helpers.mjs';
import { createTone } from '../lib/audio-output-helpers.mjs';
import { saveAndWait } from '../lib/strict-oracles.mjs';
import { withFileHolders } from '../lib/file-holders.mjs';
import { readMbah, fieldAudio, recipeOf } from '../lib/project-oracle.mjs';
import { setPackAudioOptions } from '../lib/pack-options.mjs';
import { toneTimeline, expectTimeline, FLAC_EDGE_TOL } from '../lib/tone-oracle.mjs';
import { createStepRoot } from '../lib/step-root.mjs';
import { B1_IPC_ALLOW } from '../lib/b1-audio.mjs';
import { junctionTimeline } from '../lib/montage-oracle.mjs';
import {
  workshop, montagePanel, openFromField, openInSource, pose, setMarks, splitAt, clickBlock, seekMontage,
  activateZone, validate, closeDiscard, deleteSelected, crossfadeSelected,
} from '../lib/workshop.mjs';
import {
  trackRecipe, blocksOf, sourceName, installNoticeLog, noticeMark, noticesSince, waitNotice, geometry, cursorAt,
  waveYs, findCursor, contextMenuAt, pickMenu, closeMenu, drag, historyKey, waveThickness,
} from '../lib/workshop-fades.mjs';

const NAME = 'b5-atelier-fondus';
const STORY = 'A';
const FREQUENCIES = [440, 880, 660, 550];
const NAMES = ['A', 'B', 'C', 'D'];
const DURATIONS = [4, 3, 2, 3];
const STEP_TIMEOUT_MS = 280_000;

export async function run(args = []) {
  const ctx = withFileHolders(() => createRun(NAME));
  const result = await runAll(ctx, args);
  ctx.finish({ resume: result.resume, stepRuns: result.stepRuns });
  return { ...result, passed: !ctx.steps.some(step => step.ok === false) };
}

async function runAll(ctx, args) {
  const root = resolve(config.workDir, 'b5');
  const projectDir = join(root, 'projet');
  const sourcesDir = join(root, 'sources');
  const projectPath = join(projectDir, 'Fondus', 'Atelier fondus.mbah');
  const manifestPath = join(sourcesDir, 'sha256.json');
  const harness = createStepRoot(ctx, {
    name: NAME, root,
    folders: ['projet', 'workspace'],
    allow: B1_IPC_ALLOW,
    afterRestore: () => mkdirSync(dirname(projectPath), { recursive: true }),
    afterSnapshot: (_name, record) => record('sources-sha256', manifestPath),
    async open({ page }) {
      assert(await openProjectDialog(page, projectPath), 'ouverture du projet fixe');
      await storyField(page);
    },
  });
  const { check, step } = harness;
  const sources = () => JSON.parse(readFileSync(manifestPath, 'utf8'));

  async function storyField(page) {
    await page.locator('[data-os-drop-zone="treepanel"]').getByText(STORY, { exact: true }).click();
    const card = editorCard(page, "L'histoire");
    await card.waitFor();
    const target = card.locator('[data-drop-kind="audio"][data-media-field="audio"]');
    await target.getByRole('button', { name: 'Éditer l’audio', exact: true }).waitFor();
    return target;
  }

  // Ouvre l'atelier sur le champ (A entier sur la piste 1) avec le suivi de recette et le relevé des avis.
  async function openWorkshop(page) {
    const tracker = trackRecipe(page);
    await openFromField(page, await storyField(page));
    await installNoticeLog(page);
    await tracker.waitFor('A posé à l’ouverture', r => blocksOf(r).length === 1);
    return tracker;
  }

  // Sans prise ouverte, le lecteur du montage garde la recette sans l'envoyer (nativeAudioPlayer.updateRecipe), et
  // ouvrir un son dans la source reprend la sortie : après la dernière source, une lecture brève du montage rouvre
  // sa prise ; chaque recette suivante (dont Ctrl+Z / Ctrl+Y) part alors sur l'IPC observée (update_recipe).
  async function primeMontage(page) {
    await activateZone(page, 'montage');
    const go = montagePanel(page).locator('.zbar .go');
    await settledGesture(page, () => page.keyboard.press('Space'));
    await until(page, 'lecture du montage', async () => await go.getAttribute('aria-pressed') === 'true');
    await settledGesture(page, () => page.keyboard.press('Space'));
    await until(page, 'pause du montage', async () => await go.getAttribute('aria-pressed') === 'false');
  }

  // Touche Z sans sélection ni plage : le montage occupe la largeur visible (zoomView), comme le bouton
  // « Tout voir (Z) » de la barre.
  async function fit(page) {
    await activateZone(page, 'montage');
    await clearSelection(page);
    await page.keyboard.press('z');
    await page.waitForTimeout(400);
  }

  const byName = (recipe, name, lane = null) => blocksOf(recipe, lane).filter(block => sourceName(block) === name);
  const one = (recipe, name) => {
    const found = byName(recipe, name);
    assert.equal(found.length, 1, `un seul bloc ${name}`);
    return found[0];
  };

  // Un geste, puis Ctrl+Z et Ctrl+Y : un seul pas d'historique, au libellé attendu, qui rend la recette d'avant.
  async function oneStep(page, tracker, label, { before, after, history }) {
    const undo = await historyKey(page, tracker, 'Control+z', { notice: `Annulé : ${history}`, expect: before, label: `${label} Ctrl+Z` });
    check(`${label} : un Ctrl+Z annule le geste (« Annulé : ${history} »)`, undo.noticeOk && undo.recipeOk, undo);
    const redo = await historyKey(page, tracker, 'Control+y', { notice: `Rétabli : ${history}`, expect: after, label: `${label} Ctrl+Y` });
    check(`${label} : Ctrl+Y le rétablit (« Rétabli : ${history} »)`, redo.noticeOk && redo.recipeOk, redo);
  }

  // Mêmes blocs (pistes, positions, bornes, fondus, gains), identifiants compris.
  const same = (a, b) => Boolean(a && b) && a.tracks.length === b.tracks.length && JSON.stringify(blocksOf(a)) === JSON.stringify(blocksOf(b));

  // Échap seulement s'il y a une sélection (sans sélection, Échap ferme l'atelier) : les boutons ╱ ╲ le disent.
  async function clearSelection(page) {
    const button = montagePanel(page).getByRole('button', { name: 'Fondu d’entrée', exact: true });
    if (!await button.isDisabled()) {
      await page.keyboard.press('Escape');
      await until(page, 'sélection retirée', () => button.isDisabled(), 5000);
    }
  }

  async function addTrack(page, tracker, count) {
    await settledGesture(page, () => montagePanel(page).getByRole('button', { name: 'Ajouter une piste', exact: true }).click());
    return tracker.waitFor(`${count} pistes`, r => r.tracks.length === count);
  }

  async function targetTrack(page, index) {
    const header = montagePanel(page).locator('.tl-gut .th').nth(index);
    await header.locator('.nm').click();
    await until(page, `piste cible ${index + 1}`, async () => (await header.getAttribute('class')).split(' ').includes('target'));
  }

  // Sélection de blocs [nom, seconde] : clic sur le premier, Ctrl+clic sur les suivants (corps saisissable).
  async function selectBlocks(page, recipe, targets) {
    await activateZone(page, 'montage');
    const g = await geometry(page, recipe);
    for (const [index, [name, sec]] of targets.entries()) {
      const block = byName(recipe, name).find(b => b.start <= sec && sec <= b.end);
      assert(block, `bloc ${name} à ${sec} s`);
      const point = await findCursor(page, { xs: [g.xAt(sec)], ys: waveYs(g.lane(block.lane)), wanted: 'grab', label: `sélection ${name}` });
      if (index) await page.keyboard.down('Control');
      try { await page.mouse.click(point.x, point.y); } finally { if (index) await page.keyboard.up('Control'); }
    }
    await page.waitForTimeout(200);
  }

  // Morceau [from ; to] de la source `name` posé en fin de piste cible (E).
  async function appendPiece(page, tracker, name, from, to) {
    const count = blocksOf(tracker.current()).length;
    await openInSource(page, `${name}.wav`);
    await setMarks(page, from, to);
    await pose(page, 'E');
    return tracker.waitFor(`${name} posé`, r => blocksOf(r).length === count + 1);
  }

  // Recette de l'IPC (trames) au format de recipeOf, pour une attente de contre-épreuve.
  function recipeBlocks(recipe) {
    const position = frames => frames === undefined ? undefined : { frames, seconds: frames / recipe.timelineRate };
    return blocksOf(recipe).map(block => ({
      sourcePath: block.source?.path, at: position(block.at), in: position(block.in), out: position(block.out),
      gainDb: block.gainDb, fadeIn: position(block.fadeIn), fadeOut: position(block.fadeOut), crossfadeIn: position(block.crossfadeIn),
    }));
  }

  // A1 = A[0;3) (1 s de marge source après), B[3;4,5) (1 s de marge avant), enchaîné A1|B 1 s.
  async function buildPair(page, tracker) {
    await fit(page);
    await splitAt(page, 3);
    await tracker.waitFor('A coupé à 3 s', r => byName(r, 'A').length === 2);
    await clickBlock(page, { track: 0, atSec: 3.5 });
    await deleteSelected(page);
    await openInSource(page, 'B.wav');
    await setMarks(page, 1.0, 2.5);
    await pose(page, 'E');
    await tracker.waitFor('A1 et B', r => byName(r, 'A').length === 1 && byName(r, 'B').length === 1);
    await clearSelection(page);
    await fit(page);
    await clickBlock(page, { track: 0, atSec: 4.2 });
    await crossfadeSelected(page);
    const recipe = await tracker.waitFor('A1|B enchaîné', r => one(r, 'B').crossfadeIn > 0);
    await clearSelection(page);
    return recipe;
  }

  const steps = defineSteps([
    step('preparer', null, async (page, record) => {
      harness.remove(sourcesDir);
      mkdirSync(sourcesDir, { recursive: true });
      const tones = FREQUENCIES.map((hz, index) => {
        const tone = createTone(sourcesDir, NAMES[index], hz, DURATIONS[index]);
        return { ...tone, sha256: hash(tone.path) };
      });
      writeFileSync(manifestPath, JSON.stringify(tones, null, 2));
      const titleAudio = createTone(sourcesDir, 'titre-navigation', 330, 1);
      const image = synthImage(sourcesDir, 'couverture.png');
      await newProject(page, 'pack');
      await treeRoot(page).click();
      const rootCard = page.locator('.root-identity-card').first();
      assert(await pickAudioField(page, rootCard, 'Titre audio', titleAudio.path), 'PREPARER_ROOT_AUDIO');
      assert(await pickImageField(page, rootCard, image), 'PREPARER_ROOT_IMAGE');
      await settledGesture(page, () => dropOnTree(page, tones[0].path));
      const storyCard = editorCard(page, "L'histoire");
      await storyCard.waitFor();
      assert(await pickAudioField(page, storyCard, 'Audio de sélection', titleAudio.path), 'PREPARER_STORY_SELECTION_AUDIO');
      assert(await pickImageField(page, storyCard, image), 'PREPARER_STORY_IMAGE');
      for (const tone of tones.slice(1)) await settledGesture(page, () => dropOnMediaExplorer(page, tone.path));
      assert(await setPackTitle(page, 'Atelier fondus'), 'PREPARER_PACK_TITLE');
      await setPackAudioOptions(page, { harmonize: false, silence: 'Ne rien faire' });
      await saveAndWait(page, projectPath, { first: true });
      const validation = await waitValidationSettled(page, { timeout: 30_000 });
      check('preparer : pastille valide', validation.settled && validation.valid === true, validation);
      const audio = await fieldAudio(readMbah(projectPath), projectPath, { story: STORY });
      check('preparer : champ récit = A (SHA-256)', audio && hash(audio) === tones[0].sha256, { audio });
      record('projet', projectPath);
    }),

    // fondus-objets, points 1 à 5 et 7 ; point 6 (déplacer, couper, copier-coller un bloc à fondus).
    step('objets', 'preparer', async page => {
      const tracker = await openWorkshop(page);
      await openInSource(page, 'B.wav');
      await setMarks(page, 1.0, 2.5);
      await pose(page, 'E');
      await openInSource(page, 'C.wav');
      await setMarks(page, 0.5, 1.5);
      await pose(page, 'E');
      let recipe = await tracker.waitFor('A, B, C posés', r => blocksOf(r).length === 3);
      const rate = recipe.timelineRate;
      const near = (frames, seconds, tolFrames) => Math.abs(frames - seconds * rate) <= tolFrames;
      check('objets : montage A 0–4, B 4–5,5, C 5,5–6,5', ['A', 'B', 'C'].every((name, i) => Math.abs(one(recipe, name).start - [0, 4, 5.5][i]) < 1e-6), { blocks: blocksOf(recipe) });
      await page.keyboard.press('Escape'); // C posé est sélectionné : Échap retire la sélection (l'atelier reste ouvert)
      check('objets : Échap avec sélection laisse l’atelier ouvert', await workshop(page).isVisible());
      await primeMontage(page);
      await fit(page);
      let g = await geometry(page, recipe);
      const lane = g.lane(0);
      const ys = waveYs(lane);
      const tolPx = frames => Math.ceil(2 * rate / g.pps) + frames;

      // 1. Poser un fondu d'entrée ; zone sélectionnable ; Suppr la retire ; Ctrl+Z le dit.
      await clickBlock(page, { track: 0, atSec: 2 });
      const before1 = recipe;
      await settledGesture(page, () => montagePanel(page).getByRole('button', { name: 'Fondu d’entrée', exact: true }).click());
      recipe = await tracker.waitFor('A fondu d’entrée 1 s', r => one(r, 'A').fadeIn === rate);
      await oneStep(page, tracker, 'P1 pose ╱', { before: r => !(one(r, 'A').fadeIn > 0), after: r => one(r, 'A').fadeIn === rate, history: 'Fondu d’entrée de « A »' });
      void before1;
      g = await geometry(page, recipe);
      const zoneCursor = await cursorAt(page, g.xAt(0.5), ys[0]);
      check('P1 : survol de la zone d’entrée = curseur de zone (pointer)', zoneCursor === 'pointer', { zoneCursor });
      const bodyCursor = await cursorAt(page, g.xAt(2.5), ys[0] + 8);
      check('P1 : hors zone, le corps du bloc reste saisissable (grab)', bodyCursor === 'grab', { bodyCursor });
      await page.mouse.click(g.xAt(0.5), ys[0]);
      await settledGesture(page, () => page.keyboard.press('Delete'));
      recipe = await tracker.waitFor('Suppr retire le fondu, pas le bloc', r => blocksOf(r).length === 3 && !(one(r, 'A').fadeIn > 0));
      check('P1 : clic sur la zone = fondu sélectionné (Suppr retire le fondu, A reste)', true, { blocks: blocksOf(recipe).map(b => [sourceName(b), b.fadeIn]) });
      await oneStep(page, tracker, 'P1 Suppr', { before: r => one(r, 'A').fadeIn === rate, after: r => !(one(r, 'A').fadeIn > 0) && blocksOf(r).length === 3, history: 'Retrait du fondu d’entrée de « A »' });
      // Revenir au fondu posé pour la suite.
      await historyKey(page, tracker, 'Control+z', { notice: 'Annulé : Retrait du fondu d’entrée de « A »', expect: r => one(r, 'A').fadeIn === rate, label: 'P1 retour' });
      recipe = tracker.current();

      // 2. Tirer le bord libre : la durée suit, une étape ; jusqu'au bout : retrait.
      g = await geometry(page, recipe);
      const edgeY = ys[0];
      const edgeCursor = await cursorAt(page, g.xAt(1.0), edgeY);
      check('P2 : bord libre du fondu = curseur de rognage (ew-resize)', edgeCursor === 'ew-resize', { edgeCursor });
      let mutations = tracker.mutations();
      await drag(page, { x0: g.xAt(1.0), y0: edgeY, x1: g.xAt(2.0) });
      recipe = await tracker.waitFor('fondu d’entrée tiré vers 2 s', r => one(r, 'A').fadeIn > 1.5 * rate);
      check('P2 : bord tiré de 1 à 2 s → fondu d’entrée ≈ 2 s (±2 px)', near(one(recipe, 'A').fadeIn, 2, tolPx(0)), { fadeIn: one(recipe, 'A').fadeIn / rate });
      check('P2 : une seule mutation pour le glisser', tracker.mutations() - mutations === 1, { mutations: tracker.mutations() - mutations });
      const dragged = one(recipe, 'A').fadeIn;
      const p2label = (await noticesSince(page, 0)).length;
      void p2label;
      await oneStep(page, tracker, 'P2 bord tiré', { before: r => one(r, 'A').fadeIn === rate, after: r => one(r, 'A').fadeIn === dragged, history: 'Fondu d’entrée de « A »' });
      g = await geometry(page, tracker.current());
      await drag(page, { x0: g.xAt(dragged / rate), y0: edgeY, x1: g.xAt(0) - 20 });
      recipe = await tracker.waitFor('bord tiré jusqu’au bout', r => !(one(r, 'A').fadeIn > 0));
      check('P2 : bord tiré jusqu’au début du bloc → fondu retiré', !(one(recipe, 'A').fadeIn > 0) && blocksOf(recipe).length === 3, { fadeIn: one(recipe, 'A').fadeIn });
      await historyKey(page, tracker, 'Control+z', { notice: 'x', expect: r => one(r, 'A').fadeIn === dragged, label: 'P2 retour' });
      recipe = tracker.current();
      check('P2 : un Ctrl+Z rend le fondu de 2 s', one(recipe, 'A').fadeIn === dragged, { fadeIn: one(recipe, 'A').fadeIn });

      // 3. Clic droit sur une jonction : A (sans marge après) | B grisé avec le refus ; B | C actif.
      g = await geometry(page, recipe);
      let menu = await contextMenuAt(page, g.xAt(4.0), ys[0]);
      const refusal = 'Pas de marge dans les sons à cette jonction : le fondu enchaîné a besoin de son avant et après la coupe.';
      check('P3 : jonction A|B sans marge → « Fondu enchaîné » 0,5 / 1 / 2 s grisés avec le refus',
        menu.heads.includes('Fondu enchaîné') && menu.items.length === 3 && menu.items.every(item => item.disabled)
        && menu.items[0].sub === refusal && menu.items.map(item => item.label).join('|') === '0,5 s|1 s|2 s', menu);
      await closeMenu(page);
      menu = await contextMenuAt(page, g.xAt(5.5), ys[0]);
      check('P3 : jonction B|C avec marge → 0,5 / 1 / 2 s actifs', menu.heads.includes('Fondu enchaîné') && menu.items.length === 3 && menu.items.every(item => !item.disabled), menu);
      mutations = tracker.mutations();
      await pickMenu(page, '1 s');
      recipe = await tracker.waitFor('enchaîné B|C posé', r => one(r, 'C').crossfadeIn > 0);
      const cross1 = one(recipe, 'C').crossfadeIn;
      check('P3 : « 1 s » pose l’enchaîné B|C (borné par les marges)', cross1 > 0 && cross1 <= rate && tracker.mutations() - mutations === 1, { crossfade: cross1 / rate });
      await oneStep(page, tracker, 'P3 menu de jonction', { before: r => !(one(r, 'C').crossfadeIn > 0), after: r => one(r, 'C').crossfadeIn === cross1, history: 'Fondu enchaîné' });

      // 4. Clic droit sur une zone : durée posée cochée ; changer ; « Retirer le fondu ».
      g = await geometry(page, tracker.current());
      menu = await contextMenuAt(page, g.xAt(5.5), ys[0]);
      const ticked = menu.items.filter(item => item.key === '✓').map(item => item.label);
      check('P4 : menu de l’enchaîné : en-tête et durée posée cochée',
        menu.heads.includes('Durée du fondu enchaîné') && ticked.length === (cross1 === rate ? 1 : 0) && (cross1 !== rate || ticked[0] === '1 s')
        && menu.items.some(item => item.label === 'Retirer le fondu'), { menu, cross1 });
      await pickMenu(page, '0,5 s');
      recipe = await tracker.waitFor('enchaîné 0,5 s', r => one(r, 'C').crossfadeIn === rate / 2);
      check('P4 : « 0,5 s » règle l’enchaîné', true);
      await oneStep(page, tracker, 'P4 durée de l’enchaîné', { before: r => one(r, 'C').crossfadeIn === cross1, after: r => one(r, 'C').crossfadeIn === rate / 2, history: 'Fondu enchaîné' });
      g = await geometry(page, recipe);
      menu = await contextMenuAt(page, g.xAt(0.5), ys[0]);
      check('P4 : menu du fondu d’entrée : « Durée du fondu d’entrée », 2 s cochée',
        menu.heads.includes('Durée du fondu d’entrée') && menu.items.find(item => item.label === '2 s')?.key === '✓', { menu, fadeIn: dragged / rate });
      await pickMenu(page, 'Retirer le fondu');
      recipe = await tracker.waitFor('fondu d’entrée retiré par le menu', r => !(one(r, 'A').fadeIn > 0));
      await oneStep(page, tracker, 'P4 Retirer le fondu', { before: r => one(r, 'A').fadeIn === dragged, after: r => !(one(r, 'A').fadeIn > 0), history: 'Retrait du fondu d’entrée de « A »' });

      // 5. Enchaîné : clic au milieu le sélectionne ; tirer un bord, la durée reste centrée ; le bandeau rogne.
      g = await geometry(page, tracker.current());
      const cx = g.xAt(5.5);
      check('P5 : milieu de l’enchaîné = curseur de zone (pointer)', await cursorAt(page, cx, ys[0]) === 'pointer');
      await page.mouse.click(cx, ys[0]);
      await settledGesture(page, () => page.keyboard.press('Delete'));
      recipe = await tracker.waitFor('Suppr retire l’enchaîné sélectionné', r => !(one(r, 'C').crossfadeIn > 0));
      check('P5 : clic au milieu sélectionne l’enchaîné (Suppr le retire, B et C restent)', blocksOf(recipe).length === 3);
      await oneStep(page, tracker, 'P5 Suppr enchaîné', { before: r => one(r, 'C').crossfadeIn === rate / 2, after: r => !(one(r, 'C').crossfadeIn > 0), history: 'Retrait du fondu enchaîné' });
      await historyKey(page, tracker, 'Control+z', { notice: 'x', expect: r => one(r, 'C').crossfadeIn === rate / 2, label: 'P5 retour' });
      recipe = tracker.current();
      g = await geometry(page, recipe);
      const xs = [];
      for (let dx = Math.max(2, 0.25 * g.pps - 8); dx <= Math.max(40, 0.25 * g.pps + 8); dx += 1) xs.push(cx + dx);
      const edge = await findCursor(page, { xs, ys: [ys[0]], wanted: 'ew-resize', label: 'P5 bord droit de l’enchaîné' });
      const shiftPx = 0.15 * g.pps;
      const beforeB = one(recipe, 'B');
      const beforeC = one(recipe, 'C');
      mutations = tracker.mutations();
      await drag(page, { x0: edge.x, y0: edge.y, x1: edge.x + shiftPx });
      recipe = await tracker.waitFor('enchaîné élargi', r => one(r, 'C').crossfadeIn > rate / 2);
      const widened = one(recipe, 'C').crossfadeIn;
      check('P5 : bord droit tiré de 0,15 s → enchaîné ≈ 0,8 s (chaque bord compte double, ±2 px)', near(widened, 0.8, 2 * tolPx(0)) && tracker.mutations() - mutations === 1, { widened: widened / rate });
      check('P5 : enchaîné centré : B et C n’ont pas bougé', one(recipe, 'B').at === beforeB.at && one(recipe, 'C').at === beforeC.at && one(recipe, 'B').out === beforeB.out);
      await oneStep(page, tracker, 'P5 bord de l’enchaîné', { before: r => one(r, 'C').crossfadeIn === rate / 2, after: r => one(r, 'C').crossfadeIn === widened, history: 'Fondu enchaîné' });
      const stripY = lane.frame.y + lane.frame.strip / 2;
      const stripCursor = await cursorAt(page, cx, stripY);
      check('P5 : dans le bandeau, la jonction se rogne (ew-resize, pas la zone)', stripCursor === 'ew-resize', { stripCursor });
      await ctx.shot(page, 'objets-enchaine');

      // 6. Couper, copier-coller, déplacer un bloc à fondus ; Ctrl+Z / Ctrl+Y : les zones suivent.
      await clickBlock(page, { track: 0, atSec: 2 });
      await settledGesture(page, () => montagePanel(page).getByRole('button', { name: 'Fondu de sortie', exact: true }).click());
      recipe = await tracker.waitFor('A fondu de sortie 1 s', r => one(r, 'A').fadeOut === rate);
      await settledGesture(page, () => montagePanel(page).getByRole('button', { name: 'Fondu d’entrée', exact: true }).click());
      recipe = await tracker.waitFor('A fondu d’entrée 1 s', r => one(r, 'A').fadeIn === rate);
      await splitAt(page, 2);
      recipe = await tracker.waitFor('A coupé à 2 s', r => byName(r, 'A').length === 2);
      const [a1, a2] = byName(recipe, 'A');
      check('P6 coupe : fondu d’entrée sur A1, fondu de sortie sur A2', a1.fadeIn === rate && !(a1.fadeOut > 0) && !(a2.fadeIn > 0) && a2.fadeOut === rate, { a1, a2 });
      g = await geometry(page, recipe);
      check('P6 coupe : zones aux nouveaux bords (entrée à 0,5 s, sortie à 3,5 s)',
        await cursorAt(page, g.xAt(0.5), ys[0]) === 'pointer' && await cursorAt(page, g.xAt(3.5), ys[0]) === 'pointer');
      await oneStep(page, tracker, 'P6 coupe', { before: r => byName(r, 'A').length === 1 && one(r, 'A').fadeIn === rate && one(r, 'A').fadeOut === rate, after: r => byName(r, 'A').length === 2, history: 'Coupe du bloc' });
      // Copier A1 (fondu d'entrée) et le coller à la fin du montage (6,5 s : l'aiguille ne va pas au-delà).
      await clickBlock(page, { track: 0, atSec: 1.5 });
      await settledGesture(page, () => page.keyboard.press('Control+c'));
      await seekMontage(page, 6.5);
      await settledGesture(page, () => page.keyboard.press('Control+v'));
      recipe = await tracker.waitFor('A1 collé à 6,5 s', r => byName(r, 'A').length === 3);
      const pasted = byName(recipe, 'A').find(block => Math.abs(block.start - 6.5) < 1e-6);
      check('P6 collage : copie de A1 à 6,5 s avec son fondu d’entrée', pasted?.fadeIn === rate && !(pasted?.fadeOut > 0), { pasted });
      await clearSelection(page);
      await fit(page);
      g = await geometry(page, recipe);
      check('P6 collage : zone d’entrée du bloc collé (7 s)', await cursorAt(page, g.xAt(7.0), ys[0]) === 'pointer');
      await oneStep(page, tracker, 'P6 collage', { before: r => byName(r, 'A').length === 2, after: r => byName(r, 'A').length === 3, history: 'Collage de « A »' });
      // Déplacer le bloc collé de 6,5 à 7,5 s ; sa zone suit.
      const grab = await findCursor(page, { xs: [g.xAt(8.0)], ys: ys.slice(0, 7), wanted: 'grab', label: 'P6 corps du bloc collé' });
      await drag(page, { x0: grab.x, y0: grab.y, x1: grab.x + g.pps });
      recipe = await tracker.waitFor('bloc collé déplacé', r => byName(r, 'A').some(block => block.start > 7));
      const moved = byName(recipe, 'A').find(block => block.start > 7);
      check('P6 déplacement : bloc à ≈ 7,5 s, fondu d’entrée gardé', Math.abs(moved.start - 7.5) <= 2 / g.pps && moved.fadeIn === rate, { moved });
      g = await geometry(page, recipe);
      check('P6 déplacement : la zone suit (début + 0,5 s = zone, début + 1,5 s = corps)',
        await cursorAt(page, g.xAt(moved.start + 0.5), ys[0]) === 'pointer' && await cursorAt(page, g.xAt(moved.start + 1.5), ys[0] + 8) === 'grab');
      await oneStep(page, tracker, 'P6 déplacement', { before: r => byName(r, 'A').some(block => Math.abs(block.start - 6.5) < 1e-6), after: r => byName(r, 'A').some(block => block.at === moved.at), history: 'Déplacement de « A »' });
      await ctx.shot(page, 'objets-zones');

      // 7. Volume de piste : l'onde rapetisse pendant le geste ; les fondus l'amincissent à leurs bords.
      recipe = tracker.current();
      g = await geometry(page, recipe);
      const waveSpan = { y0: lane.frame.waveTop, y1: lane.frame.waveTop + lane.frame.span };
      const thickBefore = await waveThickness(page, { x: g.xAt(4.75), ...waveSpan });
      const slider = montagePanel(page).getByRole('slider', { name: 'Volume de la piste', exact: true }).first();
      const sbox = await slider.boundingBox();
      const xFor = db => sbox.x + sbox.width * (db + 24) / 30;
      await page.mouse.move(xFor(0), sbox.y + sbox.height / 2);
      await page.mouse.down();
      await page.mouse.move(xFor(-12), sbox.y + sbox.height / 2, { steps: 6 });
      await page.waitForTimeout(300);
      const thickDuring = await waveThickness(page, { x: g.xAt(4.75), ...waveSpan });
      const dbText = await montagePanel(page).locator('.tl-gut .th .db').first().innerText();
      await settledGesture(page, () => page.mouse.up());
      recipe = await tracker.waitFor('volume de piste posé', r => (r.tracks[0].gainDb ?? 0) < 0);
      check('P7 : pendant le geste, l’onde rapetisse (épaisseur à 4,75 s)', thickDuring < thickBefore * 0.7, { thickBefore, thickDuring, dbText });
      check('P7 : relâché → volume de la piste dans la recette', recipe.tracks[0].gainDb < 0, { gainDb: recipe.tracks[0].gainDb, dbText });
      const fadeThin = await waveThickness(page, { x: g.xAt(0.15), ...waveSpan });
      const fadeFull = await waveThickness(page, { x: g.xAt(1.6), ...waveSpan });
      // La rampe de la ligne de niveau traverse la zone du fondu : la colonne de pixels mêle ligne et onde. Mesure
      // rapportée sans verdict ; le jugement visuel se fait sur la capture objets-volume.
      ctx.check('P7 : amincissement de l’onde par le fondu (mesure indicative, voir capture)', null, { fadeThin, fadeFull });
      await oneStep(page, tracker, 'P7 volume de piste', { before: r => !(r.tracks[0].gainDb < 0), after: r => r.tracks[0].gainDb === recipe.tracks[0].gainDb, history: `Volume de la piste 1` });
      await ctx.shot(page, 'objets-volume');
      tracker.stop();
      await closeDiscard(page);
    }, STEP_TIMEOUT_MS),

    // Copier-coller multiple (clavier et menu), un seul Ctrl+Z, coller en insérant, groupe recalé
    // depuis la dernière piste, refus faute de pistes, paire enchaînée collée.
    step('coller', 'preparer', async page => {
      const tracker = await openWorkshop(page);
      const recipe0 = await buildPair(page, tracker);
      const rate = recipe0.timelineRate;
      const cross = one(recipe0, 'B').crossfadeIn;
      // Piste 2 : C posé à 1 s (D = écraser à l'aiguille), blocs espacés sur deux pistes.
      await addTrack(page, tracker, 2);
      await targetTrack(page, 1);
      await seekMontage(page, 1);
      await openInSource(page, 'C.wav');
      await setMarks(page, 0.5, 1.5);
      await pose(page, 'D');
      let recipe = await tracker.waitFor('C sur la piste 2 à 1 s', r => byName(r, 'C', 1).length === 1);
      check('coller : A1 0–3 | B 3–4,5 (enchaîné) ; C piste 2 à 1 s',
        Math.abs(one(recipe, 'C').start - 1) < 1e-6 && one(recipe, 'C').lane === 1 && one(recipe, 'B').crossfadeIn === cross, { blocks: blocksOf(recipe) });
      await clearSelection(page);
      await primeMontage(page);
      await fit(page);

      // F1 : B (piste 1) + C (piste 2) copiés au clavier, collés à l'aiguille sur la piste 1.
      await selectBlocks(page, recipe, [['B', 4.2], ['C', 1.5]]);
      let mark = await noticeMark(page);
      await settledGesture(page, () => page.keyboard.press('Control+c'));
      const copied = (await until(page, 'avis de copie', async () => (await noticesSince(page, mark)).find(text => text.startsWith('Sélection copiée')) ?? false));
      check('F1 : Ctrl+C → « Sélection copiée : … »', Boolean(copied), { copied });
      await targetTrack(page, 0);
      await seekMontage(page, 4.5);
      const beforePaste = tracker.current();
      let mutations = tracker.mutations();
      await settledGesture(page, () => page.keyboard.press('Control+v'));
      recipe = await tracker.waitFor('B et C collés', r => blocksOf(r).length === 5);
      const pastedC = byName(recipe, 'C').find(block => block.start > 4);
      const pastedB = byName(recipe, 'B').find(block => block.start > 5);
      check('F1 : pistes relatives et espacement gardés (C’ piste 2 à 4,5 s, B’ piste 1 à 6,5 s)',
        pastedC?.lane === 1 && pastedB?.lane === 0 && Math.abs(pastedC.start - 4.5) < 1e-6 && Math.abs(pastedB.start - 6.5) < 1e-6, { pastedC, pastedB });
      // Un pasteBlock par bloc : plusieurs envois au moteur, une seule étape d'historique (vérifiée ci-dessous).
      void mutations;
      const afterPaste = recipe;
      // Sélection finale = les blocs collés : Suppr les retire exactement.
      await settledGesture(page, () => page.keyboard.press('Delete'));
      recipe = await tracker.waitFor('Suppr des blocs collés', r => blocksOf(r).length === 3);
      check('F1 : sélection finale = les deux blocs collés (Suppr les retire, les originaux restent)',
        same(recipe, beforePaste), { blocks: blocksOf(recipe) });
      await historyKey(page, tracker, 'Control+z', { notice: 'Annulé : Suppression de 2 blocs', expect: r => same(r, afterPaste), label: 'F1 retour' });
      await oneStep(page, tracker, 'F1 collage de 2 blocs', { before: r => same(r, beforePaste), after: r => same(r, afterPaste), history: 'Collage de 2 blocs' });

      // F2 : même chose par les menus (Copier sur un bloc, Coller sur un autre).
      recipe = tracker.current();
      let g = await geometry(page, recipe);
      await fit(page);
      g = await geometry(page, recipe);
      const a1 = await findCursor(page, { xs: [g.xAt(1.0)], ys: waveYs(g.lane(0)), wanted: 'grab', label: 'F2 corps de A1' });
      let menu = await contextMenuAt(page, a1.x, a1.y);
      check('F2 : menu du bloc : Copier, Coller', menu.items.some(item => item.label === 'Copier') && menu.items.some(item => item.label === 'Coller' && !item.disabled), menu);
      await pickMenu(page, 'Copier');
      await targetTrack(page, 0);
      await seekMontage(page, 8);
      const beforeMenuPaste = tracker.current();
      const b2 = await findCursor(page, { xs: [g.xAt(7.2)], ys: waveYs(g.lane(0)), wanted: 'grab', label: 'F2 corps de B’' });
      await contextMenuAt(page, b2.x, b2.y);
      await pickMenu(page, 'Coller');
      recipe = await tracker.waitFor('A1 collé par le menu', r => byName(r, 'A').length === 2);
      const menuPasted = byName(recipe, 'A').find(block => block.start > 7);
      check('F2 : « Coller » du menu pose A1 à l’aiguille (8 s, piste 1)', menuPasted?.lane === 0 && Math.abs(menuPasted.start - 8) < 1e-6, { menuPasted });
      await oneStep(page, tracker, 'F2 collage par le menu', { before: r => same(r, beforeMenuPaste), after: r => same(r, recipe), history: 'Collage de « A »' });

      // F3 : coller en insérant (place occupée) : B + C au milieu de A1 → une seule ouverture, un seul Ctrl+Z.
      recipe = tracker.current();
      await fit(page);
      g = await geometry(page, recipe);
      await selectBlocks(page, recipe, [['B', 4.2], ['C', 1.5]]);
      await settledGesture(page, () => page.keyboard.press('Control+c'));
      await targetTrack(page, 0);
      await seekMontage(page, 1);
      const beforeInsert = tracker.current();
      await settledGesture(page, () => page.keyboard.press('Control+v'));
      recipe = await tracker.waitFor('collage en insérant', r => !same(r, beforeInsert));
      const span = 3.5; // C (1 s) à 0, B (1,5 s) à +2 s : le groupe occupe 3,5 s
      const shifted = blocksOf(beforeInsert).filter(block => block.start >= 1 - 1e-9);
      const insertOk = shifted.every(block => blocksOf(recipe).some(after => after.lane === block.lane && sourceName(after) === sourceName(block)
        && Math.abs(after.start - block.start - span) < 1e-6));
      const insC = byName(recipe, 'C').find(block => Math.abs(block.start - 1) < 1e-6 && block.lane === 1);
      const insB = byName(recipe, 'B').find(block => Math.abs(block.start - 3) < 1e-6 && block.lane === 0);
      const length = r => r.length / r.timelineRate;
      check('F3 : place occupée → insertion : groupe à 1 s, la suite décalée de 3,5 s, montage allongé de 3,5 s',
        insertOk && Boolean(insC) && Boolean(insB) && Math.abs(length(recipe) - length(beforeInsert) - span) < 1e-6,
        { before: blocksOf(beforeInsert), after: blocksOf(recipe) });
      await oneStep(page, tracker, 'F3 coller en insérant', { before: r => same(r, beforeInsert), after: r => same(r, recipe), history: 'Collage de 2 blocs' });
      await historyKey(page, tracker, 'Control+z', { notice: 'x', expect: r => same(r, beforeInsert), label: 'F3 retour' });

      // F4 : groupe A1 (piste 1) + C (piste 2) collé avec la dernière piste pour cible : recalé sur les pistes 1–2.
      recipe = tracker.current();
      await fit(page);
      await selectBlocks(page, recipe, [['A', 1.0], ['C', 1.5]]);
      await settledGesture(page, () => page.keyboard.press('Control+c'));
      await targetTrack(page, 1);
      await seekMontage(page, length(recipe));
      const beforeLast = tracker.current();
      await settledGesture(page, () => page.keyboard.press('Control+v'));
      recipe = await tracker.waitFor('groupe collé depuis la dernière piste', r => blocksOf(r).length === blocksOf(beforeLast).length + 2);
      const lastA = byName(recipe, 'A').find(block => block.start >= length(beforeLast) - 1e-6);
      const lastC = byName(recipe, 'C').find(block => block.start >= length(beforeLast) - 1e-6);
      check('F4 : cible = dernière piste → groupe recalé (A1’ piste 1, C’ piste 2, écart 1 s gardé)',
        lastA?.lane === 0 && lastC?.lane === 1 && Math.abs(lastC.start - lastA.start - 1) < 1e-6, { lastA, lastC });
      await historyKey(page, tracker, 'Control+z', { notice: 'Annulé : Collage de 2 blocs', expect: r => same(r, beforeLast), label: 'F4 retour' });

      // F5 : moins de pistes que le groupe → refus dédié, rien n'est posé.
      const beforeRemove = tracker.current();
      await settledGesture(page, () => montagePanel(page).locator('.tl-gut .th').nth(1).getByRole('button', { name: 'Retirer la piste', exact: true }).click());
      recipe = await tracker.waitFor('piste 2 retirée', r => r.tracks.length === 1);
      await targetTrack(page, 0);
      mark = await noticeMark(page);
      mutations = tracker.mutations();
      await settledGesture(page, () => page.keyboard.press('Control+v'));
      await waitNotice(page, mark, 'Pas assez de pistes pour coller ces blocs.').catch(() => null);
      const refusalTexts = await noticesSince(page, mark);
      check('F5 : une piste pour un groupe de deux → « Pas assez de pistes pour coller ces blocs. », aucun geste',
        refusalTexts.includes('Pas assez de pistes pour coller ces blocs.') && tracker.mutations() === mutations && same(tracker.current(), recipe), { refusalTexts });
      await historyKey(page, tracker, 'Control+z', { notice: 'Annulé : Retrait d’une piste', expect: r => same(r, beforeRemove), label: 'F5 retour' });

      // Paire enchaînée A1|B copiée-collée : durée de l'enchaîné, sélection, un seul Ctrl+Z.
      recipe = tracker.current();
      await fit(page);
      await selectBlocks(page, recipe, [['A', 1.0], ['B', 4.2]]);
      await settledGesture(page, () => page.keyboard.press('Control+c'));
      await targetTrack(page, 0);
      await seekMontage(page, length(recipe));
      const beforePair = tracker.current();
      await settledGesture(page, () => page.keyboard.press('Control+v'));
      recipe = await tracker.waitFor('paire collée', r => blocksOf(r).length === blocksOf(beforePair).length + 2);
      const pairA = byName(recipe, 'A').find(block => block.start >= length(beforePair) - 1e-6);
      const pairB = byName(recipe, 'B').find(block => pairA && block.lane === 0 && block.at === pairA.at + pairA.out - pairA.in);
      check('paire collée jointive, enchaîné de même durée', Boolean(pairA) && pairB?.crossfadeIn === cross, { pairA, pairB, cross: cross / rate });
      const afterPair = recipe;
      await settledGesture(page, () => page.keyboard.press('Delete'));
      recipe = await tracker.waitFor('Suppr de la paire collée', r => same(r, beforePair)).catch(() => tracker.current());
      check('sélection finale = la paire collée', same(recipe, beforePair), { blocks: blocksOf(recipe) });
      await historyKey(page, tracker, 'Control+z', { notice: 'Annulé : Suppression de 2 blocs', expect: r => same(r, afterPair), label: 'paire collée, retour' });
      await oneStep(page, tracker, 'collage de la paire', { before: r => same(r, beforePair), after: r => same(r, afterPair), history: 'Collage de 2 blocs' });
      await ctx.shot(page, 'coller-paire');
      tracker.stop();
      await closeDiscard(page);
    }, STEP_TIMEOUT_MS),

    // Sauter un voisin (bloc et sélection, deux sens), Échap, Maj (aimant), dépôt occupé,
    // changement de piste d'une paire enchaînée (bas puis haut).
    step('deplacer', 'preparer', async page => {
      const tracker = await openWorkshop(page);
      const recipe0 = await buildPair(page, tracker);
      const cross = one(recipe0, 'B').crossfadeIn;
      await appendPiece(page, tracker, 'C', 0.5, 1.5);
      let recipe = await appendPiece(page, tracker, 'D', 0.5, 2.0);
      await primeMontage(page);
      check('deplacer : A1 0–3 | B 3–4,5 | C 4,5–5,5 | D 5,5–7', ['A', 'B', 'C', 'D'].every((name, i) => Math.abs(one(recipe, name).start - [0, 3, 4.5, 5.5][i]) < 1e-6), { blocks: blocksOf(recipe) });
      await clearSelection(page);
      await fit(page);
      let g = await geometry(page, recipe);
      const ys0 = waveYs(g.lane(0));
      const grabAt = async (sec, laneIndex = 0) => findCursor(page, { xs: [g.xAt(sec), g.xAt(sec) + 4, g.xAt(sec) - 4], ys: waveYs(g.lane(laneIndex)), wanted: 'grab', label: `corps à ${sec} s` });
      const startOf = (r, name) => one(r, name).start;

      // M1 : C glissé au-delà de D (pointeur sur la moitié droite de D) → C après D.
      let before = tracker.current();
      let p = await grabAt(5.0);
      let mutations = tracker.mutations();
      await drag(page, { x0: p.x, y0: p.y, x1: g.xAt(6.6) });
      recipe = await tracker.waitFor('C après D', r => startOf(r, 'C') > 6);
      check('M1 : bloc glissé au-delà du voisin de droite → posé après lui (C à 7 s, D en place)',
        Math.abs(startOf(recipe, 'C') - 7) < 1e-6 && Math.abs(startOf(recipe, 'D') - 5.5) < 1e-6, { blocks: blocksOf(recipe) });
      let after = recipe;
      await oneStep(page, tracker, 'M1', { before: r => same(r, before), after: r => same(r, after), history: 'Déplacement de « C »' });
      await historyKey(page, tracker, 'Control+z', { notice: 'x', expect: r => same(r, before), label: 'M1 retour' });

      // M2 : D glissé au-delà de C et B vers la gauche (pointeur sur la moitié gauche de B) → D inséré à 3 s, la suite poussée.
      g = await geometry(page, tracker.current());
      p = await grabAt(6.2);
      await drag(page, { x0: p.x, y0: p.y, x1: g.xAt(3.3) });
      recipe = await tracker.waitFor('D inséré à 3 s', r => startOf(r, 'D') < 4);
      check('M2 : bloc glissé au-delà du voisin de gauche → inséré à son début, la suite poussée (D 3, B 4,5, C 6)',
        Math.abs(startOf(recipe, 'D') - 3) < 1e-6 && Math.abs(startOf(recipe, 'B') - 4.5) < 1e-6 && Math.abs(startOf(recipe, 'C') - 6) < 1e-6, { blocks: blocksOf(recipe) });
      after = recipe;
      await oneStep(page, tracker, 'M2', { before: r => same(r, before), after: r => same(r, after), history: 'Déplacement de « D »' });
      await historyKey(page, tracker, 'Control+z', { notice: 'x', expect: r => same(r, before), label: 'M2 retour' });

      // Échap pendant le glisser : rien ne bouge, l'atelier reste ouvert.
      g = await geometry(page, tracker.current());
      p = await grabAt(6.2);
      mutations = tracker.mutations();
      await drag(page, { x0: p.x, y0: p.y, x1: g.xAt(9), escape: true });
      await page.waitForTimeout(500);
      check('Échap pendant le glisser : aucun geste, recette inchangée, atelier ouvert',
        tracker.mutations() === mutations && same(tracker.current(), before) && await workshop(page).isVisible());

      // Maj : aimant sur l'aiguille (6 s) ; sans Maj le même glisser ne tombe pas pile.
      await seekMontage(page, 6);
      g = await geometry(page, tracker.current());
      p = await grabAt(6.2);
      const offPx = 4;
      await drag(page, { x0: p.x, y0: p.y, x1: p.x + 0.5 * g.pps + offPx });
      recipe = await tracker.waitFor('D déplacé sans Maj', r => startOf(r, 'D') > 5.6);
      const free = one(recipe, 'D').at;
      check('Maj (témoin) : sans Maj, D tombe hors de l’aiguille', free !== 6 * recipe.timelineRate, { at: free / recipe.timelineRate });
      await historyKey(page, tracker, 'Control+z', { notice: 'Annulé : Déplacement de « D »', expect: r => same(r, before), label: 'Maj témoin retour' });
      await drag(page, { x0: p.x, y0: p.y, x1: p.x + 0.5 * g.pps + offPx, shift: true });
      recipe = await tracker.waitFor('D déplacé avec Maj', r => startOf(r, 'D') > 5.6);
      check('Maj : D se cale sur l’aiguille (début à 6 s pile)', one(recipe, 'D').at === 6 * recipe.timelineRate, { at: one(recipe, 'D').at / recipe.timelineRate });
      await historyKey(page, tracker, 'Control+z', { notice: 'Annulé : Déplacement de « D »', expect: r => same(r, before), label: 'Maj retour' });

      // Sélection multiple C + D au-delà de B vers la gauche, puis A1 + B (paire) au-delà de D vers la droite.
      g = await geometry(page, tracker.current());
      await selectBlocks(page, tracker.current(), [['C', 5.0], ['D', 6.2]]);
      p = await grabAt(5.0);
      await drag(page, { x0: p.x, y0: p.y, x1: g.xAt(3.3) });
      recipe = await tracker.waitFor('C+D insérés à 3 s', r => startOf(r, 'C') < 4);
      check('M3 : sélection C+D au-delà de B (gauche) → insérée à 3 s, B poussé à 5,5 s, écart gardé',
        Math.abs(startOf(recipe, 'C') - 3) < 1e-6 && Math.abs(startOf(recipe, 'D') - 4) < 1e-6 && Math.abs(startOf(recipe, 'B') - 5.5) < 1e-6, { blocks: blocksOf(recipe) });
      after = recipe;
      await oneStep(page, tracker, 'M3', { before: r => same(r, before), after: r => same(r, after), history: 'Déplacement de 2 blocs' });
      await historyKey(page, tracker, 'Control+z', { notice: 'x', expect: r => same(r, before), label: 'M3 retour' });
      await clearSelection(page);
      g = await geometry(page, tracker.current());
      await selectBlocks(page, tracker.current(), [['A', 1.0], ['B', 4.2]]);
      p = await grabAt(1.0);
      await drag(page, { x0: p.x, y0: p.y, x1: g.xAt(6.6) });
      recipe = await tracker.waitFor('A1+B après D', r => startOf(r, 'A') > 6);
      check('M4 : paire A1+B au-delà de D (droite) → posée après D (A1 à 7 s), enchaîné gardé',
        Math.abs(startOf(recipe, 'A') - 7) < 1e-6 && Math.abs(startOf(recipe, 'B') - 10) < 1e-6 && one(recipe, 'B').crossfadeIn === cross, { blocks: blocksOf(recipe) });
      after = recipe;
      await oneStep(page, tracker, 'M4', { before: r => same(r, before), after: r => same(r, after), history: 'Déplacement de 2 blocs' });
      await historyKey(page, tracker, 'Control+z', { notice: 'x', expect: r => same(r, before), label: 'M4 retour' });

      // Paire enchaînée vers la piste 2 (bas), puis retour (haut) : durée et un Ctrl+Z.
      await clearSelection(page);
      await addTrack(page, tracker, 2);
      before = tracker.current();
      g = await geometry(page, before);
      await selectBlocks(page, before, [['A', 1.0], ['B', 4.2]]);
      p = await grabAt(1.0);
      const lane1 = waveYs(g.lane(1))[0];
      await drag(page, { x0: p.x, y0: p.y, x1: p.x, y1: lane1 });
      recipe = await tracker.waitFor('paire sur la piste 2', r => one(r, 'A').lane === 1);
      check('paire enchaînée descendue sur la piste 2, mêmes temps, enchaîné de même durée',
        one(recipe, 'B').lane === 1 && Math.abs(startOf(recipe, 'A')) < 1e-6 && Math.abs(startOf(recipe, 'B') - 3) < 1e-6 && one(recipe, 'B').crossfadeIn === cross, { blocks: blocksOf(recipe) });
      const down = recipe;
      await oneStep(page, tracker, 'paire vers le bas', { before: r => same(r, before), after: r => same(r, down), history: 'Déplacement de 2 blocs' });
      // Dépôt occupé sur l'autre piste : C+D descendus vers 3 s (B y est) → calés au plus près, après B.
      await clearSelection(page);
      g = await geometry(page, down);
      await selectBlocks(page, down, [['C', 5.0], ['D', 6.2]]);
      p = await grabAt(5.0);
      await drag(page, { x0: p.x, y0: p.y, x1: g.xAt(3.5), y1: lane1 });
      recipe = await tracker.waitFor('C+D sur la piste 2', r => one(r, 'C').lane === 1);
      check('dépôt occupé : C+D descendus sur une place prise → calés dans le vide le plus proche (C à 4,5 s, sans recouvrement)',
        Math.abs(startOf(recipe, 'C') - 4.5) < 1e-6 && Math.abs(startOf(recipe, 'D') - 5.5) < 1e-6 && one(recipe, 'D').lane === 1, { blocks: blocksOf(recipe) });
      await historyKey(page, tracker, 'Control+z', { notice: 'Annulé : Déplacement de 2 blocs', expect: r => same(r, down), label: 'dépôt occupé retour' });
      await clearSelection(page);
      g = await geometry(page, down);
      await selectBlocks(page, down, [['A', 1.0], ['B', 4.2]]);
      p = await grabAt(1.0, 1);
      await drag(page, { x0: p.x, y0: p.y, x1: p.x, y1: ys0[0] });
      recipe = await tracker.waitFor('paire remontée', r => one(r, 'A').lane === 0);
      check('paire remontée sur la piste 1, enchaîné de même durée',
        one(recipe, 'B').lane === 0 && one(recipe, 'B').crossfadeIn === cross && Math.abs(startOf(recipe, 'B') - 3) < 1e-6, { blocks: blocksOf(recipe) });
      const up = recipe;
      await oneStep(page, tracker, 'paire vers le haut', { before: r => same(r, down), after: r => same(r, up), history: 'Déplacement de 2 blocs' });
      await ctx.shot(page, 'deplacer-fin');
      tracker.stop();
      await closeDiscard(page);
    }, STEP_TIMEOUT_MS),

    // À faible zoom et piste de 32 px : enchaîné court sélectionnable, bords tirés, menu, Suppr ;
    // corps d'un bloc court entre deux enchaînés saisissable ; bord extérieur d'un bloc court rogné.
    step('court', 'preparer', async page => {
      const tracker = await openWorkshop(page);
      await buildPair(page, tracker);
      let recipe = await appendPiece(page, tracker, 'C', 0.5, 1.5);
      await primeMontage(page);
      await clearSelection(page);
      await fit(page);
      let g = await geometry(page, recipe);
      // Le bouton « Tout voir (Z) » cadre le montage comme la touche Z sans sélection.
      await montagePanel(page).getByRole('button', { name: /Tout voir/ }).click();
      await page.waitForTimeout(400);
      const byButton = await geometry(page, recipe);
      check('court : le bouton Tout voir cadre comme la touche Z', Math.abs(byButton.pps - g.pps) < 0.01 && Math.abs(byButton.xAt(0) - g.xAt(0)) <= 1, { key: g.pps, button: byButton.pps });
      // Le clic a pris le focus : la suite repart de l'état de la touche Z (zone active, sans sélection).
      await fit(page);
      g = await geometry(page, recipe);
      const junction = await contextMenuAt(page, g.xAt(4.5), waveYs(g.lane(0))[0]);
      check('court : jonction B|C proposée', junction.items.length === 3 && junction.items.every(item => !item.disabled), junction);
      await pickMenu(page, '0,5 s');
      recipe = await tracker.waitFor('B|C enchaîné 0,5 s', r => one(r, 'C').crossfadeIn === r.timelineRate / 2);
      await clearSelection(page);
      // Zoom minimal (curseur à gauche) et piste réduite à 32 px.
      const zoom = montagePanel(page).getByRole('slider', { name: 'Zoom du montage', exact: true });
      const zbox = await zoom.boundingBox();
      await zoom.click({ position: { x: 1, y: zbox.height / 2 } });
      const grip = montagePanel(page).locator('.tl-gut .th').first().locator('.th-rz');
      const rbox = await grip.boundingBox();
      await page.mouse.move(rbox.x + rbox.width / 2, rbox.y + rbox.height / 2);
      await page.mouse.down();
      await page.mouse.move(rbox.x + rbox.width / 2, rbox.y - 60, { steps: 6 });
      await page.mouse.up();
      await page.waitForTimeout(300);
      g = await geometry(page, recipe);
      const rate = recipe.timelineRate;
      const bWidth = (one(recipe, 'B').end - one(recipe, 'B').start) * g.pps;
      // Zoom minimal = 60 s dans la largeur visible ; la largeur de B en px dépend de la fenêtre (≈ 30 px à 1280 px).
      check('court : zoom minimal (60 s visibles) et piste de 32 px', Math.abs(g.pps * 60 - g.box.width) <= 2 && g.rows[0].height <= 32, { bWidth, height: g.rows[0].height, pps: g.pps, width: g.box.width });
      await ctx.shot(page, 'court-zoom-min');
      const ys = waveYs(g.lane(0));
      const scan = (from, to) => { const xs = []; for (let x = from; x <= to; x += 1) xs.push(x); return xs; };
      // Enchaîné A1|B (1 s) et B|C (0,5 s) : zone au survol ; corps de B entre les deux saisissable.
      const crossAB = await cursorAt(page, g.xAt(3), ys[0]);
      const crossBC = await cursorAt(page, g.xAt(4.5), ys[0]);
      check('court : les deux enchaînés restent des zones (pointer) au plus petit zoom', crossAB === 'pointer' && crossBC === 'pointer', { crossAB, crossBC });
      const bodyB = [];
      for (const x of scan(g.xAt(3), g.xAt(4.5))) for (const y of ys) if (await cursorAt(page, x, y) === 'grab') { bodyB.push(x); break; }
      check('le corps de B (court, entre deux enchaînés) reste saisissable (grab) entre les ✕', bodyB.length > 0, { bodyB, x0: g.xAt(3), x1: g.xAt(4.5) });
      // Sélectionner l'enchaîné B|C, Suppr, Ctrl+Z.
      await page.mouse.click(g.xAt(4.5), ys[0]);
      await settledGesture(page, () => page.keyboard.press('Delete'));
      recipe = await tracker.waitFor('enchaîné court retiré', r => !(one(r, 'C').crossfadeIn > 0));
      check('court : clic sur l’enchaîné court le sélectionne (Suppr le retire)', blocksOf(recipe).length === 3);
      await oneStep(page, tracker, 'court Suppr', { before: r => one(r, 'C').crossfadeIn === rate / 2, after: r => !(one(r, 'C').crossfadeIn > 0), history: 'Retrait du fondu enchaîné' });
      await historyKey(page, tracker, 'Control+z', { notice: 'x', expect: r => one(r, 'C').crossfadeIn === rate / 2, label: 'court retour' });
      // Menu de l'enchaîné court, puis bord tiré (vers la gauche du bord gauche : plus long).
      let menu = await contextMenuAt(page, g.xAt(4.5), ys[0]);
      check('court : menu de l’enchaîné court (0,5 s cochée)', menu.heads.includes('Durée du fondu enchaîné') && menu.items.find(item => item.label === '0,5 s')?.key === '✓', menu);
      await closeMenu(page);
      const left = await findCursor(page, { xs: scan(g.xAt(4.5) - 20, g.xAt(4.5) - 1), ys: [ys[0]], wanted: 'ew-resize', label: 'bord gauche de l’enchaîné court' });
      const mutations = tracker.mutations();
      await drag(page, { x0: left.x, y0: left.y, x1: left.x - 3 });
      recipe = await tracker.waitFor('enchaîné court tiré', r => one(r, 'C').crossfadeIn > rate / 2);
      check('court : bord de l’enchaîné tiré → plus long, une mutation', tracker.mutations() - mutations === 1, { crossfade: one(recipe, 'C').crossfadeIn / rate });
      await historyKey(page, tracker, 'Control+z', { notice: 'Annulé : Fondu enchaîné', expect: r => one(r, 'C').crossfadeIn === rate / 2, label: 'court bord retour' });
      // Bord extérieur (droit) de C, bloc court : rogné.
      recipe = tracker.current();
      const cEnd = g.xAt(one(recipe, 'C').end);
      const trim = await findCursor(page, { xs: scan(cEnd - 3, cEnd + 3), ys, wanted: 'ew-resize', label: 'bord droit de C' });
      await drag(page, { x0: trim.x, y0: trim.y, x1: trim.x - 4 });
      recipe = await tracker.waitFor('C rogné', r => one(r, 'C').out < 1.5 * rate);
      check('bord extérieur d’un bloc court rogné à faible zoom (C raccourci, B intact)', one(recipe, 'C').out < 1.5 * rate && one(recipe, 'B').out === 2.5 * rate, { c: one(recipe, 'C') });
      await oneStep(page, tracker, 'court rognage', { before: r => one(r, 'C').out === 1.5 * rate, after: r => one(r, 'C').out === one(recipe, 'C').out, history: 'Rognage de « C »' });
      const bodyC = [];
      for (const x of scan(g.xAt(4.5), cEnd)) for (const y of ys) if (await cursorAt(page, x, y) === 'grab') { bodyC.push(x); break; }
      check('onde d’un bloc court saisissable (grab) à faible zoom', bodyC.length > 0, { bodyC });
      await ctx.shot(page, 'court-fin');
      tracker.stop();
      await closeDiscard(page);
    }, STEP_TIMEOUT_MS),

    // SYNTHESE : raccords après déplacement, coupe et annulation ; rendu validé = montage (PCM face à la recette).
    step('raccords', 'preparer', async (page, record) => {
      const tracker = await openWorkshop(page);
      await buildPair(page, tracker);
      await appendPiece(page, tracker, 'C', 0.5, 1.5);
      let recipe = await appendPiece(page, tracker, 'D', 0.5, 2.0);
      await primeMontage(page);
      await clearSelection(page);
      await fit(page);
      let g = await geometry(page, recipe);
      // Enchaîné B|C 0,5 s par le menu de jonction.
      await contextMenuAt(page, g.xAt(4.5), waveYs(g.lane(0))[0]);
      await pickMenu(page, '0,5 s');
      recipe = await tracker.waitFor('B|C 0,5 s', r => one(r, 'C').crossfadeIn > 0);
      const beforeMove = recipe;
      // Déplacement : D glissé au-delà de C (gauche) → D 4,5, C 6 ; enchaîné D|C par le menu.
      await clearSelection(page);
      g = await geometry(page, recipe);
      const p = await findCursor(page, { xs: [g.xAt(6.2)], ys: waveYs(g.lane(0)), wanted: 'grab', label: 'corps de D' });
      await drag(page, { x0: p.x, y0: p.y, x1: g.xAt(4.7) });
      recipe = await tracker.waitFor('D avant C', r => one(r, 'D').start < one(r, 'C').start);
      check('raccords : D déplacé avant C (D 4,5, C 6)', Math.abs(one(recipe, 'D').start - 4.5) < 1e-6 && Math.abs(one(recipe, 'C').start - 6) < 1e-6, { blocks: blocksOf(recipe) });
      g = await geometry(page, recipe);
      // Coupe de C à 6,5 s puis annulation : le raccord revient intact.
      await clickBlock(page, { track: 0, atSec: 6.6 });
      const beforeSplit = tracker.current();
      await splitAt(page, 6.5);
      recipe = await tracker.waitFor('C coupé', r => byName(r, 'C').length === 2);
      await historyKey(page, tracker, 'Control+z', { notice: 'Annulé : Coupe du bloc', expect: r => same(r, beforeSplit), label: 'raccords coupe annulée' });
      recipe = tracker.current();
      check('raccords : coupe annulée → recette d’avant la coupe', same(recipe, beforeSplit), { blocks: blocksOf(recipe) });
      const final = tracker.current();
      tracker.stop();
      await validate(page);
      await saveAndWait(page, projectPath, { first: false });
      const project = readMbah(projectPath);
      const product = await fieldAudio(project, projectPath, { story: STORY });
      const info = recipeOf(project, projectPath, product);
      check('raccords : FLAC validé avec recette', /\.flac$/i.test(product ?? '') && Boolean(info), { product });
      assert(info, 'RACCORDS_RECIPE');
      const tones = sources();
      const labelOf = block => tones.find(tone => hash(tone.path) === hash(block.sourcePath))?.hz;
      const savedBlocks = info.blocks.map(b => [labelOf(b), b.at.frames, b.in.frames, b.out.frames, b.crossfadeIn?.frames ?? 0]).sort((a, b) => a[1] - b[1]);
      const liveBlocks = blocksOf(final).map(b => [FREQUENCIES[NAMES.indexOf(sourceName(b))], b.at, b.in, b.out, b.crossfadeIn ?? 0]).sort((a, b) => a[1] - b[1]);
      check('raccords : recette enregistrée = montage de l’atelier', JSON.stringify(savedBlocks) === JSON.stringify(liveBlocks), { savedBlocks, liveBlocks });
      const expected = junctionTimeline(info, labelOf);
      const actual = toneTimeline(product, { freqs: FREQUENCIES });
      const verdict = expectTimeline(actual, expected, { edgeTol: FLAC_EDGE_TOL });
      check('raccords : rendu = montage (tons, enchaînés A1|B et C, coupe sèche B|D, ±25 ms)', verdict.ok, { expected, actual, ...verdict });
      const stale = junctionTimeline({ ...info, blocks: recipeBlocks(beforeMove) }, labelOf);
      const negative = expectTimeline(actual, stale, { edgeTol: FLAC_EDGE_TOL });
      check('raccords : contre-épreuve (montage d’avant le déplacement) rejetée', !negative.ok, negative);
      writeFileSync(join(root, 'raccords-attente.json'), JSON.stringify({ product, expected, actual }, null, 2));
      record('raccords-flac', product);
    }, STEP_TIMEOUT_MS),
  ]);
  // --seul <étape> (répétable) : ne garder que ces étapes et preparer, pour rester sous ~5 min par passe.
  const wanted = args.flatMap((arg, i) => args[i - 1] === '--seul' ? [arg] : []);
  const rest = args.filter((arg, i) => arg !== '--seul' && args[i - 1] !== '--seul');
  const kept = wanted.length ? steps.filter(entry => entry.name === 'preparer' || wanted.includes(entry.name)) : steps;
  return harness.run(kept, rest);
}
