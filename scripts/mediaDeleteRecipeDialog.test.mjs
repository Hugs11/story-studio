import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { I18nextProvider } from 'react-i18next';
import i18next from 'i18next';
import react from '@vitejs/plugin-react';
import { createServer } from './viteTestServer.mjs';
import { createTestI18n } from './i18nTestSetup.mjs';
import { collectMediaLibrary } from '../src/store/mediaLibrary.js';
import { validAudioRecipe } from './fixtures/validAudioRecipe.mjs';

test('dialogue : sources communes, montages employés ou en médiathèque, refus avant confirmation FR/EN/IT', async () => {
  const server = await createServer({ configFile: false, plugins: [react()], server: { middlewareMode: true, hmr: false, ws: false, watch: null } });
  try {
    const { MediaDeleteDialog } = await server.ssrLoadModule('/src/components/MediaExplorer/MediaDeleteDialog.jsx');
    await i18next.init(createTestI18n().options);
    const audioRecipes = {
      'C:/w/M1.flac': validAudioRecipe(['C:/w/A.wav', 'C:/w/B.wav']),
      'C:/w/M2.flac': validAudioRecipe(['C:\\w\\A.wav']),
    };
    const library = (recipes = audioRecipes) => collectMediaLibrary({
      project: { rootAudio: 'C:/w/M1.flac', rootEntries: [] },
      extraPaths: ['C:/w/A.wav', 'C:/w/B.wav', 'C:/w/D.wav'], audioRecipes: recipes,
    });
    const a = library().find(item => item.name === 'A.wav');
    assert.deepEqual(a.recipeProducts, ['C:/w/M1.flac', 'C:/w/M2.flac']);
    const d = library().find(item => item.name === 'D.wav');
    const b = library().find(item => item.name === 'B.wav');
    const single = library({ 'C:/w/M1.flac': audioRecipes['C:/w/M1.flac'] }).find(item => item.name === 'A.wav');
    assert.deepEqual(single.recipeProducts, ['C:/w/M1.flac']);
    for (const [language, refusal, catalogue, disk, protectedOne, protectedOther, rowOne, rowOther] of [
      ['fr', 'Suppression du disque impossible', 'Retirer de l’onglet Médias', 'Supprimer définitivement du disque',
        'cette source est nécessaire aux montages suivants.', 'ces sources sont nécessaires aux montages suivants.',
        'montage : M1.flac', 'montages : M1.flac, M2.flac'],
      ['en', 'Cannot delete from disk', 'Remove from the Media tab', 'Permanently delete from disk',
        'this source is needed by the following montages.', 'these sources are needed by the following montages.',
        'montage: M1.flac', 'montages: M1.flac, M2.flac'],
      ['it', 'Impossibile eliminare dal disco', 'Rimuovi dalla scheda Media', 'Elimina definitivamente dal disco',
        'questa sorgente è necessaria ai montaggi seguenti.', 'queste sorgenti sono necessarie ai montaggi seguenti.',
        'montaggio: M1.flac', 'montaggi: M1.flac, M2.flac'],
    ]) {
      await i18next.changeLanguage(language);
      const render = items => renderToStaticMarkup(React.createElement(I18nextProvider, { i18n: i18next }, React.createElement(MediaDeleteDialog, {
        items, deleteDisk: true, canDeleteFromDisk: true, onDeleteDiskChange() {}, onCancel() {}, onConfirm() {},
      })));
      for (const items of [[a], [a, d], [a, b]]) {
        const html = render(items);
        for (const text of [refusal, 'A.wav', 'M1.flac', 'M2.flac', catalogue]) assert.ok(html.includes(text), `${language}: ${text}`);
        assert.ok(html.includes(`${refusal}${language === 'fr' ? ' : ' : ': '}${items.includes(b) ? protectedOther : protectedOne}`), language);
        assert.ok(html.includes(`A.wav — ${rowOther}`), language);
        if (items.includes(b)) assert.ok(html.includes(`B.wav — ${rowOne}`), language);
        assert.ok(!html.includes(disk), language);
        assert.match(html, /type="radio"[^>]*checked=""/);
        assert.ok(!html.includes('media:delete.'));
      }
      // Une seule source protégée et un seul montage, même dans une sélection mixte.
      for (const items of [[single], [single, d]]) {
        const html = render(items);
        assert.ok(html.includes(protectedOne), language);
        assert.ok(!html.includes(protectedOther), language);
        assert.ok(html.includes(`A.wav — ${rowOne}`), language);
        assert.ok(!html.includes(rowOther), language);
        assert.ok(!html.includes(disk), language);
        assert.match(html, /type="radio"[^>]*checked=""/);
      }
      // Une source aussi employée directement conserve le refus catalogue existant,
      // mais montre également le nom des montages pour le refus disque.
      assert.ok(render([{ ...a, inProject: true }]).includes('M2.flac'));
      assert.ok(render([d]).includes(disk));
      const freed = library({}).find(item => item.name === 'A.wav');
      assert.ok(render([freed]).includes(disk));
    }
  } finally { await server.close(); }
});
