import test from 'node:test';
import { rmSync } from 'node:fs';
import assert from 'node:assert/strict';
import { runner } from './reactHookDriver.mjs';
import { createDiskHarness } from './tauriDiskHarness.mjs';

const { useSaveProgress } = await import('../src/hooks/useSaveProgress.js');
const { autoSaveEphemeralProject } = await import('../src/store/projectIO.js');
const { useProjectStore } = await import('../src/store/projectStore.js');
const { useWorkSession } = await import('../src/hooks/useWorkSession.js');
const { useRenderQueueStore } = await import('../src/store/renderQueueStore.js');
const { captureProjectMediaJob } = await import('../src/store/projectMediaOutput.js');
const noop = () => {};
const ref = current => ({ current });

async function setup(t, showErrorDialog = assert.fail) {
  const cleaned = [];
  let folder = 'session';
  const disk = await createDiskHarness({ commands: {
    create_session_workspace: () => disk.mkdirp(folder),
    cleanup_session_workspace: ({ path }) => {
      cleaned.push(path);
      assert.equal(path, disk.dir('session'));
      rmSync(path, { recursive: true });
    },
    list_session_recoveries: () => [],
  } });
  t.after(() => disk.dispose());
  const stores = runner(useProjectStore);
  stores.render().setProjectType('pack');
  const store = stores.render();
  const refs = {
    workspaceDirRef: ref(''), savedSnapshotRef: ref(null), autoSavePathRef: ref(null),
    autoSaveSnapshotRef: ref(null), mediaLibraryCountRef: ref(0), importedPackPendingMetaRef: ref(false),
  };
  const sessions = runner(() => useWorkSession({
    store, ...refs, sdStore: { clearDone: noop }, xttsStore: { clearDone: noop },
    showErrorDialog, setMediaLibraryPaths: noop,
    configuredWorkspaceDir: disk.workspace, setWorkspaceDirState: noop, setAutoSavedPath: noop,
    setConfiguredWorkspaceDir: noop, mediaLibraryPaths: [], mediaTags: {},
  }));
  const session = sessions.render();
  const open = async name => {
    folder = name;
    return session.prepareNewWorkSession(null, { forceEphemeral: true, applyProjectType: false });
  };
  const dir = await open('session');
  const queue = runner(useRenderQueueStore).render();
  const add = async () => queue.addJob({
    mediaOutput: await captureProjectMediaJob({ root: dir, storage: store.project.storage, ephemeral: true, readOnly: true }),
  });
  const id = await add();
  const finish = async (status = 'done') => {
    queue.updateJob(id, { status });
    await new Promise(resolve => setImmediate(resolve));
  };
  return { session, disk, refs, dir, cleaned, open, finish, queue, add, store };
}

test('a failed recovery preserves the current session until a successful retry', async t => {
  const errors = [];
  const { session, disk, store, dir, cleaned, finish } = await setup(t, error => errors.push(error));
  await finish();
  const media = await disk.writeFile('session/sound.mp3', 'audio');
  const sessionDir = await disk.mkdirp('other');
  const snapshotPath = await disk.writeFile('other/.session-recovery.mbah', 'broken');
  const recovery = { sessionDir, snapshotPath };
  const previous = session.captureWorkSession();
  await session.handleRecoverSession(recovery);
  assert.equal(errors.length, 1);
  assert.equal(await disk.exists(media), true);
  assert.equal(session.isWorkSessionCurrent(previous), true);
  await autoSaveEphemeralProject({ ...store.project, projectName: 'Recovered' }, sessionDir, snapshotPath);
  assert.equal(await session.handleRecoverSession(recovery), true);
  assert.deepEqual(cleaned, [dir]);
  assert.equal(await disk.exists(media), false);
  assert.equal(await session.handleRecoverSession(recovery), true);
  assert.deepEqual(cleaned, [dir]);
  assert.equal(await disk.exists(snapshotPath), true);
});

