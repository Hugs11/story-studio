import test from 'node:test';
import assert from 'node:assert/strict';
import { register, registerHooks } from 'node:module';
import './chromeBench.mjs';
import { runner } from './reactHookDriver.mjs';
import { openNotebook, closeNotebook } from './chromeBenchJsx.mjs';
import { sampleView } from './advancedViewFixtures.mjs';
import { buildGraphIndex } from '../src/store/advancedGraphView/graphViewModel.js';

register('./nodeSourceResolver.mjs', import.meta.url);
const doubles = new Map([
  ['react-i18next', 'export const useTranslation = () => ({ i18n: { resolvedLanguage: "fr" } }), Trans = null;'],
  ['../AdvancedGraphCanvas/useAdvancedGraphView.js', 'export const useAdvancedGraphView = () => globalThis.graphView;'],
  ['../../store/MediaTransferContext.js', 'export const useMediaTransfer = () => ({ setGraphMediaTarget() {} });'],
  ['../../store/ProjectActionsContext.js', 'export const useProjectActions = () => ({});'],
  ['../../hooks/useAdvancedExamples.js', 'export const useAdvancedExamples = options => { globalThis.graphView.examples = options; return {}; };'],
  ['../../hooks/useAdvancedReadiness.js', 'export const useAdvancedReadiness = () => ({});'],
]);
registerHooks({
  resolve(specifier, context, next) {
    if (context.parentURL?.endsWith('/AdvancedWorkspace.jsx') && doubles.has(specifier)) {
      return { url: 'data:text/javascript,' + encodeURIComponent(doubles.get(specifier)), shortCircuit: true };
    }
    return next(specifier, context);
  },
});

const { AdvancedWorkspace } = await import('../src/components/AdvancedWorkspace/AdvancedWorkspace.jsx');

const { readGraphClipboard, writeGraphClipboard, clearGraphClipboard } = await import('../src/store/advancedAuthoring/graphClipboard.js');

function workspace(t, authoring = {}) {
  const previous = globalThis.window;
  globalThis.window = new EventTarget();
  t.after(() => {
    app.unmount();
    globalThis.window = previous;
    delete globalThis.graphView;
  });
  const view = sampleView();
  const index = buildGraphIndex(view);
  const inspected = index.byPath.get(view.stages[0].path);
  globalThis.graphView = {
    status: 'ready', view, index, inspected, noteSelection() {},
    selection: { stages: [inspected.path], actions: [] },
  };
  const app = runner(() => AdvancedWorkspace({ authoring, project: {} }));
  function render() {
    const elements = openNotebook();
    app.render();
    for (const { props } of elements.filter(({ type }) => type?.name === 'SortablePanelItem')) {
      props.children({});
    }
    return closeNotebook();
  }
  const initial = render();
  app.flush();
  return { initial, render, inspected, examples: globalThis.graphView.examples };
}

test('entry removal stops before confirmation from every surface', (t) => {
  const { initial, render, inspected } = workspace(t);
  function checkBlocked() {
    const elements = render();
    assert.equal(elements.some(({ type }) => type?.name === 'DeleteNodeDialog'), false);
    const toast = elements.find(({ props }) => props.visible && /Écran d’entrée/.test(props.title));
    assert.ok(toast);
    toast.props.onClose();
  }
  initial.find(({ type }) => type?.name === 'StageEditor').props.onDelete();
  checkBlocked();
  window.dispatchEvent(Object.assign(new Event('keydown'), { key: 'Delete', code: 'Delete' }));
  checkBlocked();
  initial.find(({ props }) => props.onNodeContextMenu).props.onNodeContextMenu({ path: inspected.path });
  const menu = render().find(({ type }) => type?.name === 'ContextMenu');
  menu.props.actions.find(action => action.danger).fn();
  checkBlocked();
});

test('cutting the entry preserves the clipboard and shows the removal warning', (t) => {
  const gestures = [];
  const { render } = workspace(t, {
    runGesture: async gesture => { gestures.push(gesture); return { status: 'refused' }; },
  });
  const previous = writeGraphClipboard({ stages: [{ uuid: 'previous' }] });
  t.after(clearGraphClipboard);
  window.dispatchEvent(Object.assign(new Event('keydown'), { key: 'x', code: 'KeyX', ctrlKey: true }));
  assert.equal(readGraphClipboard(), previous);
  assert.deepEqual(gestures, []);
  assert.ok(render().some(({ props }) => props.visible && /Écran d’entrée/.test(props.title)));
});

test('the workspace forwards the silent refusal code for example audio', async (t) => {
  let received;
  const { examples } = workspace(t, {
    runGestureFor: async (name, build, options) => {
      received = options;
      return { status: 'refused' };
    },
  });
  await examples.onAssignMedia('missing', 'audio', '/voice.wav', { silentRefusalCode: 'UNKNOWN_NODE' });
  assert.equal(received.silentRefusalCode, 'UNKNOWN_NODE');
});
