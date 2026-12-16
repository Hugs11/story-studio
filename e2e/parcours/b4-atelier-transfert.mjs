// T6 — « Enregistrer sous » d'un montage dont les sources vivent à côté de l'ancien .mbah, puis source manquante.
// Mesuré à chaud (3 courses --fresh du 07/12/2026) : preparer ≈ 33 s ; transfert ≈ 39 s (une relance) ;
// manquant ≈ 22 s (total ≈ 1 min 35).
// Règles prises pour oracle (code, pas le plan) :
// - « Enregistrer sous » ne range pas les médias sous le nouveau dossier : ils vont dans l'emplacement de travail
//   (useSaveProgress.js, saveAs : configuredOutputDir) ; seules les sources de recette rangées dans l'ancien dossier du
//   projet (ou la session) sont copiées et réécrites (useSaveProgress.js, lostDirs ; projectIO.js,
//   copyAudioRecipeDependencies). Les sources sont donc posées dans ancien/Sons/, copie à l'import coupée
//   (useMediaTransferHandlers.js, maybeCopyToProject).
// - Le premier enregistrement d'un projet neuf transfère sans demander (session éphémère, skipPrompt) : les imports
//   viennent après lui.
// - La boîte de transfert d'« Enregistrer sous » est un `ask` natif ; ses candidates excluent les chemins de recette
//   (copyPortableRecipes) : elle peut ne pas s'ouvrir. Relevée par dialogLog, réponse retirée si elle n'a pas servi.
//   D5 : la médiathèque est aussi candidate ; ici A/B appartiennent à la recette et restent exclus de cette boîte.
// - Une source absente fait échouer audio_workshop_check_source (vraie ipc.error, liste blanche limitée à B dans
//   `manquant`) ; l'atelier retombe sur le son seul (useFieldMontage.js, reopenSavedRecipe).
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { config } from '../lib/config.mjs';
import { createRun } from '../lib/run-context.mjs';
import { defineSteps } from '../lib/steps.mjs';
import { newProject, goHome } from '../lib/actions.mjs';
import {
  dropOnTree, dropOnMediaExplorer, editorCard, openProjectDialog, setCopyImportedFilesPreference,
  hasMissingMediaModal, dismissMissingMediaModalIfPresent,
} from '../lib/c2-helpers.mjs';
import { hash, settledGesture, until } from '../lib/c10-helpers.mjs';
import { createTone } from '../lib/audio-output-helpers.mjs';
import { saveAndWait } from '../lib/strict-oracles.mjs';
import { answerNext, dialogLog, discardPendingAnswer } from '../lib/dialogs.mjs';
import { withFileHolders } from '../lib/file-holders.mjs';
import { readMbah, recipeOf, fieldAudio, isUnder } from '../lib/project-oracle.mjs';
import { toneTimeline, expectTimeline, decodePcm, FLAC_EDGE_TOL } from '../lib/tone-oracle.mjs';
import { createStepRoot } from '../lib/step-root.mjs';
import { SOURCE_CANCELLATION_ALLOW } from '../lib/ipc-allow.mjs';
import { sequenceTimeline } from '../lib/montage-oracle.mjs';
import {
  workshop, montagePanel, clockSeconds, openFromField, openInSource, pose, validate, closeDiscard,
} from '../lib/workshop.mjs';
import { pathKey } from '../../src/utils/fileUtils.js';

const NAME = 'b4-atelier-transfert';
const STORY = 'A';
const TONES = [['A', 440, 2], ['B', 880, 2]];
const FREQUENCIES = TONES.map(([, hz]) => hz);
const CHECK_CMD = 'audio_workshop_check_source';
// fr/native.json : transfer.prompt.title.
const TRANSFER_TITLE = 'Transférer les fichiers existants ?';
const FALLBACK_PREFIX = 'Le montage ne peut pas être rouvert';
const same = (a, b) => Boolean(a) && Boolean(b) && pathKey(resolve(a)) === pathKey(resolve(b));
const under = (path, dir) => Boolean(path) && isUnder(resolve(path), dir);