for (const status of ['done', 'error', 'canceled']) {
  test(`discard waits for the last reader on ${status}`, async t => {
    const { session, dir, cleaned, finish, queue, add, disk } = await setup(t);
    const pack = await disk.writeFile('output/pack.zip', 'pack');
    const first = await add();
    await session.cleanupEphemeralSession();
    session.resetWorkSession();
    queue.cancelJob(first);
    assert.deepEqual(cleaned, []);
    await finish(status);
    assert.deepEqual(cleaned, [dir]);
    assert.equal(await disk.exists(dir), false);
    assert.equal(await disk.exists(pack), true);
  });
}

test('saving elsewhere keeps sources until the last reader exits', async t => {
  const { session, dir, cleaned, finish, store } = await setup(t);
  await session.promoteSessionToProject({
    session: session.captureWorkSession(), project: store.project, isPublicationCurrent: () => true,
  });
  assert.deepEqual(cleaned, []);
  await finish();
  assert.deepEqual(cleaned, [dir]);
});

test('a reopened session survives even after another switch', async t => {
  const { session, cleaned, finish, disk, store, dir } = await setup(t);
  const snapshotPath = disk.dir('session/.session-recovery.mbah');
  await autoSaveEphemeralProject({ ...store.project, projectName: 'Pack' }, dir, snapshotPath);
  await session.cleanupEphemeralSession();
  session.resetWorkSession();
  assert.equal(await session.handleRecoverSession({ sessionDir: dir, snapshotPath }), true);
  session.resetWorkSession();
  await finish();
  assert.deepEqual(cleaned, []);
});

test('cleanup targets the abandoned folder only', async t => {
  const { session, dir, cleaned, finish, open } = await setup(t);
  await session.cleanupEphemeralSession();
  session.resetWorkSession();
  await open('current');
  await finish();
  assert.deepEqual(cleaned, [dir]);
});

test('an unsaved session without discard survives', async t => {
  const { session, cleaned, finish } = await setup(t);
  session.resetWorkSession();
  await finish();
  assert.deepEqual(cleaned, []);
});

test('the current folder survives if the transition has not happened', async t => {
  const { session, cleaned, finish } = await setup(t);
  await session.cleanupEphemeralSession();
  await finish();
  assert.deepEqual(cleaned, []);
});

test('save as promotes the project while a render still reads the session', async t => {
  const { session, store, refs, disk, dir, cleaned, finish } = await setup(t);
  const save = runner(() => useSaveProgress({
    ...refs, store, configuredWorkspaceDir: disk.workspace,
    isSavingRef: ref(false), mediaLibraryPathsRef: ref([]),
    setSaveToast: noop, setRecentProjects: noop, setMediaLibraryPaths: noop,
    maybeOfferTransferIntoProject: async project => ({ project, changed: false }),
    captureWorkSession: session.captureWorkSession, isWorkSessionCurrent: session.isWorkSessionCurrent,
    onProjectSaved: async (result, options) => {
      if (options.promote) await session.promoteSessionToProject({ ...options, project: result.project });
    },
  })).render();
  const targetPath = disk.dir('saved.mbah');
  assert.equal(await save.handleSaveProjectAs({ targetPath }), targetPath);
  assert.equal(session.captureWorkSession().mode, 'project');
  assert.deepEqual(cleaned, []);
  await finish();
  assert.deepEqual(cleaned, [dir]);
  assert.ok(await disk.exists(targetPath));
});

test('save waits for concurrent media writes and generation', async t => {
  const { session, store, dir, cleaned, finish } = await setup(t);
  const { beginProjectMediaOutput } = await import('../src/store/projectMediaOutput.js');
  const writer = beginProjectMediaOutput({ root: dir, storage: store.project.storage, ephemeral: true });
  await session.promoteSessionToProject({
    session: session.captureWorkSession(), project: store.project, isPublicationCurrent: () => true,
  });
  await finish();
  assert.deepEqual(cleaned, []);
  writer.release();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(cleaned, [dir]);
});

