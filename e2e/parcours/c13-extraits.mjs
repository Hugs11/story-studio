// Extraits dans l'atelier audio : le panneau source remplace le découpeur de la 0.9.13.
// Source : un son à deux tons (440 Hz de 0 à 4 s, 880 Hz de 4 à 8 s). Écoute vérifiée à la sortie témoin
// du moteur, extraits vérifiés sur le disque (FLAC, durée, ton, empreinte).
// Usage : node e2e/run.mjs c13-extraits   (une seule instance, ~8 à 11 minutes)
// Relance isolée : ajouter menus, deux-histoires (avec fusion), assemblage-mediatheque, graphe ou fermeture-aussitot.
//
// Chaque étape cite sa preuve 0.9.13 (`AudioSplitterModal`, `MediaExplorerImpl`, `split.rs`). Les retraits
// voulus R1-R6 (liste de plages préparées, dialogue d'échecs, poignées tirées, nom par défaut, ligne
// « Destination ») ne sont pas des oracles.
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { launchApp } from '../lib/launch.mjs';
import { createRun } from '../lib/run-context.mjs';
import { newProject, returnHome } from '../lib/actions.mjs';
import { dropOnTree, openMediaExplorer, dropOnMediaExplorer, assignMediaToGraphStage, editorCard, findManagedCopy } from '../lib/c2-helpers.mjs';
import { createGraphStage, freePointOnNode, graphNodeListItem, renameSelectedNode, selectGraphNode } from '../lib/c4-helpers.mjs';
import { clearWitness, witnessAfter, createTone, isTone, isSilent, deleteEverywhere } from '../lib/audio-output-helpers.mjs';
import { CONTENT_TOLERANCE_SEC, EDGE_TOLERANCE_SEC, ffmpeg, measureAudio } from '../lib/audio-oracles.mjs';
import { mediaTool } from '../lib/media-tools.mjs';
import { workshop, sourcePanel, sourceWave, clockSeconds } from '../lib/workshop.mjs';
import { until, save, mediaFile } from '../lib/c10-helpers.mjs';

const LABEL = 'Ouvrir dans l’atelier audio…';
const STEM = 'source-deux-tons';
const WINDOW_MS = 600;
export const MERGE_TONE_WINDOWS = [[1, 330], [5, 660]];

// Un projet jamais enregistré range ses médias dans le dossier de session de l'app (pas dans le workspace) :
// les deux racines sont cherchées, les copies gérées restent sous `fichiers-importes`.
function mediaRoots(workspace) {
  const base = process.env.LOCALAPPDATA ?? join(process.env.HOME ?? '', '.local', 'share');
  const sessions = join(base, 'com.hugs11.story-studio.e2e', 'sessions');
  const folders = existsSync(sessions) ? readdirSync(sessions, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => join(sessions, entry.name)) : [];
  return [workspace, ...folders];
}
const findCopy = (workspace, name) => mediaRoots(workspace).map((root) => findManagedCopy(root, name)).find(Boolean) ?? null;

const sha = (path) => createHash('sha256').update(readFileSync(path)).digest('hex');

// 440 Hz puis 880 Hz, 4 s chacun.
function createTwoTone(dir, name) {
  const low = createTone(dir, `${name}-bas`, 440, 4);
  const high = createTone(dir, `${name}-haut`, 880, 4);
  const path = join(dir, `${name}.wav`);
  ffmpeg(['-i', low.path, '-i', high.path, '-filter_complex', '[0][1]concat=n=2:v=0:a=1', '-c:a', 'pcm_s16le', path]);
  return { path, name, seconds: 8 };
}

