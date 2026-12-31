import test from 'node:test';
import assert from 'node:assert/strict';
import { act, createElement as h } from 'react';
import { createRoot } from 'react-dom/client';
import react from '@vitejs/plugin-react';
import { createServer } from './viteTestServer.mjs';
import { installMountedDom, click } from './treeMountedDom.mjs';
import './tauriDiskHarness.mjs';

const { buildFocusProject } = await import('../src/components/diagram/fullDiagramFocus.js');
const { getCompleteNavigationEdges, getCompleteMetrics, END_NODE_ID } = await import('../src/components/diagram/flowDiagramLayout.js');
const { getStoryGroupId } = await import('../src/components/diagram/diagram/structurePresentation.js');
const { getStructureLevelLayout } = await import('../src/components/diagram/diagram/structureLevelLayout.js');

function edges(project, selectedId) {
  const visible = buildFocusProject(project, selectedId, END_NODE_ID);
  const layout = getStructureLevelLayout(visible, getCompleteMetrics(), {
    expandedStoryGroupIds: new Set([getStoryGroupId('menu')]),
  });
  return getCompleteNavigationEdges(visible, layout, project);
}

const rootEntries = [{ id: 'menu', type: 'menu', children: [
  { id: 'first', type: 'story' }, { id: 'second', type: 'story' },
] }];

test('focus hides auto-next without redirecting it', () => {
  const project = { projectType: 'pack', rootEntries, globalOptions: { autoNext: true } };
  const returns = id => edges(project, id).filter(e => e.from === 'first' && e.kind === 'return').map(e => e.to);
  assert.deepEqual(returns(null), ['second']);
  assert.deepEqual(returns('menu'), ['second']);
  assert.deepEqual(returns('first'), []);
});

test('focus hides the end node return to a hidden story', () => {
  const project = { projectType: 'pack', rootEntries, globalOptions: {}, nightModeAudio: 'end.mp3', nightModeReturn: 'story:second' };
  const targets = id => edges(project, id).filter(e => e.from === END_NODE_ID).map(e => e.to);
  assert.deepEqual(targets(null), ['second']);
  assert.deepEqual(targets('first'), []);
});

test('the Focus button hides the auto-next arrow', async t => {
  const dom = installMountedDom();
  window.innerWidth = 1200;
  window.innerHeight = 900;
  document.querySelector = selector => document.body.querySelector(selector);
  const server = await createServer({ configFile: false, plugins: [react()],
    server: { middlewareMode: true, hmr: false, ws: false, watch: null } });
  const host = document.createElement('div');
  const controlsHost = document.createElement('div');
  document.body.appendChild(controlsHost);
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
  const project = { projectType: 'pack', rootEntries, globalOptions: { autoNext: true } };
  await act(async () => root.render(h(ProjectActionsContext.Provider, { value: {} },
    h(CompleteDiagramTree, {
      controlsHost, project, projectIndex: buildProjectIndex(project), selectedId: 'first', selectedIds: new Set(['first']),
      expandedStoryGroupIds: new Set([getStoryGroupId('menu')]),
    }))));
  const returns = () => host.querySelectorAll('.fd-complete-line--return').length;
  assert.ok(returns() > 0);
  await act(async () => click(controlsHost.querySelectorAll('.fd-diagram-option')[1]));
  assert.equal(host.querySelectorAll('.fd-complete-node--story').length, 1);
  assert.equal(returns(), 0);
});
