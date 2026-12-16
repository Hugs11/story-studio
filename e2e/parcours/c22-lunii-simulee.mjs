import { launchApp } from '../lib/launch.mjs';
import { createRun } from '../lib/run-context.mjs';
import { goHome, newProject, modalWithText } from '../lib/actions.mjs';
import { openLuniiCatalogue, prepareLunii } from '../lib/lunii.mjs';
import { renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { cards, indexed } from '../lib/c11-helpers.mjs';
import { until } from '../lib/c10-helpers.mjs';

async function catalogueSelection(app, ctx) {
  const { page, events } = app;
  events.setStep('indexation');
  const initial = await indexed(ctx, app);
  const grid = page.locator('.catalogue-card');
  await grid.nth(1).waitFor();
  ctx.check('deux fiches issues des deux packs générés', initial.cards.length === 2 && await grid.count() === 2);
  await page.getByRole('button', { name: 'Ouvrir la Lunii', exact: true }).click();
  await page.locator('.lunii-panel .lunii-story').nth(1).waitFor();
  events.setStep('favoris');
  const star = grid.first().locator('.catalogue-star');
  await star.click();
  await grid.first().locator('.catalogue-star[aria-pressed=true]').waitFor();
  ctx.check('une étoile active sur deux fiches', await grid.locator('.catalogue-star[aria-pressed=true] svg').count() === 1
    && (await cards(page)).filter(card => card.favorite).length === 1);
  await grid.first().locator('.catalogue-card-title').click();
  await grid.nth(1).locator('.catalogue-card-title').click({ modifiers: ['Control'] });
  const selection = page.locator('.catalogue-selection-panel');
  const floating = page.locator('.catalogue-selection-floating');
  await selection.or(floating).first().waitFor();
  events.setStep('etiquettes');
  if (await selection.isVisible()) await selection.locator('.catalogue-fiche-add-tag').click();
  else await floating.getByRole('button', { name: /Étiquettes/ }).click();
  await page.getByRole('menuitem', { name: /Nouvelle étiquette/ }).click();
  const input = page.locator('input[data-menu-input=true]');
  await input.fill('Salon');
  await input.press('Enter');
  await grid.locator('.catalogue-card-tag').filter({ hasText: 'Salon' }).nth(1).waitFor();
  if (await page.locator('.catalogue-tag-popup').isVisible()) await page.keyboard.press('Escape');
  const tagged = await cards(page);
  ctx.check('étiquette Salon sur les deux cartes', tagged.length === 2 && tagged.every(card => card.tags.some(tag => tag.label === 'Salon')));
  await ctx.shot(page, 'etiquettes-favoris');
  events.setStep('langue-multiple');
  if (!await selection.isVisible()) await floating.getByRole('button', { name: /Âge et informations/ }).click();
  const pencil = page.locator('#catalogue-selection-pencil-language');
  await page.locator('dd').filter({ has: pencil }).hover();
  await pencil.click();
  await page.locator('#metadata-selection-language').click();
  await page.getByRole('option', { name: 'Italien', exact: true }).click();
  await page.getByRole('button', { name: 'Enregistrer dans le catalogue', exact: true }).click();
  const undo = page.locator('.notification-toast').filter({ hasText: 'Modification multiple appliquée à 2 fiches' });
  await undo.waitFor({ timeout: 8000 });
  const modified = await cards(page);
  ctx.check('italien appliqué aux deux fiches', modified.length === 2 && modified.every(card => card.language === 'it'), { languages: modified.map(card => card.language) });
  await ctx.shot(page, 'langue-multiple');
  events.setStep('annuler');
  await undo.getByRole('button', { name: 'Annuler', exact: true }).click();
  const restored = await until(page, 'langues initiales', async () => {
    const current = await cards(page);
    return current.length === 2 && tagged.every(old => current.some(card => card.id === old.id && card.language === old.language)) && current;
  }, 8000);
  ctx.check('Annuler restaure les langues et conserve les favoris et étiquettes', restored.every(card =>
    card.favorite === tagged.find(old => old.id === card.id).favorite && card.tags.some(tag => tag.label === 'Salon')));
  await ctx.shot(page, 'apres-annuler');
}

async function measureDevices(page, ctx, label) {
  await ctx.shot(page, label);
  const measurement = await page.evaluate(async () => {
    const tabs = [...document.querySelectorAll('.lunii-panel [role="tab"]')].map(tab => ({
      name: tab.textContent, id: tab.dataset.deviceId, selected: tab.getAttribute('aria-selected'),
    }));
    const invoke = window.__TAURI_INTERNALS__.invoke;
    const devices = await invoke('lunii_device_list');
    const inspections = await Promise.all(devices.map(device => invoke('lunii_device_inspect', { deviceId: device.id, readOnly: true })));
    return { tabs, devices, inspections };
  });
  writeFileSync(join(ctx.runDir, `${label}.json`), JSON.stringify(measurement, null, 2));
}

// node e2e/run.mjs c22-lunii-simulee [ready|detected|check|multiple|selection|echec-rapatriement] --fresh
export async function run([state = 'ready'] = []) {
  if (!['ready', 'detected', 'check', 'multiple', 'selection', 'echec-rapatriement'].includes(state)) throw new Error(`Unknown Lunii scenario: ${state}`);
  const ctx = createRun(`c22-lunii-simulee-${state}`);
  const fixtureState = { selection: 'detected', 'echec-rapatriement': 'ready' }[state] ?? state;
  const devices = state === 'multiple'
    ? [{ name: 'Lunii Salon' }, { name: 'Lunii Chambre', stories: 1 }]
    : [{ name: 'Lunii Salon', state: fixtureState, mountDelayMs: state === 'detected' ? 2000 : 0 }];
  const { env, roots } = prepareLunii(ctx.runDir, devices);
  const app = await launchApp({ runDir: ctx.runDir, fresh: true, workspaceDir: ctx.dir('workspace'), env });
  const { page, events } = app;
  async function scenario() {
    events.setStep('puce-editeur');
    await goHome(page);
    if (state === 'selection') return catalogueSelection(app, ctx);
    await newProject(page, 'simple');
    const kind = state === 'detected' ? 'mount' : state === 'check' ? 'check' : 'ready';
    const pill = page.locator(`#lunii-status-pill.lunii-status-pill--${kind}`);
    await pill.waitFor({ state: 'visible', timeout: 30_000 });
    ctx.check(`puce éditeur dans l'état ${kind}`, await pill.isVisible());
    await ctx.shot(page, `puce-${kind}`);
    if (state === 'detected') {
      events.setStep('monter');
      await pill.click();
      const opening = page.locator('#lunii-status-pill.lunii-status-pill--opening');
      await opening.waitFor({ state: 'visible' });
      ctx.check('le montage en cours est observable et inactif', await opening.isDisabled());
      await ctx.shot(page, 'puce-montage-en-cours');
      await page.locator('#lunii-status-pill.lunii-status-pill--ready').waitFor({ state: 'visible', timeout: 30_000 });
      ctx.check('Monter rend la Lunii prête', true);
      await ctx.shot(page, 'puce-apres-montage');
    }
    events.setStep('panneau-catalogue');
    await openLuniiCatalogue(page);
    // Fresh profile: the Catalogue asks before contacting Lunii's servers.
    // Its overlay leaves the panel visible but blocks pointer interaction.
    const consent = modalWithText(page, 'Compléter les packs officiels');
    await consent.getByRole('button', { name: 'Non', exact: true }).click();
    await consent.waitFor({ state: 'hidden' });
    const panel = page.locator('.lunii-panel:not(.is-collapsed)');
    await panel.waitFor({ state: 'visible', timeout: 30_000 });
    await panel.getByText('Lunii Salon', { exact: true }).first().waitFor({ timeout: 30_000 });
    ctx.check('le panneau Catalogue voit la même Lunii nommée', true);
    if (state === 'check') {
      const banner = panel.locator('.lunii-banner').filter({ hasText: 'La liste est abîmée' });
      await banner.waitFor();
      ctx.check('le diagnostic signale la liste tronquée', (await banner.innerText()).includes('La liste est coupée'));
    }
    if (state === 'ready' || state === 'detected') {
      await panel.getByText('Histoires : 2 · masquées : 0', { exact: true }).waitFor();
      ctx.check('deux histoires visibles sur la Lunii prête', await panel.locator('.lunii-story').count() === 2);
    }
    if (state === 'multiple') {
      await measureDevices(page, ctx, 'avant-selection');
      // Inventory order is not fixed; Chambre may initially be active.
      const salon = panel.getByRole('tab', { name: 'Lunii Salon', exact: true });
      await salon.click();
      ctx.check('la première Lunii est sélectionnable', await salon.getAttribute('aria-selected') === 'true');
      await panel.getByRole('tab', { name: 'Lunii Chambre', exact: true }).click();
      ctx.check('la deuxième Lunii est sélectionnable', await panel.getByRole('tab', { name: 'Lunii Chambre', exact: true }).getAttribute('aria-selected') === 'true');
      ctx.check('la première Lunii est désélectionnée', await salon.getAttribute('aria-selected') === 'false');
      await panel.getByText('Histoires : 1 · masquées : 0', { exact: true }).waitFor();
      ctx.check('une histoire visible sur Chambre', await panel.locator('.lunii-story').count() === 1);
    }
    await ctx.shot(page, 'panneau-lunii');
    if (state === 'echec-rapatriement') {
      events.setStep('echec-rapatriement');
      await panel.locator('.lunii-story-select').first().click();
      const action = page.locator('.lunii-fiche').getByRole('button', { name: 'Rapatrier', exact: true });
      await action.waitFor();
      // L'histoire sélectionnée devient inaccessible entre lecture de la liste et rapatriement.
      const story = join(roots[0], '.content', '00000001');
      const away = join(ctx.runDir, 'histoire-indisponible');
      renameSync(story, away);
      try {
        await action.click();
        const summary = page.locator('.catalogue-activity-summary').filter({ hasText: 'Rapatriement' });
        await summary.first().waitFor({ timeout: 15_000 });
        await ctx.shot(page, 'bilan-rapatriement');
        const activity = await page.locator('.catalogue-activity').innerText();
        const reports = await summary.allInnerTexts();
        ctx.check('un rapatriement en échec, un seul bilan', reports.length === 1
          && reports[0].includes('Faites : 0 · échouées : 1 · non lancées : 0')
          && (activity.match(/Rapatriement/g) ?? []).length === 1
          && await page.getByRole('button', { name: 'Voir le bilan' }).count() === 0
          && events.ipc().filter(entry => entry.cmd === 'lunii_device_repatriate').length === 1
          && (await cards(page)).length === 0, { activity, reports });
      } finally {
        renameSync(away, story);
      }
    }
  }
  try {
    await scenario();
    ctx.check('aucune erreur console', events.faults().length === 0, { faults: events.faults() });
  } catch (error) {
    await measureDevices(page, ctx, 'echec');
    ctx.check(`parcours interrompu : ${error.message}`, false);
  } finally {
    const stop = await app.stop();
    ctx.check('vrai workspace intact', stop.polluted.length === 0, { polluted: stop.polluted });
  }
  return ctx.finish();
}