// Fréquence dominante d'un fichier (passages par zéro du PCM mono décodé), pour un extrait dont la durée
// est connue : l'oracle ne dépend ni de l'atelier ni du moteur de rendu.
function dominantHz(path) {
  const run = spawnSync(mediaTool('ffmpeg'), ['-v', 'error', '-i', path, '-ac', '1', '-ar', '44100', '-f', 's16le', '-'], { maxBuffer: 64 * 1024 * 1024 });
  const samples = new Int16Array(run.stdout.buffer, run.stdout.byteOffset, Math.floor(run.stdout.byteLength / 2));
  let crossings = 0;
  for (let index = 1; index < samples.length; index += 1) if ((samples[index - 1] < 0) !== (samples[index] < 0)) crossings += 1;
  return samples.length ? (crossings / 2) / (samples.length / 44100) : 0;
}

function filesNamed(roots, test) {
  const found = [];
  const walk = (dir) => {
    if (!existsSync(dir)) return;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (test(entry.name)) found.push(path);
    }
  };
  for (const root of [roots].flat()) walk(root);
  return found.sort();
}

// -- Atelier : gestes ----------------------------------------------------------------------------

async function waitWorkshopReady(ctx, page, label) {
  const ws = workshop(page);
  await ws.waitFor({ timeout: 30_000 });
  // Forme d'onde (pics) puis analyse de la source (icône « Créer un extrait » active).
  await sourceWave(page).waitFor({ timeout: 60_000 });
  const extract = sourcePanel(page).getByRole('button', { name: 'Créer un extrait', exact: true });
  const ready = await extract.waitFor({ timeout: 5_000 }).then(() => true, () => false)
    && await page.waitForFunction(() => {
      const button = document.querySelector('.audio-workshop .src-sec .aw-extract-btn');
      return button && !button.disabled;
    }, null, { timeout: 120_000 }).then(() => true, () => false);
  ctx.check(`${label} : forme d'onde et icône « Créer un extrait » prêtes`, ready);
  return ws;
}

// Clic sur la forme d'onde à `seconds` (zoom 1 : le son entier occupe la largeur), puis touche i / o.
async function markAt(page, seconds, total, key) {
  const wave = sourceWave(page);
  const box = await wave.boundingBox();
  await wave.click({ position: { x: Math.max(1, box.width * seconds / total), y: box.height / 2 } });
  await page.waitForTimeout(150);
  await page.keyboard.press(key);
  await page.waitForTimeout(150);
}

async function createExtract(ctx, page, label, name, { keepDefaultName = false } = {}) {
  const ws = workshop(page);
  await sourcePanel(page).getByRole('button', { name: 'Créer un extrait', exact: true }).click();
  const ask = ws.locator('.aw-ask');
  const opened = await ask.waitFor({ timeout: 5_000 }).then(() => true, () => false);
  ctx.check(`${label} : fenêtre « Créer un extrait »`, opened);
  const stack = page.locator('.notification-toast-stack');
  const successes = stack.locator('.notification-toast--success');
  const errors = stack.locator('[role="alert"] .notification-toast--error');
  const staleTexts = new Set([
    ...await successes.allInnerTexts().catch(() => []),
    ...await errors.allInnerTexts().catch(() => []),
  ]);
  const input = ask.locator('input');
  const proposed = await input.inputValue();
  if (!keepDefaultName) await input.fill(name);
  await input.press('Enter');
  const created = successes.filter({ hasText: /Extrait créé/ });
  const failed = errors.filter({ hasText: /n’a pas été créé/ });
  // Le message de l'extrait précédent reste affiché jusqu'au suivant : attendre un message NOUVEAU
  // (nom de fichier distinct), sinon le parcours ferme l'atelier pendant la publication et l'annule.
  const readFresh = async (locator) => (await locator.allInnerTexts().catch(() => [])).filter((text) => !staleTexts.has(text));
  const deadline = Date.now() + 60_000;
  let outcome = 'timeout';
  while (Date.now() < deadline) {
    if ((await readFresh(created)).length) { outcome = 'created'; break; }
    if ((await readFresh(failed)).length) { outcome = 'failed'; break; }
    await page.waitForTimeout(100);
  }
  return { proposed, outcome, message: await stack.innerText().catch(() => '') };
}

