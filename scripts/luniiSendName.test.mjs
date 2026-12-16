// nom-lunii / fiche-premier-envoi: the name on the Lunii of a first editor send — default names, validity,
// and the pack sheet opened in « send » mode (`usePackGeneration`: request, apply, cancel).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { register } from 'node:module';
import { runner } from './reactHookDriver.mjs';
import { initialLuniiName, isDefaultStoryName, parseLuniiName } from '../src/store/luniiSendName.js';

// After the hook driver: `react` resolves to it. The source resolver adds the extensions Vite omits.
register('./nodeSourceResolver.mjs', import.meta.url);
const { METADATA_SAVE_CLOSED, METADATA_SAVE_KEPT } = await import('../src/store/packMetadataModel.js');
const { usePackGeneration } = await import('../src/hooks/usePackGeneration.js');
const { HISTORY_TYPE } = await import('../src/store/historyActions.js');

const catalogue = (language, namespace) => JSON.parse(readFileSync(new URL(`../src/locales/${language}/${namespace}.json`, import.meta.url), 'utf8'));

// The names the app writes or shows for want of a name, read from the language catalogues (not from the module).
const DEFAULT_KEYS = [
  ['catalogue', 'lunii.untitled'], ['catalogue', 'card.untitled'], ['common', 'titleBar.pack.fallback'],
  ['tree', 'story.title.fallback'], ['media', 'usage.label.untitledStory'], ['rust', 'LABEL_PROJECT_UNNAMED_PACK'],
  ['rust', 'GENERATION_AUDIO_UNTITLED_STORY_LABEL'], ['graph', 'creation.pack.defaultName'], ['home', 'project.saveName.untitled'],
  ['import', 'project.unnamed.label'], ['common', 'project.new.fallback'], ['common', 'project.unsaved.label'],
  ['common', 'status.story.fallback'], ['home', 'project.creation.storyName'],
];

test('every default name the app generates, in FR/EN/IT, opens an empty field', () => {
  for (const language of ['fr', 'en', 'it']) {
    for (const [namespace, key] of DEFAULT_KEYS) {
      const name = catalogue(language, namespace)[key];
      if (name === undefined) continue;
      assert.equal(isDefaultStoryName(name), true, `${language}/${namespace}:${key} « ${name} »`);
      assert.equal(initialLuniiName(` ${name.toUpperCase()} `), '', `${language}/${namespace}:${key} in another case`);
    }
  }
  for (const empty of [undefined, null, '', '   ']) assert.equal(initialLuniiName(empty), '');
});

test('a real name is offered trimmed; the field accepts any non-empty trimmed name, like the pack sheet', () => {
  assert.equal(initialLuniiName('  Le loup et la lune '), 'Le loup et la lune');
  assert.equal(isDefaultStoryName('Histoire sans titre du loup'), false);
  assert.equal(parseLuniiName('   '), null);
  assert.equal(parseLuniiName(''), null);
  assert.equal(parseLuniiName(' Le loup '), 'Le loup');
  // A typed default name is the author's choice: accepted.
  assert.equal(parseLuniiName('Mon histoire'), 'Mon histoire');
});

function generation(project) {
  const steps = [];
  const store = {
    project, savePath: '/p.mbah', workEpochRef: { current: 1 },
    readProject() { return this.project; },
    setProject(next, options) { steps.push(options?.action?.type); this.project = typeof next === 'function' ? next(this.project) : next; },
  };
  const hook = runner(() => usePackGeneration({
    store, renderQueue: { addJob: () => assert.fail('a send never generates') }, pathAudit: {}, pathAuditPending: false,
    workspaceDirRef: { current: '' }, mediaStorageRef: { current: null }, importedPackPendingMetaRef: { current: false },
    showErrorDialog: () => assert.fail('no error'), showChoiceDialog: () => assert.fail('no question'),
  }));
  return { hook, store, steps, sheet: () => hook.render().packMetadata };
}
const pending = Symbol('pending');
const state = promise => Promise.race([promise, new Promise(resolve => setImmediate(() => resolve(pending)))]);

test('fiche-premier-envoi: menus — the sheet opens in send mode, applies like « Appliquer » (one undoable step), then answers the send', async () => {
  for (const projectType of ['pack', 'simple']) {
    const { hook, store, steps, sheet: current } = generation({ projectType, projectName: 'Envoi C22', packMetadata: { title: 'Histoire sans titre', uuid: 'u' }, globalOptions: {} });
    let sheet = current();
    assert.equal(sheet.open, false);
    const answer = sheet.requestSend({ title: 'Histoire sans titre' });
    sheet = current();
    assert.equal(sheet.open, true);
    assert.deepEqual(sheet.send, { title: 'Histoire sans titre' });
    assert.equal(await state(answer), pending, 'the send waits for the sheet');
    // AppModals: the menus handler, called without generating.
    await sheet.completeSend({ title: 'Le loup', description: 'Une histoire', harmonizeLoudness: false },
      draft => hook.render().handleSavePackMetadata(draft, { generate: false }));
    assert.deepEqual(await answer, { title: 'Le loup', changed: true });
    assert.deepEqual(steps, [HISTORY_TYPE.PACK_SHEET]);
    assert.equal(store.project.packMetadata.title, 'Le loup');
    assert.equal(store.project.packMetadata.description, 'Une histoire');
    assert.equal(store.project.globalOptions.harmonizeLoudness, false);
    assert.equal(store.project.projectName, projectType === 'simple' ? 'Le loup' : 'Envoi C22');
    sheet = current();
    assert.equal(sheet.open, false);
    assert.equal(sheet.send, null);
    hook.unmount();
  }
});

test('fiche-premier-envoi: closing the sheet cancels the send and writes nothing', async () => {
  const project = { projectType: 'pack', projectName: 'Envoi', packMetadata: { title: 'Le loup' } };
  const { hook, store, steps, sheet: current } = generation(project);
  const answer = current().requestSend({ title: 'Le loup' });
  current().cancelSend();
  assert.equal(await answer, null);
  assert.deepEqual(steps, []);
  assert.equal(store.project, project);
  const sheet = current();
  assert.equal(sheet.open, false);
  assert.equal(sheet.send, null);
  hook.unmount();
});

test('fiche-premier-envoi: graph — a held request keeps the sheet open and the send waiting; an applied sheet says whether the project changed', async () => {
  const project = { authoringMode: 'advanced', packMetadata: {} };
  const { hook, store, sheet: current } = generation(project);
  const answer = current().requestSend({ title: 'Écran 1' });
  const kept = { result: METADATA_SAVE_KEPT, noticeRef: { key: 'tree:metadata.save.held' } };
  assert.equal(await current().completeSend({ title: 'Le loup' }, async () => kept), kept, 'the sheet shows the reason');
  assert.equal(await state(answer), pending);
  assert.equal(current().open, true);
  // The graph handler closes the sheet itself: that is not a cancellation.
  await current().completeSend({ title: '  Le loup ' }, async () => { current().close(); store.project = { ...project }; return { result: METADATA_SAVE_CLOSED }; });
  assert.deepEqual(await answer, { title: 'Le loup', changed: true });
  const again = current().requestSend({ title: 'Le loup' });
  await current().completeSend({ title: 'Le loup' }, async () => ({ result: METADATA_SAVE_CLOSED }));
  assert.deepEqual(await again, { title: 'Le loup', changed: false }, 'nothing changed: no save is needed');
  hook.unmount();
});
