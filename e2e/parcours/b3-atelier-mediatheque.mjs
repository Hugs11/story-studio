// T5 — montage depuis la médiathèque (« Enregistrer comme nouveau son », « Rouvrir le montage », « Non utilisés »).
// Estimations d'après le code et les courses de b2, à remplacer par les durationMs mesurés : preparer ≈ 1 min 30 ;
// nouveau-son ≈ 1 min 30 ; rouvrir ≈ 1 min 30 ; non-utilises ≈ 1 min 30 (total ≈ 6 min).
// Règles D2/D3 : les sources de tout montage connu du projet quittent « Non utilisés »,
// même si son produit reste en médiathèque. Le dialogue refuse le disque et nomme le montage avant confirmation.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { config } from '../lib/config.mjs';
import { createRun } from '../lib/run-context.mjs';
import { defineSteps } from '../lib/steps.mjs';
import { newProject } from '../lib/actions.mjs';
import {
  dropOnTree, dropOnMediaExplorer, editorCard, openMediaExplorer, openProjectDialog, pickAudioField, setCopyImportedFilesPreference,
} from '../lib/c2-helpers.mjs';
import { hash, settledGesture, until } from '../lib/c10-helpers.mjs';
import { createTone } from '../lib/audio-output-helpers.mjs';
import { ffmpeg } from '../lib/audio-oracles.mjs';
import { saveAndWait } from '../lib/strict-oracles.mjs';
import { withFileHolders } from '../lib/file-holders.mjs';
import { readMbah, recipeOf, recipeProducts, libraryPaths, sameProject, storyAudios, isUnder } from '../lib/project-oracle.mjs';
import { toneTimeline, expectTimeline, pcmHash, FLAC_EDGE_TOL } from '../lib/tone-oracle.mjs';
import { createStepRoot } from '../lib/step-root.mjs';
import { SOURCE_CANCELLATION_ALLOW } from '../lib/ipc-allow.mjs';
import { sequenceTimeline } from '../lib/montage-oracle.mjs';
import {
  hasRecipeMark, mediaTile, setFilter, visibleTileNames, openDeleteDialog, answerDeleteDialog, removalNotice,
} from '../lib/media-library.mjs';
import {
  workshop, sourcePanel, montagePanel, clockSeconds, openFromField, openInSource, pose, closeDiscard,
  openFromLibrary, saveAsNewSound, reopenFromSource, parseCreatedNotice,
} from '../lib/workshop.mjs';
import { pathKey } from '../../src/utils/fileUtils.js';

const NAME = 'b3-atelier-mediatheque';
// D n'est jamais employé : il fait exister la pastille « Non utilisés » (MediaExplorerImpl.jsx, compte > 0).
const TONES = [['A', 440, 2], ['B', 880, 2], ['C', 660, 1], ['D', 550, 1], ['X', 330, 1]];
const LIBRARY = ['A', 'B', 'C', 'D'];
const FREQUENCIES = TONES.map(([, hz]) => hz);
const UNUSED = 'Non utilisés';
// montage.reopen (useFieldMontage.js, reopenSavedRecipe) : seule commande appelée avant la pose de la recette.
const REOPEN_CMD = 'audio_workshop_check_source';
const same = (a, b) => Boolean(a) && Boolean(b) && pathKey(a) === pathKey(b);

export async function run(args = []) {
  const ctx = withFileHolders(() => createRun(NAME));
  const result = await runParcours(ctx, args);
  ctx.finish({ resume: result.resume, stepRuns: result.stepRuns });
  return { ...result, passed: !ctx.steps.some(step => step.ok === false) };
}

