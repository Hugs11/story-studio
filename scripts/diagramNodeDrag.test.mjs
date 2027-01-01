import test from 'node:test';
import assert from 'node:assert/strict';
import { runner } from './reactHookDriver.mjs';
import './tauriDiskHarness.mjs';

const { useDiagramNodeDrag } = await import('../src/components/diagram/diagram/useDiagramNodeDrag.js');
const { useProjectStore } = await import('../src/store/projectStore.js');
const { buildProjectIndex, normalizeProjectData } = await import('../src/store/projectModel.js');
const { MAX_MENU_DEPTH } = await import('../src/store/projectModel/menuDepth.js');

function drop(ids, active, target = 'menu') {
  const story = id => ({ id, type: 'story', name: id });
  const state = runner(useProjectStore);
  let children = [];
  for (let level = MAX_MENU_DEPTH; level > 0; level--) {
    children = [{ id: 'deep-' + level, type: 'menu', children }];
  }
  state.render().loadProject(normalizeProjectData({ projectType: 'pack', rootEntries: [
    { id: 'menu', type: 'menu', children: [story('a'), story('b')] },
    story('c'), story('d'), ...children,
  ] }));
  const { project, moveItemToMenu } = state.render();
  const index = buildProjectIndex(project);
  let scans = 0;
  const projectIndex = { ...index, get flatEntries() { scans++; return index.flatEntries; } };
  const selectedIds = new Set(ids);
  const drag = runner(() => useDiagramNodeDrag({ project, projectIndex, selectedIds, onMoveToMenu: moveItemToMenu }));
  const events = new EventTarget();
  window.addEventListener = events.addEventListener.bind(events);
  window.removeEventListener = events.removeEventListener.bind(events);
  globalThis.document = { elementFromPoint: () => ({ closest: () => ({ getAttribute: () => target }) }) };
  const pointer = (type, clientX) => Object.assign(new Event(type), { button: 0, pointerId: 1, clientX, clientY: 0 });
  try {
    drag.render().handleDragPointerDown(pointer('pointerdown', 0), active);
    drag.render();
    drag.flush();
    events.dispatchEvent(pointer('pointermove', 50));
    const { dragOverContainerId, dragBlockedReason } = drag.render();
    drag.flush();
    events.dispatchEvent(pointer('pointermove', 60));
    events.dispatchEvent(pointer('pointerup', 60));
    return { state, project, dragOverContainerId, dragBlockedReason, scans };
  } finally {
    drag.unmount();
    delete globalThis.document;
  }
}

test('moving within a target scans the project once', () => {
  assert.equal(drop(['a', 'c'], 'c').scans, 1);
});

for (const target of ['deep-1', 'deep-2']) {
  test(`diagram drop on ${target} warns only for a descendant`, () => {
    const { state, project } = drop(['deep-1'], 'deep-1', target);
    const store = state.render();
    assert.equal(store.project, project);
    assert.equal(store.canUndo, false);
    if (target === 'deep-1') return assert.equal(store.mutationError, null);
    assert.equal(store.mutationError?.code, 'menu_cycle');
    assert.equal(store.mutationError.titleRef.key, 'tree:depth.cycle.title');
    assert.equal(store.mutationError.messageRef.key, 'tree:depth.cycle.message');
  });
}

for (const [label, ids, active, target, reason, notice = reason] of [
  ['selected subtree already in place', ['menu', 'a'], 'menu', 'root', null],
  ['child dragged onto its selected parent', ['menu', 'a'], 'a', 'menu', 'menu_cycle', null],
  ['folder dragged onto another selected folder', ['menu', 'deep-1'], 'deep-1', 'menu', 'menu_cycle'],
  ['selected folder dragged onto itself', ['menu', 'c'], 'menu', 'menu', 'menu_cycle', null],
  ['stationary story with a deep folder', ['a', 'deep-1'], 'a', 'menu', 'VALIDATION_MENU_DEPTH_LIMIT'],
  ['movable story with a deep folder', ['c', 'deep-1'], 'c', 'menu', 'VALIDATION_MENU_DEPTH_LIMIT'],
  ['movable story with a cycle', ['c', 'menu'], 'c', 'menu', 'menu_cycle'],
  ['first refusal in project order', ['deep-1', 'c', 'menu'], 'c', 'menu', 'menu_cycle'],
]) {
  test(label, () => {
    const { state, project, dragOverContainerId, dragBlockedReason } = drop(ids, active, target);
    assert.equal(dragOverContainerId, reason ? target : undefined);
    assert.equal(dragBlockedReason, reason);
    assert.equal(state.render().mutationError?.code ?? null, notice);
    assert.equal(state.render().project, project);
    assert.equal(state.render().canUndo, false);
  });
}

test('mixed root drop leaves existing siblings in place', () => {
  const { state, project, dragOverContainerId, dragBlockedReason } = drop(['c', 'b', 'a'], 'c', 'root');
  assert.equal(dragOverContainerId, null);
  assert.equal(dragBlockedReason, null);
  const store = state.render();
  assert.deepEqual(store.project.rootEntries.map(e => e.id), ['menu', 'c', 'd', 'deep-1', 'a', 'b']);
  store.undo();
  assert.deepEqual(state.render().project, project);
  assert.equal(state.render().canUndo, false);
});

for (const active of ['c', 'a']) {
  test(`mixed drop from ${active} preserves order and undoes once`, () => {
    const { state, project } = drop(['a', 'd', 'c'], active);
    const store = state.render();
    assert.deepEqual(store.project.rootEntries[0].children.map(e => e.id), ['a', 'b', 'c', 'd']);
    store.undo();
    assert.deepEqual(state.render().project, project);
    assert.equal(state.render().canUndo, false);
  });
}

for (const [label, ids, active, target] of [
  ['same folder', ['a', 'b'], 'a', 'menu'],
  ['cycle', ['menu', 'c'], 'c', 'menu'],
  ['missing target', ['a', 'c'], 'c', 'missing'],
]) {
  test(`${label} leaves the project and history untouched`, () => {
    const { state, project } = drop(ids, active, target);
    assert.equal(state.render().project, project);
    assert.equal(state.render().canUndo, false);
  });
}
