import test from 'node:test';
import assert from 'node:assert/strict';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import react from '@vitejs/plugin-react';
import { createServer } from './viteTestServer.mjs';
import { installMountedDom, click } from './treeMountedDom.mjs';
import { createDialogQueue, DIALOG_CALLBACK, normalizeErrorDialog } from '../src/components/common/dialogQueue.js';

test('deux confirmations règlent leurs promesses dans l’ordre d’arrivée', async () => {
  const queue = createDialogQueue();
  const settled = [];
  const first = new Promise(resolve => queue.enqueue({ onConfirm: () => resolve(true) }));
  const second = new Promise(resolve => queue.enqueue({ onClose: () => resolve(false) }));
  first.then(value => settled.push(value));
  second.then(value => settled.push(value));
  const entry = queue.current();
  queue.settle(DIALOG_CALLBACK.confirm);
  assert.equal(await first, true);
  assert.notEqual(queue.current(), entry);
  assert.deepEqual(settled, [true]);
  queue.settle(DIALOG_CALLBACK.close);
  assert.equal(await second, false);
  assert.deepEqual(settled, [true, false]);
  assert.equal(queue.current(), null);
});

test('une erreur ne remplace pas la confirmation en tête de file', () => {
  const queue = createDialogQueue();
  const confirmation = { onConfirm() {} };
  queue.enqueue(confirmation);
  const error = normalizeErrorDialog('Écriture impossible');
  queue.enqueue(error);
  assert.equal(queue.current().dialog, confirmation);
  queue.settle(DIALOG_CALLBACK.confirm);
  assert.equal(queue.current().dialog.message, 'Écriture impossible');
  const reference = { key: 'workshop:error.extract.failed', params: { name: 'Pluie', reason: 'EACCES' } };
  const dialog = normalizeErrorDialog(reference, (key, params) => {
    assert.equal(key, reference.key);
    assert.equal(params, reference.params);
    return 'Échec de l’extrait';
  });
  assert.equal(dialog.message, 'Échec de l’extrait');
});

test('le dialogue affiche un message direct et restitue le focus à la vidange', async () => {
  const dom = installMountedDom();
  const { document } = dom;
  Object.defineProperty(globalThis.HTMLElement.prototype, 'isConnected', {
    configurable: true,
    get() { return document.contains(this); },
  });
  const server = await createServer({ configFile: false, plugins: [react()],
    server: { middlewareMode: true, hmr: false, ws: false, watch: null } });
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  try {
    const { initializeI18n } = await server.ssrLoadModule('/src/i18n/index.js');
    const runtime = initializeI18n('fr');
    const { ErrorDialogProvider, useErrorDialog } = await server.ssrLoadModule('/src/components/common/Dialog.jsx');
    let api;
    function Surface() {
      api = useErrorDialog();
      return React.createElement('button', null, 'Déclencheur');
    }
    await act(async () => root.render(React.createElement(ErrorDialogProvider, null, React.createElement(Surface))));
    const opener = host.querySelector('button');
    opener.focus();
    let confirmation;
    const reference = { key: 'workshop:error.extract.failed', params: { name: 'Pluie', reason: 'EACCES' } };
    await act(async () => {
      confirmation = api.showConfirmDialog({ message: 'Continuer ?' });
      api.showErrorDialog('Écriture impossible');
      api.showErrorDialog({ key: 'media:explorer.usage.failed' });
      api.showErrorDialog(reference);
    });
    const message = () => document.body.querySelector('.dialog-message').textContent;
    const buttons = () => document.body.querySelector('.dialog-panel').querySelectorAll('button');
    assert.equal(message(), 'Continuer ?');
    assert.equal(document.activeElement, buttons()[0]);
    await act(async () => click(buttons()[1]));
    assert.equal(await confirmation, true);
    assert.equal(message(), 'Écriture impossible');
    assert.equal(document.activeElement, buttons()[0]);
    await act(async () => click(buttons()[0]));
    assert.equal(message(), runtime.t('media:explorer.usage.failed'));
    assert.equal(document.activeElement, buttons()[0]);
    await act(async () => click(buttons()[0]));
    assert.equal(message(), runtime.t(reference.key, reference.params));
    assert.match(message(), /Pluie.*EACCES/);
    const french = message();
    await act(async () => runtime.changeLanguage('en'));
    assert.equal(message(), runtime.t(reference.key, reference.params));
    assert.notEqual(message(), french);
    assert.equal(document.activeElement, buttons()[0]);
    await act(async () => click(buttons()[0]));
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.equal(document.activeElement, opener);
  } finally {
    await act(async () => root.unmount());
    await server.close();
    delete globalThis.HTMLElement.prototype.isConnected;
    dom.restore();
  }
});
