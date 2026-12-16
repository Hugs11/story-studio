// #22-B : envoi depuis l'éditeur sur une Lunii simulée, par la route du Catalogue.
// Pack du corpus réduit (rôle « aggregatable » : s'ouvre et se génère), jamais versionné.
// node e2e/run.mjs c22-envoi-editeur [editor|catalogue|ntfs|transferts|coupure] --fresh
import { join, relative } from 'node:path';
import { readFileSync, readdirSync, statSync, renameSync, watch } from 'node:fs';
import { openProjectDialog, setPackTitle } from '../lib/c2-helpers.mjs';
import { preferences, closePreferences, addSource, settledScans, cards, openCatalogue } from '../lib/c11-helpers.mjs';
import { launchApp } from '../lib/launch.mjs';
import { createRun } from '../lib/run-context.mjs';
import { goHome, returnHome, importPack, modalWithText, waitValidationSettled } from '../lib/actions.mjs';
import { archivesForRole } from '../lib/corpus.mjs';
import { answerNext } from '../lib/dialogs.mjs';
import { confirmFirstEditorSend, firstSendSheet, openLuniiCatalogue, prepareLunii, sheetTitleField } from '../lib/lunii.mjs';

async function leaveCatalogue(page) {
  await page.locator('[data-toolbar-id="catalogue-menu"]').click();
  await page.getByRole('menuitem', { name: /Retour à l.accueil/ }).click();
  await page.locator('main.catalogue-screen').waitFor({ state: 'hidden' });
}