async function closeWorkshop(ctx, page, label) {
  const ws = workshop(page);
  await ws.getByRole('button', { name: 'Fermer', exact: true }).click();
  ctx.check(`${label} : l'atelier se ferme`, await ws.waitFor({ state: 'hidden', timeout: 30_000 }).then(() => true, () => false));
  await page.waitForTimeout(500);
}

async function openFromTreeMenu(ctx, page, storyNode, label) {
  // P1 : le geste existe sur une histoire ; plus aucun « Découper » dans le menu.
  await storyNode.click({ button: 'right' });
  const menu = page.locator('.ctx-menu');
  await menu.waitFor({ timeout: 5_000 });
  const items = await menu.getByRole('menuitem').allInnerTexts();
  ctx.check(`${label} : le menu propose « ${LABEL} », sans « Découper »`, items.some((text) => text.trim() === LABEL) && !items.some((text) => /Découper/.test(text)), { items });
  await menu.getByRole('menuitem', { name: LABEL, exact: true }).click();
}

// -- Parcours ------------------------------------------------------------------------------------

async function menus(ctx, page, source, workspace, known) {
  await newProject(page, 'pack');
  await dropOnTree(page, source.path);
  const storyNode = page.locator('[data-media-node-type="story"]').first();
  await storyNode.waitFor({ timeout: 30_000 });
  const copy = findCopy(workspace, `${STEM}.wav`);
  const before = [source.path, copy].filter(Boolean).map((path) => [path, sha(path)]);

  // 1. Geste de l'arbre -> l'atelier sur ce son, avec la mention de l'histoire (P1, P3).
  await openFromTreeMenu(ctx, page, storyNode, 'arbre');
  const ws = await waitWorkshopReady(ctx, page, 'arbre');
  ctx.check('arbre : aucun découpeur à l\'écran', await page.locator('.audio-splitter-modal').count() === 0);
  ctx.check('arbre : en-tête « Source » avec le nom du son', /Source/i.test(await sourcePanel(page).locator('.zh').innerText()) && (await sourcePanel(page).locator('.zh').innerText()).includes(STEM));
  ctx.check('arbre : mention « l’histoire ne sera pas modifiée »', /l’histoire ne sera pas modifiée/.test(await ws.locator('.at-head .sub').innerText().catch(() => '')));
  ctx.check('arbre : sans marque, « Son entier »', /Son entier/.test(await sourcePanel(page).locator('.piece').innerText()));
  await ctx.shot(page, 'atelier-ouvert');

  // 2. Marques à ~4,5 s et ~6,5 s, puis écoute de la plage (P5, P6) : 880 Hz, puis silence après la sortie.
  await markAt(page, 4.5, 8, 'i');
  await markAt(page, 6.5, 8, 'o');
  const range = await sourcePanel(page).locator('.piece').innerText();
  const marks = clockSeconds(range);
  ctx.check('marques : entrée ≈ 4,5 s, sortie ≈ 6,5 s', marks.length >= 3 && Math.abs(marks[0] - 4.5) < 0.3 && Math.abs(marks[1] - 6.5) < 0.3, { range, marks });
  await clearWitness(page);
  await ws.getByRole('button', { name: 'Écouter la plage', exact: true }).click();
  await page.waitForTimeout(400);
  await clearWitness(page);
  const tone = await witnessAfter(page, WINDOW_MS);
  ctx.check('écouter la plage : ton 880 Hz au témoin', isTone(tone, 880, { windowMs: WINDOW_MS }), { tone });
  await page.waitForTimeout(2_200);
  await clearWitness(page);
  const quiet = await witnessAfter(page, WINDOW_MS);
  ctx.check('écouter la plage : silence après la sortie', isSilent(quiet), { quiet });

  // 3. Un extrait `titre` : FLAC dans fichiers-importes, ≈ 2 s, 880 Hz ; l'atelier reste ouvert (P7, P8, P9).
  const first = await createExtract(ctx, page, 'extrait 1', 'titre');
  ctx.check('extrait 1 : message « Extrait créé »', first.outcome === 'created', first);
  const titre = findCopy(workspace, 'titre.flac');
  ctx.check('extrait 1 : titre.flac dans fichiers-importes', !!titre, { titre });
  if (titre) {
    const measure = measureAudio(titre, join(ctx.runDir, 'mesure-titre'));
    ctx.check('extrait 1 : durée 2 s', Math.abs(measure.duration - 2) <= CONTENT_TOLERANCE_SEC + EDGE_TOLERANCE_SEC, { duration: measure.duration });
    ctx.check('extrait 1 : FLAC', /Audio: flac/.test(ffmpeg(['-i', titre, '-f', 'null', '-'])));
    const hz = dominantHz(titre);
    ctx.check('extrait 1 : ton 880 Hz', Math.abs(hz - 880) <= 880 * 0.04, { hz });
  }
  ctx.check('extrait 1 : l\'atelier reste ouvert', await ws.isVisible());

  // 4. Son entier, nom pré-rempli gardé, puis un troisième au même nom : deux fichiers distincts, le premier inchangé.
  await page.keyboard.press('Control+i');
  await page.keyboard.press('Control+o');
  ctx.check('marques effacées : « Son entier »', /Son entier/.test(await sourcePanel(page).locator('.piece').innerText()));
  const second = await createExtract(ctx, page, 'extrait 2', null, { keepDefaultName: true });
  ctx.check('extrait 2 : créé', second.outcome === 'created', second);
  ctx.check('extrait 2 : nom pré-rempli « source — extrait »', second.proposed === `${STEM} — extrait`, second);
  const third = await createExtract(ctx, page, 'extrait 3', null, { keepDefaultName: true });
  ctx.check('extrait 3 : créé malgré le même nom', third.outcome === 'created', third);
  const named = filesNamed(mediaRoots(workspace), (name) => name.startsWith(`${STEM} — extrait`) && name.endsWith('.flac'));
  ctx.check('extraits 2 et 3 : deux fichiers distincts (suffixe, jamais d\'écrasement)', named.length === 2 && new Set(named).size === 2, { named });
  const firstOfSameName = named.find((path) => /extrait\.flac$/.test(path));
  const firstHash = firstOfSameName ? sha(firstOfSameName) : null;
  ctx.check('extrait 2 : durée = le son entier', firstOfSameName ? Math.abs(measureAudio(firstOfSameName, join(ctx.runDir, 'mesure-entier')).duration - 8) <= 0.3 : false);

  // 5. Fermer : extraits sélectionnés dans la médiathèque, carte commune de création, étiquettes source + « découpe » (P10-P12).
  await closeWorkshop(ctx, page, 'arbre');
  await openMediaExplorer(page);
  ctx.check('création : carte commune de succès pour le dernier extrait', /Extrait créé/.test(third.message), third);
  ctx.check('fermeture : les trois extraits sont sélectionnés', await page.locator('.media-explorer [data-media-id].is-selected').count() === 3);
  const selectedTags = await page.locator('.media-explorer [data-media-id].is-selected .me-tag-chip').allInnerTexts();
  ctx.check('fermeture : étiquette « découpe » sur chaque extrait', selectedTags.filter((tag) => tag === 'découpe').length >= 3, { selectedTags });
  ctx.check('fermeture : le fichier créé en premier est intact', !firstHash || sha(firstOfSameName) === firstHash);

  // 6. Le son de l'histoire est intact : même chemin, même empreinte (P3).
  const unchanged = before.every(([path, hash]) => existsSync(path) && sha(path) === hash);
  ctx.check('le son de l\'histoire est intact (empreinte)', unchanged, { before: before.map(([path]) => path) });
  const card = editorCard(page, "L'histoire");
  ctx.check('le champ audio de l\'histoire est toujours rempli', await card.locator('.audio-bar').count() >= 1);

  // 7. Depuis la médiathèque : menu de la tuile, puis popover (P1).
  const tile = page.locator('.media-explorer [data-media-id]').filter({ hasText: STEM }).filter({ hasNotText: /— extrait/  }).first(); // les extraits portent le nom de la source
  await tile.scrollIntoViewIfNeeded();
  await tile.click({ button: 'right' });
  const tileMenu = page.locator('.ctx-menu');
  await tileMenu.waitFor({ timeout: 5_000 });
  ctx.check('tuile : « Ouvrir dans l’atelier audio… » proposé, aucun « Découper »', await tileMenu.getByRole('menuitem', { name: LABEL, exact: true }).count() === 1
    && await tileMenu.getByRole('menuitem', { name: /Découper/ }).count() === 0);
  await tileMenu.getByRole('menuitem', { name: LABEL, exact: true }).click();
  await waitWorkshopReady(ctx, page, 'tuile');
  ctx.check('tuile : pas de mention d\'histoire', !/l’histoire ne sera pas modifiée/.test(await workshop(page).locator('.at-head .sub').innerText()));
  const fromTile = await createExtract(ctx, page, 'extrait tuile', 'depuis-tuile');
  ctx.check('tuile : extrait créé', fromTile.outcome === 'created', fromTile);
  await closeWorkshop(ctx, page, 'tuile');
  // Espace ouvre toujours l’aperçu ; le double-clic audio ouvre maintenant directement l’atelier.
  await tile.press(' ');
  const popoverButton = page.getByRole('button', { name: LABEL, exact: true });
  ctx.check('popover : « Ouvrir dans l’atelier audio… » proposé', await popoverButton.first().waitFor({ timeout: 10_000 }).then(() => true, () => false));
  await popoverButton.first().click();
  await waitWorkshopReady(ctx, page, 'popover');
  const fromPopover = await createExtract(ctx, page, 'extrait popover', 'depuis-popover');
  ctx.check('popover : extrait créé', fromPopover.outcome === 'created', fromPopover);
  await closeWorkshop(ctx, page, 'popover');
  known.push(...['titre.flac', 'depuis-tuile.flac', 'depuis-popover.flac'].map((name) => findCopy(workspace, name)).filter(Boolean));

  // 9. Échec au geste : la source disparaît après l'ouverture (P13) ; les extraits précédents restent sur le disque.
  await tile.click({ button: 'right' });
  await page.locator('.ctx-menu').getByRole('menuitem', { name: LABEL, exact: true }).click();
  await waitWorkshopReady(ctx, page, 'échec');
  const removed = deleteEverywhere(source.path, `${STEM}.wav`, mediaRoots(workspace));
  ctx.check('échec : source supprimée du disque', removed.length > 0, { removed });
  const failure = await createExtract(ctx, page, 'extrait en échec', 'depuis-echec');
  ctx.check('échec : message role=alert nommant l\'extrait', failure.outcome === 'failed' && /depuis-echec/.test(failure.message), failure);
  ctx.check('échec : les extraits précédents sont toujours sur le disque', known.length === 3 && known.every((path) => existsSync(path)), { known });
  ctx.check('échec : aucun fichier « depuis-echec »', !findCopy(workspace, 'depuis-echec.flac'));
  await closeWorkshop(ctx, page, 'échec');
}

