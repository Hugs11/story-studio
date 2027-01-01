import test from 'node:test';
import assert from 'node:assert/strict';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import react from '@vitejs/plugin-react';
import { createServer } from './viteTestServer.mjs';
import { createDiskHarness } from './tauriDiskHarness.mjs';
import { installMountedDom, click } from './treeMountedDom.mjs';

const WRITE = 'plugin:fs|write_text_file';
const report = {
  packName: 'Pack', zipPath: '/pack.zip', audioItems: [], imageItems: [], technicalLog: ['line'],
  issues: [{ category: 'audio', code: 'CHECKER_AUDIO_CLIPPED', severity: 'warning', label: 'Sound', itemType: 'Histoire', filePath: 'a.mp3', message: 'x' }],
};

test('pack checker: the outcome of an export or a copy shows next to its buttons, one at a time', async () => {
  const disk = await createDiskHarness({ commands: {
    path_kinds: async () => ['file'],
    analyze_community_pack: async () => structuredClone(report),
    'plugin:event|listen': async () => 1,
    'plugin:event|unlisten': async () => null,
  } });
  const internals = window.__TAURI_INTERNALS__;
  const dom = installMountedDom();
  dom.document.getElementById = id => dom.document.body.querySelector(`#${id}`);
  window.__TAURI_INTERNALS__ ??= internals;
  window.__TAURI_INTERNALS__.transformCallback ??= () => 1;
  window.__TAURI_INTERNALS__.metadata ??= { currentWindow: { label: 'main' }, currentWebview: { label: 'main', windowLabel: 'main' } };
  window.__TAURI_EVENT_PLUGIN_INTERNALS__ ??= { unregisterListener() {} };
  globalThis.HTMLElement.prototype.closest ??= () => null;
  const { navigator } = globalThis;
  let clipboard = async () => {};
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { clipboard: { writeText: text => clipboard(text) } } });
  const server = await createServer({ configFile: false, plugins: [react()],
    optimizeDeps: { noDiscovery: true, include: [] },
    server: { middlewareMode: true, hmr: false, ws: false, watch: null } });
  const host = dom.document.createElement('div');
  dom.document.body.appendChild(host);
  const root = createRoot(host);
  try {
    const { initializeI18n } = await server.ssrLoadModule('/src/i18n/index.js');
    initializeI18n('fr');
    const { CommunityPackCheckerFunnel } = await server.ssrLoadModule('/src/components/CommunityPackChecker/CommunityPackCheckerFunnel.jsx');
    const entry = { preparationId: 'p', zipPath: '/pack.zip', contentToken: 'c', source: { path: '/pack.zip' } };
    const settle = () => act(async () => { await new Promise(resolve => { setTimeout(resolve, 60); }); });
    await act(async () => root.render(React.createElement(CommunityPackCheckerFunnel, { onClose() {}, initialEntry: entry,
      preparationLifetime: { retain: () => () => {}, beginTask: () => () => {} } })));
    await settle();
    const body = dom.document.body;
    const button = label => body.querySelectorAll('button').find(node => node.textContent === label);
    const press = async label => { await act(async () => click(button(label))); await settle(); };
    const outcomes = () => ['.checker-export-notice', '.funnel-error']
      .flatMap(selector => [...body.querySelectorAll(selector)]).map(node => [node.getAttribute('role'), node.textContent]);
    const log = () => body.querySelector('.checker-log');
    const save = name => disk.answerSave(disk.dir(name));
    assert.ok(log(), 'the report step is shown');
    assert.deepEqual(outcomes(), []);

    save('report.html');
    await press('Exporter le rapport');
    assert.deepEqual(outcomes(), [['status', 'Rapport HTML exporté.']]);
    assert.equal(log().querySelector('.checker-export-notice'), null, 'next to the report button, not in the log');

    for (const [label, name, text] of [
      ['Exporter le journal', 'log.txt', 'Journal technique exporté.'],
      ['Exporter JSON', 'log.json', 'Diagnostic JSON exporté.'],
    ]) {
      save(name);
      await press(label);
      assert.deepEqual(outcomes(), [['status', text]]);
      assert.ok(log().querySelector('.checker-export-notice'));
    }

    // A failure replaces the previous success, and the next success replaces it.
    disk.injectFailure({ cmd: WRITE, message: 'disk full' });
    save('again.json');
    await press('Exporter JSON');
    assert.equal(outcomes().length, 1);
    assert.equal(outcomes()[0][0], 'alert');
    assert.match(outcomes()[0][1], /^Export impossible/);
    assert.ok(log().querySelector('.funnel-error'));
    await press('Copier le journal');
    assert.deepEqual(outcomes(), [['status', 'Journal copié.']]);
    clipboard = async () => { throw new Error('denied'); };
    await press('Copier le journal');
    assert.deepEqual(outcomes(), [['alert', 'Impossible de copier le journal.']]);

    // A slow copy ends after a more recent export: the export keeps the last word.
    let endCopy;
    clipboard = () => new Promise(resolve => { endCopy = resolve; });
    const finishCopy = async () => { await act(async () => endCopy()); await settle(); };
    await press('Copier le journal');
    disk.injectFailure({ cmd: WRITE, message: 'disk full' });
    save('late.html');
    await press('Exporter le rapport');
    assert.match(outcomes()[0][1], /^Export impossible/);
    await finishCopy();
    assert.equal(outcomes().length, 1);
    assert.match(outcomes()[0][1], /^Export impossible/);

    // Giving up in the save dialog does not cancel a copy still running.
    await press('Copier le journal');
    disk.answerSave(null);
    await press('Exporter le rapport');
    await finishCopy();
    assert.deepEqual(outcomes(), [['status', 'Journal copié.']]);

    // A save dialog that cannot open is a failed export, not a silent click.
    disk.injectFailure({ cmd: 'plugin:dialog|save', message: 'no dialog' });
    await press('Exporter le rapport');
    assert.equal(outcomes().length, 1);
    assert.match(outcomes()[0][1], /^Export impossible/);

    // An operation started before leaving the step stays silent after coming back.
    await press('Copier le journal');
    await press('Précédent');
    await press('2Rapport');
    await finishCopy();
    assert.deepEqual(outcomes(), []);
    clipboard = async () => { throw new Error('denied'); };
    await press('Copier le journal');

    // Giving up in the save dialog changes nothing; leaving the step clears the outcome.
    disk.answerSave(null);
    await press('Exporter le rapport');
    assert.equal(outcomes().length, 1);
    await press('Précédent');
    await press('2Rapport');
    assert.ok(log(), 'back on the report, without a new analysis');
    assert.deepEqual(outcomes(), []);
  } finally {
    await act(async () => root.unmount());
    await server.close();
    Object.defineProperty(globalThis, 'navigator', { configurable: true, value: navigator });
    dom.restore();
    await disk.dispose();
  }
});
