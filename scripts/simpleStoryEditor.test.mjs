import assert from 'node:assert/strict';
import test from 'node:test';
import { act, createElement as h } from 'react';
import { createRoot } from 'react-dom/client';
import react from '@vitejs/plugin-react';
import { createServer } from './viteTestServer.mjs';
import { installMountedDom } from './treeMountedDom.mjs';

test('simple story editor', async t => {
  const dom = installMountedDom();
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
  const { editorSelectionIds } = await load('store/projectModel.js');
  const { toggleDiagramSelection } = await load('components/diagram/diagram/diagramSelection.js');
  const { useProjectStore } = await load('store/projectStore.js');
  const { NodeEditorContent } = await load('components/editors/NodeEditorContent.jsx');
  const { ErrorDialogProvider } = await load('components/common/Dialog.jsx');
  const { ProjectActionsContext } = await load('store/ProjectActionsContext.js');
  let store;
  function Editor() {
    store = useProjectStore();
    if (store.project.projectType !== 'simple' || store.selectedId !== 'root') return null;
    return h(ErrorDialogProvider, null, h(ProjectActionsContext.Provider, { value: {} },
      h(NodeEditorContent, { node: store.getSelectedNode(), project: store.project, projectType: 'simple',
        onUpdateItem: (fields, id) => store.updateItem(id, fields) })));
  }
  await act(async () => root.render(h(Editor)));
  const rootEntries = [
    { type: 'menu', id: 'folder', children: [] },
    { type: 'story', id: 'main', controlSettings: { home: false } },
    { type: 'story', id: 'extra' },
  ];
  await act(async () => store.loadProject({ projectType: 'simple', rootEntries }));
  await t.test('pause updates the primary story and supports undo', async () => {
    const pause = () => host.querySelectorAll('button').find(b => b.getAttribute('aria-label') === 'Bouton Pause');
    assert.ok(pause());
    assert.equal(pause().getAttribute('aria-pressed'), 'true');
    await act(async () => pause().dispatchEvent({ type: 'click', button: 0 }));
    const controls = store.project.rootEntries[1].controlSettings;
    assert.equal(controls.pause, false);
    assert.equal(controls.home, false);
    await act(async () => { store.undo(); });
    assert.equal(pause().getAttribute('aria-pressed'), 'true');
  });
  await t.test('control-click on the story opens only the root editor', () => {
    for (const selectedId of ['root', 'extra']) {
      const { next } = toggleDiagramSelection({ id: 'main', selectedId, selectedIds: new Set([selectedId]) });
      assert.deepEqual([...editorSelectionIds(store.project, next)], ['root']);
    }
    const extras = new Set(['folder', 'extra']);
    assert.equal(editorSelectionIds(store.project, extras), extras);
  });
  await t.test('only the primary simple story selects root', async () => {
    for (const id of ['folder', 'extra', 'end-node', 'main']) {
      await act(async () => store.setSelectedId(id));
      assert.equal(store.selectedId, id === 'main' ? 'root' : id);
      assert.equal(store.selectionRef.current.id, store.selectedId);
    }
    await act(async () => store.loadProject({ projectType: 'pack', rootEntries }));
    await act(async () => store.setSelectedId('main'));
    assert.equal(store.selectedId, 'main');
  });
});

test('simple diagram selection and preview use the root editor', async t => {
  const dom = installMountedDom();
  const createElement = document.createElement.bind(document);
  document.createElement = name => {
    const element = createElement(name);
    element.closest = selector => {
      for (let node = element; node?.getAttribute; node = node.parentNode) {
        if (node.getAttribute('class')?.split(' ').includes(selector.slice(1))) return node;
      }
      return null;
    };
    return element;
  };
  window.innerWidth = 1600;
  document.body.classList = { remove() {} };
  window.innerHeight = 900;
  document.querySelector = selector => document.body.querySelector(selector);
  window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
  window.__TAURI_INTERNALS__ = { invoke: async () => null, transformCallback: () => 0 };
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
  const { useProjectStore } = await load('store/projectStore.js');
  const { buildProjectIndex } = await load('store/projectModel.js');
  const { WorkspaceView } = await load('workspace/WorkspaceView.jsx');
  const { useWorkspaceViewState } = await load('workspace/useWorkspaceViewState.js');
  const { ProjectActionsContext } = await load('store/ProjectActionsContext.js');
  const { ErrorDialogProvider } = await load('components/common/Dialog.jsx');
  let store, view;
  function App() {
    store = useProjectStore();
    view = useWorkspaceViewState();
    if (!store.project.projectType) return null;
    return h(ErrorDialogProvider, null, h(ProjectActionsContext.Provider, { value: { onSelect: store.setSelectedId } },
      h(WorkspaceView, { project: store.project, node: store.getSelectedNode(), selectedId: store.selectedId,
        workspaceViewState: { ...view, showDiagram: true, showTree: false },
        projectIndex: buildProjectIndex(store.project), allMenus: [], validationIssues: [] })));
  }
  await act(async () => root.render(h(App)));
  await act(async () => store.setProjectType('simple'));
  const story = () => host.querySelector('.fd-complete-node--story');
  function assertRoot() {
    assert.equal(store.selectedId, 'root');
    const selected = host.querySelectorAll('.fd-complete-node').filter(n => n.getAttribute('class').split(' ').includes('is-selected'));
    assert.equal(selected.length, 1);
    assert.ok(selected[0] === host.querySelector('.fd-complete-node--root'));
  }
  for (const ctrlKey of [false, true]) {
    await t.test(ctrlKey ? 'control-click selects only root' : 'click reopens settings', async () => {
      if (view.showSettings) await act(async () => view.toggleSettings());
      assert.equal(view.showSettings, false);
      await act(async () => story().dispatchEvent({ type: 'click', button: 0, ctrlKey }));
      assertRoot();
      assert.ok(host.querySelector('#root-simple-name'));
    });
  }
  await t.test('preview leaves settings closed', async () => {
    if (view.showSettings) await act(async () => view.toggleSettings());
    await act(async () => story().querySelector('.fd-complete-node-action--preview').dispatchEvent({
      type: 'click', button: 0, stopPropagation() { this.cancelBubble = true; },
    }));
    assertRoot();
    assert.equal(view.showSettings, false);
  });
});
