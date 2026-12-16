// T4 — son partagé par deux récits (éditeur par menus). Estimations d'après le code
// et les courses de b1, à remplacer par les durationMs mesurés : preparer ≈ 2 min ;
// tout ≈ 1 min 30 ; ici ≈ 1 min 30 ; annuler ≈ 2 min (total ≈ 7 min).
// Partage : deux dépôts du même fichier font deux copies (media_copy.rs:131-137) ;
// la copie gérée de A, affectée au récit de X par « Associer à… », n'est pas
// recopiée (useMediaTransferHandlers.js:46-50, isAlreadyManagedFile).
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { config } from '../lib/config.mjs';
import { createRun } from '../lib/run-context.mjs';
import { defineSteps } from '../lib/steps.mjs';
import { newProject } from '../lib/actions.mjs';
import { dropOnTree, dropOnMediaExplorer, editorCard, openMediaExplorer, openProjectDialog } from '../lib/c2-helpers.mjs';
import { hash, filesUnder, settledGesture, until } from '../lib/c10-helpers.mjs';
import { createTone } from '../lib/audio-output-helpers.mjs';
import { saveAndWait } from '../lib/strict-oracles.mjs';
import { withFileHolders } from '../lib/file-holders.mjs';
import { readMbah, recipeOf, recipeProducts, sameProject, storyAudios, isUnder } from '../lib/project-oracle.mjs';
import { toneTimeline, expectTimeline, FLAC_EDGE_TOL } from '../lib/tone-oracle.mjs';
import { createStepRoot } from '../lib/step-root.mjs';
import { SOURCE_CANCELLATION_ALLOW } from '../lib/ipc-allow.mjs';
import { sequenceTimeline } from '../lib/montage-oracle.mjs';
import { associateTo, hasRecipeMark } from '../lib/media-library.mjs';
import {
  workshop, sourcePanel, openFromField, openInSource, pose, validate,
  openFromLibrary, saveAsNewSound, parseCreatedNotice,
} from '../lib/workshop.mjs';
import { pathKey } from '../../src/utils/fileUtils.js';

const NAME = 'b2-atelier-partage';
const TONES = [['A', 440, 2], ['B', 880, 2], ['C', 660, 1], ['X', 330, 1]];
const FREQUENCIES = TONES.map(([, hz]) => hz);
const same = (a, b) => Boolean(a) && Boolean(b) && pathKey(a) === pathKey(b);

export async function run(args = []) {
  const ctx = withFileHolders(() => createRun(NAME));
  const result = await runParcours(ctx, args);
  ctx.finish({ resume: result.resume, stepRuns: result.stepRuns });
  return { ...result, passed: !ctx.steps.some(step => step.ok === false) };
}

