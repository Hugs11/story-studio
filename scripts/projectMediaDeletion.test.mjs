import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { I18nextProvider } from 'react-i18next';
import i18next from 'i18next';
import react from '@vitejs/plugin-react';
import { createServer } from './viteTestServer.mjs';
import { createTestI18n } from './i18nTestSetup.mjs';

test('mixed deletion identifies files kept on disk', async () => {
  const server = await createServer({ configFile: false, plugins: [react()], server: { middlewareMode: true, hmr: false, ws: false, watch: null } });
  try {
    const { MediaDeleteDialog } = await server.ssrLoadModule('/src/components/MediaExplorer/MediaDeleteDialog.jsx');
    await i18next.init(createTestI18n().options);
    const own = { id: '1', path: '/w/enregistrements/B/take.wav' };
    const other = { id: '2', path: '/w/enregistrements/A/take.wav' };
    const render = items => renderToStaticMarkup(React.createElement(I18nextProvider, { i18n: i18next },
      React.createElement(MediaDeleteDialog, { items, canDeleteFromDisk: items.includes(own), keptOnDisk: [other] })));
    assert.ok(render([own, other]).includes(other.path));
    assert.ok(render([own, other]).includes('Supprimer définitivement du disque'));
    assert.ok(!render([other]).includes('Supprimer définitivement du disque'));
    assert.ok(render([other]).includes('Retirer de l’onglet Médias'));
  } finally { await server.close(); }
});
