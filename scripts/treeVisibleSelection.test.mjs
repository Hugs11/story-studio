import test from 'node:test';
import assert from 'node:assert/strict';
import React, { act, useState } from 'react';
import react from '@vitejs/plugin-react';
import { createServer } from './viteTestServer.mjs';
import { installMountedDom } from './treeMountedDom.mjs';

const red = '#e24b4a';
const project = {
  rootEntries: [
    { id: 'a', type: 'story', name: 'Petit A', treeColor: red },
    { id: 'b', type: 'story', name: 'B' },
    { id: 'c', type: 'story', name: 'Petit C', treeColor: red },
    { id: 'folder', type: 'menu', name: 'Folder D', children: [
      { id: 'hidden', type: 'story', name: 'Other' },
      { id: 'child', type: 'story', name: 'Petit D', treeColor: red },
    ] },
    { id: 'e', type: 'story', name: 'E' },
  ],
};

test('tree selection follows displayed rows', async (t) => {
  const dom = installMountedDom();
  dom.document.oninput = null;
  const createElement = dom.document.createElement.bind(dom.document);
  dom.document.createElement = name => {
    const element = createElement(name);
    if (name === 'input') element.select = () => {};
    return element;
  };
  const { createRoot } = await import('react-dom/client');
  const server = await createServer({
    configFile: false, plugins: [react()],
    server: { middlewareMode: true, hmr: false, ws: false, watch: null },
  });
  const host = dom.document.createElement('div');
  const root = createRoot(host);
  t.after(async () => {
    await act(async () => root.unmount());
    await server.close();
    dom.restore();
  });
  const load = path => server.ssrLoadModule('/src/' + path);
  (await load('i18n/index.js')).initializeI18n('fr');
  const { buildProjectIndex } = await load('store/projectModel/index.js');
  const { TreePanel } = await load('components/TreePanel/TreePanel.jsx');
  const projectIndex = buildProjectIndex(project);
  let selection;
  const deletions = [];
  function Panel() {
    const [selectedId, onSelect] = useState('root');
    const [selectedIds, onSelectionChange] = useState(new Set(['root']));
    selection = selectedIds;
    return React.createElement(TreePanel, {
      project, projectIndex, projectType: 'pack', treeSearchFocusTrigger: 1,
      selectedId, selectedIds, onSelect, onSelectionChange,
      onBulkDeleteItems: ids => deletions.push(ids),
    });
  }
  const row = id => host.querySelectorAll('.tree-item').find(n => n.getAttribute('data-tree-node-id') === id);
  const send = (node, type, props = {}) => act(async () => {
    node.dispatchEvent({ type, button: 0, bubbles: true, preventDefault() {}, stopPropagation() {}, ...props });
  });
  const select = (id, shiftKey = false) => send(row(id), 'click', { shiftKey });
  const key = (key, shiftKey = false) => send(host.querySelector('.tree'), 'keydown', { key, code: key, shiftKey });
  const collapse = () => send(row('folder').querySelector('.tree-chevron'), 'click');
  const filterRed = () => send(host.querySelector('.node-color-filter-chip'), 'click');
  t.beforeEach(async ctx => {
    await act(async () => root.render(React.createElement(Panel, { key: ctx.name })));
  });

  await t.test('shift-click skips nonmatching names', async () => {
    const input = host.querySelector('input');
    input.value = 'petit';
    await send(input, 'input');
    assert.equal(row('b'), undefined);
    await select('a');
    await select('c', true);
    assert.deepEqual(selection, new Set(['a', 'c']));
    await key('Delete');
    assert.deepEqual(deletions.pop(), ['a', 'c']);
  });

  await t.test('color filtering reveals matching children and their parents', async () => {
    await collapse();
    await filterRed();
    assert.ok(row('child'));
    assert.equal(row('hidden'), undefined);
    await select('child');
    await select('a', true);
    assert.deepEqual(selection, new Set(['a', 'c', 'child']));
    await key('Delete');
    assert.deepEqual(deletions.pop(), ['a', 'c', 'child']);
    await select('a');
    await key('ArrowDown');
    assert.deepEqual(selection, new Set(['c']));
  });

  await t.test('shift-arrows skip path-only folders', async () => {
    const input = host.querySelector('input');
    input.value = 'petit';
    await send(input, 'input');
    await select('c');
    await key('ArrowDown', true);
    assert.deepEqual(selection, new Set(['c', 'child']));
    await key('Delete');
    assert.deepEqual(deletions.pop(), ['c', 'child']);
  });

  await t.test('explicit folder endpoints stay selected', async () => {
    await filterRed();
    await select('c');
    await select('folder', true);
    assert.deepEqual(selection, new Set(['c', 'folder']));
    await select('c');
    await send(row('folder'), 'click', { ctrlKey: true });
    assert.deepEqual(selection, new Set(['c', 'folder']));
    await select('folder');
    assert.deepEqual(selection, new Set(['folder']));
    await select('child', true);
    assert.deepEqual(selection, new Set(['folder', 'child']));
  });

  await t.test('unfiltered ranges include expanded folders', async () => {
    await select('c');
    await select('child', true);
    assert.deepEqual(selection, new Set(['c', 'folder', 'hidden', 'child']));
  });

  await t.test('ranges include matching folders', async () => {
    const input = host.querySelector('input');
    input.value = 'd';
    await send(input, 'input');
    await select('root');
    await select('child', true);
    assert.deepEqual(selection, new Set(['root', 'folder', 'child']));
  });

  for (const [arrow, collapsedTarget, filteredTarget] of [
    ['ArrowUp', 'folder', 'a'],
    ['ArrowDown', 'e', 'c'],
  ]) {
    await t.test(arrow + ' from a collapsed child', async () => {
      await select('child');
      await collapse();
      await key(arrow);
      assert.deepEqual(selection, new Set([collapsedTarget]));
    });

    await t.test(arrow + ' from a filtered story', async () => {
      await select('b');
      await filterRed();
      await key(arrow);
      assert.deepEqual(selection, new Set([filteredTarget]));
    });
  }

  await t.test('a hidden anchor starts a new range', async () => {
    await select('b');
    await filterRed();
    await select('c', true);
    assert.deepEqual(selection, new Set(['c']));
    await select('a', true);
    assert.deepEqual(selection, new Set(['a', 'c']));
  });

  await t.test('arrows skip collapsed children', async () => {
    await collapse();
    assert.equal(row('child'), undefined);
    await select('folder');
    await key('ArrowDown');
    assert.deepEqual(selection, new Set(['e']));
    await key('ArrowUp', true);
    assert.deepEqual(selection, new Set(['folder', 'e']));
    await key('Delete');
    assert.deepEqual(deletions.pop(), ['folder', 'e']);
  });
});
