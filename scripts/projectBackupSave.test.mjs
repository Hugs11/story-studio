import fs from 'node:fs/promises';
import nodePath from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { runner } from './reactHookDriver.mjs';
import { createDiskHarness } from './tauriDiskHarness.mjs';

const { useProjectStore } = await import('../src/store/projectStore.js');
const { useProjectLoading } = await import('../src/hooks/useProjectLoading.js');
const { useSaveProgress } = await import('../src/hooks/useSaveProgress.js');
const { useAutosave } = await import('../src/hooks/useAutosave.js');
const { askSaveBeforeLeave } = await import('../src/hooks/saveBeforeLeave.js');
const { isProjectBackupPath, loadProjectFromPath } = await import('../src/store/projectIO.js');

const { useMediaLibraryPaths } = await import('../src/hooks/useMediaLibraryPaths.js');
const { useAppDerivedState } = await import('../src/hooks/useAppDerivedState.js');

const noop = () => {};
const ref = current => ({ current });
const stamp = '2026-01-01T10-00-00-000Z.mbah';
const shared = 'old/sauvegardes/versions-securite';
const local = 'stories/.story-studio-backups';
const name = `Stories.v2--0123456789abcdef.${stamp}`;

async function open(t, folder, filename, edit = true) {
  const errors = [];
  const disk = await createDiskHarness({ commands: {
    validate_media_rename_name: noop,
    rename_media_file: async ({ path, name, publication }) => {
      const next = nodePath.join(nodePath.dirname(path), name + '.mp3');
      await fs.rename(path, next);
      if (publication?.temporary) await fs.rename(publication.temporary, publication.path);
      return next;
    },
  } });
  t.after(() => disk.dispose());
  // The media panel hands over native paths, as the open project stores them.
  const audio = nodePath.normalize(await disk.writeFile(`${folder}/song.mp3`, 'audio'));
  const bytes = JSON.stringify({ projectType: 'pack', projectName: 'Stories',
    rootEntries: [{ id: 's', type: 'story', name: 'Before', audio: './song.mp3' }] });
  const path = await disk.writeFile(`${folder}/${filename}`, bytes);
  const refs = {
    savedSnapshotRef: ref(null), autoSaveSnapshotRef: ref(null), autoSavePathRef: ref(null),
    mediaLibraryPathsRef: ref([]), isSavingRef: ref(false), setAutoSavedPath: noop, setRecentProjects: noop,
    setMediaLibraryPaths: paths => { refs.mediaLibraryPathsRef.current = paths; },
  };
  let store, saving, loading, library;
  const app = runner(() => {
    store = useProjectStore();
    loading = useProjectLoading({
      ...refs, store, sdStore: { clearDone: noop }, xttsStore: { clearDone: noop },
      confirmSaveBeforeLeaveCurrent: async () => true, showErrorDialog: assert.fail,
    });
    saving = useSaveProgress({
      ...refs, store, configuredWorkspaceDir: disk.workspace, showErrorDialog: error => errors.push(error), setSaveToast: noop,
      maybeOfferTransferIntoProject: async project => ({ project, changed: false }),
    });
    library = useMediaLibraryPaths({
      ...refs, store, acquireRenameSlot: saving.acquireRenameSlot, readRecovery: () => null,
      workspaceDirRef: ref(disk.workspace), sdStore: { jobs: [] }, xttsStore: { jobs: [] },
    });
  });
  t.after(() => app.unmount());
  app.render();
  assert.ok(await loading.openProjectFromPath(path));
  app.render();
  if (edit) store.updateItem('s', { name: 'After' });
  app.render();
  return { disk, path, audio, bytes, refs, saving, store, errors, loading, render: () => { app.render(); return { library, store }; } };
}

for (const [folder, filename] of [[local, `Stories.v2.${stamp}`], [shared, name], [shared, `Stories.${stamp}`]]) {
  test(`save redirects ${folder}/${filename} and preserves media`, async t => {
    const { disk, path, audio, bytes, refs, saving, store } = await open(t, folder, filename);
    disk.answerSave(null);
    let choices = 0;
    const leave = await askSaveBeforeLeave(() => ({
      project: store.readProject(), savedSnapshot: refs.savedSnapshotRef.current, savePath: store.savePath,
    }), saving.handleSave, async () => ++choices === 1 ? 'save' : 'cancel');
    assert.equal(leave, false);
    assert.equal(disk.countCalls('plugin:dialog|save'), 1);
    assert.equal(store.readProject().rootEntries[0].name, 'After');
    assert.equal(choices, 1);
    disk.answerSave(path);
    assert.equal(await saving.handleSave(), null);
    const destination = disk.dir('documents', 'Restored.mbah');
    disk.answerSave(destination);
    assert.equal(await saving.handleSaveProject(), destination);
    assert.equal(await disk.readFile(path), bytes);
    const restored = await loadProjectFromPath(destination);
    assert.equal(restored.data.rootEntries[0].name, 'After');
    assert.equal(restored.data.rootEntries[0].audio, audio);
  });
}

