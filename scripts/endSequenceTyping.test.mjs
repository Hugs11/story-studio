import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { mountSurface } from './chromeBench.mjs';
import './tauriDiskHarness.mjs';

const { ErrorDialogProvider } = await import('../src/components/common/Dialog.jsx');
const { EndSequenceEditor } = await import('../src/components/editors/story/EndSequenceEditor.jsx');
const { runner } = await import('./reactHookDriver.mjs');
const { useProjectStore } = await import('../src/store/projectStore.js');
const { useProjectMutations } = await import('../src/hooks/useProjectMutations.js');
const { normalizeProjectData } = await import('../src/store/projectModel.js');

test('each sequence and home step name takes one undo', () => {
  const state = runner(() => {
    const store = useProjectStore();
    return { store, ...useProjectMutations({ store }) };
  });
  const step = id => ({ id, name: id });
  state.render().store.loadProject(normalizeProjectData({ projectType: 'pack', rootEntries: [{
    id: 'story', type: 'story', afterPlaybackSequence: [step('a'), step('b')], afterPlaybackHomeStep: step('home'),
  }] }));
  state.render().store.setSelectedId('story');
  const snapshots = [];
  for (const [index, name] of ['One', 'Two', 'Home'].entries()) {
    snapshots.push(state.render().store.project);
    for (let length = 1; length <= name.length; length++) {
      const { store, handleUpdateItem } = state.render();
      const node = store.project.rootEntries[0];
      const { elements } = mountSurface(React.createElement(ErrorDialogProvider, null, React.createElement(EndSequenceEditor, {
        node, steps: node.afterPlaybackSequence, homeStep: node.afterPlaybackHomeStep,
        allMenus: [], allStories: [node], onUpdate: handleUpdateItem,
      })));
      const inputs = elements.filter(e => e.props.className?.includes('sequence-step-name'));
      inputs[index].props.onChange({ target: { value: name.slice(0, length) } });
    }
    const story = state.render().store.project.rootEntries[0];
    assert.equal([...story.afterPlaybackSequence, story.afterPlaybackHomeStep][index].name, name);
  }
  for (const snapshot of snapshots.reverse()) {
    state.render().store.undo();
    assert.deepEqual(state.render().store.project, snapshot);
  }
  assert.equal(state.render().store.canUndo, false);
});
