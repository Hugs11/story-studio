import test from 'node:test';
import assert from 'node:assert/strict';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import react from '@vitejs/plugin-react';
import { createServer } from './viteTestServer.mjs';
import { installMountedDom, click } from './treeMountedDom.mjs';

test('le graphe ne présente le refus en notification que si l’inspecteur est fermé', async () => {
  const dom = installMountedDom();
  dom.document.getElementById = id => dom.document.body.querySelector(`#${id}`);
  const server = await createServer({ configFile: false, plugins: [react()],
    optimizeDeps: { noDiscovery: true, include: [] },
    server: { middlewareMode: true, hmr: false, ws: false, watch: null } });
  const host = dom.document.createElement('div');
  dom.document.body.appendChild(host);
  const root = createRoot(host);
  try {
    const { initializeI18n } = await server.ssrLoadModule('/src/i18n/index.js');
    initializeI18n('fr');
    const { RefusalToast } = await server.ssrLoadModule('/src/components/AdvancedWorkspace/RefusalToast.jsx');
    const warnings = () => dom.document.body.querySelectorAll('.notification-toast--warning');
    let closeCount = 0;
    const graphProps = {
      onClose: () => { closeCount += 1; },
      onOpenInspector: () => root.render(React.createElement(RefusalToast, { ...graphProps, showInspector: true })),
    };
    const plainRefusal = { error: { code: 'blocked', params: {} } };
    await act(async () => root.render(React.createElement(RefusalToast, { ...graphProps, refusal: plainRefusal, showInspector: false })));
    assert.equal(warnings().length, 1);
    assert.equal(warnings()[0].querySelector('strong').textContent, 'Geste refusé — le graphe est inchangé');
    assert.equal(warnings()[0].querySelectorAll('button').length, 1, 'seule la fermeture est disponible');
    await act(async () => click(warnings()[0].querySelector('button')));
    assert.equal(closeCount, 1);
    for (const detail of [{ references: ['option'] }, { path: '/stage' }]) {
      const refusal = { error: { ...plainRefusal.error, ...detail } };
      graphProps.onOpenInspector = () => root.render(React.createElement(RefusalToast, { ...graphProps, refusal, showInspector: true }));
      await act(async () => root.render(React.createElement(RefusalToast, { ...graphProps, refusal, showInspector: false })));
      const action = warnings()[0].querySelector('.notification-toast__action');
      assert.equal(action.textContent, 'Voir le détail');
      await act(async () => click(action));
      assert.equal(warnings().length, 0);
    }

  } finally {
    await act(async () => root.unmount());
    await server.close();
    dom.restore();
  }
});
