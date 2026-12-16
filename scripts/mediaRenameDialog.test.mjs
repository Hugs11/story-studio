import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { I18nextProvider } from 'react-i18next';
import react from '@vitejs/plugin-react';
import { createServer } from './viteTestServer.mjs';
import { createTestI18n } from './i18nTestSetup.mjs';
import i18next from 'i18next';
import { sourceHash } from './check-i18n.mjs';

test('rename catalogues preserve UTF-8 punctuation, accents and metadata hashes', () => {
  const read = (path) => {
    const bytes = readFileSync(new URL(`../src/locales/${path}.json`, import.meta.url));
    assert.notEqual(bytes.subarray(0, 3).toString('hex'), 'efbbbf', path);
    return JSON.parse(bytes.toString('utf8'));
  };
  for (const ns of ['media', 'rust']) {
    const source = read(`fr/${ns}`);
    const meta = read(`_meta/${ns}`);
    for (const language of ['fr', 'en', 'it']) {
      const catalogue = read(`${language}/${ns}`);
      for (const key of Object.keys(source).filter(key => ns === 'media' ? key.startsWith('rename.') : key.startsWith('FILES_MEDIA_RENAME_'))) {
        assert.ok(!/[?\uFFFD]/u.test(catalogue[key]), `${language}/${ns}:${key}`);
        assert.ok(!/[?\uFFFD]/u.test(meta[key].context), `${ns}:${key} context`);
        if (language !== 'fr') assert.equal(meta[key][language].sourceHash, sourceHash(source[key]));
      }
    }
  }
});

test('rename dialog pre-fills the stem, shows the preserved extension and translates FR/EN/IT', async () => {
  const server = await createServer({ configFile: false, plugins: [{ name: 'rename-dialog-portal', transform(code, id) {
    if (id.endsWith('/AppModalPortal.jsx')) return 'export function AppModalPortal({children}) { return children; }';
    return code;
  } }, react()], server: { middlewareMode: true, hmr: false, ws: false, watch: null } });
  try {
    const { MediaRenameDialog } = await server.ssrLoadModule('/src/components/MediaExplorer/MediaRenameDialog.jsx');
    await i18next.init(createTestI18n().options);
    for (const [language, label] of [['fr', 'Renommer'], ['en', 'Rename'], ['it', 'Rinomina']]) {
      await i18next.changeLanguage(language);
      const html = renderToStaticMarkup(React.createElement(I18nextProvider, { i18n: i18next }, React.createElement(MediaRenameDialog, {
        item: { path: 'C:/media/histoire.maman.FLAC' }, onRename() {}, onClose() {}, onRenamed() {},
      })));
      assert.match(html, /value="histoire\.maman"/);
      assert.match(html, /\.FLAC/);
      assert.ok(html.includes(`${label}…`), language);
      assert.match(html, /role="dialog"/);
      assert.ok(!html.includes('media:rename.'));
    }
  } finally { await server.close(); }
});