// 10. Deux histoires sélectionnées : l'assemblage, pas les extraits (P1, P2).
async function twoStories(ctx, page, sources) {
  await newProject(page, 'pack');
  await dropOnTree(page, sources[0].path);
  await dropOnTree(page, sources[1].path);
  const stories = page.locator('[data-media-node-type="story"]');
  await stories.nth(1).waitFor({ timeout: 30_000 });
  await stories.nth(0).click();
  await stories.nth(1).click({ modifiers: ['Control'] });
  await stories.nth(1).click({ button: 'right' });
  const menu = page.locator('.ctx-menu');
  await menu.waitFor({ timeout: 5_000 });
  const items = await menu.getByRole('menuitem').allInnerTexts();
  ctx.check('deux histoires : l\'action de fusion est proposée', items.some((text) => text.trim() === 'Fusionner les histoires'), { items });
  ctx.check('deux histoires : pas de « Ouvrir dans l’atelier audio… »', !items.some((text) => text.trim() === LABEL), { items });
  await page.keyboard.press('Escape');
}

// Extension : la fusion est un remplacement d'arbre annulable ; les sources restent intactes.
async function mergeStories(ctx, page, sources) {
  const projectPath = join(ctx.dir('fusion'), 'Fusion.mbah');
  const before = await save(page, projectPath, { first: true });
  const originals = sources.map(({ path }) => [path, sha(path)]);
  const stories = page.locator('[data-media-node-type="story"]');
  await stories.nth(0).click();
  await stories.nth(1).click({ modifiers: ['Control'] });
  await stories.nth(1).click({ button: 'right' });
  await page.locator('.ctx-menu').getByRole('menuitem', { name: 'Fusionner les histoires', exact: true }).click();
  await until(page, 'fusion : une seule histoire dans l’arbre', async () => await stories.count() === 1, 60_000);
  const after = await save(page, projectPath);
  const merged = after.rootEntries.filter(entry => entry.type === 'story');
  const initial = before.rootEntries.filter(entry => entry.type === 'story');
  ctx.check('fusion : deux histoires deviennent une, identité de la première conservée', initial.length === 2 && merged.length === 1 && merged[0].id === initial[0].id);
  const output = mediaFile(projectPath, merged[0].audio);
  const measured = measureAudio(output, join(ctx.runDir, 'mesure-fusion'));
  ctx.check('fusion : FLAC de 8 s, les deux histoires entières', /Audio: flac/.test(ffmpeg(['-i', output, '-f', 'null', '-'])) && Math.abs(measured.duration - 8) <= CONTENT_TOLERANCE_SEC + EDGE_TOLERANCE_SEC, { output, measured });
  checkToneWindows(ctx, output, MERGE_TONE_WINDOWS, 'fusion');
  ctx.check('fusion : fichiers sources intacts', originals.every(([path, hash]) => sha(path) === hash));
  await page.keyboard.press('Control+z');
  await until(page, 'fusion annulée : deux histoires', async () => await stories.count() === 2);
  const undone = await save(page, projectPath);
  ctx.check('fusion : une annulation restitue les deux histoires intégrales', JSON.stringify(undone.rootEntries) === JSON.stringify(before.rootEntries));
  await page.keyboard.press('Control+y');
  await until(page, 'fusion rétablie : une histoire', async () => await stories.count() === 1);
  const redone = await save(page, projectPath);
  ctx.check('fusion : rétablir restitue l’histoire fusionnée', JSON.stringify(redone.rootEntries) === JSON.stringify(after.rootEntries));
}

