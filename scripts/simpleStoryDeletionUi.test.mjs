import test from 'node:test';
import assert from 'node:assert/strict';
import { act, createElement as h, useState } from 'react';
import { createRoot } from 'react-dom/client';
import react from '@vitejs/plugin-react';
import { createServer } from './viteTestServer.mjs';
import { installMountedDom } from './treeMountedDom.mjs';

test('simple story has no delete controls or shortcut', async (t) => {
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
  const { MultiEditor } = await load('components/editors/MultiEditor.jsx');
  const { StoryEditor } = await load('components/editors/StoryEditor.jsx');
  const { ErrorDialogProvider } = await load('components/common/Dialog.jsx');
  const story = { id: 's', type: 'story', name: 'Story' };
  const project = { projectType: 'simple', rootEntries: [story] };
  const deleted = [];
  const actions = { onBulkDeleteItems: ids => deleted.push(...ids) };
  function Diagram() {
    const [selectedIds, setSelection] = useState(new Set(['root']));
    const [selectedId, select] = useState('root');
    return h(ProjectActionsContext.Provider, { value: actions },
      h(CompleteDiagramTree, { project, projectIndex: buildProjectIndex(project),
        selectedId, selectedIds, onSelectNode: select, onSelectionChange: setSelection }));
  }
  await act(async () => root.render(h(Diagram)));
  const node = host.querySelector('.fd-complete-node--story');
  for (const ctrlKey of [true, false]) {
    await act(async () => node.dispatchEvent({ type: 'click', button: 0, ctrlKey }));
    await act(async () => document.dispatchEvent({ type: 'keydown', key: 'Delete', code: 'Delete',
      preventDefault() {} }));
  }
  await act(async () => node.dispatchEvent({ type: 'contextmenu', clientX: 5, clientY: 5,
    preventDefault() {}, stopPropagation() { this.cancelBubble = true; } }));
  const menu = document.body.querySelectorAll('.ctx-item').map(item => item.textContent);
  await act(async () => root.render(h(ErrorDialogProvider, null,
    h(ProjectActionsContext.Provider, { value: actions },
      h(StoryEditor, { node: story, project, allStories: [story] })))));
  const button = host.textContent.includes('Supprimer cette histoire');
  await act(async () => root.render(h(MultiEditor, { project, selectedIds: new Set(['root', 's']),
    projectIndex: buildProjectIndex(project), allMenus: [], allStories: [story] })));
  const multi = host.textContent.includes('Supprimer la sélection');
  assert.deepEqual({ deleted, button, multi, menu: menu.some(label => label.includes('Supprimer')) },
  { deleted: [], menu: false, button: false, multi: false });
});
