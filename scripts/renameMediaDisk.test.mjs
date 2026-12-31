import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import nodePath from 'node:path';
import { createDiskHarness } from './tauriDiskHarness.mjs';
import { runner } from './reactHookDriver.mjs';

const { useProjectStore } = await import('../src/store/projectStore.js');
const { useSaveProgress } = await import('../src/hooks/useSaveProgress.js');
const { useMediaLibraryPaths } = await import('../src/hooks/useMediaLibraryPaths.js');
const { saveProject, loadProjectFromPath } = await import('../src/store/projectIO.js');
const { normalizeProjectData } = await import('../src/store/projectModel.js');
const { createWorkSnapshot } = await import('../src/store/projectHelpers.js');
const { pathKey } = await import('../src/utils/fileUtils.js');

// The catalogue, its tags and graph bindings keep the separators written in the file.
const byPathKey = tags => Object.fromEntries(Object.entries(tags).map(([path, value]) => [pathKey(path), value]));

async function setup(t, mode = 'saved') {
  const h = await createDiskHarness({ commands: {
    validate_media_rename_name: () => null,
    validate_advanced_payload: () => ({}),
    rename_media_file: async ({ path, name, publication }) => {
      const next = nodePath.join(nodePath.dirname(path), name + '.flac');
      await fs.rename(path, next);
      if (publication?.temporary) await fs.rename(publication.temporary, publication.path);
      return next;
    },
  } });
  t.after(() => h.dispose());
  // The media panel hands over native paths, as the open project stores them.
  const path = nodePath.normalize(await h.writeFile('documents/son.flac', 'sound'));
  const file = h.dir('documents/test.mbah');
  const project = normalizeProjectData({ projectType: 'pack', projectName: 'Test', rootAudio: path,
    rootEntries: [{ id: 's', type: 'story', name: path, audio: path, itemAudio: path }] });
  await saveProject(project, file, null, { mediaTags: { [path]: ['été'] } });
  const result = await loadProjectFromPath(file);
  result.activateProjectFile();
  const autoSavePathRef = { current: mode === 'auto' ? file : null };
  const autoSaveSnapshotRef = { current: null };
  const state = { seeded: true, writeChain: Promise.resolve() };
  const readRecovery = () => mode === 'ephemeral' ? { path: file, state } : null;
  const savedSnapshotRef = { current: null };
  const isSavingRef = { current: false };
  const hook = runner(() => {
    const store = useProjectStore();
    const saves = useSaveProgress({ store, isSavingRef });
    const library = useMediaLibraryPaths({ store, savedSnapshotRef, isSavingRef, autoSavePathRef, autoSaveSnapshotRef, readRecovery,
      acquireRenameSlot: saves.acquireRenameSlot,
      workspaceDirRef: { current: h.workspace }, sdStore: { jobs: [] }, xttsStore: { jobs: [] } });
    return { store, library, saves };
  });
  const { store, library } = hook.render();
  store.loadProject(result.data);
  if (mode === 'saved') store.setSavePath(file);
  store.setMediaTags(result.mediaTags);
  library.setMediaLibraryPaths(result.mediaLibraryPaths);
  const render = () => { hook.render(); hook.flush(); return hook.render(); };
  const snapshot = () => createWorkSnapshot(store.readProject(), library.mediaLibraryPathsRef.current,
    store.readMediaTags(), store.readAudioRecipes());
  render();
  if (mode === 'saved') savedSnapshotRef.current = snapshot();
  if (mode === 'auto') autoSaveSnapshotRef.current = snapshot();
  if (mode === 'ephemeral') state.savedSnapshot = snapshot();
  return { h, file, path, render, snapshot, savedSnapshotRef, isSavingRef, autoSaveSnapshotRef, state };
}

