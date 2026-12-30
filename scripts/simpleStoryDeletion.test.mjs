import test from 'node:test';
import assert from 'node:assert/strict';
import { runner } from './reactHookDriver.mjs';
import './tauriDiskHarness.mjs';

const { useProjectStore } = await import('../src/store/projectStore.js');

function mount(projectType) {
  let store;
  const app = runner(() => { store = useProjectStore(); });
  app.render();
  store.loadProject({ projectType, rootEntries: [
    { type: 'story', id: 'main', name: 'Story' },
    { type: 'menu', id: 'folder', children: [] },
    { type: 'story', id: 'extra', name: 'Extra' },
  ] });
  app.render();
  return store;
}

test('simple story deletion leaves history untouched', () => {
  const store = mount('simple');
  store.deleteItem('extra');
  store.deleteMenu('folder');
  const mark = store.readHistoryMark();
  store.deleteItem('main');
  store.bulkDeleteItems(['root', 'main']);
  assert.deepEqual(store.readProject().rootEntries.map(entry => entry.id), ['main']);
  assert.equal(store.readHistoryMark(), mark);
});

test('bulk deletion keeps only the primary simple story', () => {
  for (const type of ['pack', 'simple']) {
    const store = mount(type);
    store.bulkDeleteItems(['main', 'folder', 'extra']);
    assert.deepEqual(store.readProject().rootEntries.map(entry => entry.id), type === 'simple' ? ['main'] : []);
  }
});
