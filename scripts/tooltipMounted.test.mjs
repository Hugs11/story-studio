import test from 'node:test';
import assert from 'node:assert/strict';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import react from '@vitejs/plugin-react';
import { createServer } from './viteTestServer.mjs';
import { installMountedDom } from './treeMountedDom.mjs';

// Vérifie le vrai composant portallé, ses événements et la relation sur le bouton réel.
test('infobulle montée : survol, clavier, nom identique, changement de texte et fermeture', async () => {
  const dom = installMountedDom();
  const host = dom.document.createElement('div'); dom.document.body.appendChild(host);
  window.innerWidth = 1200; window.innerHeight = 900;
  const proto = Object.getPrototypeOf(host);
  proto.getBoundingClientRect = () => ({ left: 10, top: 10, right: 110, bottom: 40, width: 100, height: 30 });
  Object.defineProperty(proto, 'offsetWidth', { configurable: true, get: () => 180 });
  Object.defineProperty(proto, 'offsetHeight', { configurable: true, get: () => 40 });
  Object.defineProperty(proto, 'firstElementChild', { configurable: true, get() { return this.children[0] ?? null; } });
  proto.matches = function () { return this === dom.document.activeElement; };
  proto.closest = function () { for (let node = this; node; node = node.parentNode) if (node.localName === 'button') return node; return null; };
  dom.document.getElementById = id => dom.document.body.querySelector(`#${id}`);
  const server = await createServer({ configFile: false, plugins: [react()], optimizeDeps: { noDiscovery: true, include: [] }, server: { middlewareMode: true, hmr: false, ws: false, watch: null } });
  const root = createRoot(host);
  try {
    const { Tooltip } = await server.ssrLoadModule('/src/components/common/Tooltip.jsx');
    const { CatalogueNotice } = await server.ssrLoadModule('/src/components/Catalogue/CatalogueNotice.jsx');
    for (const compact of [false, true]) for (const severity of ['error', 'warning', 'info']) {
      const html = renderToStaticMarkup(React.createElement(CatalogueNotice, { compact, severity, error: { code: 'CATALOG_STORE_CORRUPT', params: {} } }));
      assert.ok(html.includes(`role="${severity === 'error' ? 'alert' : 'status'}"`));
    }
    const { AssociatePopover } = await server.ssrLoadModule('/src/components/common/AssociatePopover.jsx');
    for (const mode of ['usage', 'associate']) {
      const html = renderToStaticMarkup(React.createElement(AssociatePopover, { view: { mode, name: 'Mon son', x: 0, y: 0, targets: [], usages: [] } }));
      assert.match(html, /role="dialog" aria-label="[^"]+"/);
    }
    const render = (text, asChild = false, disabled = false) => root.render(React.createElement(Tooltip, { text, asChild, disabled }, React.createElement('button', { 'aria-label': 'Copier', 'aria-describedby': 'aide-existante' }, 'Copier')));
    await act(async () => render('Copier le nom'));
    const button = host.querySelector('button');
    const hover = () => button.dispatchEvent({ type: 'mouseover', bubbles: true, relatedTarget: null });
    const leave = () => button.dispatchEvent({ type: 'mouseout', bubbles: true, relatedTarget: dom.document.body });
    await act(async () => { hover(); await new Promise(resolve => setTimeout(resolve, 650)); });
    let bubble = dom.document.body.querySelector('.tooltip-bubble');
    assert.equal(bubble.getAttribute('role'), 'tooltip');
    const id = bubble.getAttribute('id'); assert.ok(id);
    assert.equal(button.getAttribute('aria-describedby'), `aide-existante ${id}`);
    await act(async () => render('Copier'));
    assert.equal(button.getAttribute('aria-describedby'), 'aide-existante', 'le nom identique ne se répète pas');
    await act(async () => leave());
    assert.equal(dom.document.body.querySelector('.tooltip-bubble'), null);
    await act(async () => render('Conseil clavier', true));
    const direct = host.querySelector('button');
    direct.focus();
    await act(async () => { direct.dispatchEvent({ type: 'focusin', bubbles: true }); await new Promise(resolve => setTimeout(resolve, 650)); });
    bubble = dom.document.body.querySelector('.tooltip-bubble'); assert.ok(bubble);
    assert.ok(direct.getAttribute('aria-describedby').includes(bubble.getAttribute('id')));
    await act(async () => render('Conseil clavier', true, true));
    assert.equal(direct.getAttribute('aria-describedby'), 'aide-existante');
    assert.equal(dom.document.body.querySelector('.tooltip-bubble'), null);
  } finally { await act(async () => root.unmount()); await server.close(); dom.restore(); }
});