export function checkToneWindows(ctx, output, windows, label) {
  for (const [at, expected] of windows) {
    const sample = join(ctx.dir(`${label}-fenetres`), `${at}.wav`);
    ffmpeg(['-ss', String(at), '-i', output, '-t', '0.5', '-c:a', 'pcm_s16le', sample]);
    const hz = dominantHz(sample);
    ctx.check(`${label} : à ${at} s, ton ${expected} Hz`, Math.abs(hz - expected) <= expected * 0.04, { hz });
  }
}

// Extension : Assembler depuis la médiathèque n'affecte aucune histoire, et publie le montage en FLAC.
async function libraryAssembly(ctx, page, workspace) {
  await newProject(page, 'pack');
  const dir = ctx.dir('sources-assemblage');
  const first = createTone(dir, 'assemblage-a', 330, 2);
  const second = createTone(dir, 'assemblage-b', 660, 3);
  const originals = [first, second].map(({ path }) => [path, sha(path)]);
  await dropOnTree(page, first.path); // L’un des sons est déjà utilisé : son histoire doit rester intacte.
  const projectPath = join(ctx.dir('assemblage'), 'Médiathèque.mbah');
  const before = await save(page, projectPath, { first: true });
  await dropOnMediaExplorer(page, second.path);
  const tile = name => page.locator('.media-explorer [data-media-id]').filter({ hasText: name }).first();
  await tile(first.name).click();
  await tile(second.name).click({ modifiers: ['Control'] });
  await page.locator('.media-selection-bar').getByRole('button', { name: 'Assembler les audios', exact: true }).click();
  const ws = workshop(page);
  await ws.waitFor({ timeout: 30_000 });
  const publish = ws.getByRole('button', { name: 'Enregistrer comme nouveau son', exact: true });
  await until(page, 'assemblage chargé', async () => !await publish.isDisabled(), 60_000);
  ctx.check('médiathèque : montage préparé sans source ni champ à remplacer', await sourcePanel(page).getAttribute('class').then(value => value.split(/\s+/).includes('empty'))
    && await ws.getByRole('button', { name: 'Valider', exact: true }).count() === 0);
  await ws.locator('.produce .nmin').fill('assemblage-mediatheque');
  await publish.click();
  await ws.waitFor({ state: 'hidden', timeout: 60_000 });
  const output = findCopy(workspace, 'assemblage-mediatheque.flac');
  ctx.check('médiathèque : nouveau FLAC créé', !!output && existsSync(output), { output });
  if (output) {
    const measured = measureAudio(output, join(ctx.runDir, 'mesure-assemblage'));
    ctx.check('médiathèque : durée 5 s, sans perte ni ajout', Math.abs(measured.duration - 5) <= CONTENT_TOLERANCE_SEC + EDGE_TOLERANCE_SEC, { measured });
    checkToneWindows(ctx, output, [[0.5, 330], [3, 660]], 'assemblage');
  }
  const after = await save(page, projectPath);
  ctx.check('médiathèque : arbre inchangé par l’assemblage', JSON.stringify(after.rootEntries) === JSON.stringify(before.rootEntries));
  ctx.check('médiathèque : les deux sources sont intactes', originals.every(([path, hash]) => sha(path) === hash));
  ctx.check('médiathèque : le son créé est sélectionné', await page.locator('.media-explorer [data-media-id].is-selected').count() === 1
    && await page.locator('.media-explorer [data-media-id].is-selected').innerText().then(text => text.includes('assemblage-mediatheque')));
}

