import test from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';
import { runner } from './reactHookDriver.mjs';
register('./nodeSourceResolver.mjs', import.meta.url);
const { useProjectStore } = await import('../src/store/projectStore.js');
const { renameMedia, canRenameMedia } = await import('../src/store/renameMedia.js');
const { createAdvancedProject } = await import('../src/store/projectModel/authoring.js');
const { createNativeTransport } = await import('../src/audio/nativeTransport.js');
const { pathKey } = await import('../src/utils/fileUtils.js');
const { walkProjectMediaReferences } = await import('../src/store/projectModel/index.js');
const hasPath = (store, path) => [...walkProjectMediaReferences(store.readProject())].some((ref) => pathKey(ref.path) === pathKey(path));
const old = 'C:/media/rec_0779.flac';
const next = 'C:/media/histoire maman partie 1.flac';
const recipe = JSON.parse((await import('node:fs')).readFileSync(new URL('./fixtures/audio-recipe-v1.json', import.meta.url), 'utf8'));
recipe.sources[0].path = old;

for (const advanced of [false, true]) {
  test(`disk rename follows current paths and both history stacks (${advanced ? 'graph' : 'tree'})`, async () => {
    const hook = runner(() => useProjectStore(), { doubleInvokeStateUpdaters: true });
    let store = hook.render();
    const project = advanced
      ? createAdvancedProject({ payload: '{"payloadVersion":1,"document":{"stageNodes":[],"actionNodes":[]},"context":{}}', mediaBindings: [{ assetRef: 'sound', path: old, status: 'resolved' }] })
      : { projectType: 'pack', rootAudio: old, rootEntries: [{ id: 's', type: 'story', name: 'récit', audio: old, itemAudio: old }] };
    store.loadProject(project);
    store = hook.render();
    // Put the path in a graph binding explicitly as well as in historical snapshots.
    if (advanced) store.syncProjectWithoutHistory({ ...store.readProject(), authoring: { ...store.readProject().authoring, mediaBindings: [{ assetRef: 'sound', path: old, status: 'resolved' }] } });
    store.updateProjectName('v1');
    store.updateProjectName('v2');
    store.undo();
    store.setAudioRecipes({ [old]: recipe });
    store.setMediaTags({ [old]: ['voix'] });
    store = hook.render();
    let library = [old];
    const calls = [];
    const mark = store.readHistoryMark();
    await renameMedia({ path: old, name: 'histoire maman partie 1', store,
      validateName: async () => { calls.push('validate'); },
      releaseAudio: async () => { calls.push('release'); },
      renameDisk: async () => {
        calls.push('disk');
        assert.ok(hasPath(store, old));
        assert.equal(store.readHistoryMark(), mark);
        return next;
      },
      readLibrary: () => library, publishLibrary: (paths) => { calls.push('publish'); library = paths; },
    });
    assert.deepEqual(calls, ['validate', 'release', 'disk', 'publish']);
    assert.deepEqual(library, [next]);
    assert.deepEqual(store.readMediaTags(), { [next]: ['voix'] });
    assert.equal(store.readAudioRecipes()[next].sources[0].path, next);
    assert.equal(store.isPristine(), false);
    assert.ok(hasPath(store, next));
    assert.ok(!hasPath(store, old));
    store.undo();
    assert.ok(!hasPath(store, old));
    assert.ok(hasPath(store, next));
    store.redo();
    store.redo();
    assert.equal(store.readProject().projectName, 'v2');
    assert.ok(!hasPath(store, old));
    assert.ok(hasPath(store, next));
  });
}

test('disk failure publishes nothing, including history, tags, recipes and library', async () => {
  const hook = runner(() => useProjectStore());
  const store = hook.render();
  store.syncProjectWithoutHistory({ ...store.readProject(), rootAudio: old });
  store.updateProjectName('edit');
  store.setMediaTags({ [old]: ['voix'] });
  store.setAudioRecipes({ [old]: recipe });
  const before = [store.readProject(), store.readHistoryMark(), store.readMediaTags(), store.readAudioRecipes()];
  await assert.rejects(renameMedia({ path: old, name: 'pris', store,
    releaseAudio: async () => {}, renameDisk: async () => { throw new Error('collision'); },
    readLibrary: () => { assert.fail('publication began'); }, publishLibrary: () => assert.fail('published'),
  }), /collision/);
  [store.readProject(), store.readHistoryMark(), store.readMediaTags(), store.readAudioRecipes()]
    .forEach((value, index) => assert.equal(value, before[index]));
});

