import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { register } from 'node:module';
import { runner } from './reactHookDriver.mjs';

register('./nodeSourceResolver.mjs', import.meta.url);
const { useProjectStore } = await import('../src/store/projectStore.js');
import { fieldRecordingName, nextRecordedStoryName, recordingFilePart, titleRecordingName } from '../src/components/RecordModal/recordingNames.js';

test('the default story name takes the first free number in the whole tree', () => {
  assert.equal(nextRecordedStoryName({ rootEntries: [] }), 'Histoire enregistrée 1');
  assert.equal(nextRecordedStoryName({ rootEntries: [
    { type: 'story', name: 'histoire enregistrée 1 ' },
    { type: 'menu', name: 'Dossier', children: [{ type: 'story', name: 'Histoire enregistrée 2' }] },
    { type: 'story', name: 'Histoire enregistrée 4' },
  ] }), 'Histoire enregistrée 3');
});

test('a field recording takes the name of its story, folder or Stage', () => {
  const entry = 'Le loup';
  const cases = [
    ['Le loup', { levelLabel: { entry }, labelRef: { key: 'tree:story.narrative.label' } }],
    ['Le loup, titre', { levelLabel: { entry }, labelRef: { key: 'tree:story.selection.audio' } }],
    ['Le loup, titre', { levelLabel: { entry, kind: 'menu' }, labelRef: { key: 'tree:story.selection.audio' } }],
    ['Le loup, titre', { levelLabel: { role: 'root' }, labelRef: { key: 'tree:root.titleAudio.label' }, fallbackName: entry }],
    ['Le loup, fin', { levelLabel: { entry, step: '' }, labelRef: { key: 'tree:story.endAudio.local' } }],
    ['Le loup, Bravo !', { levelLabel: { entry, step: 'Bravo !?' } }],
    ['Le loup', { levelLabel: { stage: entry }, labelRef: { key: 'graph:media.audio.label' } }],
    ['Le loup', { elementName: entry, levelLabel: { entry: 'nom interne' }, labelRef: { key: 'tree:root.narrative.audio' } }],
    ['', { elementName: '', levelLabel: { entry: 'nom interne' } }],
    ['', { levelLabel: { entry: '' }, labelRef: { key: 'tree:story.selection.audio' } }],
  ];
  for (const [expected, field] of cases) assert.equal(fieldRecordingName(field), expected);
});

test('forbidden characters never reach the proposed file name', () => {
  assert.equal(recordingFilePart('Où est le loup ?'), 'Où est le loup');
  assert.equal(titleRecordingName('Où est le loup ?'), 'Où est le loup, titre');
  assert.equal(recordingFilePart('🐺', 'Histoire enregistrée 1'), 'Histoire enregistrée 1');
});

// Branchement de l'hôte : le titre part avec l'histoire, et seule « la suivante » garde la fenêtre ouverte.
test('the menu editor hands the title to the story and closes unless another one follows', () => {
  const app = readFileSync(new URL('../src/App.jsx', import.meta.url), 'utf8');
  assert.match(app, /store\.addStory\(plan\.menuId, plan\.audioPath, \{ name \}\);\s*\}\s*if \(!next\) modals\.close\('record'\);/);
  const modals = readFileSync(new URL('../src/components/AppModals.jsx', import.meta.url), 'utf8');
  assert.match(modals, /defaultStoryName=\{!graphProject && project\?\.projectType !== 'simple' \? nextRecordedStoryName\(project\) : undefined\}/);
});

test('chained stories stay in the first one’s folder, in order, each with its own undo', () => {
  const view = runner(() => useProjectStore());
  let store;
  const refresh = () => { view.flush(); store = view.render(); view.flush(); store = view.render(); };
  refresh();
  store.addMenu(null);
  refresh();
  const folder = () => store.project.rootEntries.find((entry) => entry.type === 'menu');
  const { id } = folder();
  // Même geste que l'hôte : dossier de l'élément sélectionné, titre saisi, puis nom libre suivant.
  const names = () => (folder().children ?? []).map((entry) => entry.name);
  store.addStory(id, '/w/Où est le loup.flac', { name: 'Où est le loup ?' });
  refresh();
  assert.equal(folder().children[0].id, store.selectedId, 'l’histoire posée est sélectionnée : la suivante vise le même dossier');
  store.addStory(id, '/w/a.flac', { name: nextRecordedStoryName(store.project) });
  refresh();
  store.addStory(id, '/w/b.flac', { name: nextRecordedStoryName(store.project) });
  refresh();
  assert.deepEqual(names(), ['Où est le loup ?', 'Histoire enregistrée 1', 'Histoire enregistrée 2']);
  store.undo();
  refresh();
  assert.deepEqual(names(), ['Où est le loup ?', 'Histoire enregistrée 1']);
  store.undo();
  refresh();
  assert.deepEqual(names(), ['Où est le loup ?']);
});
