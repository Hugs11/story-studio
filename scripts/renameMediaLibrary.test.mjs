import test from 'node:test';
import assert from 'node:assert/strict';
import { register, registerHooks } from 'node:module';
import { runner } from './reactHookDriver.mjs';
register('./nodeSourceResolver.mjs', import.meta.url);
registerHooks({ resolve(specifier, context, next) {
  if (specifier === '@tauri-apps/api/core') return { url: 'data:text/javascript,export const invoke = (...args) => globalThis.renameTestInvoke(...args); export const convertFileSrc = p => p;', shortCircuit: true };
  return next(specifier, context);
} });
const { useProjectStore } = await import('../src/store/projectStore.js');
const { useMediaLibraryPaths } = await import('../src/hooks/useMediaLibraryPaths.js');
const { audioClipboard, imageClipboard } = await import('../src/store/fieldClipboard.js');
const { pathKey } = await import('../src/utils/fileUtils.js');
const recipeFixture = JSON.parse((await import('node:fs')).readFileSync(new URL('./fixtures/audio-recipe-v1.json', import.meta.url), 'utf8'));

const renameSession = () => ({
  readRecovery: () => null,
  isSavingRef: { current: false },
  autoSavePathRef: { current: null },
  autoSaveSnapshotRef: { current: null },
  acquireRenameSlot: async () => () => {},
});

test('rename sends field, library and recipe companions to native refusal without publishing', async () => {
  const path = 'C:/media/rec.flac';
  const field = 'C:/media/rec.original.flac';
  const libraryOnly = 'C:/media/rec.original-2.flac';
  const recipeSource = 'C:/media/.story-studio-audio-edits/rec.flac.original.mp3';
  const error = { code: 'FILES_MEDIA_RENAME_COMPANION_USED' };
  const calls = [];
  globalThis.renameTestInvoke = async (command, args) => {
    calls.push(command);
    if (command === 'rename_media_file') {
      for (const companion of [field, libraryOnly, recipeSource]) {
        assert.ok(args.relatedPaths.some((entry) => pathKey(entry) === pathKey(companion)), companion);
      }
      throw error;
    }
  };
  try {
    const hook = runner(() => {
      const store = useProjectStore();
      return { store, library: useMediaLibraryPaths({ ...renameSession(), store, sdStore: { jobs: [] }, xttsStore: { jobs: [] }, workspaceDirRef: { current: 'C:/media' } }) };
    });
    let { store, library } = hook.render();
    store.syncProjectWithoutHistory({ ...store.readProject(), rootAudio: field });
    const recipe = structuredClone(recipeFixture);
    recipe.sources[0].path = recipeSource;
    store.setAudioRecipes({ [path]: recipe });
    library.addPathsToMediaLibrary([path, libraryOnly]);
    ({ store, library } = hook.render());
    const before = [store.readProject(), store.readAudioRecipes(), store.readHistoryMark(), library.mediaLibraryPathsRef.current];
    await assert.rejects(library.handleRenameMedia(path, 'histoire'), error);
    assert.deepEqual(calls, ['validate_media_rename_name', 'rename_media_file']);
    [store.readProject(), store.readAudioRecipes(), store.readHistoryMark(), library.mediaLibraryPathsRef.current]
      .forEach((value, index) => assert.equal(value, before[index]));
  } finally {
    delete globalThis.renameTestInvoke;
  }
});

test('library rename integration updates jobs, clipboard, tags and the synchronous library ref', async () => {
  const path = 'C:/media/rec_0779.flac';
  const next = 'C:/media/histoire.flac';
  const calls = [];
  globalThis.renameTestInvoke = async (command, args) => { calls.push({ command, args }); return next; };
  const sdStore = { jobs: [{ id: 'image', resultPaths: [path] }], updateJob(id, fields) { Object.assign(this.jobs.find((job) => job.id === id), fields); } };
  const xttsStore = { jobs: [{ id: 'voice', resultPath: path }], updateJob: sdStore.updateJob };
  const hook = runner(() => {
    const store = useProjectStore();
    return { store, library: useMediaLibraryPaths({ ...renameSession(), store, sdStore, xttsStore, workspaceDirRef: { current: 'C:/media' } }) };
  });
  let { store, library } = hook.render();
  store.syncProjectWithoutHistory({ ...store.readProject(), rootAudio: path });
  store.setMediaTags({ [path]: ['voix'] });
  library.addPathsToMediaLibrary([path]);
  audioClipboard.set(path, { mode: 'cut', source: { field: 'rootAudio' } });
  imageClipboard.set(path);
  ({ store, library } = hook.render());
  await library.handleRenameMedia(path, 'histoire');
  assert.equal(calls.length, 2);
  assert.equal(calls[0].command, 'validate_media_rename_name');
  assert.deepEqual(calls[0].args, { path, name: 'histoire' });
  assert.equal(calls[1].command, 'rename_media_file');
  assert.equal(calls[1].args.path, path);
  assert.equal(calls[1].args.name, 'histoire');
  assert.ok(calls[1].args.relatedPaths.some((entry) => pathKey(entry) === pathKey(path)));
  assert.deepEqual(library.mediaLibraryPathsRef.current, [next]);
  assert.equal(pathKey(store.readProject().rootAudio), pathKey(next));
  assert.deepEqual(store.readMediaTags(), { [next]: ['voix'] });
  assert.deepEqual(sdStore.jobs[0].resultPaths, [next]);
  assert.equal(xttsStore.jobs[0].resultPath, next);
  assert.equal(audioClipboard.get(), next);
  assert.equal(audioClipboard.getEntry().mode, 'cut');
  assert.equal(imageClipboard.get(), next);
  audioClipboard.clear();
  imageClipboard.clear();
  delete globalThis.renameTestInvoke;
});