// 8. Graphe : le geste ouvre l'atelier sur le son de l'Écran ; fermer sans rien créer ne change rien (P1, P15).
async function graph(ctx, page, events, source, workspace) {
  // Le « graphe » du geste est le diagramme de l'éditeur par menus (`diagramContextMenu.jsx`), sur un nœud
  // histoire : l'éditeur graphe avancé (Écrans) n'a jamais proposé ce geste.
  await newProject(page, 'pack');
  await dropOnTree(page, source.path);
  await page.locator('[data-media-node-type="story"]').first().waitFor({ timeout: 30_000 });
  const diagramToggle = page.locator('[data-toolbar-id="toggle-diagram"]');
  if (await diagramToggle.getAttribute('aria-pressed') !== 'true') await diagramToggle.click();
  await page.locator('.workspace--with-diagram').waitFor({ timeout: 15_000 });
  const filesBefore = filesNamed(mediaRoots(workspace), (name) => name.endsWith('.flac')).length;
  const node = page.locator('.fd-complete-node--story').first();
  await node.waitFor({ timeout: 15_000 });
  await node.click({ button: 'right' });
  const menu = page.locator('.ctx-menu');
  await menu.waitFor({ timeout: 5_000 });
  const items = await menu.getByRole('menuitem').allInnerTexts();
  ctx.check('graphe : « Ouvrir dans l’atelier audio… » proposé, aucun « Découper »', items.some((text) => text.trim() === LABEL) && !items.some((text) => /Découper/.test(text)), { items });
  await menu.getByRole('menuitem', { name: LABEL, exact: true }).click();
  const ws = await waitWorkshopReady(ctx, page, 'graphe');
  ctx.check('graphe : mention de l\'histoire', /ne sera pas modifiée/.test(await ws.locator('.at-head .sub').innerText().catch(() => '')));
  const selectedBefore = await page.locator('.media-explorer [data-media-id].is-selected').count();
  await closeWorkshop(ctx, page, 'graphe');
  ctx.check('graphe : fermer sans rien créer -> aucun fichier nouveau', filesNamed(mediaRoots(workspace), (name) => name.endsWith('.flac')).length === filesBefore);
  ctx.check('graphe : aucune sélection changée, aucune carte de succès', await page.locator('.media-explorer [data-media-id].is-selected').count() === selectedBefore
    && await page.locator('.notification-toast--success').count() === 0);
}

