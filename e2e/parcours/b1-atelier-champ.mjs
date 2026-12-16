// h1 mesuré à chaud (hors compilation) : preparer 45–75 s ; monter 60–100 s ;
// ecouter 25–45 s. h2 ajoute une relance et une génération (plan : ~9 min menus).
// B garde 1 s de réserve source avant la coupe pour ouvrir la jonction A/B.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { config } from '../lib/config.mjs';
import { createRun } from '../lib/run-context.mjs';
import { defineSteps, GENERATION_STEP_TIMEOUT_MS } from '../lib/steps.mjs';
import { newProject, goHome, generatePack, waitValidationSettled } from '../lib/actions.mjs';
import {
  dropOnTree, dropOnMediaExplorer, editorCard, openProjectDialog,
  pickAudioField, pickImageField, treeRoot, setPackTitle,
} from '../lib/c2-helpers.mjs';
import { synthImage } from '../lib/fixtures.mjs';
import { hash, filesUnder, settledGesture, until, importGraphAudio } from '../lib/c10-helpers.mjs';
import { readGraphView, repairGraphEndings, sameDocument, selectGraphNode } from '../lib/c4-helpers.mjs';
import { createTone, clearWitness, witnessAfter, isTone, isSilent } from '../lib/audio-output-helpers.mjs';
import { saveAndWait } from '../lib/strict-oracles.mjs';
import { withFileHolders } from '../lib/file-holders.mjs';
import { readMbah, fieldAudio, recipeOf, sameProject } from '../lib/project-oracle.mjs';
import { setPackAudioOptions } from '../lib/pack-options.mjs';
import { toneTimeline, expectTimeline, FLAC_EDGE_TOL, MP3_EDGE_TOL, pcmHash, levelDb, decodePcm } from '../lib/tone-oracle.mjs';
import { packVerdict } from '../lib/pack-verdict.mjs';
import { b1VariantPlan } from '../lib/b1-variants.mjs';
import { graphUndoPoint } from '../lib/b1-graph-focus.mjs';
import { createStepRoot } from '../lib/step-root.mjs';
import { ffmpeg } from '../lib/audio-oracles.mjs';
import { B1_IPC_ALLOW, expectedMontage, invertedMontage } from '../lib/b1-audio.mjs';
import { timelineExtent } from '../../src/components/AudioWorkshop/workshopTimeline.js';
import { hasLevelLine } from '../../src/components/AudioWorkshop/workshopLevels.js';
import {
  workshop, openFromField, openInSource, pose, setMarks, splitAt, clickBlock, deleteSelected,
  closeNextGap, crossfadeSelected, blockGain, validate, activateZone, seekMontage, closeDiscard,
} from '../lib/workshop.mjs';

const NAME = 'b1-atelier-champ';
const STORY = 'A';
// builder/story_branch.rs:228 : écran de lecture d'une histoire menus neuve.
const STORY_SCREEN = `Histoire - ${STORY}`;
const FREQUENCIES = [440, 880, 660];

export async function run(args = []) {
  const plan = b1VariantPlan(args);
  const ctx = withFileHolders(() => createRun(NAME));
  const summary = { done: [], failed: [], skipped: [], pending: [], resume: [], stepRuns: [] };
  for (const { variant, args: ownArgs } of plan) {
    const result = await runVariant(ctx, variant, ownArgs);
    for (const key of Object.keys(summary)) summary[key].push(...result[key]);
  }
  ctx.finish({ resume: summary.resume, stepRuns: summary.stepRuns });
  return { ...summary, passed: !ctx.steps.some(step => step.ok === false) };
}