export async function run([variant = 'editor'] = []) {
  if (!['editor', 'catalogue', 'ntfs', 'transferts', 'coupure'].includes(variant)) throw new Error('Unknown editor send variant');
  const ctx = createRun(['editor', 'catalogue'].includes(variant) ? 'c22-envoi-editeur' : `c22-${variant}`);
  // Détectée d'abord : l'import attend « Générer le pack », destination « Dossier » tant que rien n'est monté.
  const { env, roots } = prepareLunii(ctx.runDir, [{ name: 'Lunii Salon', state: 'detected' }]);
  const app = await launchApp({ runDir: ctx.runDir, fresh: true, workspaceDir: ctx.dir('workspace'), env });
  const { page, events } = app;
  const chip = page.locator('#lunii-status-pill');
  const main = page.locator('.chrome-generate-main[data-toolbar-id="generate"]');
  async function scenario() {
    events.setStep('import');
    await goHome(page);
    if (variant === 'coupure') {
      await openCatalogue(page);
      await leaveCatalogue(page);
      await goHome(page);
    }
    const [archive] = archivesForRole('aggregatable', { ext: 'zip' });
    await importPack(page, archive);
    ctx.check('sans Lunii prête, le bouton reste « Générer le pack »', (await main.innerText()).includes('Générer le pack'));

    events.setStep('destination');
    await page.locator('#lunii-status-pill.lunii-status-pill--mount').click();
    await page.locator('#lunii-status-pill.editor-destination.lunii-status-pill--ready').waitFor({ timeout: 30_000 });
    await main.filter({ hasText: 'Envoyer sur la Lunii' }).waitFor({ timeout: 10_000 });
    ctx.check('Lunii prête : la puce la nomme et le bouton dit « Envoyer sur la Lunii »', (await chip.innerText()).includes('Lunii Salon'));
    await ctx.shot(page, 'destination-lunii');
    await chip.click();
    const menu = page.getByRole('menu', { name: 'Destination du projet' });
    await menu.waitFor();
    ctx.check('le menu propose « Dossier » et la Lunii par son nom',
      await menu.getByRole('menuitemradio', { name: /Dossier/ }).count() === 1
      && await menu.getByRole('menuitemradio', { name: /Lunii Salon/ }).getAttribute('aria-checked') === 'true');
    await ctx.shot(page, 'menu-destination');
    await menu.getByRole('menuitemradio', { name: /Dossier/ }).click();
    await main.filter({ hasText: 'Générer le pack' }).waitFor({ timeout: 10_000 });
    ctx.check('« Dossier » rend « Générer le pack »', true);
    await chip.click();
    await menu.getByRole('menuitemradio', { name: /Lunii Salon/ }).click();
    await main.filter({ hasText: 'Envoyer sur la Lunii' }).waitFor({ timeout: 10_000 });
    if (variant === 'editor') {
      events.setStep('nom-par-defaut');
      if (!await setPackTitle(page, 'Histoire sans titre')) throw new Error('Titre par défaut refusé');
      await main.filter({ hasText: 'Envoyer sur la Lunii' }).waitFor({ timeout: 10_000 });
    }

    events.setStep('envoi');
    const validation = await waitValidationSettled(page);
    ctx.check('vérification terminée, bouton disponible', validation.settled && await main.isEnabled(), { validation });
    await answerNext(page, 'save', join(ctx.dir('projet'), 'Envoi C22.mbah'));
    await main.click();
    if (variant === 'editor') {
      // Premier envoi : la fiche du pack en mode envoi, à la place de la confirmation.
      const sheet = firstSendSheet(page);
      await sheet.locator('.pack-meta-audio').waitFor();
      const name = sheetTitleField(sheet);
      const send = sheet.getByRole('button', { name: 'Envoyer sur la Lunii', exact: true });
      ctx.check('nom par défaut : titre de la fiche vide, Envoyer sur la Lunii inactif', await name.inputValue() === '' && await send.isDisabled());
      ctx.check('fiche d’envoi : ni nommage du fichier ni Appliquer', await sheet.locator('.pack-meta-preview, .pack-meta-naming-modes').count() === 0
        && await sheet.getByRole('button', { name: 'Appliquer', exact: true }).count() === 0);
      await name.fill('   ');
      ctx.check('nom fait d’espaces : Envoyer sur la Lunii reste inactif', await send.isDisabled());
      await name.fill('C22 nom saisi');
      ctx.check('nom saisi : Envoyer sur la Lunii actif', await send.isEnabled());
      await ctx.shot(page, 'nom-sur-la-lunii');
      await send.click();
      await sheet.waitFor({ state: 'hidden' });
    }
    const sentName = variant === 'editor' ? 'C22 nom saisi' : await confirmFirstEditorSend(page);
    const success = page.getByText('1 histoire transférée sur Lunii Salon');
    if (variant === 'coupure') {
      events.setStep('coupure-copie');
      const root = roots[0];
      const away = root + '-debranchee';
      const before = readFileSync(join(root, '.pi'));
      let cut;
      // Sur Windows, surveiller le parent : un handle sur .content empêche de déplacer la racine.
      const prefix = relative(ctx.runDir, join(root, '.content', '.story-studio-install-'));
      const attempts = {};
      const watcher = watch(ctx.runDir, { recursive: true }, (_, file) => {
        if (cut || !file?.startsWith(prefix)) return;
        const info = statSync(join(ctx.runDir, file), { throwIfNoEntry: false });
        if (!info?.isFile() || !info.size) return;
        try {
          renameSync(root, away);
          cut = { file, bytes: info.size, at: Date.now() };
        } catch (error) {
          attempts[error.code] = (attempts[error.code] ?? 0) + 1;
        }
      });
      try {
        const report = page.getByRole('button', { name: 'Voir le bilan' });
        await report.or(success).waitFor({ timeout: 150_000 });
        ctx.check('racine retirée pendant la copie', !!cut && await report.isVisible(), { cut, attempts });
        if (!cut) return;
        await ctx.shot(page, 'debranchee');
        await report.click();
        await page.locator('main.catalogue-screen').waitFor();
        const activity = page.locator('.catalogue-activity');
        await activity.getByText('Envoi interrompu', { exact: true }).waitFor({ timeout: 8000 });
        const bilan = await activity.innerText();
        // Le bilan nomme l'histoire sous le nom envoyé sur la Lunii, plus le fichier du projet (« Envoi C22 »).
        ctx.check('Voir le bilan explique la coupure et le nettoyage proposé', bilan.includes('débranchée pendant la copie')
          && bilan.includes(sentName) && bilan.includes('proposés à la suppression'), { bilan, sentName });
        await ctx.shot(page, 'bilan-coupure');
      } finally {
        watcher.close();
        if (cut) renameSync(away, root);
      }
      events.setStep('rebranchement');
      const orphan = page.locator('.lunii-story.is-orphan');
      await orphan.waitFor({ timeout: 25_000 });
      const intact = () => before.equals(readFileSync(join(root, '.pi')));
      const description = await orphan.innerText();
      ctx.check('copie hors liste, deux histoires conservées', description.includes('Envoi interrompu · incomplète') && intact()
        && await page.locator('.lunii-story:not(.is-orphan)').count() === 2, { description });
      await ctx.shot(page, 'rebranchement');
      await orphan.hover();
      await orphan.locator('.lunii-story-remove').click();
      await modalWithText(page, /Supprimer/).getByRole('button', { name: 'Supprimer', exact: true }).click();
      await orphan.waitFor({ state: 'hidden' });
      ctx.check('retrait de la copie seule', intact() && readdirSync(join(root, '.content')).length === 2);
      await ctx.shot(page, 'apres-nettoyage');
      events.setStep('renvoi-apres-coupure');
      // Ouvert depuis « Voir le bilan », le Catalogue recouvre le projet encore ouvert.
      await leaveCatalogue(page);
      await main.filter({ hasText: 'Envoyer sur la Lunii' }).click({ timeout: 15_000 });
      await confirmFirstEditorSend(page);
      await success.waitFor({ timeout: 90_000 });
      await main.filter({ hasText: 'À jour sur la Lunii' }).waitFor({ timeout: 15_000 });
      const after = readFileSync(join(root, '.pi'));
      const uuid = cut.file.slice(prefix.length, prefix.length + 36).replaceAll('-', '');
      ctx.check('renvoi du même UUID en troisième position, projet à jour', after.equals(Buffer.concat([before, Buffer.from(uuid, 'hex')]))
        && await main.isDisabled() && await success.count() === 1, { uuid });
      await ctx.shot(page, 'renvoi-apres-coupure');
      return;
    }
    await success.waitFor({ timeout: 180_000 });
    ctx.check('une notification de réussite, dans l’éditeur', await success.count() === 1);
    await main.filter({ hasText: 'À jour sur la Lunii' }).waitFor({ timeout: 30_000 });
    ctx.check('après envoi : le miroir rend le bouton à jour et inactif', await main.isDisabled());
    const playlist = readFileSync(join(roots[0], '.pi'));
    if (variant === 'editor') {
      const folder = join(roots[0], '.storystudio');
      const titles = readdirSync(folder).filter(file => file.endsWith('.json') && file !== 'device.json')
        .map(file => JSON.parse(readFileSync(join(folder, file))).card?.title);
      ctx.check('l’histoire arrive sur la Lunii sous le nom saisi', titles.includes('C22 nom saisi'), { titles });
    }
    if (variant === 'transferts' || variant === 'ntfs') {
      await ctx.shot(page, 'a-jour');
      const project = JSON.parse(readFileSync(join(ctx.dir('projet'), 'Envoi C22.mbah')));
      const source = statSync(project.thumbnailImage).size;
      const folder = join(roots[0], '.storystudio');
      const file = readdirSync(folder).find(name => name.endsWith('.json') && name !== 'device.json');
      const { card, uuid } = JSON.parse(readFileSync(join(folder, file)));
      const png = Buffer.from(card.cover_png, 'base64');
      const width = png.readUInt32BE(16);
      const height = png.readUInt32BE(20);
      ctx.check('grande jaquette réduite sur la Lunii', source > 65536 && png.length <= 65536
        && png.toString('ascii', 1, 4) === 'PNG' && width > 0 && width <= 320 && height > 0 && height <= 240,
      { source, bytes: png.length, width, height });
      if (variant === 'transferts') {
        events.setStep('compte-apres-envoi');
        await openLuniiCatalogue(page);
        const consent = modalWithText(page, 'Compléter les packs officiels');
        await consent.getByRole('button', { name: 'Non', exact: true }).click();
        const panel = page.locator('.lunii-panel:not(.is-collapsed)');
        const rows = panel.locator('.lunii-story:not(.is-orphan)');
        const sent = rows.filter({ hasText: card.title });
        await sent.locator('.lunii-cover img').waitFor();
        const checkCount = async step => {
          const counters = await panel.locator('.lunii-counters').innerText();
          ctx.check(step, counters.includes('Histoires : 3 · masquées : 0') && await rows.count() === 3
            && playlist.length === 48 && playlist.equals(readFileSync(join(roots[0], '.pi'))), { counters });
        };
        await checkCount('deux histoires initiales et un envoi');
        await sent.locator('.lunii-story-select').click();
        const fiche = page.locator('.lunii-fiche');
        const cover = fiche.locator('.lunii-fiche-cover img');
        await cover.evaluate(img => img.decode());
        ctx.check('jaquette décodée dans la fiche', await cover.evaluate(img => [img.naturalWidth, img.naturalHeight].join('x')) === `${width}x${height}`);
        await ctx.shot(page, 'fiche-envoi');
        events.setStep('rapatriement');
        const repatriate = fiche.getByRole('button', { name: 'Rapatrier', exact: true });
        await repatriate.click();
        const notice = page.getByText('1 histoire rapatriée depuis Lunii Salon', { exact: true });
        await notice.waitFor({ timeout: 60_000 });
        ctx.check('une notification de rapatriement', await notice.count() === 1);
        await page.locator('.catalogue-card .catalogue-card-lunii').waitFor({ timeout: 15_000 });
        const requests = events.ipc().filter(entry => entry.cmd === 'lunii_device_repatriate');
        ctx.check('une fiche rapatriée, signalée sur la Lunii', requests.length === 1 && requests[0].body.key === uuid
          && (await cards(page)).length === 1 && await repatriate.count() === 0);
        await checkCount('rapatriement sans retrait ni doublon');
        await ctx.shot(page, 'rapatriement');
        return;
      }
    }
    events.setStep('mise-a-jour-editeur');
    if (!await setPackTitle(page, 'C22 histoire mise à jour')) throw new Error('Modification du titre refusée');
    await main.filter({ hasText: 'Mettre à jour sur la Lunii' }).waitFor({ timeout: 10_000 });
    await main.click();
    const confirmUpdate = modalWithText(page, 'Mettre à jour « C22 histoire mise à jour » sur Lunii Salon ?');
    await confirmUpdate.waitFor();
    ctx.check('confirmation commune nomme histoire et Lunii', await confirmUpdate.isVisible());
    const sound = confirmUpdate.getByRole('button', { name: /Harmoniser le volume/ });
    const beforeSound = await sound.getAttribute('aria-pressed');
    await sound.click();
    ctx.check('confirmation avec le son modifié', beforeSound !== null && beforeSound !== await sound.getAttribute('aria-pressed'));
    await confirmUpdate.getByRole('button', { name: 'Mettre à jour', exact: true }).click();
    if (variant === 'ntfs') {
      events.setStep('refus-ntfs');
      const report = page.getByRole('button', { name: 'Voir le bilan' });
      await report.waitFor({ timeout: 90_000 });
      const notice = await page.locator('.notification-toast').filter({ has: report }).innerText();
      ctx.check('remplacement refusé, liste intacte', notice.includes('Le système ne permet pas de synchroniser ce volume. La mise à jour est refusée')
        && playlist.equals(readFileSync(join(roots[0], '.pi'))), { notice });
      await ctx.shot(page, 'refus-ntfs');
      await report.click();
      const consent = modalWithText(page, 'Compléter les packs officiels');
      await consent.waitFor();
      const summary = page.locator('.catalogue-activity-summary:visible').filter({ hasText: 'Faites : 0 · échouées : 1 · non lancées : 0' });
      const activity = page.locator('.catalogue-activity');
      const before = await activity.allInnerTexts();
      await ctx.shot(page, 'avant-refus-consentement');
      await consent.getByRole('button', { name: 'Non', exact: true }).click();
      await consent.waitFor({ state: 'hidden' });
      const visible = await summary.waitFor({ timeout: 5000 }).then(() => true, () => false);
      const after = await activity.allInnerTexts();
      ctx.check('Voir le bilan laisse le bilan ouvert après le consentement', visible, { before, after });
      await ctx.shot(page, 'apres-refus-consentement');
      const bilan = (visible ? after : before).join('\n');
      ctx.check('bilan du remplacement identifié', bilan.includes('C22 histoire mise à jour') && bilan.includes('échouées : 1'));
      ctx.check('un seul motif de refus pour le remplacement', bilan.split('Le système ne permet pas de synchroniser ce volume').length === 2);
      return;
    }
    await page.getByText('1 histoire mise à jour sur Lunii Salon', { exact: true }).waitFor({ timeout: 180_000 });
    await main.filter({ hasText: 'À jour sur la Lunii' }).waitFor({ timeout: 30_000 });
    ctx.check('après remplacement : current et même ordre sur la Lunii', await main.isDisabled() && playlist.equals(readFileSync(join(roots[0], '.pi'))));
    await ctx.shot(page, 'apres-envoi');

    events.setStep('reouverture-projet');
    await returnHome(page, { discardUnsaved: false });
    if (!await openProjectDialog(page, join(ctx.dir('projet'), 'Envoi C22.mbah'))) throw new Error('Réouverture refusée');
    await main.filter({ hasText: 'À jour sur la Lunii' }).waitFor({ timeout: 30_000 });
    ctx.check('projet rouvert sans modification : À jour et inactif', await main.isDisabled());

    events.setStep('panneau');
    await openLuniiCatalogue(page);
    const consent = modalWithText(page, 'Compléter les packs officiels');
    await consent.getByRole('button', { name: 'Non', exact: true }).click();
    await consent.waitFor({ state: 'hidden' });
    const panel = page.locator('.lunii-panel:not(.is-collapsed)');
    await panel.waitFor({ state: 'visible', timeout: 30_000 });
    // Deux histoires de la fixture, plus celle envoyée depuis l'éditeur.
    const rows = panel.locator('.lunii-story:not(.is-orphan)');
    await page.waitForFunction(() => document.querySelectorAll('.lunii-panel .lunii-story:not(.is-orphan)').length >= 3, null, { timeout: 30_000 });
    ctx.check('l’histoire envoyée est visible dans le panneau Lunii', await rows.count() >= 3, { rows: await rows.allInnerTexts() });
    await ctx.shot(page, 'panneau-apres-envoi');
    if (variant === 'catalogue') {
      events.setStep('catalogue-glisser-mettre-a-jour');
      await preferences(page);
      await addSource(page, ctx.dir('projet'));
      await settledScans(page);
      await closePreferences(page);
      const card = page.locator('.catalogue-card').filter({ hasText: 'C22 histoire mise à jour' }).first();
      await card.waitFor({ timeout: 30_000 });
      await card.hover();
      ctx.check('fiche présente : action Mettre à jour disponible', await card.getByRole('button', { name: 'Mettre à jour sur Lunii Salon', exact: true }).count() === 1);
      const from = await card.locator('.catalogue-card-title').boundingBox();
      const to = await panel.locator('[data-lunii-drop="header"]').boundingBox();
      if (!from || !to) throw new Error('Zone de glisser-déposer invisible');
      await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
      await page.mouse.down();
      await page.mouse.move(to.x + to.width / 2, to.y + to.height / 2, { steps: 20 });
      await page.mouse.up();
      const dialog = modalWithText(page, 'Mettre à jour « C22 histoire mise à jour » sur Lunii Salon ?');
      await dialog.waitFor({ timeout: 15_000 });
      ctx.check('glisser-déposer : même confirmation, version inconnue explicite', (await dialog.innerText()).includes('version inconnue'));
      await dialog.getByRole('button', { name: 'Mettre à jour', exact: true }).click();
      // The first notice may still exist: observe a NEW engine operation and its terminal updated.
      await page.waitForFunction(async () => {
        const { catalogueApi } = await import('/src/store/catalogue/catalogueApi.js');
        const ops = (await catalogueApi().listOperations()).items.filter(op => op.operationKind === 'luniiSend');
        return ops.length >= 3 && ops.every(op => ['success', 'partial', 'failed', 'cancelled'].includes(op.status));
      }, null, { timeout: 180_000 });
      const outcome = await page.evaluate(async () => {
        const { catalogueApi } = await import('/src/store/catalogue/catalogueApi.js');
        const api = catalogueApi();
        const ops = (await api.listOperations()).items.filter(op => op.operationKind === 'luniiSend');
        return Promise.all(ops.map(op => api.getOperation(op.operationId)));
      });
      ctx.check('Catalogue : un envoi et deux remplacements updated, ordre conservé', outcome.filter(op => op.result?.stories?.some(story => story.step === 'updated')).length === 2 && playlist.equals(readFileSync(join(roots[0], '.pi'))));
      await ctx.shot(page, 'catalogue-apres-remplacement');
    }
  }
  try {
    await scenario();
    ctx.check('aucune erreur console', events.faults().length === 0, { faults: events.faults() });
  } catch (error) {
    await ctx.shot(page, 'echec').catch(() => {});
    ctx.check(`parcours interrompu : ${error.message}`, false);
  } finally {
    const stop = await app.stop();
    ctx.check('vrai workspace intact', stop.polluted.length === 0, { polluted: stop.polluted });
  }
  return ctx.finish();
}
