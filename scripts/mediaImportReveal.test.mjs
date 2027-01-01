import test from 'node:test';
import assert from 'node:assert/strict';
import React, { act } from 'react';
import react from '@vitejs/plugin-react';
import { I18nextProvider } from 'react-i18next';
import { createServer } from './viteTestServer.mjs';
import { createTestI18n } from './i18nTestSetup.mjs';
import { installMountedDom, click } from './treeMountedDom.mjs';

test('imported media show up in the media panel', async t => {
  const dom = installMountedDom();
  document.querySelector = selector => document.body.querySelector(selector);
  document.getElementById = id => document.querySelector('#' + id);
  t.after(() => dom.restore());
  globalThis.IntersectionObserver = class { observe() {} disconnect() {} };
  const frame = globalThis.requestAnimationFrame;
  const cancel = globalThis.cancelAnimationFrame;
  globalThis.requestAnimationFrame = callback => { callback(); return 0; };
  globalThis.cancelAnimationFrame = () => {};
  const values = new Map();
  const previousStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
    getItem: key => values.get(key) ?? null, setItem: (key, value) => values.set(key, value), removeItem: key => values.delete(key),
  } });
  window.localStorage = globalThis.localStorage;
  t.after(() => {
    delete globalThis.IntersectionObserver;
    globalThis.requestAnimationFrame = frame;
    globalThis.cancelAnimationFrame = cancel;
    if (previousStorage) Object.defineProperty(globalThis, 'localStorage', previousStorage);
    else delete globalThis.localStorage;
  });

  let picked = null;
  let folderFiles = [];
  let drop;
  const callbacks = [];
  window.__TAURI_INTERNALS__ = {
    metadata: { currentWindow: { label: 'main' }, currentWebview: { label: 'main' } },
    transformCallback: callback => callbacks.push(callback) - 1,
    invoke: async (command, args) => {
      if (command === 'plugin:dialog|open') return picked;
      if (command === 'list_folder_media_files') return folderFiles;
      if (command === 'path_kinds') return args.paths.map(() => 'file');
      if (command === 'plugin:window|scale_factor') return window.devicePixelRatio || 1;
      if (command === 'plugin:event|listen') {
        if (args.event === 'tauri://drag-drop') drop = callbacks[args.handler];
        return args.handler;
      }
      return [];
    },
  };
  window.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener() {} };

  const { createRoot } = await import('react-dom/client');
  const server = await createServer({
    configFile: false, plugins: [react()],
    server: { middlewareMode: true, hmr: false, ws: false, watch: null },
  });
  t.after(() => server.close());
  const load = path => server.ssrLoadModule(path);
  const { MediaExplorer } = await load('/src/components/MediaExplorer/MediaExplorerImpl.jsx');
  const { WorkshopMediaPanel } = await load('/src/components/AudioWorkshop/WorkshopMediaPanel.jsx');
  const { ProjectContext } = await load('/src/store/ProjectContext.js');
  const { useMediaImport } = await load('/src/hooks/useMediaImport.js');
  const { useProjectScopedState } = await load('/src/hooks/useProjectScopedState.js');
  const { useProjectStore } = await load('/src/store/projectStore.js');
  const { buildProjectIndex } = await load('/src/store/projectModel.js');
  const { mergeMediaLibraryPaths } = await load('/src/store/mediaLibrary.js');
  const h = React.createElement;
  const noop = () => {};

  async function mount(t) {
    const c = { notices: [], copy: async path => '/w/' + path.split('/').pop() };
    function Host() {
      const store = useProjectStore();
      const [paths, setPaths] = React.useState(['/w/episode 12.wav', '/w/plain.wav', '/w/cover.png']);
      const [reveal, setReveal] = useProjectScopedState(store.workEpochRef);
      const [open, setOpen] = React.useState(true);
      const workspaceDirRef = React.useRef('');
      const imports = useMediaImport({
        store, projectIndex: buildProjectIndex(store.project), workspaceDirRef, homeDrop: null,
        maybeCopyToProject: path => c.copy(path), copyGeneratedMediaToProject: async path => path,
        extractAudioEmbeddedImage: async () => c.cover ?? null,
        addPathsToMediaLibrary: added => setPaths(current => mergeMediaLibraryPaths(current, added)),
        onMediaPanelImport: added => setReveal({ paths: added }),
        setImportNotice: notice => c.notices.push(notice), setActiveDropZone: noop, showErrorDialog: assert.fail,
      });
      Object.assign(c, { store, setOpen, reveal });
      return h(React.Fragment, null,
        open && h(MediaExplorer, {
          project: store.project, extraPaths: paths, mediaTags: { '/w/episode 12.wav': ['tagged'] },
          onImportMedia: imports.handleImportMediaToPanel, onImportMediaFolder: imports.handleImportMediaFolderToPanel,
          pendingMediaReveal: reveal, onMediaRevealConsumed: () => setReveal(null),
        }),
        h(ProjectContext.Provider, { value: { onImportMedia: imports.handleImportMediaLibrary, onImportMediaFolder: imports.handleImportMediaLibraryFolder } },
          h('div', { id: 'workshop' }, h(WorkshopMediaPanel, { items: [], open: true, dock: 'bottom', onOpen: noop, onPressRow: noop, onDock: noop, onToggle: noop }))));
    }
    const host = document.body.appendChild(document.createElement('div'));
    const root = createRoot(host);
    t.after(async () => { await act(() => root.unmount()); document.body.removeChild(host); });
    await act(async () => root.render(h(I18nextProvider, { i18n: createTestI18n() }, h(Host))));
    await act(async () => {});
    const panel = () => host.querySelector('.media-explorer');
    const button = (label, scope = panel()) => scope.querySelectorAll('button').find(el => el.getAttribute('aria-label') === label);
    const settle = action => act(async () => { await action(); await new Promise(resolve => setTimeout(resolve, 20)); });
    const input = () => panel().querySelector('.media-search');
    const type = value => act(async () => {
      const key = Object.keys(input()).find(name => name.startsWith('__reactProps$'));
      input()[key].onChange({ target: { value } });
    });
    const rows = () => panel().querySelectorAll('*').filter(el => el.hasAttribute('data-media-id'));
    Object.assign(c, {
      panel, settle, type,
      pick: label => settle(() => click(button(label))),
      pickInWorkshop: label => settle(() => click(button(label, host.querySelector('#workshop')))),
      drop: (paths, inModal = false) => {
        const target = { closest: selector => selector === '[data-os-drop-zone]' ? { dataset: { osDropZone: 'mediaexplorer' } }
          : inModal && selector.includes('aria-modal') ? { contains: () => true } : null };
        document.elementsFromPoint = () => [target];
        return settle(() => drop({ payload: { paths, position: { x: 1, y: 1 } } }));
      },
      state: () => ({
        query: input().getAttribute('value') ?? input().value,
        filters: panel().querySelectorAll('.media-filter').filter(el => el.getAttribute('class').includes('is-active')).map(el => el.textContent),
        visible: rows().map(el => el.getAttribute('data-media-id')),
        selected: rows().filter(el => el.getAttribute('aria-selected') === 'true').map(el => el.getAttribute('data-media-id')),
      }),
      async narrow() {
        await act(async () => click(rows().find(el => el.getAttribute('data-media-id') === '/w/episode 12.wav')));
        await act(async () => click(panel().querySelector('.media-tag-pill')));
        await act(async () => click(panel().querySelectorAll('.media-filter').find(el => el.textContent.startsWith('Audio'))));
        await type('episode 12');
        const state = c.state();
        assert.deepEqual(state.visible, ['/w/episode 12.wav']);
        assert.equal(state.filters.length, 2);
        return state;
      },
    });
    return c;
  }
  const FILES = 'Importer audio, images, ZIP ou 7z';
  const FOLDER = 'Importer un dossier (récursif)';
  const shown = (c, ...paths) => {
    const state = c.state();
    assert.equal(state.query, '');
    for (const path of paths) assert.ok(state.visible.includes(path), path);
    assert.deepEqual(state.selected.sort(), paths.sort());
    return state;
  };

  await t.test('picked files', async t => {
    const c = await mount(t);
    await c.narrow();
    picked = ['/src/new.wav', '/src/new.png'];
    await c.pick(FILES);
    assert.deepEqual(shown(c, '/w/new.wav', '/w/new.png').filters.length, 1);
  });

  await t.test('folder', async t => {
    const c = await mount(t);
    await c.narrow();
    picked = '/src'; folderFiles = ['/src/one.wav'];
    await c.pick(FOLDER);
    shown(c, '/w/one.wav');
  });

  await t.test('dropped files', async t => {
    const c = await mount(t);
    await c.narrow();
    await c.drop(['/src/dropped.wav']);
    shown(c, '/w/dropped.wav');
  });

  await t.test('Finder drop on Retina reveals both the MP3 and its cover without creating a story', async t => {
    window.navigator = { platform: 'MacIntel' };
    window.devicePixelRatio = 2;
    t.after(() => { delete window.navigator; delete window.devicePixelRatio; });
    const c = await mount(t);
    c.cover = '/w/metadata_123.png';
    await c.type('Met');
    const entries = c.store.project.rootEntries;
    document.elementsFromPoint = (x, y) => {
      const osDropZone = y >= 500 ? 'mediaexplorer' : x < 310 ? 'treepanel' : null;
      return [{ closest: selector => selector === '[data-os-drop-zone]' ? { dataset: { osDropZone } } : null }];
    };
    await c.settle(() => drop({ payload: { paths: ['/src/story.mp3'], position: { x: 400, y: 640 } } }));
    assert.deepEqual(c.store.project.rootEntries, entries);
    shown(c, '/w/story.mp3', c.cover);
  });

  await t.test('file already in the library', async t => {
    const c = await mount(t);
    await c.narrow();
    picked = ['/src/plain.wav'];
    await c.pick(FILES);
    shown(c, '/w/plain.wav');
  });

  await t.test('interrupted import shows what was copied and keeps the error', async t => {
    const files = ['/src/first.wav', '/src/bad.wav'];
    for (const [start, choice] of [[c => c.pick(FILES), files], [c => c.pick(FOLDER), '/src'], [c => c.drop(files)]]) {
      const c = await mount(t);
      const copy = c.copy;
      c.copy = async path => { if (path.includes('bad')) throw { code: 'FILES_COPY_FAILED', params: {} }; return copy(path); };
      await c.narrow();
      picked = choice; folderFiles = files;
      await start(c);
      shown(c, '/w/first.wav');
      assert.equal(c.notices.at(-1).severity, 'error');
    }
  });

  await t.test('nothing imported leaves the panel alone', async t => {
    const c = await mount(t);
    const before = await c.narrow();
    picked = null;
    await c.pick(FILES);
    await c.pick(FOLDER);
    picked = '/src'; folderFiles = [];
    await c.pick(FOLDER);
    await c.drop(['/src/notes.txt']);
    assert.deepEqual(c.state(), before);
  });

  await t.test('import from the audio workshop leaves the panel alone', async t => {
    const c = await mount(t);
    const before = await c.narrow();
    const same = () => { const { query, visible, selected } = c.state(); assert.deepEqual({ query, visible, selected }, { query: before.query, visible: before.visible, selected: before.selected }); };
    picked = ['/src/workshop.wav'];
    await c.pickInWorkshop('Importer des fichiers');
    same();
    await c.drop(['/src/workshop two.wav'], true);
    same();
    await c.type('workshop');
    assert.equal(c.state().visible.length, 0, 'the tag filter still applies');
  });

  await t.test('project changed during or after the import', async t => {
    for (const start of [c => c.pick(FILES), c => c.drop(['/src/plain.wav'])]) {
      const c = await mount(t);
      const before = await c.narrow();
      c.copy = async () => { c.store.resetProject(); return '/w/plain.wav'; };
      picked = ['/src/plain.wav'];
      await start(c);
      const { query, visible, selected } = c.state();
      assert.deepEqual([query, visible, selected], [before.query, before.visible, before.selected]);
    }
    const c = await mount(t);
    c.copy = async () => { c.setOpen(false); return '/w/plain.wav'; };
    picked = ['/src/plain.wav'];
    await c.pick(FILES);
    assert.ok(c.reveal);
    await c.settle(() => c.store.resetProject());
    await c.settle(() => c.setOpen(true));
    assert.deepEqual(c.state().selected, []);
  });
});
