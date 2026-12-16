import test from 'node:test';
import assert from 'node:assert/strict';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import react from '@vitejs/plugin-react';
import { createServer } from './viteTestServer.mjs';
import { installMountedDom } from './treeMountedDom.mjs';
import { initialSaveFailureState, saveFailureReducer } from '../src/store/saveFailureState.js';

test('session:seed-snapshot-error avant Ctrl+S garde le refus de renommage hors de la carte', async () => {
  const path = String.raw`C:\Users\test\AppData\Local\com.hugs11.story-studio.e2e\sessions\story_studio_session_19520_1797275734332115800_0\.session-recovery.mbah`;
  const reason = `failed to rename old path: ${path}.tmp-1797275734897-kyejha4o to new path: ${path} with error: Accès refusé. (os error 5)`;
  const { announcement } = saveFailureReducer(initialSaveFailureState, {
    type: 'failed', kind: 'auto', recovery: true, reason, path, at: 1797275734897,
  });
  const dom = installMountedDom();
  dom.document.getElementById = id => dom.document.body.querySelectorAll('*').find(node => node.id === id || node.getAttribute('id') === id) ?? null;
  const server = await createServer({ configFile: false, plugins: [react()],
    server: { middlewareMode: true, hmr: false, ws: false, watch: null } });
  let root;
  try {
    const { initializeI18n } = await server.ssrLoadModule('/src/i18n/index.js');
    const runtime = initializeI18n('fr');
    const { SaveFailureNotice } = await server.ssrLoadModule('/src/components/layout/SaveFailureNotice.jsx');
    root = createRoot(dom.document.createElement('div'));
    await act(async () => root.render(React.createElement(SaveFailureNotice, {
      failure: announcement, projectName: 'A', onSaveAs() {}, onClose() {},
    })));
    for (const language of ['fr', 'en', 'it']) {
      await act(async () => runtime.changeLanguage(language));
      const card = dom.document.body.querySelector('.notification-toast');
      assert.equal(card.querySelector('.notification-toast__detail').textContent,
        runtime.t('common:saveFailure.notice.detail', { name: 'A' }));
      assert.doesNotMatch(card.textContent, /failed to rename|session-recovery|os error 5/);
    }
    // A cause written for the user stays in the card, after the consequence.
    const { presentUserMessage } = await server.ssrLoadModule('/src/i18n/userMessage.js');
    const coded = { code: 'CATALOG_FILE_NO_SPACE', params: {} };
    await act(async () => runtime.changeLanguage('fr'));
    await act(async () => root.render(React.createElement(SaveFailureNotice, {
      failure: { ...announcement, reason: coded }, projectName: 'A', onSaveAs() {}, onClose() {},
    })));
    const clear = presentUserMessage(coded, { t: runtime.t, language: 'fr' }).message;
    assert.ok(clear && !/CATALOG_FILE_NO_SPACE/.test(clear), 'the coded cause has a user text');
    assert.match(dom.document.body.querySelector('.notification-toast__detail').textContent, new RegExp(clear.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  } finally {
    if (root) await act(async () => root.unmount());
    await server.close();
    dom.restore();
  }
});