// 11. Créer un extrait puis Fermer aussitôt, sans attendre le message : l'extrait n'est jamais perdu (décision
// produit). Fermer est retenu pendant l'écriture, l'atelier se ferme seul à la fin, l'extrait est créé,
// révélé par sa sélection.
async function createThenCloseAtOnce(ctx, page, source, workspace) {
  await newProject(page, 'pack');
  await dropOnTree(page, source.path);
  const storyNode = page.locator('[data-media-node-type="story"]').first();
  await storyNode.waitFor({ timeout: 30_000 });
  await openFromTreeMenu(ctx, page, storyNode, 'fermeture aussitôt');
  const ws = await waitWorkshopReady(ctx, page, 'fermeture aussitôt');
  await sourcePanel(page).getByRole('button', { name: 'Créer un extrait', exact: true }).click();
  const ask = ws.locator('.aw-ask');
  await ask.waitFor({ timeout: 5_000 });
  await ask.locator('input').fill('ferme-vite');
  await ask.locator('input').press('Enter');
  await ws.getByRole('button', { name: 'Fermer', exact: true }).click();
  ctx.check('fermeture aussitôt : l’atelier se ferme seul à la fin de l’écriture', await ws.waitFor({ state: 'hidden', timeout: 60_000 }).then(() => true, () => false));
  await page.waitForTimeout(500);
  const file = findCopy(workspace, 'ferme-vite.flac');
  ctx.check('fermeture aussitôt : le fichier de l’extrait existe', !!file && existsSync(file), { file });
  await openMediaExplorer(page);
  const selectedName = await page.locator('.media-explorer [data-media-id].is-selected .media-item-name').allTextContents();
  ctx.check('fermeture aussitôt : fichier créé révélé par sa sélection (règle 5)', selectedName.some(name => name.includes('ferme-vite')), { selectedName });
  ctx.check('fermeture aussitôt : l’extrait est sélectionné', await page.locator('.media-explorer [data-media-id].is-selected').count() === 1);
}