async function runParcours(ctx, args) {
  const root = resolve(config.workDir, 'b2');
  const sourcesDir = join(root, 'sources');
  const workspaceDir = join(root, 'workspace');
  const projectPath = join(root, 'projet', 'Partage', 'Son partagé.mbah');
  const manifestPath = join(sourcesDir, 'sha256.json');
  const preparerPath = join(sourcesDir, 'recipe-M1.json');
  const treePanel = page => page.locator('[data-os-drop-zone="treepanel"]');
  const harness = createStepRoot(ctx, {
    name: NAME, root,
    folders: ['projet', 'workspace'],
    allow: SOURCE_CANCELLATION_ALLOW,
    afterRestore: () => mkdirSync(dirname(projectPath), { recursive: true }),
    afterSnapshot: (_name, record) => record('sources-sha256', manifestPath),
    async open({ page }) {
      assert(await openProjectDialog(page, projectPath), 'ouverture du projet fixe');
      await treePanel(page).getByText('A', { exact: true }).waitFor({ timeout: 30_000 });
    },
  });
  const { check, step } = harness;
  const sources = () => JSON.parse(readFileSync(manifestPath, 'utf8'));
  const tone = name => sources().find(item => item.name === name);
  const preparerRef = () => JSON.parse(readFileSync(preparerPath, 'utf8'));
  const flacs = () => filesUnder(workspaceDir).filter(path => /\.flac$/i.test(path));
  const partials = () => filesUnder(root).filter(path => path.endsWith('.partial'));

  // Récits des deux histoires, par nom ; une histoire absente ou en double lève.
  function recits(project) {
    const stories = storyAudios(project, projectPath);
    const pick = name => {
      const found = stories.filter(story => story.name === name);
      assert.equal(found.length, 1, `histoire ${name} unique`);
      return found[0].path;
    };
    return { A: pick('A'), X: pick('X') };
  }
  // Ton d'un bloc : fréquence de la source dont le SHA-256 est celui du bloc.
  function labelOf(block) {
    const sha = hash(block.sourcePath);
    const found = sources().find(item => item.sha256 === sha);
    assert(found, `source inconnue : ${block.sourcePath}`);
    return found.hz;
  }
  const expectedOf = info => sequenceTimeline(info, labelOf);
  const labels = timeline => timeline.map(segment => segment.label).join(' → ');

  // Clic sur l'histoire, puis carte « L’histoire » de cette histoire (champ Nom,
  // StoryEditor.jsx:150-157), puis cible audio du récit comme b1.
  async function storyField(page, story) {
    await treePanel(page).getByText(story, { exact: true }).click();
    const card = editorCard(page, "L'histoire");
    await card.waitFor();
    await until(page, `carte de l’histoire ${story}`, async () => await card.locator('input.field-input').first().inputValue() === story);
    const target = card.locator('[data-drop-kind="audio"][data-media-field="audio"]');
    await target.getByRole('button', { name: 'Éditer l’audio', exact: true }).waitFor();
    assert.equal(await target.count(), 1, 'champ récit rempli unique');
    return target;
  }

  // AudioWorkshop.jsx:920-932 : son partagé ⇒ « Seulement ici » et « Mettre à jour
  // les N endroits », sans « Valider ». Sans ce pied, le parcours ne prouve rien.
  async function sharedFoot(page, label) {
    const here = workshop(page).getByRole('button', { name: 'Seulement ici', exact: true });
    const all = workshop(page).getByRole('button', { name: /^Mettre à jour les 2 endroits$/ });
    const single = workshop(page).getByRole('button', { name: 'Valider', exact: true });
    await until(page, `${label} : pied de l’atelier`, async () => await here.isVisible() || await single.isVisible(), 30_000).catch(() => {});
    const foot = { here: await here.isVisible(), all: await all.isVisible(), valider: await single.count(),
      text: await workshop(page).locator('.produce').innerText().catch(() => null) };
    const ok = foot.here && foot.all && foot.valider === 0;
    check(`PARTAGE_PIED_DEUX_BOUTONS : ${label}, « Seulement ici » et « Mettre à jour les 2 endroits »`, ok, foot);
    assert(ok, 'PARTAGE_PIED_DEUX_BOUTONS');
  }

  function m1Unchanged(project, label) {
    const ref = preparerRef();
    const equality = sameProject(ref.recipe, recipeOf(project, projectPath, ref.m1)?.recipe);
    check(`${label} : recette de M1 inchangée (principe 6)`, equality.same, equality);
    check(`${label} : SHA-256 de M1 inchangé`, existsSync(ref.m1) && hash(ref.m1) === ref.m1Sha256, { m1: ref.m1 });
  }

  function timelineCheck(label, path, expected) {
    const actual = toneTimeline(path, { freqs: FREQUENCIES });
    const verdict = expectTimeline(actual, expected, { edgeTol: FLAC_EDGE_TOL });
    check(`${label} : ${labels(expected)} dérivé de la recette`, verdict.ok, { path, actual, expected, ...verdict });
    return actual;
  }

  // Même geste dans tout et annuler : A (montage d'origine) puis B, partout.
  async function updateEverywhere(page, label) {
    await openFromField(page, await storyField(page, 'A'));
    await sharedFoot(page, label);
    await openInSource(page, 'B.wav');
    await pose(page, 'E');
    const { count } = await validate(page, { shared: 'all' });
    check(`${label} : « Mettre à jour les 2 endroits » annonce 2 endroits`, count === 2, { count });
    await saveAndWait(page, projectPath, { first: false });
  }

  async function focusTree(page, key) {
    const target = treePanel(page).locator('.tree');
    await target.focus();
    const focus = await target.evaluate(el => ({ inTarget: el.contains(document.activeElement),
      inWorkshop: Boolean(document.activeElement?.closest('.audio-workshop')),
      tag: document.activeElement?.tagName, className: document.activeElement?.className }));
    const focused = focus.inTarget && !focus.inWorkshop && await workshop(page).count() === 0;
    check(`annuler : cible du focus avant ${key}`, focused, focus);
    assert(focused, 'ANNULER_EDITOR_FOCUS');
  }

  const steps = defineSteps([
    step('preparer', null, async (page, record) => {
      harness.remove(sourcesDir);
      mkdirSync(sourcesDir, { recursive: true });
      const tones = TONES.map(([name, hz, seconds]) => {
        const created = createTone(sourcesDir, name, hz, seconds);
        return { ...created, sha256: hash(created.path) };
      });
      writeFileSync(manifestPath, JSON.stringify(tones, null, 2));
      await newProject(page, 'pack');
      for (const name of ['A', 'X']) {
        await settledGesture(page, () => dropOnTree(page, tone(name).path));
        await treePanel(page).getByText(name, { exact: true }).waitFor({ timeout: 30_000 });
      }
      for (const name of ['B', 'C']) await settledGesture(page, () => dropOnMediaExplorer(page, tone(name).path));
      await saveAndWait(page, projectPath, { first: true });
      check('.mbah écrit au chemin fixe', existsSync(projectPath));
      const first = recits(readMbah(projectPath));
      const managedA = first.A;
      check('preparer : récit de A = copie gérée de A (SHA), sous workspace/', Boolean(managedA) && hash(managedA) === tone('A').sha256
        && isUnder(managedA, workspaceDir) && !same(managedA, tone('A').path), { first });
      check('preparer : récit de X = copie de X (SHA) avant association', Boolean(first.X) && hash(first.X) === tone('X').sha256, { first });
      assert(managedA && isUnder(managedA, workspaceDir), 'PREPARER_MANAGED_A');

      // MediaTile.jsx:253-256 → AssociatePopover : la tuile est la copie gérée.
      await openMediaExplorer(page);
      await associateTo(page, basename(managedA), { story: 'X', field: 'Récit' });

      // M1 : A depuis la médiathèque (source), pose, puis C, pose.
      await openFromLibrary(page, basename(managedA));
      // Comme openInSource : poser seulement après l'écoute exacte de la source.
      await until(page, 'M1 : écoute exacte de A', async () => await sourcePanel(page).getAttribute('data-listen') === 'exact', 120_000);
      await pose(page, 'E');
      await openInSource(page, 'C.wav');
      await pose(page, 'E');
      const banner = await saveAsNewSound(page, 'M1');
      const created = parseCreatedNotice(banner);
      const marked = await until(page, `marque de recette sur ${created}`, () => hasRecipeMark(page, created), 30_000).catch(() => false);
      check(`preparer : marque de recette sur la tuile ${created}`, marked, { banner });
      await saveAndWait(page, projectPath, { first: false });

      const project = readMbah(projectPath);
      const after = recits(project);
      check('preparer : récits de A et X = même chemin (copie gérée de A), SHA de A',
        same(after.A, managedA) && same(after.X, managedA) && hash(after.X) === tone('A').sha256, { managedA, after });
      const products = recipeProducts(project, projectPath).filter(path => basename(path) === created);
      check('preparer : M1 unique parmi les produits à recette', products.length === 1 && /\.flac$/i.test(products[0]), { created, products });
      assert.equal(products.length, 1, 'PREPARER_M1_PRODUCT');
      const m1 = products[0];
      const info = recipeOf(project, projectPath, m1);
      assert(info, 'PREPARER_M1_RECIPE');
      const blocks = [...info.blocks].sort((a, b) => a.at.frames - b.at.frames);
      check('preparer : recette de M1, 2 blocs entiers (A puis C), sources existantes, A = copie gérée',
        blocks.length === 2 && info.sources.every(source => source.exists)
        && same(blocks[0].sourcePath, managedA) && hash(blocks[1].sourcePath) === tone('C').sha256
        && info.sources.some(source => same(source.path, managedA))
        && blocks.every((block, i) => Math.abs(block.out.seconds - block.in.seconds - tone(['A', 'C'][i]).seconds) <= 0.05),
        { blocks, sources: info.sources });
      timelineCheck('preparer : frise de M1', m1, expectedOf(info));
      writeFileSync(preparerPath, JSON.stringify({ managedA, m1, m1Sha256: hash(m1), recipe: info.recipe }, null, 2));
      record('recipe-M1', preparerPath);
    }, 300_000),

    step('tout', 'preparer', async page => {
      const ref = preparerRef();
      const start = recits(readMbah(projectPath));
      assert(same(start.A, ref.managedA) && same(start.X, ref.managedA), 'TOUT_DEPART_PARTAGE');
      const before = flacs();
      await updateEverywhere(page, 'tout');
      const project = readMbah(projectPath);
      const after = recits(project);
      const f1 = after.A;
      check('tout : récits de A et X = même nouveau FLAC F1 (chemin et SHA)', /\.flac$/i.test(f1 ?? '') && !same(f1, ref.managedA)
        && same(after.X, f1) && hash(after.X) === hash(f1), { start, after });
      const info = recipeOf(project, projectPath, f1);
      assert(info?.blocks.length === 2, 'TOUT_F1_RECIPE');
      const expected = expectedOf(info);
      const blocks = [...info.blocks].sort((a, b) => a.at.frames - b.at.frames);
      check('tout : recette de F1, 2 blocs entiers (A puis B), sources existantes',
        sameProject(expected.map(segment => segment.label), ['440', '880']).same
        && info.sources.every(source => source.exists)
        && blocks.every((block, i) => Math.abs(block.out.seconds - block.in.seconds - tone(['A', 'B'][i]).seconds) <= 0.05),
        { info, expected });
      const actual = timelineCheck('tout : frise de F1', f1, expected);
      const m1Expected = expectedOf(recipeOf(project, projectPath, ref.m1));
      const negative = expectTimeline(actual, m1Expected, { edgeTol: FLAC_EDGE_TOL });
      check(`tout : contre-épreuve, frise de F1 face à M1 (${labels(m1Expected)}) rejetée`, !negative.ok, negative);
      m1Unchanged(project, 'tout');
      check('tout : A intact (copie gérée et source, présents, SHA)', existsSync(ref.managedA) && hash(ref.managedA) === tone('A').sha256
        && hash(tone('A').path) === tone('A').sha256);
      const added = flacs().filter(path => !before.some(old => same(old, path)));
      check('tout : un seul nouveau .flac sous workspace/ (F1)', added.length === 1 && same(added[0], f1), { added });
      check('tout : aucun .partial sous la racine', partials().length === 0, { partials: partials() });
    }),

    step('ici', 'tout', async page => {
      const ref = preparerRef();
      const before = readMbah(projectPath);
      const start = recits(before);
      const f1 = start.A;
      assert(same(start.X, f1) && /\.flac$/i.test(f1), 'ICI_DEPART_F1');
      const f1Sha = hash(f1);
      const f1Recipe = recipeOf(before, projectPath, f1);
      assert(f1Recipe?.blocks.length === 2, 'ICI_F1_RECIPE');
      const ipcStart = harness.app().events.ipc().length;
      await openFromField(page, await storyField(page, 'A'));
      // b1 rouvrir : la vérification des sources prouve la relecture de la recette ;
      // le repli sur le FLAC seul inspecterait le produit et afficherait .banner.
      const calls = harness.app().events.ipc().slice(ipcStart).filter(call => call.cmd === 'audio_workshop_check_source');
      const loaded = f1Recipe.sources.every(source => calls.some(call => same(call.body?.source?.path, source.path)));
      const missing = await workshop(page).locator('.me-list-row.is-missing, .media-missing-badge, .tl-sec .banner').allTextContents();
      check('ici : montage de F1 rouvert depuis sa recette (sources vérifiées par IPC), aucun repli ni manquant', loaded && missing.length === 0,
        { checked: calls.map(call => call.body?.source?.path), missing });
      await sharedFoot(page, 'ici');
      await openInSource(page, 'C.wav');
      await pose(page, 'E');
      await validate(page, { shared: 'here' });
      await saveAndWait(page, projectPath, { first: false });
      const project = readMbah(projectPath);
      const after = recits(project);
      const f2 = after.A;
      check('ici : récit de A = nouveau FLAC F2 (≠ F1)', /\.flac$/i.test(f2 ?? '') && !same(f2, f1) && hash(f2) !== f1Sha, { f1, f2 });
      check('ici : récit de X = F1 (chemin et SHA inchangés)', same(after.X, f1) && hash(after.X) === f1Sha, { f1, x: after.X });
      const equality = sameProject(f1Recipe.recipe, recipeOf(project, projectPath, f1)?.recipe);
      check('ici : recette de F1 inchangée', equality.same, equality);
      const f2Recipe = recipeOf(project, projectPath, f2);
      check('ici : recette de F2, 3 blocs, sources existantes', f2Recipe?.blocks.length === 3
        && f2Recipe.sources.every(source => source.exists), { f2Recipe });
      m1Unchanged(project, 'ici');
    }),

    // projectStore.js:162-163,345-354 : l'historique ne survit pas à la relance ;
    // annuler refait donc « Mettre à jour les 2 endroits » dans sa propre séance.
    // audioProjectActions.js:98-104 : une seule étape d'historique de l'arbre.
    step('annuler', 'preparer', async page => {
      const ref = preparerRef();
      await updateEverywhere(page, 'annuler');
      const saved = readMbah(projectPath);
      const done = recits(saved);
      const f = done.A;
      const fSha = hash(f);
      const recipe = recipeOf(saved, projectPath, f);
      check('annuler : F nouveau FLAC partagé, avec recette', /\.flac$/i.test(f ?? '') && same(done.X, f) && Boolean(recipe), { done });
      assert(recipe, 'ANNULER_F_RECIPE');
      for (const key of ['Control+z', 'Control+y']) {
        await focusTree(page, key);
        await settledGesture(page, () => page.keyboard.press(key));
        // tree.json:709-713 : texte relevé en détail, jamais oracle.
        const notice = await page.getByText(/^(Annulé|Rétabli) : remplacement d’un son/).allTextContents().catch(() => []);
        await saveAndWait(page, projectPath, { first: false });
        const project = readMbah(projectPath);
        const now = recits(project);
        if (key === 'Control+z') {
          check('annuler : un Ctrl+Z rend la copie gérée de A aux deux récits (chemin et SHA)', same(now.A, ref.managedA)
            && same(now.X, ref.managedA) && hash(now.A) === tone('A').sha256, { now, managedA: ref.managedA, notice });
        } else {
          check('annuler : Ctrl+Y rend F aux deux récits (chemin et SHA)', same(now.A, f) && same(now.X, f) && hash(now.A) === fSha,
            { now, f, notice });
          const equality = sameProject(recipe, recipeOf(project, projectPath, f));
          check('F5 : Ctrl+Y restitue exactement recipeOf(F)', equality.same, equality);
        }
      }
      m1Unchanged(readMbah(projectPath), 'annuler');
    }, 240_000),
  ]);
  return harness.run(steps, args);
}