test('reopening after discard keeps renamed media and only saved edits', async t => {
  const { file, path, render, snapshot, savedSnapshotRef } = await setup(t);
  render().store.updateProjectName('Draft');
  const next = await render().library.handleRenameMedia(path, 'loup');
  const { data, mediaLibraryPaths, mediaTags } = await loadProjectFromPath(file);
  assert.equal(data.rootAudio, next);
  assert.equal(data.rootEntries[0].audio, next);
  assert.equal(data.rootEntries[0].itemAudio, next);
  assert.equal(data.rootEntries[0].name, path);
  assert.equal(data.projectName, 'Test');
  assert.deepEqual(mediaLibraryPaths.map(pathKey), [pathKey(next)]);
  assert.deepEqual(byPathKey(mediaTags), { [pathKey(next)]: ['été'] });
  assert.notEqual(snapshot(), savedSnapshotRef.current);
  render().store.undo();
  render();
  assert.equal(snapshot(), savedSnapshotRef.current);
  render().store.redo();
  assert.equal(render().store.readProject().rootAudio, next);
  await fs.access((await loadProjectFromPath(file)).data.rootAudio);
});

for (const mode of ['saved', 'auto', 'ephemeral']) {
  test(`repeated renames preserve the clean baseline (${mode})`, async t => {
    const { file, path, render, snapshot, savedSnapshotRef, autoSaveSnapshotRef, state } = await setup(t, mode);
    const first = await render().library.handleRenameMedia(path, 'loup');
    const next = await render().library.handleRenameMedia(first, 'été');
    render();
    assert.equal((await loadProjectFromPath(file)).data.rootAudio, next);
    assert.equal(snapshot(), savedSnapshotRef.current ?? autoSaveSnapshotRef.current ?? state.savedSnapshot);
    if (mode !== 'saved') assert.equal(savedSnapshotRef.current, null);
  });
}

for (const fault of ['missing', 'changed', 'unreadable', 'busy', 'write']) {
  test(`rename leaves both files alone on failure (${fault})`, async t => {
    const { h, file, path, render, snapshot, savedSnapshotRef, isSavingRef } = await setup(t);
    if (fault === 'missing') await fs.unlink(file);
    if (fault === 'changed') {
      await fs.appendFile(file, '\n');
      await loadProjectFromPath(file);
    }
    if (fault === 'unreadable') h.injectFailure({ cmd: 'plugin:fs|read_text_file', match: file });
    if (fault === 'busy') isSavingRef.current = true;
    if (fault === 'write') h.injectFailure({ cmd: 'plugin:fs|write_text_file', match: file });
    const before = await h.readFile(file).catch(() => null);
    await assert.rejects(render().library.handleRenameMedia(path, 'loup'));
    assert.equal(await h.readFile(file).catch(() => null), before);
    assert.equal(await h.readFile(path), 'sound');
    assert.equal(snapshot(), savedSnapshotRef.current);
    assert.equal(h.countCalls('rename_media_file'), 0);
  });
}

test('unsaved work without recovery never creates a project file', async t => {
  const { h, file, path, render } = await setup(t, 'new');
  await fs.unlink(file);
  const next = await render().library.handleRenameMedia(path, 'été');
  assert.equal(await h.readFile(next), 'sound');
  assert.equal(await h.exists(file), false);
});

test('disk references include menu, graph, recipe product and source', async t => {
  const { h, file, path, render } = await setup(t);
  const raw = JSON.parse(await h.readFile(file));
  const recipe = JSON.parse(await fs.readFile(new URL('./fixtures/audio-recipe-v1.json', import.meta.url)));
  recipe.sources[0].path = path;
  raw.audioRecipes = { './son.flac': recipe };
  raw.rootEntries.push({ type: 'menu', id: 'm', name: 'Menu', audio: path, children: [] });
  raw.nativeGraph = { document: { stageNodes: [{ audio: './son.flac' }] } };
  await fs.writeFile(file, JSON.stringify(raw));
  (await loadProjectFromPath(file)).activateProjectFile();
  const next = await render().library.handleRenameMedia(path, 'loup');
  const updated = JSON.parse(await h.readFile(file));
  assert.equal(updated.rootEntries[1].audio, next);
  assert.equal(updated.nativeGraph.document.stageNodes[0].audio, './loup.flac');
  assert.equal(updated.audioRecipes['./loup.flac'].sources[0].path, next);
});

