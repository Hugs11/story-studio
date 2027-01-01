import test from 'node:test';
import assert from 'node:assert/strict';
import React, { act } from 'react';
import react from '@vitejs/plugin-react';
import { I18nextProvider } from 'react-i18next';
import { createServer } from './viteTestServer.mjs';
import { createTestI18n } from './i18nTestSetup.mjs';
import { installMountedDom, click } from './treeMountedDom.mjs';

const own = '/w/enregistrements/B/own.wav';
const other = '/w/enregistrements/A/other.wav';
const storage = { folder: 'B', workId: 'b' };

test('media explorer disk checks', async (t) => {
  const dom = installMountedDom();
  t.after(() => dom.restore());
  document.querySelector = selector => document.body.querySelector(selector);
  document.getElementById = id => document.querySelector('#' + id);
  globalThis.IntersectionObserver = class { observe() {} disconnect() {} };
  t.after(() => { delete globalThis.IntersectionObserver; });
  const { createRoot } = await import('react-dom/client');
  const server = await createServer({ configFile: false, plugins: [react()],
    server: { middlewareMode: true, hmr: false, ws: false, watch: null } });
  t.after(() => server.close());
  const { MediaExplorer } = await server.ssrLoadModule('/src/components/MediaExplorer/MediaExplorerImpl.jsx');

  async function mount(t) {
    const requests = [];
    window.__TAURI_INTERNALS__ = {
      invoke(command, args) {
        if (command === 'media_file_stamps' || command === 'probe_media_files') return Promise.resolve([]);
        assert.equal(command, 'deletable_project_media');
        const pending = Promise.withResolvers();
        requests.push({ ...pending, args });
        return pending.promise;
      },
    };
    const host = document.body.appendChild(document.createElement('div'));
    const root = createRoot(host);
    t.after(async () => {
      await act(() => root.unmount());
      document.body.removeChild(host);
    });
    const removed = [];
    await act(() => root.render(React.createElement(I18nextProvider, { i18n: createTestI18n() },
      React.createElement(MediaExplorer, {
        project: { storage }, workspaceDir: '/w', extraPaths: [own, other], onAddMediaTag: assert.fail,
        onDeleteMedia: async (item, options) => {
          removed.push([item.path, options.deleteFromDisk]);
          return { removed: true };
        },
      }))));
    const panel = host.querySelector('.media-explorer');
    const [first, second] = panel.querySelectorAll('.media-item-name');
    await act(() => click(first));
    await act(() => second.dispatchEvent({ type: 'click', button: 0, ctrlKey: true }));
    const dialog = () => panel.querySelector('.gen-modal');
    const options = () => dialog().querySelectorAll('.media-delete-option');
    const kept = () => dialog().querySelector('.info-box').querySelectorAll('li').map(li => li.textContent);
    async function request() {
      panel.focus();
      await act(() => {
        for (const listener of host.listeners.get('keydown').filter(l => l.capture)) {
          listener.callback({ target: panel, type: 'keydown', key: 'Delete', code: 'Delete' });
        }
      });
      const pending = requests.shift();
      assert.deepEqual({ ...pending.args, paths: pending.args.paths.toSorted() }, { paths: [other, own], workspaceDir: '/w', project: storage });
      assert.equal(dialog().getAttribute('aria-busy'), 'true');
      assert.equal(options().length, 1);
      return pending;
    }
    async function answer(confirm) {
      await act(() => click(dialog().querySelector('.gen-footer').querySelectorAll('button')[confirm ? 1 : 0]));
      assert.equal(dialog(), null);
    }
    return { request, answer, dialog, options, kept, removed };
  }

  await t.test('mixed selection deletes only allowed files from disk', async t => {
    const ui = await mount(t);
    const check = await ui.request();
    await act(() => check.resolve([own]));
    assert.deepEqual(ui.kept(), [other]);
    await act(() => click(ui.options()[1]));
    await ui.answer(true);
    assert.deepEqual(ui.removed.toSorted(), [[other, false], [own, true]]);
  });

  await t.test('early confirmation only removes catalogue entries', async t => {
    const ui = await mount(t);
    const check = await ui.request();
    await ui.answer(true);
    await act(() => check.resolve([own, other]));
    assert.equal(ui.dialog(), null);
    assert.deepEqual(ui.removed.toSorted(), [[other, false], [own, false]]);
  });

  await t.test('cancelled checks cannot reopen the dialog', async t => {
    const ui = await mount(t);
    const check = await ui.request();
    await ui.answer(false);
    await act(() => check.resolve([own]));
    assert.equal(ui.dialog(), null);
    assert.deepEqual(ui.removed, []);
  });

  await t.test('a stale reply cannot enable deletion during a new check', async t => {
    const ui = await mount(t);
    const stale = await ui.request();
    await ui.answer(false);
    const current = await ui.request();
    await act(() => stale.resolve([own, other]));
    assert.equal(ui.dialog().getAttribute('aria-busy'), 'true');
    assert.equal(ui.options().length, 1);
    await act(() => current.resolve([]));
    assert.deepEqual(ui.kept().toSorted(), [other, own]);
    await ui.answer(false);
    assert.deepEqual(ui.removed, []);
  });

  await t.test('a late reply cannot replace a newer decision', async t => {
    const ui = await mount(t);
    const stale = await ui.request();
    await ui.answer(false);
    const current = await ui.request();
    await act(() => current.resolve([own]));
    await act(() => stale.resolve([other]));
    assert.deepEqual(ui.kept(), [other]);
    await act(() => click(ui.options()[1]));
    await ui.answer(true);
    assert.deepEqual(ui.removed.toSorted(), [[other, false], [own, true]]);
  });

  await t.test('failed checks keep all files on disk', async t => {
    const ui = await mount(t);
    const check = await ui.request();
    await act(() => check.reject(new Error('Unavailable')));
    assert.equal(ui.dialog().getAttribute('aria-busy'), 'false');
    assert.equal(ui.options().length, 1);
    assert.deepEqual(ui.kept().toSorted(), [other, own]);
    await ui.answer(true);
    assert.deepEqual(ui.removed.toSorted(), [[other, false], [own, false]]);
  });
});
