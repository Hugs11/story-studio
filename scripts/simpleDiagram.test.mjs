import test from 'node:test';
import assert from 'node:assert/strict';
import { act, createElement as h } from 'react';
import { createRoot } from 'react-dom/client';
import react from '@vitejs/plugin-react';
import { createServer } from './viteTestServer.mjs';
import { installMountedDom, click } from './treeMountedDom.mjs';

test('simple diagram blocks extra entries and keeps the end message', async (t) => {
  const dom = installMountedDom();
  window.innerWidth = 1200;
  window.innerHeight = 900;
  document.querySelector = selector => document.body.querySelector(selector);
  const server = await createServer({ configFile: false, plugins: [react()],
    server: { middlewareMode: true, hmr: false, ws: false, watch: null } });
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  t.after(async () => {
    await act(async () => root.unmount());
    await server.close();
    dom.restore();
  });
  const load = path => server.ssrLoadModule('/src/' + path);
  (await load('i18n/index.js')).initializeI18n('fr');
  const { CompleteDiagramTree } = await load('components/diagram/FullDiagramTree.jsx');
  const { ProjectActionsContext } = await load('store/ProjectActionsContext.js');
  const { buildProjectIndex } = await load('store/projectModel.js');
  const { TreePanel } = await load('components/TreePanel/TreePanel.jsx');
  const { useProjectStore } = await load('store/projectStore.js');
  const { MediaTransferProvider } = await load('store/MediaTransferContext.js');
  const { useMediaTransferHandlers } = await load('hooks/useMediaTransferHandlers.js');
  const { audioClipboard, imageClipboard } = await load('store/fieldClipboard.js');
  let store;
  function Transfer({ children }) {
    store = useProjectStore();
    const { dropOnNode } = useMediaTransferHandlers({ store, workspaceDirRef: { current: null },
      copyImportedFilesEnabled: false });
    return h(MediaTransferProvider, { dropOnNode }, children);
  }
  const calls = [];
  const actions = {
    onDuplicate: () => calls.push('duplicate'),
    onPasteEntries: () => calls.push('paste'),
    onAddEndNode: () => calls.push('end'),
  };
  async function render(projectType, endNode = false) {
    const project = { projectType, globalOptions: { endNode }, rootEntries: [{ id: 's', type: 'story', name: 'Story' }] };
    await act(async () => root.render(h(Transfer, null, h(ProjectActionsContext.Provider, { value: actions },
      h(CompleteDiagramTree, { project, projectIndex: buildProjectIndex(project),
        selectedId: 's', selectedIds: new Set(['s']) })))));
  }
  async function shortcuts() {
    for (const key of ['c', 'v', 'd']) {
      await act(async () => document.dispatchEvent({ type: 'keydown', key, ctrlKey: true,
        code: 'Key' + key.toUpperCase(), preventDefault() {} }));
    }
  }
  await render('pack');
  await shortcuts();
  assert.deepEqual(calls.splice(0), ['paste', 'duplicate']);
  await t.test('simple tree rejects shared entries', async () => {
    const project = { projectType: 'simple', rootEntries: [] };
    await act(async () => root.render(h(TreePanel, { project, projectType: 'simple',
      projectIndex: buildProjectIndex(project), selectedId: 'root', selectedIds: new Set(['root']),
      onPasteEntries: actions.onPasteEntries })));
    await act(async () => host.querySelector('.tree').dispatchEvent({ type: 'keydown', key: 'v',
      ctrlKey: true, code: 'KeyV', preventDefault() {} }));
    assert.deepEqual(calls.splice(0), []);
  });
  await render('simple');
  await act(async () => store.setProjectType('simple'));
  await shortcuts();
  const node = host.querySelector('.fd-complete-node--root');
  const openMenu = async () => act(async () => host.querySelector('.fd-complete-node--root').dispatchEvent({ type: 'contextmenu', clientX: 5, clientY: 5,
    preventDefault() {}, stopPropagation() { this.cancelBubble = true; } }));
  await openMenu();
  const items = document.body.querySelectorAll('.ctx-item');
  assert.deepEqual({ calls, menu: items.map(item => item.textContent),
    media: node.getAttribute('data-media-node-id'), drop: node.getAttribute('data-fd-drop-container') },
  { calls: [], menu: ['Ajouter un message de fin'], media: 'root', drop: null });
  assert.equal(node.getAttribute('data-media-node-type'), 'root');
  assert.equal(host.querySelector('.fd-complete-node--story').getAttribute('data-media-node-id'), null);
  await act(async () => click(items[0]));
  assert.deepEqual(calls, ['end']);
  await render('simple', true);
  audioClipboard.set('/media/story.wav');
  imageClipboard.set('/media/cover.png');
  for (const label of ['Coller l’audio ici', 'Coller l’image ici']) {
    await openMenu();
    assert.notEqual(document.body.querySelector('.ctx-menu').firstChild.getAttribute('class'), 'ctx-sep');
    const item = document.body.querySelectorAll('.ctx-item').find(button => button.textContent === label);
    assert.ok(item, label);
    await act(async () => click(item));
  }
  const saved = store.readProject();
  assert.equal(saved.rootImage, '/media/cover.png');
  assert.deepEqual(saved.rootEntries.map(entry => entry.audio), ['/media/story.wav']);
});
