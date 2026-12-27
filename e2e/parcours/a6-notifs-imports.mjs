import { join } from 'node:path';
import { copyFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { answerNext } from '../lib/dialogs.mjs';
import { grabOk, dropOn } from './c7-graphe-poignees.mjs';
import { returnHome } from '../lib/actions.mjs';
import { setCopyImportedFilesPreference } from '../lib/c2-helpers.mjs';
import { closeDiscard, reopenFromSource, splitAt, validate, waitMontageReady } from '../lib/workshop.mjs';
import { renameSync, writeFileSync, unlinkSync } from 'node:fs';
import { createGraphStage } from '../lib/c4-helpers.mjs';
import { graphPath, selectTwoStages } from './c7-s7-graphe.mjs';
import { dropOnTree } from '../lib/c2-helpers.mjs';
import { chmodSync, mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { saveAndWait } from '../lib/strict-oracles.mjs';
import { setPackTitle } from '../lib/c2-helpers.mjs';
import { synthTone } from '../lib/fixtures.mjs';
import { editorCard, pickAudioField } from '../lib/c2-helpers.mjs';
import { activateZone, openFromField } from '../lib/workshop.mjs';
import { createRun } from '../lib/run-context.mjs';
import { parseStepArgs, runSteps } from '../lib/steps.mjs';
import { launchApp } from '../lib/launch.mjs';
import { newProject, clickButton } from '../lib/actions.mjs';
import { openMediaExplorer } from '../lib/c2-helpers.mjs';
import { recordModal, ttsModal, waitForPermissionOutcome, sessionsDir } from '../lib/c5-helpers.mjs';
import { inventory, inventoryDiff } from '../lib/oracles.mjs';
import { probeAudio } from '../lib/fixtures.mjs';

async function micro(ctx, page, restart) {
  await newProject(page, 'pack');
  await openMediaExplorer(page);
  const library = page.locator('.media-explorer');
  await library.locator('[data-media-tool="generate-tts"]').click();
  await ttsModal(page).waitFor();
  await ctx.shot(page, 'voix');
  await ttsModal(page).locator('.modal-close').click();
  const before = inventory(sessionsDir());
  const rows = await page.locator('.tree-item').count();
  const start = async () => {
    await library.locator('[data-media-tool="record"]').click();
    const result = await waitForPermissionOutcome(page);
    if (result.outcome !== 'granted') throw new Error(JSON.stringify(result));
    await page.waitForTimeout(3500);
  };
  await start();
  const modal = recordModal(page);
  await clickButton(modal, '⏹ Arrêter');
  await modal.locator('.record-preview-icon').waitFor();
  await modal.locator('.record-name-input').fill('A6-prise');
  await clickButton(modal, '✓ Utiliser');
  await modal.waitFor({ state: 'hidden' });
  await library.getByText('A6-prise').first().waitFor();
  await ctx.shot(page, 'medias');
  const { added } = inventoryDiff(before, inventory(sessionsDir()));
  const files = added.filter(path => /A6-prise.*\.flac$/i.test(path));
  const probe = files.length === 1 && probeAudio(join(sessionsDir(), files[0]));
  ctx.check('Médias : un FLAC lisible sans WAV', probe.readable && probe.durationSec > 0 && !added.some(path => /\.wav$/i.test(path)), { added, probe });
  ctx.check('Médias : arbre inchangé', rows === await page.locator('.tree-item').count());
  await start();
  await ctx.shot(page, 'interruption');
  const next = await restart();
  const title = next.locator('.notification-toast__title').filter({ hasText: /^Un enregistrement interrompu a été récupéré$/ });
  await title.first().waitFor({ timeout: 10000 });
  ctx.check('Un seul avis de récupération', await title.count() === 1);
}

async function field(ctx, page, external = false) {
  await newProject(page, 'simple');
  if (external) await setCopyImportedFilesPreference(page, false);
  const card = editorCard(page, 'Récit complet');
  const tone = synthTone(ctx.dir('sources'), 'A6.wav', 440, 8);
  if (!await pickAudioField(page, card, 'Audio du récit', tone)) throw new Error('Import du récit');
  return card;
}

async function atelier(ctx, page) {
  await openFromField(page, await field(ctx, page));
  await activateZone(page, 'montage');
  await page.keyboard.press('Control+v');
  const refusal = page.locator('.notification-toast--warning').filter({ hasText: 'Rien à coller' });
  await refusal.first().waitFor({ timeout: 5000 });
  ctx.check('Rien à coller unique', await refusal.count() === 1);
  await ctx.shot(page, 'avant-M');
  await page.keyboard.press('m');
  await refusal.waitFor({ state: 'hidden', timeout: 2000 });
  ctx.check('M efface le refus', await refusal.count() === 0);
}

const failed = page => page.locator('.chrome-titlebar-status.is-failed');
const automatic = page => page.locator('.notification-toast--error').filter({ hasText: 'Échec de l’enregistrement automatique' });

async function rescue(ctx, page) {
  const path = join(ctx.dir('projets'), 'Secours.mbah');
  await saveAndWait(page, path, { first: false, as: true, timeout: 20000 });
  ctx.check('Enregistrer sous résout le refus', !await failed(page).count() && !await automatic(page).count());
}

async function blockRecovery(ctx, page) {
  await newProject(page, 'simple');
  const dirs = readdirSync(sessionsDir()).filter(name => name.startsWith('story_studio_session_'));
  if (dirs.length !== 1) throw new Error(JSON.stringify(dirs));
  // Réserver le nom de la reprise avant le premier contenu, sans écrire de projet.
  mkdirSync(join(sessionsDir(), dirs[0], '.session-recovery.mbah'));
  const tone = synthTone(ctx.dir('sources'), 'A6.wav');
  if (!await pickAudioField(page, editorCard(page, 'Récit complet'), 'Audio du récit', tone)) throw new Error('Import du récit');
  await automatic(page).first().waitFor({ timeout: 12000 });
  await failed(page).waitFor();
  ctx.check('Avant Ctrl+S : une carte et un indicateur', await automatic(page).count() === 1 && await failed(page).count() === 1);
  await ctx.shot(page, 'reprise-refusee');
}

async function avant(ctx, page) {
  await blockRecovery(ctx, page);
  await rescue(ctx, page);
}

async function apres(ctx, page) {
  await field(ctx, page);
  const path = join(ctx.dir('projets'), 'A.mbah');
  await saveAndWait(page, path, { first: true, timeout: 20000 });
  const original = readFileSync(path);
  chmodSync(path, 0o444);
  try {
    if (!await setPackTitle(page, 'Projet modifié')) throw new Error('Titre');
    await page.keyboard.press('Control+s');
    const dialog = page.getByRole('alertdialog').filter({ hasText: 'Enregistrement impossible' });
    await dialog.first().waitFor({ timeout: 10000 });
    ctx.check('Ctrl+S : modifications non enregistrées et possibilité de sauver ailleurs',
      (await dialog.innerText()).includes('L’enregistrement a échoué.')
      && await dialog.getByRole('button', { name: 'Enregistrer sous…', exact: true }).isVisible());
    await ctx.shot(page, 'echec-manuel');
    await page.keyboard.press('Enter');
    await dialog.waitFor({ state: 'hidden', timeout: 3000 });
    await failed(page).waitFor({ timeout: 3000 });
    ctx.check('Ctrl+S : indicateur durable sans double annonce, A intact', !await automatic(page).count() && original.equals(readFileSync(path)));
    await ctx.shot(page, 'indicateur');
    await rescue(ctx, page);
  } finally { chmodSync(path, 0o666); }
}

async function cartes(ctx, page) {
  await field(ctx, page);
  await page.setViewportSize({ width: 700, height: 500 });
  await page.mouse.move(10, 10);
  ctx.check('700 × 500, fenêtre active', await page.evaluate(() => innerWidth === 700 && innerHeight === 500 && document.hasFocus()));
  const card = page.locator('.notification-toast[data-auto-close-ms="4000"]');
  for (const [mode, key] of [['survol', 'Control+z'], ['clavier', 'Control+y']]) {
    await page.keyboard.press(key);
    await card.waitFor({ timeout: 5000 });
    const start = Date.now();
    await page.waitForTimeout(1500);
    if (mode === 'survol') await card.hover();
    else {
      await card.locator('button').focus();
      await page.keyboard.press('Shift+Tab');
      await page.keyboard.press('Tab');
    }
    const paused = Date.now();
    await page.waitForTimeout(4500);
    ctx.check(mode + ' : carte unique et suspendue', await card.count() === 1 && await card.evaluate((el, m) =>
      document.hasFocus() && (m === 'survol' ? el.matches(':hover') : el.contains(document.activeElement)), mode));
    await ctx.shot(page, mode);
    if (mode === 'survol') await page.mouse.move(10, 10);
    else await page.keyboard.press('Shift+Tab');
    const resumed = Date.now();
    ctx.check(mode + ' : reprise active', await card.evaluate(el =>
      document.hasFocus() && !el.matches(':hover') && !el.contains(document.activeElement)));
    await card.waitFor({ state: 'detached', timeout: 5500 });
    const remaining = Date.now() - resumed;
    const active = paused - start + remaining;
    ctx.check(mode + ' : temps restant conservé', Math.abs(active - 4000) < 500 && remaining < 3200, { active, remaining });
  }
}

async function batch(ctx, page) {
  const button = page.getByRole('button', { name: 'Images-titres', exact: true });
  await button.waitFor({ timeout: 8000 });
  const dir = join(sessionsDir(), readdirSync(sessionsDir()).find(name => name.startsWith('story_studio_session_')), 'images-generees');
  const cache = join(process.env.LOCALAPPDATA, 'com.hugs11.story-studio.e2e', 'story_studio_images');
  const before = inventory(cache);
  renameSync(dir, dir + '-initial');
  try {
    writeFileSync(dir, '', { flag: 'wx' });
    await button.click();
    const card = page.locator('.notification-toast').filter({ hasText: 'Image conservée temporairement' });
    await card.first().waitFor({ timeout: 8000 });
    await page.waitForTimeout(1200);
    const files = inventoryDiff(before, inventory(cache)).added.filter(path => path.endsWith('.png'));
    ctx.check('Deux images dans le cache', files.length === 2, { files });
    ctx.check('Un seul avis de repli, aucun dialogue', await card.count() === 1 && !await page.locator('[role="alertdialog"], [role="dialog"]:visible').count());
  } finally {
    unlinkSync(dir);
    renameSync(dir + '-initial', dir);
  }
}

async function menus(ctx, page) {
  await newProject(page, 'pack');
  for (const name of ['Alpha', 'Bravo']) {
    await dropOnTree(page, synthTone(ctx.dir('sources'), name + '.wav', name === 'Alpha' ? 350 : 550));
  }
  await page.locator('.tree-item').filter({ hasText: 'Alpha' }).click();
  await page.locator('.tree-item').filter({ hasText: 'Bravo' }).click({ modifiers: ['Control'] });
  await batch(ctx, page);
  // Les deux images sont maintenant posées. Une seconde demande doit pouvoir être annulée.
  await page.getByRole('button', { name: 'Images-titres', exact: true }).click();
  await page.getByRole('alertdialog', { name: 'Images-titres' }).getByRole('button', { name: 'Annuler' }).click();
}

async function graphe(ctx, page) {
  await newProject(page, 'advanced');
  await createGraphStage(page);
  await createGraphStage(page);
  const selection = await selectTwoStages(page, await graphPath(page, 'Écran 1'), await graphPath(page, 'Écran 2'));
  ctx.check('Deux écrans sélectionnés', selection.ok, selection);
  await batch(ctx, page);
}

async function recette(ctx, page) {
  const card = await field(ctx, page, true);
  await openFromField(page, card);
  await splitAt(page, 4);
  await validate(page);
  const source = join(ctx.dir('sources'), 'A6.wav');
  renameSync(source, source + '.absent');
  try {
    await openFromField(page, card);
    const banner = page.locator('.tl-sec .banner');
    const aviso = page.locator('.notification-toast__title').filter({ hasText: /^Le montage ne peut pas être rouvert/ });
    const text = 'Le montage ne peut pas être rouvert : la source « A6.wav » est introuvable. Le son actuel sert de point de départ.';
    await banner.waitFor({ timeout: 5000 });
    ctx.check('Champ : bandeau seul, source nommée', (await banner.innerText()).includes(text) && !await aviso.count(), { banner: await banner.innerText() });
    await ctx.shot(page, 'champ');
    await closeDiscard(page);
    await openMediaExplorer(page);
    const tile = page.locator('.media-explorer [data-media-id]').filter({ has: page.locator('.media-recipe-badge') });
    await tile.locator('.media-item-name').dblclick({ timeout: 8000 });
    await waitMontageReady(page);
    try { await reopenFromSource(page, { accept: true }); }
    catch (error) { if (error.name !== 'REOPEN_FALLBACK') throw error; }
    const notices = await aviso.allTextContents();
    ctx.check('Médiathèque : carte seule, source nommée', !await banner.count() && notices.length === 1 && notices[0] === text, { notices });
  } finally { renameSync(source + '.absent', source); }
}

async function bascule(ctx, page) {
  await blockRecovery(ctx, page);
  await automatic(page).locator('.notification-toast__close').click();
  await automatic(page).waitFor({ state: 'hidden' });
  ctx.check('Après fermeture de la carte, la pastille reste visible', await failed(page).isVisible());
  await ctx.shot(page, 'pastille');
  await returnHome(page);
  await newProject(page, 'pack');
  ctx.check('B ne reprend ni la carte ni l’indicateur de A', !await failed(page).count() && !await automatic(page).count());
}

async function raccord(ctx, page) {
  await newProject(page, 'advanced');
  await createGraphStage(page);
  await createGraphStage(page);
  const a = await graphPath(page, 'Écran 1');
  const b = await graphPath(page, 'Écran 2');
  const panel = page.locator('.advanced-panel--inspector');
  const refusal = page.locator('.notification-toast--warning');
  for (const open of [false, true]) {
    if (await panel.isVisible() !== open) await page.locator('[data-toolbar-id="toggle-inspector"]').click();
    await panel.waitFor({ state: open ? 'visible' : 'hidden', timeout: 5000 });
    await page.keyboard.press('0');
    await page.waitForTimeout(600);
    const grab = await grabOk(page, a);
    if (!grab.ok) throw new Error(grab.why);
    const drop = await dropOn(page, b);
    if (!drop.ok) throw new Error(drop.why);
    await refusal.waitFor({ timeout: 3000 });
    ctx.check('Écran vers écran, inspecteur ' + (open ? 'ouvert' : 'fermé'),
      await panel.isVisible() === open && await refusal.count() === 1
      && await refusal.locator('.notification-toast__detail').innerText() === 'Un Écran se raccorde à une liste de choix.'
      && await refusal.getAttribute('data-auto-close-ms') === '6000'
      && !await page.locator('.advanced-canvas__status, .advanced-feedback--refusal, [role="alertdialog"]').count());
    await ctx.shot(page, open ? 'ouvert' : 'ferme');
  }
}

async function pause(ctx, page, cover) {
  await page.setViewportSize({ width: 700, height: 500 });
  await page.mouse.move(10, 10);
  const card = page.locator('.notification-toast[data-auto-close-ms="4000"]');
  await page.keyboard.press('Control+z');
  await card.waitFor({ timeout: 5000 });
  const start = Date.now();
  const run = await card.getAttribute('data-notice-run');
  const title = await card.innerText();
  await page.waitForTimeout(1400);
  const paused = Date.now();
  await cover();
  const resumed = Date.now();
  ctx.check('Pause > 6 s, même carte au retour', resumed - paused > 6000 && await card.count() === 1
    && await card.innerText() === title && await card.getAttribute('data-notice-run') === run
    && await page.evaluate(() => document.hasFocus() && innerWidth === 700 && innerHeight === 500), { title });
  await ctx.shot(page, 'retour');
  await card.waitFor({ state: 'detached', timeout: 5500 });
  const remaining = Date.now() - resumed;
  ctx.check('Solde du délai de 4 s', Math.abs(remaining + paused - start - 4000) < 600, { remaining });
}

async function fond(ctx, page) {
  await field(ctx, page);
  const cdp = await page.context().newCDPSession(page);
  await pause(ctx, page, async () => {
    await page.locator('.chrome-window-btn[title="Réduire"]').click();
    // Playwright maintient le focus WebView même quand Windows réduit la fenêtre.
    await cdp.send('Emulation.setFocusEmulationEnabled', { enabled: false });
    await page.waitForFunction(() => !document.hasFocus() || document.hidden, null, { polling: 50, timeout: 2000 });
    await page.waitForTimeout(6500);
    const state = await page.evaluate(() => ({ focus: document.hasFocus(), hidden: document.hidden }));
    ctx.check('Fenêtre en arrière-plan', !state.focus || state.hidden, state);
    // Restaurer uniquement la fenêtre du binaire debug de ce worktree.
    const temp = ctx.dir('temp');
    execFileSync('powershell.exe', ['-NoProfile', '-Command', `
      $exe = (Resolve-Path src-tauri/target/debug/story-studio.exe).Path
      $app = @(Get-Process story-studio | Where-Object { $_.Path -eq $exe })
      if ($app.Count -ne 1) { throw 'Fenêtre e2e ambiguë' }
      # MainWindowHandle peut désigner la fenêtre auxiliaire -siw de Tauri.
      Add-Type -Namespace A6 -Name Window -MemberDefinition '
        public delegate bool Callback(IntPtr hwnd, IntPtr data);
        [DllImport("user32.dll")] public static extern bool EnumWindows(Callback callback, IntPtr data);
        [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);
        [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hwnd);
        [DllImport("user32.dll")] public static extern bool ShowWindowAsync(IntPtr hwnd, int cmd);'
      $targets = New-Object 'System.Collections.Generic.List[IntPtr]'
      [A6.Window]::EnumWindows({
        param($hwnd, $data)
        [uint32]$owner = 0
        $null = [A6.Window]::GetWindowThreadProcessId($hwnd, [ref]$owner)
        if ($owner -eq $app[0].Id -and [A6.Window]::IsIconic($hwnd)) { $targets.Add($hwnd) }
        return $true
      }, [IntPtr]::Zero)
      if ($targets.Count -ne 1) { throw 'Fenêtre réduite introuvable ou ambiguë' }
      [A6.Window]::ShowWindowAsync($targets[0], 9)
    `], { windowsHide: true, timeout: 10000, env: { ...process.env, TEMP: temp, TMP: temp } });
    await page.waitForFunction(() => document.hasFocus() && !document.hidden, null, { timeout: 3000 });
  });
}

async function importLong(ctx, page) {
  await field(ctx, page);
  await openMediaExplorer(page);
  const root = ctx.dir('lot');
  const original = synthTone(root, '0.mp3', 420, 1);
  const files = Array.from({ length: 240 }, (_, index) => {
    const path = join(root, index + '.mp3');
    if (index) copyFileSync(original, path);
    return path;
  });
  await answerNext(page, 'open', files);
  await pause(ctx, page, async () => {
    const progress = page.locator('.gen-progress-modal');
    await page.locator('.media-explorer [data-media-tool="import-media"]').click();
    await progress.waitFor({ timeout: 4000 });
    const start = Date.now();
    await ctx.shot(page, 'import');
    await progress.waitFor({ state: 'hidden', timeout: 120000 });
    const duration = Date.now() - start;
    ctx.check('Progression visible plus de six secondes', duration > 6000, { duration });
  });
}

async function pile(ctx, page) {
  await blockRecovery(ctx, page);
  // La médiathèque signale en une carte les fichiers restés à leur emplacement
  // d'origine lorsque le dossier de copie de la session est indisponible.
  await setCopyImportedFilesPreference(page, true);
  // La carte d'échec masque le bouton à la souris.
  await page.locator('button.rq-bottombar-btn').filter({ hasText: 'Médias' }).press('Enter');
  const session = readdirSync(sessionsDir()).find(name => name.startsWith('story_studio_session_'));
  const dir = join(sessionsDir(), session, 'fichiers-importes');
  const files = Array.from({ length: 4 }, (_, i) => synthTone(ctx.dir('sources'), 'Chapitre ' + i + '.wav', 330 + i * 50));
  renameSync(dir, dir + '-initial');
  try {
    writeFileSync(dir, '', { flag: 'wx' });
    await answerNext(page, 'open', files);
    await page.locator('.media-explorer [data-media-tool="import-media"]').click();
    await page.locator('.notification-toast__title').filter({ hasText: '4 fichiers non copiés' }).waitFor({ timeout: 8000 });
  } finally {
    unlinkSync(dir);
    renameSync(dir + '-initial', dir);
  }
  const title = 'LE ROYAUME DES MONTAGNES ET DES MERVEILLES DU MONDE MYSTÉRIEUX'.repeat(2);
  if (!await setPackTitle(page, title) || !await setPackTitle(page, 'Suite')) throw new Error('Titres');
  await page.setViewportSize({ width: 700, height: 500 });
  await page.mouse.move(10, 10);
  await page.keyboard.press('Control+z');
  const card = page.locator('.notification-toast[data-auto-close-ms="4000"]');
  await card.waitFor({ timeout: 5000 });
  const stack = page.locator('#notification-toast-stack');
  const metrics = () => card.evaluate(el => {
    const parent = el.closest('#notification-toast-stack');
    const box = parent.getBoundingClientRect();
    const rect = el.getBoundingClientRect();
    return { top: rect.top, bottom: rect.bottom, limit: box.bottom, scroll: parent.scrollHeight, height: parent.clientHeight, active: document.hasFocus() };
  });
  const shown = Date.now();
  const initial = await metrics();
  ctx.check('Pile pleine, avis visible en bas', initial.scroll > initial.height && initial.bottom <= initial.limit + 1, initial);
  await ctx.shot(page, 'pile-pleine');
  // La capture consomme aussi une partie du délai actif.
  await page.waitForTimeout(Math.max(0, 1200 - (Date.now() - shown)));
  await stack.hover();
  await page.mouse.wheel(0, -900);
  await page.waitForTimeout(350);
  await page.mouse.move(10, 10);
  const hidden = await metrics();
  ctx.check('Carte entièrement hors champ', hidden.top >= hidden.limit && hidden.active, hidden);
  await ctx.shot(page, 'defilement');
  await page.waitForTimeout(5000);
  await stack.hover();
  await page.mouse.wheel(0, 900);
  await page.mouse.move(10, 10);
  const start = Date.now();
  await page.waitForTimeout(350);
  const visible = await metrics();
  ctx.check('Carte de nouveau visible', visible.bottom <= visible.limit + 1 && visible.active, visible);
  await card.waitFor({ state: 'detached', timeout: 5000 });
  const remaining = Date.now() - start;
  ctx.check('La carte reprend le compte sans repartir à zéro', remaining > 1700 && remaining < 3200, { remaining });
}

const cases = { micro, atelier, avant, apres, cartes, menus, graphe, recette, bascule, raccord, fond, importLong, pile };

export async function run(args) {
  const [name] = parseStepArgs(args).rest;
  if (!Object.hasOwn(cases, name)) throw new Error(Object.keys(cases).join(' | '));
  const ctx = createRun('a6-notifs-imports');
  const workspaceDir = ctx.dir('workspace');
  const launch = fresh => launchApp({ fresh, workspaceDir, runDir: ctx.dir(fresh ? name : 'relance'), timeoutMs: 90000 });
  let app;
  async function stop() {
    const result = await app.stop({ graceful: false });
    ctx.check('Workspace réel intact', result.polluted.length === 0, result);
  }
  async function restart() {
    await stop();
    app = await launch(false);
    app.events.setStep(name);
    return app.page;
  }
  await runSteps(ctx, [{ name, timeoutMs: 220000, async run() {
    app = await launch(true);
    app.events.setStep(name);
    try {
      await cases[name](ctx, app.page, restart);
    } finally {
      try { await ctx.shot(app.page, name); } finally { await stop(); }
    }
  } }], { args, variant: name });
  return ctx.finish();
}