export async function run(args = []) {
  const names = ['menus', 'deux-histoires', 'assemblage-mediatheque', 'graphe', 'fermeture-aussitot'];
  if (args.some(name => !names.includes(name))) throw new Error(`Étape inconnue ; choix : ${names.join(', ')}`);
  const ctx = createRun('c13-extraits');
  let app;
  try {
    const dir = ctx.dir('sources');
    const source = createTwoTone(dir, STEM);
    const others = [createTone(dir, 'histoire-un', 330, 3), createTone(dir, 'histoire-deux', 660, 5)];
    const forGraph = createTwoTone(dir, 'source-graphe');
    const forClose = createTwoTone(dir, 'source-fermeture');
    const workspace = ctx.dir('workspace');
    app = await launchApp({ runDir: ctx.runDir, fresh: true, workspaceDir: workspace });
    const { page, events } = app;
    const known = [];
    const steps = [
      ['menus', () => menus(ctx, page, source, workspace, known)],
      ['deux-histoires', async () => {
        await twoStories(ctx, page, others);
        events.setStep('fusion-histoires');
        await mergeStories(ctx, page, others);
      }],
      ['assemblage-mediatheque', () => libraryAssembly(ctx, page, workspace)],
      ['graphe', () => graph(ctx, page, events, forGraph, workspace)],
      ['fermeture-aussitot', () => createThenCloseAtOnce(ctx, page, forClose, workspace)],
    ];
    for (const [name, body] of steps) {
      if (args.length && !args.includes(name)) continue;
      events.setStep(name);
      await body();
      await returnHome(page);
    }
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
