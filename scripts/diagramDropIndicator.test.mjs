import test from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { mountSurface, elementByClass } from './chromeBench.mjs';
import './tauriDiskHarness.mjs';

const { FullDiagramNode } = await import('../src/components/diagram/FullDiagramNode.jsx');

for (const reason of ['menu_cycle', 'VALIDATION_MENU_DEPTH_LIMIT']) {
  test(`${reason} shows a refusal without a valid drop highlight`, () => {
    const { elements } = mountSurface(createElement(FullDiagramNode, {
      entry: { id: 'target', type: 'menu' }, draggingId: 'other', canAddStories: true,
      dragOverContainerId: 'target', dragBlockedReason: reason,
    }));
    assert.ok(elementByClass(elements, 'fd-complete-drop-indicator'));
    assert.equal(!!elementByClass(elements, 'is-drop-target'), false);
  });
}

test('stories show no drop hint without a target', () => {
  const { elements } = mountSurface(createElement(FullDiagramNode, {
    entry: { id: 'story', type: 'story' }, draggingId: 'menu', canAddStories: true,
  }));
  assert.equal(!!elementByClass(elements, 'is-drop-target'), false);
  assert.equal(!!elementByClass(elements, 'fd-complete-drop-indicator'), false);
});