test('advanced binding follows rename without changing payload', async t => {
  const { h, file, path, render } = await setup(t);
  const { createAdvancedProject } = await import('../src/store/projectModel/authoring.js');
  const payload = '{"payloadVersion":1,"document":{"stageNodes":[],"actionNodes":[]},"context":{}}';
  const project = createAdvancedProject({ payload, mediaBindings: [{ assetRef: 'asset', path, status: 'resolved' }] });
  await fs.writeFile(file, JSON.stringify(project));
  (await loadProjectFromPath(file)).activateProjectFile();
  const next = await render().library.handleRenameMedia(path, 'loup');
  const updated = JSON.parse(await h.readFile(file));
  assert.equal(updated.authoring.mediaBindings[0].path, next);
  assert.equal(updated.authoring.payload, payload);
});

test('recovery and rename share the save slot', async t => {
  const { render, path, isSavingRef } = await setup(t, 'auto');
  const { library, saves } = render();
  const release = await saves.acquireRecoverySlot();
  await assert.rejects(library.handleRenameMedia(path, 'loup'), { key: 'media:rename.busy' });
  release();
  const rename = library.handleRenameMedia(path, 'loup');
  assert.equal(await saves.acquireRecoverySlot(), null);
  await rename;
  assert.equal(isSavingRef.current, false);
});

test('a renamed draft-only file does not rewrite the saved project', async t => {
  const { render, file, h, snapshot, savedSnapshotRef } = await setup(t);
  const draft = await h.writeFile('documents/draft.flac', 'draft');
  render().library.addPathsToMediaLibrary([draft]);
  const before = await h.readFile(file);
  const writes = h.countCalls('plugin:fs|write_text_file');
  await render().library.handleRenameMedia(draft, 'loup');
  assert.equal(h.countCalls('plugin:fs|write_text_file'), writes);
  assert.equal(await h.readFile(file), before);
  assert.notEqual(snapshot(), savedSnapshotRef.current);
});

async function install(t, raw) {
  const app = await setup(t);
  await fs.writeFile(app.file, JSON.stringify(raw));
  const result = await loadProjectFromPath(app.file);
  const { store, library } = app.render();
  store.loadProject(result.data);
  result.activateProjectFile();
  store.setSavePath(app.file);
  store.setMediaTags(result.mediaTags);
  store.setAudioRecipes(result.audioRecipes);
  library.setMediaLibraryPaths(result.mediaLibraryPaths);
  app.render();
  app.savedSnapshotRef.current = app.snapshot();
  return app;
}

const story = { type: 'story', id: 's', audio: './son.flac' };
for (const [label, fields] of Object.entries({
  rootItems: { rootItems: [story] },
  menus: { menus: [{ items: [story] }] },
  items: { rootEntries: [{ type: 'menu', items: [story] }] },
  children: { rootEntries: [{ children: [story] }], rootAudio: './son.flac' },
})) {
  test(`legacy references block partial publication (${label})`, async t => {
    const { h, render, file, path } = await install(t, { projectType: 'pack', ...fields });
    const before = await h.readFile(file);
    await assert.rejects(render().library.handleRenameMedia(path, 'loup'), { key: 'media:rename.saveFirst' });
    assert.equal(h.countCalls('rename_media_file'), 0);
    assert.equal(await h.readFile(file), before);
    assert.equal(await h.readFile(path), 'sound');
  });
}

for (const kind of ['tags', 'recipes']) {
  test(`reusing a deleted filename resolves saved ${kind}`, async t => {
    const recipe = JSON.parse(await fs.readFile(new URL('./fixtures/audio-recipe-v1.json', import.meta.url)));
    const fields = kind === 'tags'
      ? { mediaTags: { './a.flac': ['old'], './son.flac': ['new'] } }
      : { audioRecipes: { './a.flac': { ...recipe, backups: ['./old.wav'] }, './son.flac': recipe } };
    const { h, path, file, render, snapshot, savedSnapshotRef } = await install(t, {
      projectType: 'pack', rootEntries: [story], ...fields,
    });
    const next = await render().library.handleRenameMedia(path, 'a');
    const opened = await loadProjectFromPath(file);
    if (kind === 'tags') assert.deepEqual(byPathKey(opened.mediaTags)[pathKey(next)], ['old', 'new']);
    else assert.deepEqual(JSON.parse(await h.readFile(file)).audioRecipes, { './a.flac': recipe });
    render();
    assert.equal(snapshot(), savedSnapshotRef.current);
  });
}

