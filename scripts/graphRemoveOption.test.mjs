import test from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { mountSurface } from './chromeBench.mjs';
import { action, sampleView } from './advancedViewFixtures.mjs';
import { buildGraphIndex } from '../src/store/advancedGraphView/graphViewModel.js';

const { RemoveOptionDialog } = await import('../src/components/AdvancedWorkspace/RemoveOptionDialog.jsx');

function Title({ onDialog, ...props }) {
  const dialog = RemoveOptionDialog(props);
  onDialog(dialog.props);
  return dialog.props.title;
}

test('choice removal shows the list number and sends the original ordinal', () => {
  const list = action('menu', ['a', 'b', 'c']);
  const index = buildGraphIndex({ ...sampleView(), actions: [list], edges: [] });
  for (const ordinal of [0, 2]) {
    let removed;
    let dialog;
    const { html } = mountSurface(createElement(Title, {
      onDialog: props => { dialog = props; },
      index, actionPath: list.path, ordinal, onConfirm: gesture => { removed = gesture; },
    }));
    assert.equal(html, `Retirer le choix ${ordinal + 1}`);
    dialog.onConfirm();
    assert.equal(removed.ordinal, ordinal);
  }
});
