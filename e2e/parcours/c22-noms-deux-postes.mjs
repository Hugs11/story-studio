// node e2e/run.mjs c22-noms-deux-postes --noms --fresh
// node e2e/run.mjs c22-noms-deux-postes --suite=<nom du dossier de la première partie>
import { copyFileSync, existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { goHome, modalWithText, newProject } from '../lib/actions.mjs';
import { until } from '../lib/c10-helpers.mjs';
import { addSource, closePreferences, operations, preferences, settledScans } from '../lib/c11-helpers.mjs';
import { appDataDirs, config, CDP_URL, DEV_ORIGIN } from '../lib/config.mjs';
import { archivesForRole } from '../lib/corpus.mjs';
import { launchApp } from '../lib/launch.mjs';
import { openLuniiCatalogue, prepareLunii } from '../lib/lunii.mjs';
import { readStoryJson } from '../lib/oracles.mjs';
import { createRun } from '../lib/run-context.mjs';

// Windows résout les dossiers connus indépendamment d'APPDATA. Permuter uniquement
// les profils E2E, application arrêtée, sans effacer le profil présent avant le test.
async function withProfile(ctx, base, number, env, task) {
  const dir = join(base, 'poste-' + number);
  if (process.platform === 'linux') {
    return task({ ...env, XDG_DATA_HOME: join(dir, 'data'), XDG_CONFIG_HOME: join(dir, 'config'), XDG_CACHE_HOME: join(dir, 'cache') });
  }
  for (const url of [CDP_URL, DEV_ORIGIN]) {
    if (await fetch(url).catch(() => null)) throw new Error('Instance déjà ouverte sur ' + url);
  }
  const { local, roaming } = appDataDirs();
  async function activate(kind, live, run) {
    const saved = join(ctx.runDir, 'initial-' + kind);
    const profile = join(dir, kind);
    if (existsSync(live)) renameSync(live, saved);
    try {
      if (existsSync(profile)) renameSync(profile, live);
      return await run();
    } finally {
      if (existsSync(live)) renameSync(live, profile);
      if (existsSync(saved)) renameSync(saved, live);
    }
  }
  return activate('roaming', roaming, () => activate('local', local, () => task(env)));
}

async function edit(page, title) {
  const pencil = page.locator('#catalogue-fiche-pencil-title');
  if (!await pencil.isVisible()) await page.locator('.catalogue-card-title').click();
  await page.locator('#catalogue-fiche-panel #catalogue-fiche-title').hover();
  await pencil.click();
  const field = page.locator('#catalogue-fiche-panel .catalogue-inline-editor input');
  await field.fill(title);
  await field.press('Enter');
  await field.waitFor({ state: 'hidden' });
  await page.locator('.catalogue-card-title').filter({ hasText: new RegExp('^' + title + '$') }).waitFor();
}

async function update(ctx, page, name) {
  const card = page.locator('.catalogue-card');
  await card.hover();
  const sends = async () => (await operations(page)).filter(op => op.operationKind === 'luniiSend');
  const before = new Set((await sends()).map(op => op.operationId));
  await card.getByRole('button', { name: 'Mettre à jour sur ' + name, exact: true }).click();
  await modalWithText(page, 'Mettre à jour «').getByRole('button', { name: 'Mettre à jour', exact: true }).click();
  const op = await until(page, 'remplacement', async () => (await sends()).find(item =>
    !before.has(item.operationId) && ['success', 'partial', 'failed', 'cancelled'].includes(item.status)), 60_000);
  const outcome = await page.evaluate(async id => {
    const { catalogueApi } = await import('/src/store/catalogue/catalogueApi.js');
    return catalogueApi().getOperation(id);
  }, op.operationId);
  const refused = JSON.stringify(outcome).includes('STORYTELLER_BARRIER_UNAVAILABLE');
  ctx.check(refused ? 'Remplacement refusé par la barrière du volume' : 'Histoire remplacée',
    refused ? null : outcome.result?.stories?.[0]?.step === 'updated', { outcome });
}

export async function run(args) {
  const ctx = createRun('c22-noms-deux-postes');
  const resume = args.find(arg => arg.startsWith('--suite='))?.slice(8);
  if (resume && !/^c22-noms-deux-postes-[0-9TZ-]+$/.test(resume)) throw new Error('Dossier A5 invalide');
  const base = resume ? join(config.workDir, 'runs', resume) : ctx.runDir;
  const deviceRoot = join(base, 'lunii-1');
  const { roots: [root], env } = resume ? {
    roots: [deviceRoot], env: { ...process.env, SS_E2E_LUNII: JSON.stringify([{ root: deviceRoot, detected: true }]) },
  } : prepareLunii(base, [{ stories: 1, state: 'detected' }]);
  const folder = join(root, '.storystudio');
  const deviceFile = join(folder, 'device.json');
  const source = join(base, 'source');
  const archive = join(source, 'Temoin.zip');

  const name = 'Lunii A5';
  const traces = {};
  let id, original, first, second;
  const read = file => JSON.parse(readFileSync(file, 'utf8'));

  async function visit(number, visit, task) {
    if (!resume) ctx.dir('poste-' + number, 'workspace');
    await withProfile(ctx, base, number, env, async profile => {
      const app = await launchApp({ runDir: ctx.dir(visit), workspaceDir: join(base, 'poste-' + number, 'workspace'), env: profile, timeoutMs: 90_000 });
      const { page, events } = app;
      const panel = page.locator('.lunii-panel:not(.is-collapsed)');
      const heading = panel.locator('.lunii-header-name h2');
      const row = panel.locator('.lunii-story:not(.is-orphan) .lunii-story-text > span:first-child');
      let step = visit;
      const mark = label => { step = visit + '-' + label; events.setStep(step); return step; };
      async function check(label, title, { custom = title } = {}) {
        mark(label);
        await row.waitFor();
        const file = join(folder, id + '.json');
        const expected = { name, title, custom, traces: { ...traces } };
        const observe = async () => {
          const device = read(deviceFile);
          return {
            heading: await heading.innerText(), shown: await row.innerText(),
            stored: existsSync(file) ? read(file).card.title : null, device,
            custom: device.state.custom_names?.[id] ?? null, traces: device.state.catalogue_titles?.[id] ?? {},
          };
        };
        let actual;
        const matches = async () => {
          actual = await observe();
          return actual.heading === name && actual.shown === title && actual.stored === title && actual.custom === custom
            && actual.device.state.name === name && Object.keys(actual.traces).length === Object.keys(traces).length
            && Object.entries(traces).every(([key, value]) => actual.traces[key] === value);
        };
        const ok = await until(page, step, matches, 4000).catch(error => {
          if (!error.message.startsWith('Attente expirée')) throw error;
          return false;
        });
        const inspection = await page.evaluate(async () => {
          const { luniiSessionStore } = await import('/src/hooks/useLuniiDevices.js');
          const { luniiDevices: [device], error } = luniiSessionStore().getSnapshot();
          return { title: device.stories[0]?.title, state: device.state, error };
        });
        ctx.check(step, ok, { expected, actual, inspection, capture: await ctx.shot(page, step) });
      }
      try {
        mark('connexion');
        await goHome(page);
        await newProject(page, 'simple');
        const chip = page.locator('#lunii-status-pill');
        await page.locator('#lunii-status-pill.lunii-status-pill--mount').waitFor();
        const devices = await page.evaluate(async () => (await import('/src/store/catalogue/luniiDeviceApi.js')).luniiDeviceApi.list());
        if (devices.length !== 1) throw new Error('Une seule Lunii simulée attendue');
        if (!id) {
          // Avant montage, donner à l'unique histoire structurelle l'identité du ZIP.
          const { storyJson, error } = await readStoryJson(page, archive);
          if (!storyJson) throw new Error(error);
          original = storyJson.title;
          id = (storyJson.stageNodes.find(node => node.squareOne)?.uuid ?? storyJson.uuid).toLowerCase();
          if (!/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/.test(id)) throw new Error('UUID du pack invalide');
          const hex = id.replaceAll('-', '');
          renameSync(join(root, '.content', '00000001'), join(root, '.content', hex.slice(-8).toUpperCase()));
          writeFileSync(join(root, '.pi'), Buffer.from(hex, 'hex'));
        }
        await chip.click();
        const locked = visit === 'verrou';
        await page.locator('#lunii-status-pill.lunii-status-pill--' + (locked ? 'check' : 'ready')).waitFor();
        const expected = visit === 'p1' ? 'Lunii E2E' : name;
        const shown = locked ? await chip.getAttribute('aria-label') : await chip.innerText();
        const device = read(deviceFile);
        ctx.check(step, shown.includes(expected) && device.state.name === expected, { expected, shown, device, capture: await ctx.shot(page, step) });
        await openLuniiCatalogue(page);
        if (visit === 'p1' || visit === 'p2') {
          const consent = modalWithText(page, 'Compléter les packs officiels');
          await consent.getByRole('button', { name: 'Non', exact: true }).click();
          await consent.waitFor({ state: 'hidden' });
        }
        await heading.waitFor();
        if (visit === 'p1') {
          mark('nom');
          await heading.dblclick();
          const input = panel.locator('.lunii-header-top input');
          await input.fill(name);
          await input.press('Enter');
          await heading.filter({ hasText: name }).waitFor();
          ctx.check(step, await heading.innerText() === name && read(deviceFile).state.name === name,
            { expected: name, device: read(deviceFile), capture: await ctx.shot(page, step) });
        }
        if (visit === 'p2') await check('avant-scan', 'D');
        if (visit === 'p1' || visit === 'p2') {
          mark('indexation');
          await preferences(page);
          await addSource(page, source);
          await settledScans(page);
          await closePreferences(page);
          await page.locator('.catalogue-card-title').waitFor();
        }
        // Une nouvelle connexion par la puce lance la synchronisation complète.
        if (visit === 'scan-p1' || visit === 'scan-p2') {
          await row.waitFor();
          const refs = read(deviceFile).state.catalogue_titles?.[id] ?? {};
          const added = Object.keys(refs).filter(key => !(key in traces));
          if (added.length !== 1) throw new Error('Une nouvelle référence Catalogue attendue');
          traces[added[0]] = original;
          if (number === 1) first = added[0];
          else second = added[0];
        }
        await task(page, check, mark, panel);
        ctx.check(visit + ' sans erreur console', events.faults().length === 0, { faults: events.faults() });
      } catch (error) {
        ctx.check(step + ' interrompu', false, { error: error.message, device: readFileSync(deviceFile, 'utf8'),
          capture: await ctx.shot(page, step + '-echec').catch(() => null) });
        throw error;
      } finally {
        const stop = await app.stop();
        ctx.check(visit + ' workspace intact', stop.polluted.length === 0, { polluted: stop.polluted });
      }
    });
  }

  if (resume) {
    const previous = read(join(base, 'result.json'));
    const last = previous.steps.find(step => step.label === 'manuel-retablissement-manuel');
    if (!last) throw new Error('Première partie A5 incomplète');
    [id] = Object.keys(last.actual.device.state.catalogue_titles);
    Object.assign(traces, last.expected.traces);
    first = Object.keys(traces).find(key => traces[key] === 'D');
  } else {
    ctx.dir('source');
    copyFileSync(archivesForRole('aggregatable', { ext: 'zip' })[0], archive);
    await visit(1, 'p1', async () => {});
    await visit(1, 'scan-p1', async (page, check, mark) => {
      await check('source', original, { custom: null });
      mark('nom-D');
      await edit(page, 'D');
    });
    traces[first] = 'D';
    await visit(1, 'nom-p1', (_, check) => check('D', 'D'));
    await visit(2, 'p2', async () => {});
    await visit(2, 'scan-p2', async (page, check, mark) => {
      await check('apres-scan', 'D');
      mark('nom-E');
      await edit(page, 'E');
    });
    traces[second] = 'E';
    await visit(2, 'nom-p2', (_, check) => check('E', 'E'));
    await visit(1, 'retour-p1', async (page, check, mark) => {
      await check('E', 'E');
      mark('edition');
      await edit(page, 'Correction');
    });
    traces[first] = 'Correction';
    await visit(1, 'correction', async (page, check, mark) => {
      await check('correction', 'Correction');
      mark('retablir-D');
      await edit(page, 'D');
    });
    traces[first] = 'D';
    await visit(1, 'manuel', async (page, check, mark) => {
      await check('retablissement-manuel', 'D');
      await page.locator('.catalogue-card-title').click();
      await page.locator('#catalogue-fiche-panel #catalogue-fiche-title').hover();
      await page.locator('#catalogue-fiche-pencil-title').click();
      const editor = page.locator('#catalogue-fiche-panel .catalogue-inline-editor');
      await editor.locator('input').waitFor();
      if (await editor.getByText('Revenir à la source').isVisible()) throw new Error('Retour source disponible');
      ctx.check(mark('source'), null, { reason: 'Revenir à la source absent du champ Titre', controls: await editor.innerText(),
        capture: await ctx.shot(page, 'source') });
      await editor.locator('input').press('Escape');
    });
    if (args.includes('--noms')) return ctx.finish();
  }

  // La version du support simulé ne change qu’application fermée.
  const md = join(root, '.md');
  const writable = readFileSync(md);
  const locked = Buffer.from(writable);
  locked.writeUInt16LE(8);
  writeFileSync(md, locked);
  try {
    await visit(1, 'verrou', async (page, check, mark, panel) => {
      mark('lecture-seule');
      await panel.locator('.lunii-readonly').waitFor();
      await edit(page, 'Dernier titre');
      mark('annuler');
      const undo = page.locator('.notification-toast__action').filter({ hasText: 'Annuler' });
      if (await undo.isVisible()) await undo.click();
      else await page.keyboard.press('Control+z');
      const restored = await page.locator('.catalogue-card-title').filter({ hasText: /^D$/ })
        .waitFor({ timeout: 4000 }).then(() => true, () => false);
      const journal = await page.evaluate(async () => {
        const { catalogueDataApi } = await import('/src/store/catalogue/catalogueDataApi.js');
        return catalogueDataApi.lastUndo();
      });
      ctx.check(mark('annulation-titre'), restored || (journal.undoToken ? false : null),
        { journal, shown: await page.locator('.catalogue-card-title').innerText(), capture: await ctx.shot(page, 'annuler') });
      if (restored) await edit(page, 'Dernier titre');
      await check('lecture-seule', 'D');
    });
  } finally {
    writeFileSync(md, writable);
  }
  traces[first] = 'Dernier titre';
  await visit(1, 'deverrou', (_, check) => check('rattrapage', 'Dernier titre'));
  await visit(2, 'retour-p2', async (page, check, mark) => {
    await check('avant-remplacement', 'Dernier titre');
    mark('remplacement');
    await update(ctx, page, name);
    await check('apres-remplacement', 'Dernier titre');
  });
  return ctx.finish();
}
