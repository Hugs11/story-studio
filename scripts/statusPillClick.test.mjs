import assert from 'node:assert/strict';
import test from 'node:test';
import React, { act, useState } from 'react';
import { createRoot } from 'react-dom/client';
import react from '@vitejs/plugin-react';
import { createServer } from './viteTestServer.mjs';
import { click, installMountedDom } from './treeMountedDom.mjs';

function byClass(node, name) {
  if (String(node.getAttribute?.('class') ?? node.className ?? '').split(' ').includes(name)) return node;
  for (const child of node.childNodes ?? []) {
    const found = byClass(child, name);
    if (found) return found;
  }
  return null;
}

// Le survol ouvre déjà la liste : cliquer sur la pastille ne doit pas la refermer sous la souris.
test('pastille : le clic garde une liste ouverte par le survol, le clic suivant la ferme', async () => {
  const dom = installMountedDom();
  const server = await createServer({
    configFile: false, plugins: [react()], optimizeDeps: { noDiscovery: true, include: [] },
    server: { middlewareMode: true, hmr: false, ws: false, watch: null },
  });
  const host = dom.document.createElement('div');
  dom.document.body.appendChild(host);
  const root = createRoot(host);
  try {
    const { StatusPill } = await server.ssrLoadModule('/src/components/layout/StatusPill.jsx');
    let isOpen;
    function Probe() {
      const [open, setOpen] = useState(false);
      isOpen = open;
      return React.createElement(StatusPill, {
        state: 'issues', open, onOpenChange: setOpen, tooltip: 'À corriger', label: 'à corriger', title: 'À corriger',
      }, null);
    }
    await act(async () => root.render(React.createElement(Probe)));
    const button = byClass(host, 'validation-pill');
    const press = () => act(async () => click(button));

    await act(async () => button.dispatchEvent({
      type: 'mouseover', bubbles: true, relatedTarget: null, preventDefault() {}, stopPropagation() {},
    }));
    assert.equal(isOpen, true, 'le survol ouvre');
    await press();
    assert.equal(isOpen, true, 'le premier clic garde la liste');
    await press();
    assert.equal(isOpen, false, 'le clic suivant la ferme');
    await press();
    assert.equal(isOpen, true, 'puis la rouvre');
  } finally {
    await act(async () => root.unmount());
    await server.close();
    dom.restore?.();
  }
});