async function runVariant(ctx, variant, args) {
  const root = resolve(config.workDir, 'b1', variant);
  const projectDir = join(root, 'projet');
  const sourcesDir = join(root, 'sources');
  const outputDir = join(root, 'sortie');
  const projectPath = join(projectDir, 'Mes histoires', 'Été', "Histoire d'Émile.mbah");
  const manifestPath = join(sourcesDir, 'sha256.json');
  const harness = createStepRoot(ctx, {
    name: NAME, variant, root,
    folders: ['projet', 'workspace', { name: 'sortie', optional: true }],
    allow: B1_IPC_ALLOW,
    afterRestore: () => mkdirSync(dirname(projectPath), { recursive: true }),
    afterSnapshot: (_name, record) => record('sources-sha256', manifestPath),
    async open({ page }) {
      assert(await openProjectDialog(page, projectPath), 'ouverture du projet fixe');
      await editor.field(page);
    },
  });
  const { guard, remove, check, step, stop } = harness;
  const sources = () => JSON.parse(readFileSync(manifestPath, 'utf8'));
  const graphField = page => page.locator('.advanced-media-field--audio [data-drop-kind="audio"]');
  const editors = {
    menus: {
      async setup(page, tones) {
        // Navigation hors des fréquences reconnues par l'oracle du montage.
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
      },
      field: storyField,
      readField: async project => fieldAudio(project, projectPath, { story: STORY }),
      undoTarget: page => page.locator('[data-os-drop-zone="treepanel"] .tree'),
      screenName: STORY_SCREEN,
    },
    graphe: {
      async setup(page, tones) {
        await newProject(page, 'advanced');
        assert(await selectGraphNode(page, 'Écran 1', 'stage'), 'PREPARER_GRAPH_STAGE');
        await importGraphAudio(page, graphField(page), tones[0].path);
        // L'entrée neuve a OK actif sans destination : « En faire une fin »
        // coupe OK, la fin automatique et Accueil sur cet écran d'entrée.
        await repairGraphEndings(page);
      },
      async field(page) {
        assert(await selectGraphNode(page, 'Écran 1', 'stage'), 'GRAPH_STAGE');
        const target = graphField(page);
        // AudioField.jsx:543 / fr/tree.json:18 : apostrophe typographique U+2019,
        // comme openFromField ; l'apostrophe ASCII laisse expirer waitFor.
        await target.getByRole('button', { name: 'Éditer l’audio', exact: true }).waitFor();
        assert.equal(await target.count(), 1, 'champ audio graphe rempli unique');
        return target;
      },
      async readField(project) {
        const { view } = await readGraphView(harness.app().page, projectPath);
        return fieldAudio(project, projectPath, { stage: 'Écran 1' }, { view });
      },
      // GraphCanvasStage : hôte non tabulable. Un clic sur le fond visible
      // rend le clavier au document (useAppShortcuts / isEditableTarget).
      undoTarget: page => page.locator('.advanced-canvas__host'),
      // advanced_export -> preparation::prepare_export_copy clone les noms d'auteur.
      screenName: 'Écran 1',
    },
  };
  const editor = editors[variant];
  const field = project => editor.readField(project);
  async function storyField(page) {
    // Le profil frais ne conserve aucune sélection ; repartir de la cible nommée.
    await page.locator('[data-os-drop-zone="treepanel"]').getByText(STORY, { exact: true }).click();
    const card = editorCard(page, "L'histoire");
    await card.waitFor();
    // AudioField expose la cible réelle ; ne pas confondre récit et sélection.
    const target = card.locator('[data-drop-kind="audio"][data-media-field="audio"]');
    await target.getByRole('button', { name: 'Éditer l’audio', exact: true }).waitFor();
    assert.equal(await target.count(), 1, 'champ récit rempli unique');
    return target;
  }

  const steps = defineSteps([
    step('preparer', null, async (page, record) => {
      remove(sourcesDir);
      mkdirSync(sourcesDir, { recursive: true });
      const tones = FREQUENCIES.map((hz, index) => {
        const tone = createTone(sourcesDir, ['A', 'B', 'C'][index], hz, [4, 3, 2][index]);
        return { ...tone, sha256: hash(tone.path) };
      });
      writeFileSync(manifestPath, JSON.stringify(tones, null, 2));
      await editor.setup(page, tones);
      for (const tone of tones.slice(1)) await settledGesture(page, () => dropOnMediaExplorer(page, tone.path));
      assert(await setPackTitle(page, 'Atelier champ'), 'PREPARER_PACK_TITLE');
      await setPackAudioOptions(page, { harmonize: false, silence: 'Ne rien faire' });
      await saveAndWait(page, projectPath, { first: true });
      const validation = await waitValidationSettled(page, { timeout: 30_000 });
      const valid = validation.settled && validation.valid === true;
      check('PREPARER_VALIDATION_ZERO : pastille valide avant monter', valid, validation);
      assert(valid, 'PREPARER_VALIDATION_ZERO');
      check('.mbah écrit au chemin fixe', existsSync(projectPath));
      const project = readMbah(projectPath);
      const audio = await field(project);
      check('champ récit : SHA-256 de A', audio && hash(audio) === tones[0].sha256, { audio });
      check('options relues : harmonisation coupée, silences Ne rien faire',
        project.globalOptions.harmonizeLoudness === false && project.globalOptions.silenceMode === 'off', { options: project.globalOptions });
      record('projet', projectPath);
    }),
    step('monter', 'preparer', async (page, record, { name }) => {
      const tones = sources();
      const before = await field(readMbah(projectPath));
      await openFromField(page, await editor.field(page));
      await openInSource(page, `${tones[1].name}.wav`);
      await setMarks(page, 1.0, 3.0);
      await pose(page, 'E');
      await openInSource(page, `${tones[2].name}.wav`);
      await setMarks(page, 0.5, 1.5);
      await pose(page, 'E');
      // TimelinePanel : curseur logarithmique 1–200 ; vers 38/100 ≈ 7,5×.
      // Home/flèches sont interceptés par useWorkshopShortcuts (transport),
      // même avec le focus : régler le curseur à la souris.
      const zoom = page.getByRole('slider', { name: 'Zoom du montage', exact: true });
      const zoomBox = await zoom.boundingBox();
      assert(zoomBox, 'curseur Zoom du montage visible');
      await zoom.click({ position: { x: zoomBox.width * 0.38, y: zoomBox.height / 2 } });
      // Aucun élément DOM par bloc : drawBlock dessine dans le canvas visible.
      // L'espaceur porte la largeur totale utilisée par pixelsPerSecond.
      // C = 1 s (le plus court), montage = 7 s ; garder 48 px de prise,
      // et les préconditions de la ligne de niveau (24 px, piste ≥43 px, non compacte).
      await until(page, 'zoom : bloc C (1 s) ≥48 px et ligne de niveau disponible', async () => {
        const totalWidth = await page.locator('.tl-sec .aw-wave-spacer').evaluate(el => el.getBoundingClientRect().width);
        const width = totalWidth / timelineExtent(7) * 1;
        const lane = await page.locator('.tl-sec .tl-gut .th').first().evaluate(el => ({
          laneHeight: parseFloat(el.style.height), compact: !el.querySelector('.th-rz'),
        }));
        return width >= 48 && hasLevelLine({ width, ...lane });
      });
      await splitAt(page, 2);
      await clickBlock(page, { track: 0, atSec: 3 });
      await deleteSelected(page);
      await closeNextGap(page);
      await clickBlock(page, { track: 0, atSec: 3.5 });
      await crossfadeSelected(page);
      await blockGain(page, { track: 0, atSec: 4.5, db: -6 });
      await validate(page);
      await saveAndWait(page, projectPath, { first: false });
      const project = readMbah(projectPath);
      const product = await field(project);
      check('nouveau FLAC affecté au récit', product !== before && /\.flac$/i.test(product), { before, product });
      const probe = ffmpeg(['-i', product, '-f', 'null', '-']);
      check('FLAC 16 bits relu par ffmpeg', /Audio: flac[^\r\n]*\bs16\b/.test(probe), { probe });
      check('A, B et C sources intacts (SHA-256)', tones.every(tone => hash(tone.path) === tone.sha256));
      const partials = filesUnder(root).filter(path => path.endsWith('.partial'));
      check('aucun .partial sous la racine', partials.length === 0, { partials });
      const info = recipeOf(project, projectPath, product);
      assert(info, 'recette du produit relue');
      check('recette : 3 blocs et sources existantes', info.blocks.length === 3 && info.sources.every(source => source.exists));
      const blocks = [...info.blocks].sort((a, b) => a.at.frames - b.at.frames);
      const near = (a, b) => Math.abs(a - b) <= 0.05 + 1e-9;
      check('recette conforme aux gestes à ±50 ms', info.tracks.length === 1 && info.tracks[0].gainDb === 0
        && blocks.length === 3 && blocks.every((block, i) =>
        hash(block.sourcePath) === tones[i].sha256 && near(block.at.seconds, [0, 2, 4][i])
        && near(block.in.seconds, [0, 1, 0.5][i]) && near(block.out.seconds, [2, 3, 1.5][i])
        && block.gainDb === [0, 0, -6][i] && !(block.fadeIn?.frames) && !(block.fadeOut?.frames)
        && (i === 1 || !(block.crossfadeIn?.frames)))
        && blocks[2].gainDb === -6 && near(blocks[1].crossfadeIn?.seconds ?? 0, 1), { blocks });
      const expected = expectedMontage(info);
      const actual = toneTimeline(product, { freqs: FREQUENCIES });
      const verdict = expectTimeline(actual, expected.timeline, { edgeTol: FLAC_EDGE_TOL });
      check('FLAC : 440 → 440+880 → 880 → 660 dérivé de la recette', verdict.ok, { actual, expected, ...verdict });
      const pcm = decodePcm(product);
      const middle = (expected.crossStart + expected.crossEnd) / 2;
      const mixed = toneTimeline(pcm.slice(Math.round((middle - 0.1) * 8000), Math.round((middle + 0.1) * 8000)), { freqs: FREQUENCIES });
      check('zone du fondu : deux tons, aucun silence', mixed.length > 0 && mixed.every(segment => segment.label === '440+880'), { mixed });
      const c = blocks[2];
      const sourceLevel = levelDb(c.sourcePath, c.in.seconds + 0.2, c.out.seconds - 0.2);
      const productLevel = levelDb(product, c.at.seconds + 0.2, c.at.seconds + c.out.seconds - c.in.seconds - 0.2);
      check('niveau C : source −6 dB ±0,5', Math.abs(productLevel - sourceLevel + 6) <= 0.5, { sourceLevel, productLevel });
      const inverted = join(ctx.dir(variant, name, 'contre-epreuve'), 'B-C-inverses.flac');
      invertedMontage(inverted, tones, expected);
      const negative = expectTimeline(toneTimeline(inverted, { freqs: FREQUENCIES }), expected.timeline, { edgeTol: FLAC_EDGE_TOL });
      check('contre-épreuve : B/C inversés rejetés', !negative.ok, negative);
      const expectationPath = join(root, 'attente-montage.json');
      writeFileSync(expectationPath, JSON.stringify({ product, sha256: hash(product), expected }, null, 2));
      record('attente-montage', expectationPath);
      record('contre-epreuve', inverted);
    }),
    step('ecouter', 'monter', async page => {
      const product = await field(readMbah(projectPath));
      const before = hash(product);
      const expected = expectedMontage(recipeOf(readMbah(projectPath), projectPath, product));
      await openFromField(page, await editor.field(page));
      await activateZone(page, 'montage');
      await settledGesture(page, () => seekMontage(page, 0));
      await clearWitness(page);
      await page.keyboard.press('Space');
      await until(page, 'lecture montage confirmée', async () => await page.locator('.tl-sec .zbar .go').getAttribute('aria-pressed') === 'true');
      // play() attend la prise native avant de publier playing. Ancrer les
      // fenêtres sur la tête publiée, pas sur la touche avant cette attente.
      const playingTime = Number(await page.locator('.tl-sec .zbar .tcode[data-time]').getAttribute('data-time'));
      assert(Number.isFinite(playingTime), 'position de lecture montage disponible');
      const pressedAt = Date.now() - playingTime * 1000;
      // Fenêtres de 350 ms centrées dans chacun des deux segments purs.
      // L'attente place une mesure audio ; elle ne prétend pas finir un geste.
      for (const [label, hz] of [['440', 440], ['880', 880]]) {
        const segment = expected.timeline.find(segment => segment.label === label);
        const windowMs = 350;
        const start = (segment.start + segment.end) / 2 - windowMs / 2000;
        assert(start - segment.start > 0.15 && segment.end - start - windowMs / 1000 > 0.15, 'fenêtre intérieure >150 ms des bords');
        await delay(Math.max(0, pressedAt + start * 1000 - Date.now()));
        await clearWitness(page);
        const opened = (Date.now() - pressedAt) / 1000;
        const summary = await witnessAfter(page, windowMs);
        const closed = (Date.now() - pressedAt) / 1000;
        check(`témoin intérieur ${hz} Hz`, opened > segment.start + 0.15 && closed < segment.end - 0.15
          && isTone(summary, hz, { windowMs }), { segment, opened, closed, summary });
      }
      // Le bouton passe en pause avant la réponse native : attendre aussi ses IPC.
      await settledGesture(page, () => page.keyboard.press('Space'));
      await until(page, 'pause montage confirmée', async () => await page.locator('.tl-sec .zbar .go').getAttribute('aria-pressed') === 'false');
      await clearWitness(page);
      const silent = await witnessAfter(page, 600);
      check('T12 : pause puis silence pendant 600 ms', isSilent(silent), { silent });
      await closeDiscard(page);
      check('fermeture sans validation : champ inchangé (chemin et SHA)', await field(readMbah(projectPath)) === product && hash(product) === before);
      check('fermeture sans validation : projet toujours enregistré',
        await page.locator('.chrome-titlebar-status.is-saved').count() > 0 && await page.locator('.chrome-titlebar-status.is-dirty').count() === 0);
    }),
    step('rouvrir', 'monter', async (page, record, { name }) => {
      const before = readMbah(projectPath);
      const beforeView = variant === 'graphe' ? (await readGraphView(page, projectPath)).view : null;
      const previousProduct = await field(before);
      const previousPcm = pcmHash(previousProduct);
      // useSaveProgress.js:851–862 : Ctrl+S appelle toujours le save manuel ;
      // :432 appelle saveProject sans garde « inchangé ». Il réécrit le .mbah.
      await saveAndWait(page, projectPath, { first: false });
      const closed = await stop({ graceful: true });
      check('rouvrir : fermeture propre closedGracefully', closed.closedGracefully === true, closed);
      assert.equal(closed.closedGracefully, true, 'ROUVRIR_CLOSED_GRACEFULLY');
      ({ page } = await harness.relaunch({ fresh: false, label: name }));
      await goHome(page);
      const recent = page.locator('button.mode-proj-row').filter({ hasText: "Histoire d'Émile" });
      check('rouvrir : projet unique dans les récents', await recent.count() === 1);
      assert.equal(await recent.count(), 1, 'ROUVRIR_RECENT_UNIQUE');
      await recent.click();
      const target = await editor.field(page);
      const after = readMbah(projectPath);
      const same = sameProject(before, after);
      check('rouvrir : sameProject avant/après relance', same.same, same);
      if (variant === 'graphe') {
        const { view } = await readGraphView(page, projectPath);
        check('rouvrir : sameDocument avant/après relance', sameDocument(beforeView, view), { beforeView, afterView: view });
      }
      const info = recipeOf(after, projectPath, await field(after));
      check('rouvrir : recette du disque, 3 blocs et sources présentes',
        info?.blocks.length === 3 && info.sources.every(source => source.exists), { info });
      assert(info?.blocks.length === 3, 'ROUVRIR_RECIPE_THREE_BLOCKS');
      const ipcStart = harness.app().events.ipc().length;
      await openFromField(page, target);
      const calls = harness.app().events.ipc().slice(ipcStart);
      // La vérification des sources prouve la relecture de la recette ; le
      // repli sur le FLAC seul inspecterait le produit et afficherait .banner.
      const checked = calls.filter(call => call.cmd === 'audio_workshop_check_source');
      const loaded = info.sources.every(source => checked.some(call => call.body?.source?.path === source.path));
      const missing = await workshop(page).locator('.me-list-row.is-missing, .media-missing-badge, .tl-sec .banner').allTextContents();
      check('rouvrir : montage chargé depuis ses sources, aucun manquant ni repli', loaded && missing.length === 0, { checked, missing });
      const apply = workshop(page).getByRole('button', { name: 'Valider', exact: true });
      const enabled = await apply.isEnabled();
      check('ROUVRIR_VALIDATE_WITHOUT_GESTURE : Valider actif sans geste', enabled);
      assert(enabled, 'ROUVRIR_VALIDATE_WITHOUT_GESTURE');
      await validate(page);
      await saveAndWait(page, projectPath, { first: false });
      const product = await field(readMbah(projectPath));
      check('rouvrir : nouveau FLAC sans geste', product !== previousProduct && /\.flac$/i.test(product), { previousProduct, product });
      const actualPcm = pcmHash(product);
      check('rouvrir : PCM identique à monter', actualPcm === previousPcm, { previousPcm, actualPcm });
      record('flac-rouvert', product);
    }),
    // projectStore.js:162–163,345–354 : piles useRef vidées au chargement.
    // codec.js::encodeProjectFile ne sérialise que le corps du projet et les
    // champs médias. L'historique ne survit pas à la relance de « rouvrir ».
    step('annuler', 'preparer', async (page, record) => {
      const tones = sources();
      const originalA = await field(readMbah(projectPath));
      await openFromField(page, await editor.field(page));
      await openInSource(page, `${tones[1].name}.wav`);
      await pose(page, 'E');
      await validate(page);
      await saveAndWait(page, projectPath, { first: false });
      const project = readMbah(projectPath);
      const f1 = await field(project);
      const sha = hash(f1);
      const recipe = recipeOf(project, projectPath, f1);
      check('annuler : F1 est un nouveau FLAC avec recette', /\.flac$/i.test(f1) && sha !== tones[0].sha256 && Boolean(recipe), { f1, recipe });
      assert(recipe, 'ANNULER_F1_RECIPE');
      for (const [key, redo] of [['Control+z', false], ['Control+y', true]]) {
        const target = editor.undoTarget(page);
        if (variant === 'menus') await target.focus();
        else {
          const point = await target.evaluate(graphUndoPoint);
          assert(point, 'ANNULER_GRAPH_EMPTY_VISIBLE_POINT');
          await page.mouse.click(point.x, point.y);
        }
        const focus = await target.evaluate(el => ({ inTarget: el.contains(document.activeElement)
          || (el.classList.contains('advanced-canvas__host') && document.activeElement === document.body),
          inWorkshop: Boolean(document.activeElement?.closest('.audio-workshop')),
          tag: document.activeElement?.tagName, className: document.activeElement?.className }));
        const focused = focus.inTarget && !focus.inWorkshop && await workshop(page).count() === 0;
        check(`annuler : cible du focus avant ${key}`, focused, focus);
        assert(focused, 'ANNULER_EDITOR_FOCUS');
        await settledGesture(page, () => page.keyboard.press(key));
        await saveAndWait(page, projectPath, { first: false });
        const saved = readMbah(projectPath);
        const audio = await field(saved);
        if (!redo) check('annuler : Ctrl+Z restitue A (chemin et SHA)', audio === originalA && hash(audio) === tones[0].sha256,
          { originalA, audio, recipeAfterUndo: recipeOf(saved, projectPath, f1) });
        else {
          check('annuler : Ctrl+Y restitue F1 (chemin et SHA)', audio === f1 && hash(audio) === sha, { f1, audio, sha });
          const restoredRecipe = recipeOf(saved, projectPath, f1);
          const equality = sameProject(recipe, restoredRecipe);
          check('F5 : Ctrl+Y restitue exactement recipeOf(F1)', equality.same, equality);
        }
      }
      record('flac-annuler', f1);
    }),
    step('generer', 'rouvrir', async (page, record) => {
      const project = readMbah(projectPath);
      const options = project.globalOptions;
      const unchanged = options?.harmonizeLoudness === false && options?.silenceMode === 'off';
      check('GENERER_AUDIO_OPTIONS : harmonisation coupée et Ne rien faire persistés', unchanged, { options });
      assert(unchanged, 'GENERER_AUDIO_OPTIONS');
      const product = await field(project);
      const actualFlac = toneTimeline(product, { freqs: FREQUENCIES });
      remove(outputDir);
      mkdirSync(outputDir, { recursive: true });
      const generated = await generatePack(page, outputDir, { events: harness.app().events });
      check('generer : archive produite dans sortie/', Boolean(generated.zip), generated);
      assert(generated.zip, 'GENERER_ZIP');
      guard(generated.zip);
      const verdict = await packVerdict(page, generated.zip, join(outputDir, 'verdict'));
      check('generer : validateur, lecteur, STUdio et Lunii.QT', verdict.ok, verdict);
      const mp3 = verdict.stories[editor.screenName];
      check(`generer : MP3 de l’écran ${editor.screenName} identifié par son nom`, Boolean(mp3) && /\.mp3$/i.test(mp3), { stories: verdict.stories });
      assert(mp3, 'GENERER_STORY_AUDIO');
      const actual = toneTimeline(mp3, { freqs: FREQUENCIES });
      const timeline = expectTimeline(actual, actualFlac, { edgeTol: MP3_EDGE_TOL });
      check('generer : MP3 et FLAC, même suite à MP3_EDGE_TOL', timeline.ok, { actual, actualFlac, ...timeline });
      const flacSeconds = decodePcm(product).length / 8000;
      const mp3Seconds = decodePcm(mp3).length / 8000;
      check('generer : durée MP3 = FLAC à ±50 ms', Math.abs(mp3Seconds - flacSeconds) <= 0.05, { flacSeconds, mp3Seconds });
      const inverted = join(outputDir, 'B-C-inverses.flac');
      const expected = expectedMontage(recipeOf(project, projectPath, product));
      invertedMontage(inverted, sources(), expected);
      const negative = expectTimeline(actual, toneTimeline(inverted, { freqs: FREQUENCIES }), { edgeTol: MP3_EDGE_TOL });
      check('generer : contre-épreuve MP3 face à B/C inversés rejetée', !negative.ok, negative);
      record('pack', generated.zip);
      record('contre-epreuve-mp3', inverted);
    }, GENERATION_STEP_TIMEOUT_MS),
  ]);
  return harness.run(steps, args);
}
