import test from 'node:test';
import assert from 'node:assert/strict';
import { runner } from './reactHookDriver.mjs';
import './tauriDiskHarness.mjs';

const { useTreeDnd } = await import('../src/components/TreePanel/useTreeDnd.js');
const { useProjectStore } = await import('../src/store/projectStore.js');
const { buildProjectIndex, normalizeProjectData } = await import('../src/store/projectModel.js');

for (const [source, target, selection, warns] of [
  ['parent', 'parent', ['parent'], false],
  ['parent', 'child', ['parent'], true],
  ['parent', 'inner', ['parent'], false],
  ['parent', 'outside', ['parent'], false],
  ['story', 'parent', ['parent', 'story'], true],
  ['folder', 'parent', ['parent', 'folder'], true],
  ['folder', 'folder', ['parent', 'folder'], false],
]) {
  test(`tree drop from ${source} to ${target}`, () => {
    const state = runner(useProjectStore);
    state.render().loadProject(normalizeProjectData({ projectType: 'pack', rootEntries: [
      { id: 'parent', type: 'menu', children: [
        { id: 'child', type: 'menu', children: [] },
        { id: 'inner', type: 'story', name: 'Inner' },
      ] },
      { id: 'story', type: 'story', name: 'Story' },
      { id: 'folder', type: 'menu', children: [] },
    ] }));
    const { project, moveItemToMenu } = state.render();
    const projectIndex = buildProjectIndex(project);
    const drag = runner(() => useTreeDnd({
      project, projectIndex, selectedIds: new Set(selection), flatNodes: projectIndex.flatEntries,
      getEntry: id => projectIndex.entryById.get(id),
      getParentId: id => projectIndex.parentMenuById.get(id),
      onMoveToMenu: moveItemToMenu,
    }));
    const rect = { top: 100, bottom: 132, left: 0, right: 200, width: 200, height: 32 };
    const active = { id: source, rect: { current: { translated: rect } } };
    const over = { id: target === 'outside' ? 'child' : target, rect, data: { current: {} } };
    drag.render().handleDragStart({ active });
    const hits = drag.render().collisionDetection({
      pointerCoordinates: { x: target === 'outside' ? 250 : 60, y: 116 },
      collisionRect: rect, droppableContainers: [over], droppableRects: new Map([[over.id, rect]]),
    });
    assert.equal(hits[0].id, over.id);
    drag.render().handleDragMove({ active, over });
    assert.equal(state.render().mutationError, null);
    drag.render().handleDragEnd({ active, over });
    const store = state.render();
    assert.equal(store.project, project);
    assert.equal(store.canUndo, false);
    if (!warns) return assert.equal(store.mutationError, null);
    assert.equal(store.mutationError?.code, 'menu_cycle');
    assert.equal(store.mutationError.titleRef.key, 'tree:depth.cycle.title');
    assert.equal(store.mutationError.messageRef.key, 'tree:depth.cycle.message');
  });
}