test('native release waits for queued claims and unload acknowledgement, including paused sessions', async () => {
  const calls = [];
  let unblock;
  const transport = createNativeTransport({ listen: async () => () => {}, invoke: async (command) => {
    calls.push(command);
    if (command === 'audio_output_unload') await new Promise((resolve) => { unblock = resolve; });
    return {};
  } });
  await transport.claim('paused');
  let done = false;
  const released = transport.releaseAll().then(() => { done = true; });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(done, false);
  assert.deepEqual(calls, ['audio_output_claim', 'audio_output_unload']);
  unblock();
  await released;
  assert.equal(done, true);
});

test('rename eligibility excludes unbound, missing and virtual media', () => {
  for (const path of ['', 'blob:123', 'https://example.com/a.wav', 'inside/cover.png']) assert.equal(canRenameMedia({ exists: true, path }), false);
  assert.equal(canRenameMedia({ exists: false, path: old }), false);
  for (const path of [old, '/media/image.png', '\\\\server\\share\\image.png']) assert.equal(canRenameMedia({ exists: true, path }), true);
});

test('audio release failure prevents the disk command and every publication', async () => {
  await assert.rejects(renameMedia({ path: old, name: 'histoire', store: { workEpochRef: { current: 1 } },
    releaseAudio: async () => { throw new Error('unload failed'); },
    renameDisk: () => assert.fail('disk called'),
    readLibrary: () => assert.fail('publication began'), publishLibrary: () => assert.fail('published'),
  }), /unload failed/);
});

test('an unload failure remains retryable after the player forgets its token', async () => {
  let unloads = 0;
  const transport = createNativeTransport({ listen: async () => () => {}, invoke: async (command) => {
    if (command === 'audio_output_unload' && ++unloads === 1) throw new Error('unload failed');
    return {};
  } });
  transport.register('paused', { onEvicted: () => transport.forget('paused') });
  await transport.claim('paused');
  await assert.rejects(transport.releaseAll(), /unload failed/);
  await transport.releaseAll();
  assert.equal(unloads, 2);
});

test('a library-only rename marks pristine work modified without adding history', async () => {
  const hook = runner(() => useProjectStore());
  const store = hook.render();
  store.markPristine();
  assert.equal(store.isPristine(), true);
  const mark = store.readHistoryMark();
  await renameMedia({ path: old, name: 'histoire', store,
    releaseAudio: async () => {}, renameDisk: async () => next,
    readLibrary: () => [old], publishLibrary: () => {},
  });
  assert.equal(store.isPristine(), false);
  assert.equal(store.readHistoryMark().length, mark.length);
});

test('project switch during disk rename returns no success and publishes nothing in the new project', async () => {
  const hook = runner(() => useProjectStore());
  const store = hook.render();
  let newProject;
  const outcome = await renameMedia({ path: old, name: 'histoire', store,
    releaseAudio: async () => {},
    renameDisk: async () => {
      store.loadProject({ projectType: 'pack', projectName: 'other', rootEntries: [] });
      newProject = store.readProject();
      return next;
    },
    readLibrary: () => assert.fail('publication began'),
    publishLibrary: () => assert.fail('library published'),
    relocateJobs: () => assert.fail('jobs relocated'),
  });
  assert.equal(outcome, null);
  assert.equal(store.readProject(), newProject);
});

test('invalid names leave playback and disk untouched', async () => {
  const calls = [];
  await assert.rejects(renameMedia({ path: old, name: '.secret', store: { workEpochRef: { current: 1 } },
    validateName: async () => { calls.push('validate'); throw { code: 'FILES_MEDIA_RENAME_INVALID' }; },
    releaseAudio: () => assert.fail('playback interrupted'), renameDisk: () => assert.fail('disk called'),
  }), { code: 'FILES_MEDIA_RENAME_INVALID' });
  assert.deepEqual(calls, ['validate']);
});

test('opaque recipes refuse rename before validation, playback or disk', async () => {
  const hook = runner(() => useProjectStore());
  const store = hook.render();
  store.setAudioRecipes({ [old]: { version: 99, sources: [{ path: old }] } });
  const before = store.readAudioRecipes();
  await assert.rejects(renameMedia({ path: old, name: 'histoire', store,
    validateName: () => assert.fail('validation called'),
    releaseAudio: () => assert.fail('playback interrupted'), renameDisk: () => assert.fail('disk called'),
  }), { key: 'media:rename.opaqueRecipe' });
  assert.equal(store.readAudioRecipes(), before);
});
