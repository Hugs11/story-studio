import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import react from '@vitejs/plugin-react';
import { I18nextProvider } from 'react-i18next';
import { createServer } from './viteTestServer.mjs';
import { readFileSync } from 'node:fs';

test('la médiathèque marque les recettes en liste et en vignettes, FR/EN/IT', async () => {
  const server = await createServer({ configFile: false, plugins: [react()], optimizeDeps: { noDiscovery: true, include: [] }, server: { middlewareMode: true, hmr: false, ws: false, watch: null } });
  try {
    const { initializeI18n } = await server.ssrLoadModule('/src/i18n/index.js');
    const runtime = initializeI18n('fr');
    const { MediaTile } = await server.ssrLoadModule('/src/components/MediaExplorer/MediaTile.jsx');
    const item = { id: 'a', path: '/w/a.wav', name: 'a.wav', kind: 'audio', ext: 'wav', exists: true, usages: [], usedCount: 0, projectUsedCount: 0 };
    for (const lang of ['fr', 'en', 'it']) {
      await runtime.changeLanguage(lang);
      for (const view of ['list', 'grid']) {
        const html = hasRecipe => renderToStaticMarkup(React.createElement(I18nextProvider, { i18n: runtime }, React.createElement(MediaTile, { item: { ...item, hasRecipe }, view, itemTags: [], allProjectTags: [] })));
        assert.match(html(true), /media-recipe-badge/);
        assert.ok(html(true).includes(runtime.t('workshop:media.recipe')));
        assert.doesNotMatch(html(false), /media-recipe-badge/);
      }
    }
    const explorer = readFileSync(new URL('../src/components/MediaExplorer/MediaExplorerImpl.jsx', import.meta.url), 'utf8');
    assert.match(explorer, /Object\.keys\(recipeTable \?\? \{\}\)\.map\(pathKey\)/);
    assert.match(explorer, /hasRecipe: recipeKeys\.has\(pathKey\(item\.path\)\)/);
  } finally { await server.close(); }
});