test('recovery writes do not replace the open file baseline', async t => {
  const { h, path, file, render } = await setup(t);
  const { autoSaveEphemeralProject } = await import('../src/store/projectIO.js');
  await autoSaveEphemeralProject(render().store.readProject(), h.workspace, h.dir('workspace/r.mbah'));
  const next = await render().library.handleRenameMedia(path, 'loup');
  assert.equal((await loadProjectFromPath(file)).data.rootAudio, next);
});

for (const operation of ['save', 'save as', 'consolidation', 'graph copy']) {
  test(`rename after ${operation} updates the published file`, async t => {
    const { h, render, file, path } = await setup(t);
    const io = await import('../src/store/projectIO.js');
    const project = render().store.readProject();
    const copy = h.dir('documents/copy.mbah');
    let destination = file;
    let source = path;
    if (operation === 'save') await saveProject({ ...project, projectName: 'Saved' }, file);
    if (operation === 'save as') {
      h.answerSave(copy);
      destination = (await io.saveProjectAs(project, file)).path;
    }
    if (operation === 'consolidation') {
      const result = await io.consolidateProject(project, file, h.dir('copy'));
      destination = result.path;
      source = result.project.rootAudio;
    }
    if (operation === 'graph copy') {
      const { createAdvancedProject } = await import('../src/store/projectModel/authoring.js');
      await io.writeNewProjectFile(createAdvancedProject({
        payload: '{"payloadVersion":1,"document":{"stageNodes":[],"actionNodes":[]},"context":{}}',
        mediaBindings: [{ assetRef: 'asset', path, status: 'resolved' }],
      }), copy);
      destination = copy;
    }
    if (destination !== file) {
      const opened = await loadProjectFromPath(destination);
      const { store, library } = render();
      store.loadProject(opened.data);
      store.setSavePath(destination);
      library.setMediaLibraryPaths(opened.mediaLibraryPaths);
      if (operation === 'graph copy' || operation === 'consolidation') opened.activateProjectFile();
    }
    const next = await render().library.handleRenameMedia(source, 'loup');
    const { data } = await loadProjectFromPath(destination);
    if (operation === 'graph copy') assert.equal(pathKey(data.authoring.mediaBindings[0].path), pathKey(next));
    else assert.equal(data.rootAudio, next);
    assert.equal(await h.readFile(next), 'sound');
  });
}

for (const reason of ['Permission denied', 'No space left on device']) {
  test(`project write failure is localized and leaves no temporary file (${reason})`, async t => {
    const { h, file, path, render } = await setup(t);
    const { presentStoredError } = await import('../src/i18n/userMessage.js');
    const before = await h.readFile(file);
    const ipc = window.__TAURI_INTERNALS__;
    const invoke = ipc.invoke;
    t.mock.method(ipc, 'invoke', async (command, args, options) => {
      if (command === 'plugin:fs|write_text_file') {
        if (reason === 'No space left on device') {
          await fs.writeFile(decodeURIComponent(options.headers.path), 'partial');
        }
        throw new Error(reason);
      }
      return invoke(command, args, options);
    });
    await assert.rejects(render().library.handleRenameMedia(path, 'loup'), error => {
      assert.equal(presentStoredError(error), `Écriture impossible dans '${file}'.`);
      return true;
    });
    assert.equal(await h.readFile(file), before);
    assert.equal(await h.readFile(path), 'sound');
    assert.equal(h.countCalls('rename_media_file'), 0);
    assert.deepEqual((await fs.readdir(h.documents)).sort(), ['son.flac', 'test.mbah']);
  });
}

test('project publication preserves native and localized refusals', async t => {
  const { h, file, path } = await setup(t);
  const { renameProjectMediaFile } = await import('../src/store/projectIO.js');
  for (const refusal of [{ code: 'FILES_MEDIA_RENAME_COLLISION', params: {} }, { key: 'media:rename.projectUnavailable' }]) {
    await assert.rejects(renameProjectMediaFile(file, path, 'loup', async () => { throw refusal; }),
      error => error === refusal);
    assert.deepEqual((await fs.readdir(h.documents)).sort(), ['son.flac', 'test.mbah']);
  }
});