async function runParcours(ctx, args) {
  const root = resolve(config.workDir, 'b3');
  const sourcesDir = join(root, 'sources');
  const workspaceDir = join(root, 'workspace');
  const projectPath = join(root, 'projet', 'Médiathèque', 'Montages.mbah');
  const manifestPath = join(sourcesDir, 'sha256.json');
  const managedPath = join(sourcesDir, 'copies-gerees.json');
  const m1Path = join(sourcesDir, 'recipe-M1.json');
  const treePanel = page => page.locator('[data-os-drop-zone="treepanel"]');
  const harness = createStepRoot(ctx, {
    name: NAME, root,
    folders: ['projet', 'workspace'],
    allow: SOURCE_CANCELLATION_ALLOW,
    afterRestore: () => mkdirSync(dirname(projectPath), { recursive: true }),
    afterSnapshot: (_name, record) => record('sources-sha256', manifestPath),
    async open({ page }) {
      assert(await openProjectDialog(page, projectPath), 'ouverture du projet fixe');
      await treePanel(page).getByText('X', { exact: true }).waitFor({ timeout: 30_000 });
    },
  });
  const { check, step } = harness;
  const sources = () => JSON.parse(readFileSync(manifestPath, 'utf8'));
  const tone = name => sources().find(item => item.name === name);
  const managed = () => JSON.parse(readFileSync(managedPath, 'utf8'));
  const m1Ref = () => JSON.parse(readFileSync(m1Path, 'utf8'));
  const tileName = name => basename(managed()[name]);

  function storyEntry(project, name) {
    const found = [];
    const visit = entries => {
      for (const entry of entries) {
        if (entry.type === 'story' && entry.name === name) found.push(entry);
        visit(entry.children ?? []);
      }
    };
    visit(project.rootEntries ?? []);
    assert.equal(found.length, 1, `histoire ${name} unique`);
    return found[0];
  }
  const selectionOf = project => {
    const ref = storyEntry(project, 'X').itemAudio;
    return ref ? resolve(dirname(projectPath), ref) : null;
  };

  // Ton d'un bloc : fréquence de la source dont le SHA-256 est celui du bloc.
  function labelOf(block) {
    const sha = hash(block.sourcePath);
    const found = sources().find(item => item.sha256 === sha);
    assert(found, `source inconnue : ${block.sourcePath}`);
    return found.hz;
  }
  const labels = timeline => timeline.map(segment => segment.label).join(' → ');
  // Blocs comparables d'une recette à l'autre : identifiants (source, piste) exclus.
  const shapeOf = info => [...info.blocks].sort((a, b) => a.at.frames - b.at.frames).map(block => ({
    source: pathKey(block.sourcePath), at: block.at?.frames ?? null, in: block.in?.frames ?? null,
    out: block.out?.frames ?? null, gainDb: block.gainDb ?? null, fadeIn: block.fadeIn?.frames ?? null,
    fadeOut: block.fadeOut?.frames ?? null, crossfadeIn: block.crossfadeIn?.frames ?? null,
  }));
  const spanOf = info => Math.max(...info.blocks.map(block => block.at.seconds + block.out.seconds - block.in.seconds));
  const montageText = page => montagePanel(page).locator('.zh .tcode').innerText();

  function productNamed(project, created, label) {
    const products = recipeProducts(project, projectPath).filter(path => basename(path) === created);
    check(`${label} : ${created} unique parmi les produits à recette (clé de audioRecipes), FLAC`,
      products.length === 1 && /\.flac$/i.test(products[0]), { created, products });
    assert.equal(products.length, 1, `${label} : produit ${created}`);
    return products[0];
  }

  function sourcesIntact(label, names) {
    const copies = managed();
    const intact = names.every(name => hash(tone(name).path) === tone(name).sha256
      && existsSync(copies[name]) && hash(copies[name]) === tone(name).sha256);
    check(`${label} : sources ${names.join(', ')} intactes (originaux et copies gérées, SHA-256)`, intact);
  }

  // Clic sur l'histoire, puis carte « L’histoire » de cette histoire (champ Nom).
  async function storyCard(page, story) {
    await treePanel(page).getByText(story, { exact: true }).click();
    const card = editorCard(page, "L'histoire");
    await card.waitFor();
    await until(page, `carte de l’histoire ${story}`, async () => await card.locator('input.field-input').first().inputValue() === story);
    return card;
  }
  // StoryEditor.jsx : audio de sélection = AudioField de xttsTarget.field « itemAudio ».
  const selectionField = card => card.locator('[data-drop-kind="audio"][data-media-field="itemAudio"]');

  async function waitExactSource(page, label) {
    // Comme openInSource : poser seulement après l'écoute exacte de la source.
    await until(page, `${label} : écoute exacte de la source`, async () => await sourcePanel(page).getAttribute('data-listen') === 'exact', 120_000);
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
      const copyPreference = await setCopyImportedFilesPreference(page, false);
      await settledGesture(page, () => dropOnTree(page, tone('X').path));
      await treePanel(page).getByText('X', { exact: true }).waitFor({ timeout: 30_000 });
      // D5 : copie à l'import coupée, le premier enregistrement rapatrie aussi A–D,
      // présents seulement en médiathèque (collectTransferableProjectFiles).
      for (const name of LIBRARY) await settledGesture(page, () => dropOnMediaExplorer(page, tone(name).path));
      await saveAndWait(page, projectPath, { first: true });
      if (copyPreference.was) await setCopyImportedFilesPreference(page, true);
      check('.mbah écrit au chemin fixe', existsSync(projectPath));
      const project = readMbah(projectPath);
      const x = storyEntry(project, 'X');
      check('preparer : histoire X, audio de sélection vide', !x.itemAudio, { itemAudio: x.itemAudio ?? null });
      const candidates = [...libraryPaths(project, projectPath), ...storyAudios(project, projectPath).map(story => story.path)]
        .filter(Boolean);
      const copies = {};
      for (const name of [...LIBRARY, 'X']) {
        const found = candidates.filter(path => existsSync(path) && hash(path) === tone(name).sha256 && !same(path, tone(name).path))
          .filter((path, i, all) => all.findIndex(other => same(other, path)) === i);
        copies[name] = found[0] ?? null;
        check(`preparer : copie gérée de ${name} unique, présente, SHA de ${name}, sous workspace/`,
          found.length === 1 && isUnder(found[0], workspaceDir), { found });
      }
      assert(Object.values(copies).every(Boolean), 'PREPARER_COPIES_GEREES');
      check('preparer : récit de X = copie gérée de X', same(storyAudios(project, projectPath).find(story => story.name === 'X')?.path, copies.X));
      writeFileSync(managedPath, JSON.stringify(copies, null, 2));
      record('copies-gerees', managedPath);
    }, 240_000),

    step('nouveau-son', 'preparer', async (page, record) => {
      const before = readMbah(projectPath);
      await openFromLibrary(page, tileName('A'));
      const head = await workshop(page).locator('.sub').allTextContents();
      const valider = await workshop(page).getByRole('button', { name: 'Valider', exact: true }).count();
      const nameField = await workshop(page).locator('.produce .nmin').count();
      check('nouveau-son : atelier « Ouvert depuis la médiathèque », pied sans « Valider », champ de nom présent',
        head.some(text => text.trim() === 'Ouvert depuis la médiathèque') && valider === 0 && nameField === 1, { head, valider, nameField });
      await waitExactSource(page, 'M1');
      await pose(page, 'E');
      await openInSource(page, tileName('B'));
      await pose(page, 'E');
      const banner = await saveAsNewSound(page, 'M1');
      const created = parseCreatedNotice(banner);
      const marked = await until(page, `marque de recette sur ${created}`, () => hasRecipeMark(page, created), 30_000).catch(() => false);
      check(`nouveau-son : marque de recette sur la tuile ${created}`, marked, { banner });
      await saveAndWait(page, projectPath, { first: false });

      const project = readMbah(projectPath);
      const m1 = productNamed(project, created, 'nouveau-son');
      const probe = ffmpeg(['-i', m1, '-f', 'null', '-']);
      check('nouveau-son : M1 en FLAC 16 bits relu par ffmpeg', /Audio: flac[^\r\n]*\bs16\b/.test(probe), { probe });
      const info = recipeOf(project, projectPath, m1);
      assert(info, 'NOUVEAU_SON_M1_RECIPE');
      const copies = managed();
      const blocks = [...info.blocks].sort((a, b) => a.at.frames - b.at.frames);
      check('nouveau-son : recette de M1, 2 blocs (copie gérée de A puis de B), sources existantes',
        blocks.length === 2 && same(blocks[0].sourcePath, copies.A) && same(blocks[1].sourcePath, copies.B)
        && info.sources.length === 2 && info.sources.every(source => source.exists),
        { blocks, sources: info.sources });
      // montage-oracle.mjs : expectedMontage modélise le fondu de b1 (3 blocs) ; deux poses E bout à bout
      // relèvent de sequenceTimeline.
      const expected = sequenceTimeline(info, labelOf);
      const actual = toneTimeline(m1, { freqs: FREQUENCIES });
      const verdict = expectTimeline(actual, expected, { edgeTol: FLAC_EDGE_TOL });
      check(`nouveau-son : frise de M1 ${labels(expected)} dérivée de la recette`, verdict.ok
        && labels(expected) === '440 → 880', { m1, actual, expected, ...verdict });
      // Contre-épreuve : B puis A, aux durées de la recette, fabriqué par ffmpeg depuis les originaux.
      const [durationA, durationB] = blocks.map(block => block.out.seconds - block.in.seconds);
      const inverted = join(ctx.dir('nouveau-son-contre-epreuve'), 'B-puis-A.flac');
      ffmpeg(['-i', tone('B').path, '-i', tone('A').path, '-filter_complex',
        `[0:a]atrim=duration=${durationB},asetpts=PTS-STARTPTS[b];[1:a]atrim=duration=${durationA},asetpts=PTS-STARTPTS[a];[b][a]concat=n=2:v=0:a=1[out]`,
        '-map', '[out]', '-c:a', 'flac', '-sample_fmt', 's16', inverted]);
      const negative = expectTimeline(toneTimeline(inverted, { freqs: FREQUENCIES }), expected, { edgeTol: FLAC_EDGE_TOL });
      check('nouveau-son : contre-épreuve, frise B → A rejetée face à la recette de M1', !negative.ok, { inverted, ...negative });
      const tree = sameProject(before.rootEntries, project.rootEntries);
      check('nouveau-son : arbre inchangé (rootEntries)', tree.same, tree);
      sourcesIntact('nouveau-son', ['A', 'B']);
      writeFileSync(m1Path, JSON.stringify({ m1, m1Sha256: hash(m1), m1Pcm: pcmHash(m1), shape: shapeOf(info),
        span: spanOf(info), recipe: info.recipe }, null, 2));
      record('recipe-M1', m1Path);
    }, 240_000),

    step('rouvrir', 'nouveau-son', async page => {
      const ref = m1Ref();
      const copies = managed();
      await openFromLibrary(page, tileName('C'));
      await waitExactSource(page, 'rouvrir C');
      await pose(page, 'E');
      const withC = await montageText(page);
      check('rouvrir : ligne de temps non vide après la pose de C', (clockSeconds(withC)[0] ?? 0) > 0, { withC });
      await openInSource(page, basename(ref.m1));
      const row = workshop(page).locator('.wpanel .me-list-row').filter({ has: page.getByText(basename(ref.m1), { exact: true }) });
      check(`rouvrir : marque de recette sur la ligne ${basename(ref.m1)} du panneau Médias`,
        await row.locator('.media-recipe-badge').count() === 1);

      const ipc = () => harness.app().events.ipc();
      const start = ipc().length;
      const refused = await reopenFromSource(page, { accept: false });
      const calls = ipc().slice(start).filter(call => call.cmd === REOPEN_CMD);
      const afterRefusal = await montageText(page);
      check('rouvrir : « Rouvrir le montage » sur un montage non vide demande confirmation', refused.asked === true, refused);
      check(`rouvrir : refus, montage inchangé (même durée, aucun appel ${REOPEN_CMD})`,
        afterRefusal === withC && calls.length === 0, { withC, afterRefusal, calls: calls.length });

      const accepted = await reopenFromSource(page, { accept: true });
      const reopened = await montageText(page);
      const seconds = clockSeconds(reopened)[0];
      check('rouvrir : acceptation, durée du montage = celle de M1 (±0,05 s)', accepted.asked === true
        && Math.abs(seconds - ref.span) <= 0.05, { accepted, reopened, seconds, expected: ref.span });
      const banner = await saveAsNewSound(page, 'M1-rouvert');
      const created = parseCreatedNotice(banner);
      await saveAndWait(page, projectPath, { first: false });

      const project = readMbah(projectPath);
      const product = productNamed(project, created, 'rouvrir');
      check('rouvrir : PCM de M1-rouvert = PCM de M1', pcmHash(product) === ref.m1Pcm, { product, m1: ref.m1 });
      const info = recipeOf(project, projectPath, product);
      assert(info, 'ROUVRIR_RECIPE');
      const equality = sameProject(ref.shape, shapeOf(info));
      check('rouvrir : blocs de M1-rouvert = blocs de M1 (sources, at, in, out, gains, fondus ; identifiants exclus)',
        equality.same, { ...equality, shape: shapeOf(info) });
      const withSourceC = info.sources.filter(source => same(source.path, copies.C) || (existsSync(source.path) && hash(source.path) === tone('C').sha256));
      check('rouvrir : C absent de la recette de M1-rouvert', withSourceC.length === 0, { sources: info.sources });
      check('rouvrir : M1 inchangé (SHA-256)', existsSync(ref.m1) && hash(ref.m1) === ref.m1Sha256);
    }, 240_000),

    step('non-utilises', 'nouveau-son', async page => {
      const ref = m1Ref();
      const copies = managed();
      const [a, b, d] = ['A', 'B', 'D'].map(tileName);
      const m1Name = basename(ref.m1);
      await openMediaExplorer(page);
      await until(page, 'non-utilises : catalogue chargé', async () => (await visibleTileNames(page)).includes(d), 30_000).catch(() => {});

      // (a) D2 : M1 resté en médiathèque, posé nulle part, protège déjà A et B.
      const pill = await setFilter(page, UNUSED, true);
      check(`non-utilises : pastille « ${UNUSED} » présente`, pill);
      assert(pill, 'NON_UTILISES_PASTILLE');
      const visibles = await visibleTileNames(page);
      check('non-utilises : M1 en médiathèque protège A et B, D reste listé (D2, §6.2)',
        !visibles.includes(a) && !visibles.includes(b) && visibles.includes(d), { visibles });

      // (b) Employer M1 : audio de sélection de X, par le chemin de la copie gérée (pas de recopie).
      const card = await storyCard(page, 'X');
      const picked = await pickAudioField(page, card, 'Audio de sélection', ref.m1);
      check('non-utilises : M1 affecté à l’audio de sélection de X', picked);
      assert(picked, 'NON_UTILISES_AFFECTATION');
      await saveAndWait(page, projectPath, { first: false });
      const employed = readMbah(projectPath);
      check('non-utilises : audio de sélection de X = M1 lui-même (aucune recopie)', same(selectionOf(employed), ref.m1),
        { selection: selectionOf(employed), m1: ref.m1 });

      // (c) Filtre : D listé (le filtre marche), ni A ni B, ni M1.
      await openMediaExplorer(page);
      await setFilter(page, UNUSED, true);
      const settled = async () => {
        const names = await visibleTileNames(page);
        return names.includes(d) && !names.includes(m1Name);
      };
      await until(page, 'non-utilises : filtre recalculé après emploi de M1', settled, 30_000).catch(() => {});
      const filtered = await visibleTileNames(page);
      check(`non-utilises : contre-épreuve, D listé dans « ${UNUSED} »`, filtered.includes(d), { filtered });
      check(`non-utilises : ni A ni B dans « ${UNUSED} » (sources d’un montage employé)`, !filtered.includes(a) && !filtered.includes(b), { filtered });
      check(`non-utilises : M1 employé, absent de « ${UNUSED} »`, !filtered.includes(m1Name), { filtered });
      await setFilter(page, UNUSED, false);

      // (d) Suppression de A annulée.
      await openDeleteDialog(page, a, 'Backspace');
      const cancelled = await answerDeleteDialog(page, { disk: false, confirm: false });
      check('non-utilises : suppression de A annulée, A toujours listé et présent (SHA)', await mediaTile(page, a).count() === 1
        && existsSync(copies.A) && hash(copies.A) === tone('A').sha256, { cancelled });

      // (e) D3 : refus annoncé avant toute confirmation, option disque absente, aucune ipc.error.
      await openDeleteDialog(page, a);
      const events = () => harness.app().events.all();
      const errorsStart = events().length;
      const answer = await answerDeleteDialog(page, { disk: true, confirm: false });
      check('non-utilises : refus disque annoncé pour A et M1 avant confirmation, retrait catalogue permis',
        answer.diskBlocked && !answer.diskOffered && !answer.blocked
          && answer.texts.includes('Suppression du disque impossible') && answer.texts.includes(a) && answer.texts.includes(m1Name)
          && answer.texts.includes('Retirer de l’onglet Médias'), { answer });
      const notice = await removalNotice(page);
      check('non-utilises : aucune carte « Retrait incomplet » après le refus annoncé', notice === null, { notice });
      const ipcErrors = events().slice(errorsStart).filter(event => event.kind === 'ipc.error');
      check('non-utilises : refus sans aucune ipc.error', ipcErrors.length === 0, { ipcErrors });
      check('non-utilises : A présent (SHA) et toujours au catalogue', existsSync(copies.A) && hash(copies.A) === tone('A').sha256
        && await mediaTile(page, a).count() === 1);
      const recipe = recipeOf(readMbah(projectPath), projectPath, ref.m1);
      assert(recipe, 'NON_UTILISES_M1_RECIPE');
      const intact = sameProject(ref.recipe, recipe.recipe);
      check('non-utilises : recette de M1 intacte, sources existantes', intact.same && recipe.sources.every(source => source.exists),
        { ...intact, sources: recipe.sources });

      // (f) Atelier depuis l'audio de sélection de X : montage de M1 rouvert depuis sa recette, sans repli.
      const ipcStart = harness.app().events.ipc().length;
      await openFromField(page, selectionField(await storyCard(page, 'X')));
      const calls = harness.app().events.ipc().slice(ipcStart).filter(call => call.cmd === REOPEN_CMD);
      const loaded = recipe.sources.every(source => calls.some(call => same(call.body?.source?.path, source.path)));
      const fallback = await workshop(page).locator('.me-list-row.is-missing, .media-missing-badge, .tl-sec .banner').allTextContents();
      const opened = await montageText(page);
      check('non-utilises : montage de M1 rouvert depuis le champ (sources vérifiées par IPC), sans bannière de repli',
        loaded && fallback.length === 0 && Math.abs((clockSeconds(opened)[0] ?? 0) - ref.span) <= 0.05,
        { checked: calls.map(call => call.body?.source?.path), fallback, opened });
      await closeDiscard(page);
    }, 240_000),
  ]);
  return harness.run(steps, args);
}
