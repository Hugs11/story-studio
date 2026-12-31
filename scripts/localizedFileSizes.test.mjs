import test from 'node:test';
import assert from 'node:assert/strict';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import react from '@vitejs/plugin-react';
import { createServer } from './viteTestServer.mjs';
import { installMountedDom } from './treeMountedDom.mjs';

test('Media sizes and transfer notices use catalogue units', async t => {
  const dom = installMountedDom();
  const server = await createServer({
    configFile: false,
    plugins: [{
      name: 'notice-content', enforce: 'pre',
      transform(_, id) {
        if (id.endsWith('/common/NotificationToast.jsx')) return 'export function NotificationToast({ detail }) { return detail; }';
      },
    }, react()],
    server: { middlewareMode: true, hmr: false, ws: false, watch: null },
  });
  const host = dom.document.createElement('div');
  const root = createRoot(host);
  t.after(async () => {
    await act(async () => root.unmount());
    await server.close();
    dom.restore();
  });
  const load = path => server.ssrLoadModule('/src/' + path);
  const { initializeI18n } = await load('i18n/index.js');
  const i18n = initializeI18n('fr');
  const { fmtSize } = await load('hooks/useMediaMetadata.js');
  const { presentCatalogueCell } = await load('i18n/cataloguePresentation.js');
  const { LuniiTransferNotices } = await load('components/Catalogue/activity/LuniiTransferNotices.jsx');
  const { createLuniiQueue, luniiQueueSession } = await load('store/catalogue/luniiQueue.js');
  const size = value => presentCatalogueCell({ kind: 'bytes', value });
  for (const language of ['fr', 'en', 'it']) {
    await act(async () => i18n.changeLanguage(language));
    await t.test(language + ' media', () => {
      assert.equal(fmtSize(0), '—');
      for (const bytes of [123, 12345, 3400000]) assert.equal(fmtSize(bytes), size(bytes));
    });
    await t.test(language + ' transfer', async () => {
      const api = {};
      const missingBytes = 47185920;
      const queue = createLuniiQueue({
        session: luniiQueueSession(api),
        execute: () => Promise.reject({ code: 'STORYTELLER_NO_SPACE', params: { missingBytes } }),
      });
      await act(async () => root.render(React.createElement(LuniiTransferNotices, { api, key: language })));
      await act(async () => queue.enqueue('device', { kind: 'send' }).finished);
      assert.equal(host.textContent, i18n.t('catalogue:lunii.sendRefused.noSpace', { size: size(missingBytes) }));
    });
  }
});
