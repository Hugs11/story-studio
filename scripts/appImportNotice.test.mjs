import test from 'node:test';
import assert from 'node:assert/strict';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import react from '@vitejs/plugin-react';
import { createServer } from './viteTestServer.mjs';
import { installMountedDom } from './treeMountedDom.mjs';

test('« ouvert dans le graphe » se ferme seul ; un import incomplet attend l’auteur', async () => {
  const dom = installMountedDom();
  const { document } = dom;
  document.getElementById = id => document.body.querySelector('#' + id);
  document.querySelector = selector => document.body.querySelector(selector);
  document.querySelectorAll = selector => (selector.startsWith('[aria-modal=') ? [] : document.body.querySelectorAll(selector));
  // Le minuteur de la carte interroge le survol et le focus.
  globalThis.HTMLElement.prototype.matches = () => false;
  document.hasFocus = () => true;
  const { IntersectionObserver: savedIntersection, MutationObserver: savedMutation } = globalThis;
  globalThis.IntersectionObserver = class { observe() {} disconnect() {} };
  globalThis.MutationObserver = class { observe() {} disconnect() {} };
  const server = await createServer({ configFile: false, plugins: [react()],
    server: { middlewareMode: true, hmr: false, ws: false, watch: null } });
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  try {
    const { initializeI18n } = await server.ssrLoadModule('/src/i18n/index.js');
    initializeI18n('fr');
    const { AppImportNotice } = await server.ssrLoadModule('/src/components/common/AppImportNotice.jsx');
    const { NOTICE_DEFAULT_MS } = await server.ssrLoadModule('/src/components/common/noticeTimer.js');
    const card = async (notice) => {
      await act(async () => root.render(React.createElement(AppImportNotice, { key: JSON.stringify(notice), notice, onClose() {} })));
      const node = document.getElementById('notification-toast-stack').querySelector('.notification-toast');
      return { info: node.getAttribute('class').includes('notification-toast--info'), ms: node.getAttribute('data-auto-close-ms'), text: node.textContent };
    };
    const graph = await card({ key: 'import:landing.graphOnly.notice', severity: 'info' });
    assert.equal(graph.info, true);
    assert.equal(graph.ms, String(NOTICE_DEFAULT_MS));
    assert.match(graph.text, /uniquement dans l’éditeur graphe/);
    for (const notice of [
      { parts: [{ key: 'import:pack.transitions.notice' }], separator: '\n\n' },
      { kind: 'operation', severity: 'warning', title: 'Titre', message: 'Message' },
    ]) assert.deepEqual({ ...await card(notice), text: '' }, { info: false, ms: '-1', text: '' });
  } finally {
    await act(async () => root.unmount());
    await server.close();
    delete globalThis.HTMLElement.prototype.matches;
    Object.assign(globalThis, { IntersectionObserver: savedIntersection, MutationObserver: savedMutation });
    dom.restore();
  }
});