test('graph jobs protect reopened storage from renaming until release', async () => {
  const { createProjectStorage } = await import('../src/store/projectStorage.js');
  const { prepareProjectStorageSave } = await import('../src/store/projectStorageSave.js');
  const { hasProjectMediaReaders, hasProjectMediaWriters } = await import('../src/store/projectMediaOutput.js');
  const storage = createProjectStorage();
  const queue = runner(useRenderQueueStore).render();
  const id = queue.addJob({ nature: 'advanced', sourceStorage: storage, epoch: 1 });
  try {
    assert.equal(hasProjectMediaReaders(storage.workId), true);
    assert.equal(hasProjectMediaWriters(storage.workId), false);
    const save = await prepareProjectStorageSave({
      project: { storage: { ...storage }, projectName: 'renamed' }, root: '/work', invokeCommand: assert.fail,
    });
    assert.equal(save.deferred, true);
  } finally { queue.cancelJob(id); }
  assert.equal(hasProjectMediaReaders(storage.workId), false);
});

test('menu generation reserves a reader through the hook', async t => {
  const { usePackGeneration } = await import('../src/hooks/usePackGeneration.js');
  const { normalizeProjectData } = await import('../src/store/projectModel.js');
  const { hasProjectMediaReaders, hasProjectMediaWriters } = await import('../src/store/projectMediaOutput.js');
  const disk = await createDiskHarness();
  t.after(() => disk.dispose());
  const path = await disk.writeFile('story.wav', 'audio');
  const project = normalizeProjectData({
    storage: (await import('../src/store/projectStorage.js')).createProjectStorage(),
    projectType: 'pack', rootAudio: path, rootImage: path,
    rootEntries: [{ id: 's', type: 'story', name: 'Story', audio: path, itemAudio: path, itemImage: path }],
  });
  const queue = runner(useRenderQueueStore);
  disk.answerOpen('/output');
  const renderQueue = queue.render();
  const hook = runner(() => usePackGeneration({
    store: { project, savePath: null }, pathAudit: {}, pathAuditPending: false,
    mediaStorageRef: { current: { root: disk.workspace, storage: project.storage, ephemeral: true } },
    importedPackPendingMetaRef: ref(false), workspaceDirRef: ref(''),
    renderQueue, showErrorDialog: assert.fail,
  }));
  await hook.render().handleGenerate(null, { skipMetadata: true });
  const api = queue.render();
  assert.equal(api.jobs.length, 1);
  try {
    assert.equal(hasProjectMediaReaders(project.storage.workId), true);
    assert.equal(hasProjectMediaWriters(project.storage.workId), false);
  } finally { api.cancelJob(api.jobs[0].id); }
});

test('a late writer cannot promote an edited session', async t => {
  const { session, store, dir, cleaned, finish } = await setup(t);
  const { beginProjectMediaOutput } = await import('../src/store/projectMediaOutput.js');
  const writer = beginProjectMediaOutput({ root: dir, storage: store.project.storage, ephemeral: true });
  const saved = store.readProject();
  await session.promoteSessionToProject({
    session: session.captureWorkSession(), project: saved, isPublicationCurrent: () => store.readProject() === saved,
  });
  await finish();
  assert.equal(session.captureWorkSession().mode, 'ephemeral');
  store.setProject({ ...saved, projectName: 'edited' });
  writer.release();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(session.captureWorkSession().mode, 'ephemeral');
  assert.deepEqual(cleaned, []);
});

test('cleanup checks for a new reader after waiting', async t => {
  const { session, cleaned, finish, add, queue, dir } = await setup(t);
  await session.cleanupEphemeralSession();
  session.resetWorkSession();
  const finishing = finish();
  const next = await add();
  await finishing;
  assert.deepEqual(cleaned, []);
  queue.cancelJob(next);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(cleaned, [dir]);
});

test('a switch during autosave cleanup preserves the new session', async t => {
  const { session, cleaned, finish, open } = await setup(t);
  const leaving = session.cleanupEphemeralSession();
  session.resetWorkSession();
  await open('current');
  await leaving;
  await finish();
  assert.deepEqual(cleaned, []);
});