async function autosave(t, { disk, refs, saving, store }) {
  let tick;
  t.mock.method(globalThis, 'setInterval', callback => { tick = callback; });
  const loop = runner(() => useAutosave({
    ...refs, enabled: true, backupLimit: 2, projectRef: ref(store.project), savePathRef: ref(store.savePath),
    workspaceDirRef: ref(disk.workspace), mediaTagsRef: ref(store.mediaTags), readAudioRecipes: store.readAudioRecipes,
    mediaLibraryCountRef: ref(0), saveHandlerRef: ref(saving.handleSave), acquireRecoverySlot: saving.acquireRecoverySlot,
  }));
  loop.render();
  loop.flush();
  await tick();
  loop.unmount();
}

test('autosave keeps a separate recovery file without a dialog', async t => {
  const work = await open(t, shared, name);
  const { disk, path, bytes, refs } = work;
  await autosave(t, work);
  assert.equal(disk.countCalls('plugin:dialog|save'), 0);
  assert.equal(await disk.readFile(path), bytes);
  assert.equal(JSON.parse(await disk.readFile(refs.autoSavePathRef.current)).rootEntries[0].name, 'After');
});

test('ordinary projects keep their save path', async t => {
  for (const [folder, filename] of [['documents', name], [local, 'Stories.mbah'], [shared, 'Stories.2026-01-01.mbah']]) {
    const { path, store } = await open(t, folder, filename);
    assert.equal(store.savePath, path);
  }
});

test('backup detection respects native path case and folder boundaries', () => {
  assert.ok(isProjectBackupPath(`C:/Stories/.STORY-STUDIO-BACKUPS/${name}`.replaceAll('/', '\\')));
  assert.ok(isProjectBackupPath(`C:/OLD/SAUVEGARDES/VERSIONS-SECURITE/${name}`));
  assert.equal(isProjectBackupPath(`/Stories/.STORY-STUDIO-BACKUPS/${name}`), false);
  assert.equal(isProjectBackupPath(`/Stories/versions-securite/${name}`), false);
});

test('rename repairs only the open backup until replacement or save as', async t => {
  const { disk, audio, path, render, refs, loading, saving } = await open(t, shared, name);
  const first = await render().library.handleRenameMedia(audio, 'first');
  assert.equal(refs.autoSavePathRef.current, null);
  const reopened = await loadProjectFromPath(path);
  assert.equal(reopened.data.rootEntries[0].audio, first);
  assert.equal(reopened.data.rootEntries[0].name, 'Before');
  assert.ok(await disk.exists(first));
  const repaired = await disk.readFile(path);
  disk.answerSave(disk.dir('documents', 'Saved.mbah'));
  assert.ok(await saving.handleSave());
  const saved = render();
  assert.ok(!saved.store.backupPath);
  await saved.library.handleRenameMedia(first, 'second');
  assert.equal(await disk.readFile(path), repaired);
  assert.ok(await loading.openProjectFromPath(path));
  render();
  const other = await disk.writeFile('documents/Other.mbah', repaired);
  const sound = await disk.writeFile('documents/first.mp3', 'audio');
  assert.ok(await loading.openProjectFromPath(other));
  const current = render();
  assert.ok(!current.store.backupPath);
  await current.library.handleRenameMedia(sound, 'third');
  assert.equal(await disk.readFile(path), repaired);
});

test('save as reports a reserved backup destination', async t => {
  const { disk, path, errors, saving, store, bytes } = await open(t, shared, name);
  disk.answerSave(path);
  assert.equal(await saving.handleSave(), null);
  assert.equal(errors.length, 1);
  assert.match(errors[0].message, /réservé aux copies de sécurité/);
  assert.equal(store.readProject().rootEntries[0].name, 'After');
  assert.equal(await disk.readFile(path), bytes);
});

test('unchanged backup skips autosave', async t => {
  const work = await open(t, shared, name, false);
  await autosave(t, work);
  assert.equal(work.refs.autoSavePathRef.current, null);
  assert.equal(work.disk.countCalls('plugin:dialog|save'), 0);
});

test('an open backup offers to relink missing media', async t => {
  const { store, refs, audio } = await open(t, local, name, false);
  const derived = runner(() => useAppDerivedState({
    store, ...refs, workspaceViewState: {}, workspaceDirRef: ref(null),
    mediaLibraryPaths: refs.mediaLibraryPathsRef.current, missingMedia: [{ path: audio }],
    missingMediaSignature: audio, dismissedMissingMediaSignature: '', pathAuditPending: false,
  }));
  t.after(() => derived.unmount());
  assert.equal(derived.render().showMissingMediaRelink, true);
  assert.equal(store.savePath, null);
});