export async function run(args = []) {
  const ctx = withFileHolders(() => createRun(NAME));
  const result = await runParcours(ctx, args);
  ctx.finish({ resume: result.resume, stepRuns: result.stepRuns });
  return { ...result, passed: !ctx.steps.some(step => step.ok === false) };
}

async function runParcours(ctx, args) {
  const root = resolve(config.workDir, 'b4');
  const ancienDir = join(root, 'ancien');
  const renamedDir = join(root, 'ancien-renomme');
  const nouveauDir = join(root, 'nouveau');
  const workspaceDir = join(root, 'workspace');
  const sourcesDir = join(root, 'sources');
  const soundsDir = join(ancienDir, 'Sons');
  const ancienPath = join(ancienDir, 'Projet transfert.mbah');
  const nouveauPath = join(nouveauDir, 'Projet transfert copie.mbah');
  const manifestPath = join(sourcesDir, 'sha256.json');
  const productPath = join(sourcesDir, 'produit.json');
  const missingPath = join(sourcesDir, 'manquant.json');
  const treePanel = page => page.locator('[data-os-drop-zone="treepanel"]');
  const sources = () => JSON.parse(readFileSync(manifestPath, 'utf8'));
  const tone = name => sources().find(item => item.name === name);
  const product = () => JSON.parse(readFileSync(productPath, 'utf8')).f;
  const missingB = () => (existsSync(missingPath) ? JSON.parse(readFileSync(missingPath, 'utf8')).b : null);

  // commands/files.rs (audio_workshop_check_source) et render/mod.rs : fichier absent → AUDIO_WORKSHOP_CHECK_FAILED,
  // détail AUDIO_WORKSHOP_FILE_NOT_FOUND. Admis seulement dans `manquant`, pour la requête qui vise la copie de B.
  function missingSourceCheck(event, { ipc }) {
    if (event.cmd !== CHECK_CMD || event.step !== 'manquant' || !event.requestId) return false;
    const text = event.text ?? '';
    if (!text.includes('AUDIO_WORKSHOP_CHECK_FAILED') || !text.includes('AUDIO_WORKSHOP_FILE_NOT_FOUND')) return false;
    const b = missingB();
    const calls = ipc.filter(call => call.step === event.step && call.cmd === CHECK_CMD && call.body?.requestId === event.requestId);
    return Boolean(b) && calls.length === 1 && same(calls[0].body?.source?.path, b);
  }

  // Relance de `transfert` (profil gardé) : l'accueil lit la vignette de chaque récent (ModeSelector.jsx,
  // previewProjectFromPath, erreur avalée par .catch). L'ancien .mbah vient d'être déplacé par le parcours :
  // sa lecture échoue (course du 07/12/2026, 19:33:41.900Z, deux lectures StrictMode). Admis seulement là.
  function renamedRecentPreview(event) {
    if (event.cmd !== 'plugin:fs|read_text_file' || event.step !== 'transfert') return false;
    let message = '';
    try { message = JSON.parse(event.text); } catch { return false; }
    return typeof message === 'string' && message.startsWith(`failed to open file at path: ${ancienPath} with error:`)
      && message.includes('(os error 3)');
  }

  const harness = createStepRoot(ctx, {
    name: NAME, root,
    folders: [{ name: 'ancien', optional: true }, { name: 'ancien-renomme', optional: true }, 'nouveau', 'workspace'],
    allow: [...SOURCE_CANCELLATION_ALLOW, {
      match: renamedRecentPreview,
      reason: 'Étape transfert, après renommage de ancien/ par le parcours : l’accueil relit la vignette du récent « Projet transfert » (ModeSelector.jsx, previewProjectFromPath, erreur avalée) ; seul ce chemin, os error 3.',
    }, {
      match: missingSourceCheck,
      reason: 'Source B supprimée app arrêtée (étape manquant) : audio_workshop_check_source échoue en AUDIO_WORKSHOP_CHECK_FAILED / AUDIO_WORKSHOP_FILE_NOT_FOUND (commands/files.rs, render/mod.rs) pour le seul chemin de la copie de B ; c’est le signal attendu du repli de l’atelier.',
    }],
    // Étape manquant : la copie de B désignée par la recette disparaît avant le lancement (app arrêtée).
    afterRestore({ name }) {
      if (name !== 'manquant') return;
      const project = readMbah(nouveauPath);
      const f = fieldAudio(project, nouveauPath, { story: STORY });
      const info = recipeOf(project, nouveauPath, f);
      assert(info, 'MANQUANT_RECIPE_AVANT_SUPPRESSION');
      const found = info.sources.filter(source => source.exists && hash(source.path) === tone('B').sha256);
      assert.equal(found.length, 1, 'MANQUANT_COPIE_B_UNIQUE');
      const b = resolve(found[0].path);
      const a = info.sources.find(source => !same(source.path, b))?.path ?? null;
      assert(isUnder(b, workspaceDir), `MANQUANT_COPIE_B_SOUS_WORKSPACE : ${b}`);
      writeFileSync(missingPath, JSON.stringify({ f, a, b }, null, 2));
      withFileHolders(() => harness.remove(b), [b]);
      assert(!existsSync(b), 'MANQUANT_COPIE_B_SUPPRIMEE');
    },
    afterSnapshot: (_name, record) => record('sources-sha256', manifestPath),
    async open({ page, name }) {
      const path = name === 'transfert' ? ancienPath : nouveauPath;
      assert(await openProjectDialog(page, path), `ouverture de ${basename(path)}`);
      await treePanel(page).getByText(STORY, { exact: true }).waitFor({ timeout: 30_000 });
    },
  });
  const { check, step, stop } = harness;

  async function storyField(page) {
    await treePanel(page).getByText(STORY, { exact: true }).click();
    const card = editorCard(page, "L'histoire");
    await card.waitFor();
    const target = card.locator('[data-drop-kind="audio"][data-media-field="audio"]');
    await target.getByRole('button', { name: 'Éditer l’audio', exact: true }).waitFor();
    assert.equal(await target.count(), 1, 'champ récit rempli unique');
    return target;
  }
  function labelOf(block) {
    const sha = hash(block.sourcePath);
    const found = sources().find(item => item.sha256 === sha);
    assert(found, `source inconnue : ${block.sourcePath}`);
    return found.hz;
  }
  const montageText = page => montagePanel(page).locator('.zh .tcode').innerText();
  const askEntries = log => log.filter(entry => entry.kind === 'ask');
  const isTransferPrompt = entry => entry.args?.[1]?.title === TRANSFER_TITLE;

  const steps = defineSteps([
    step('preparer', null, async (page, record) => {
      harness.remove(sourcesDir);
      mkdirSync(sourcesDir, { recursive: true });
      mkdirSync(soundsDir, { recursive: true });
      const tones = TONES.map(([name, hz, seconds]) => {
        const created = createTone(sourcesDir, name, hz, seconds);
        const sha256 = hash(created.path);
        const copy = join(soundsDir, `${name}.wav`);
        writeFileSync(copy, readFileSync(created.path));
        return { ...created, sha256, copy };
      });
      writeFileSync(manifestPath, JSON.stringify(tones, null, 2));
      check('preparer : A et B copiés dans ancien/Sons/, SHA égaux aux originaux',
        tones.every(item => hash(item.copy) === item.sha256), { tones });

      await newProject(page, 'pack');
      // Premier enregistrement avant tout import : il transfère sans demander (session éphémère).
      await saveAndWait(page, ancienPath, { first: true });
      check('preparer : .mbah écrit dans ancien/', existsSync(ancienPath));
      await setCopyImportedFilesPreference(page, false);
      await settledGesture(page, () => dropOnTree(page, tone('A').copy));
      await treePanel(page).getByText(STORY, { exact: true }).waitFor({ timeout: 30_000 });
      await settledGesture(page, () => dropOnMediaExplorer(page, tone('B').copy));
      await openFromField(page, await storyField(page));
      await openInSource(page, 'B.wav');
      await pose(page, 'E');
      await validate(page);
      await saveAndWait(page, ancienPath, { first: false });

      const project = readMbah(ancienPath);
      const f = fieldAudio(project, ancienPath, { story: STORY });
      check('preparer : produit F = FLAC sous workspace/', Boolean(f) && /\.flac$/i.test(f) && under(f, workspaceDir) && existsSync(f), { f });
      const info = f && recipeOf(project, ancienPath, f);
      assert(info, 'PREPARER_RECIPE');
      const inAncien = info.sources.length === 2 && info.sources.every(source => under(source.path, soundsDir) && source.exists);
      check('PREPARER_SOURCES_ANCIEN : recette de F, 2 sources présentes, toutes sous ancien/Sons/', inAncien, { sources: info.sources });
      assert(inAncien, 'PREPARER_SOURCES_ANCIEN');
      // montage-oracle.mjs : expectedMontage modélise le fondu de b1 (3 blocs) ; A puis B posé bout à bout
      // relève de sequenceTimeline.
      const expected = sequenceTimeline(info, labelOf);
      const actual = toneTimeline(f, { freqs: FREQUENCIES });
      const verdict = expectTimeline(actual, expected, { edgeTol: FLAC_EDGE_TOL });
      const labels = expected.map(segment => segment.label).join(' → ');
      check(`preparer : frise de F ${labels} dérivée de la recette`, verdict.ok && labels === '440 → 880', { f, actual, expected, ...verdict });
      writeFileSync(productPath, JSON.stringify({ f }, null, 2));
      record('produit', productPath);
    }, 240_000),

    step('transfert', 'preparer', async (page, record, { name }) => {
      const f = product();
      const logStart = (await dialogLog(page)).length;
      await answerNext(page, 'ask', true);
      await saveAndWait(page, nouveauPath, { as: true, first: false });
      const log = await dialogLog(page);
      const asks = askEntries(log.slice(logStart));
      const prompted = asks.some(isTransferPrompt);
      if (!asks.some(entry => entry.answered === true)) await discardPendingAnswer(page, 'ask', true);
      // Relevé, pas un oracle : les chemins de recette sont exclus des candidates (copyPortableRecipes).
      ctx.check('transfert : boîte « Transférer les fichiers existants ? » posée par Enregistrer sous (relevé)', null,
        { prompted, asks, dialogLog: log });
      check('transfert : nouveau .mbah écrit dans nouveau/', existsSync(nouveauPath));

      const closed = await stop({ graceful: true });
      check('transfert : fermeture propre closedGracefully', closed?.closedGracefully === true, closed);
      harness.guard(ancienDir);
      harness.guard(renamedDir);
      withFileHolders(() => renameSync(ancienDir, renamedDir), [ancienDir]);
      check('transfert : ancien/ renommé en ancien-renomme/', !existsSync(ancienDir) && existsSync(renamedDir));

      ({ page } = await harness.relaunch({ fresh: false, label: name }));
      await goHome(page);
      assert(await openProjectDialog(page, nouveauPath), 'ouverture du nouveau .mbah');
      await treePanel(page).getByText(STORY, { exact: true }).waitFor({ timeout: 30_000 });
      const modal = await hasMissingMediaModal(page);
      const dismissed = modal ? await dismissMissingMediaModalIfPresent(page) : null;
      check('transfert : aucune boîte « Médias introuvables » à l’ouverture', !modal, { dismissed });

      const project = readMbah(nouveauPath);
      const field = fieldAudio(project, nouveauPath, { story: STORY });
      check('transfert : le champ désigne F, présent', same(field, f) && existsSync(field), { field, f });
      const info = recipeOf(project, nouveauPath, field ?? f);
      assert(info, 'TRANSFERT_RECIPE');
      const detail = info.sources.map(source => {
        const path = resolve(source.path);
        const sha = source.exists ? hash(path) : null;
        return { path, exists: source.exists, workspace: isUnder(path, workspaceDir), ancien: isUnder(path, ancienDir),
          renomme: isUnder(path, renamedDir), original: sources().find(item => item.sha256 === sha)?.name ?? null };
      });
      check('transfert : recette, chaque source présente, sous workspace/, ni sous ancien/ ni sous ancien-renomme/, SHA de son original (A et B)',
        detail.length === 2 && detail.every(item => item.exists && item.workspace && !item.ancien && !item.renomme && item.original)
        && ['A', 'B'].every(nameOf => detail.some(item => item.original === nameOf)), { sources: detail });

      const ipcStart = harness.app().events.ipc().length;
      await openFromField(page, await storyField(page));
      const calls = harness.app().events.ipc().slice(ipcStart).filter(call => call.cmd === CHECK_CMD);
      const loaded = info.sources.every(source => calls.some(call => same(call.body?.source?.path, source.path)));
      const missing = await workshop(page).locator('.me-list-row.is-missing, .media-missing-badge, .tl-sec .banner').allTextContents();
      check('transfert : montage rouvert depuis ses sources (vérifiées par IPC), aucun manquant ni repli',
        loaded && missing.length === 0, { checked: calls.map(call => call.body?.source?.path), missing });
      await closeDiscard(page);
      record('nouveau-mbah', nouveauPath);
    }, 300_000),

    step('manquant', 'transfert', async (page, record) => {
      const { f, a, b } = JSON.parse(readFileSync(missingPath, 'utf8'));
      const bName = basename(b);
      const modal = await dismissMissingMediaModalIfPresent(page);
      ctx.check('manquant : boîte « Médias introuvables » à l’ouverture, nomme-t-elle B ? (relevé)', null,
        { ...modal, nommeB: (modal.names ?? []).some(text => text.includes(bName)), bName });

      const ipcStart = harness.app().events.ipc().length;
      await openFromField(page, await storyField(page));
      const calls = harness.app().events.ipc().slice(ipcStart);
      const bannerLocator = workshop(page).locator('.tl-sec .banner');
      const banner = await bannerLocator.count() ? (await bannerLocator.innerText()).trim() : null;
      check('manquant : bannière de repli présente (workshop:message.reopenMissing)',
        Boolean(banner) && banner.startsWith(FALLBACK_PREFIX), { banner });
      const fSeconds = decodePcm(f).length / 8000;
      const opened = await montageText(page);
      const inspected = calls.filter(call => call.cmd === 'audio_workshop_inspect_source' && same(call.body?.path, f));
      check('manquant : montage = le son du champ seul (F inspecté, durée de F ±0,05 s)',
        inspected.length > 0 && Math.abs((clockSeconds(opened)[0] ?? 0) - fSeconds) <= 0.05,
        { opened, fSeconds, inspected: inspected.length });

      const where = banner?.includes(bName) ? 'bannière' : null;
      check('MANQUANT_NOMME : le nom de fichier de B apparaît dans la bannière', where === 'bannière',
        { bName, where, banner });
      await closeDiscard(page);
      await saveAndWait(page, nouveauPath, { first: false });

      const project = readMbah(nouveauPath);
      const info = recipeOf(project, nouveauPath, fieldAudio(project, nouveauPath, { story: STORY }) ?? f);
      const bSource = info?.sources.find(source => same(source.path, b));
      const aSource = info?.sources.find(source => same(source.path, a));
      check('manquant : recette gardée, 2 blocs, source B absente (exists: false), source A présente',
        Boolean(info) && info.blocks.length === 2 && bSource?.exists === false && aSource?.exists === true,
        { blocks: info?.blocks.length ?? null, sources: info?.sources ?? null, a, b });
      record('nouveau-mbah', nouveauPath);
    }, 240_000),
  ]);
  return harness.run(steps, args);
}
