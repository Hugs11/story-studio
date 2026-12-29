import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { fileURLToPath } from 'node:url';
import { transformSync } from 'rolldown/experimental';
import { runner } from './reactHookDriver.mjs';
import { createDiskHarness } from './tauriDiskHarness.mjs';

registerHooks({
  resolve(id, context, next) {
    if (id === 'react/jsx-runtime') return { url: 'data:text/javascript,export const jsx = (type, props) => ({ type, props })', shortCircuit: true };
    if (id === 'react-i18next') return {
      url: 'data:text/javascript,export const useTranslation = () => ({ t: key => key })', shortCircuit: true,
    };
    return next(id, context);
  },
  load(url, context, next) {
    if (!url.endsWith('.jsx')) return next(url, context);
    const path = fileURLToPath(url);
    const source = transformSync(path, readFileSync(path, 'utf8'), { jsx: { runtime: 'automatic' } }).code;
    return { format: 'module', source, shortCircuit: true };
  },
});

const { NodeNameEditor } = await import('../src/components/AdvancedWorkspace/NodeNameEditor.jsx');
const { useProjectStore } = await import('../src/store/projectStore.js');
const { useAdvancedAuthoring } = await import('../src/hooks/useAdvancedAuthoring.js');
const { useSaveProgress } = await import('../src/hooks/useSaveProgress.js');
const { askSaveBeforeLeave } = await import('../src/hooks/saveBeforeLeave.js');
const { createWorkSnapshot } = await import('../src/store/projectHelpers.js');
const { createAdvancedProject, withAuthoringPayload } = await import('../src/store/projectModel/authoring.js');

const ref = current => ({ current });
const noop = () => {};
async function setup(t, kind = 'stage', options = {}) {
  const disk = await createDiskHarness({ commands: { validate_advanced_payload: () => ({ officialProvenance: 'unknown' }) } });
  t.after(() => disk.dispose());
  await disk.mkdirp('project');
  const path = disk.dir('project/file.mbah');
  const payload = JSON.stringify({
    payloadVersion: 1, document: { stageNodes: [], actionNodes: [], [kind + 'Nodes']: [{ name: 'Before' }] },
    context: { documentOrigin: 'created', defaultValueOrigin: 'authored' },
  });
  const projects = runner(useProjectStore);
  projects.render().loadProject(createAdvancedProject({ payload, projectName: 'Test' }));
  if (kind === 'stage') projects.render().setSavePath(path);
  const store = projects.render();
  const savedSnapshot = createWorkSnapshot(store.project);
  const savedSnapshotRef = ref(savedSnapshot);
  const gestures = [];
  const prompts = [];
  const author = runner(() => useAdvancedAuthoring({
    store,
    async applyGesture(project, gesture) {
      gestures.push(gesture);
      await new Promise(resolve => setImmediate(resolve));
      const data = JSON.parse(project.authoring.payload);
      data.document[gesture.node.kind + 'Nodes'][0].name = gesture.update.value;
      return { project: withAuthoringPayload(project, JSON.stringify(data)) };
    },
  })).render();
  const editor = runner(() => NodeNameEditor({
    kind, disabled: options.disabled, node: { uuid: 'u', id: 'a', uniqueId: options.uniqueId ?? true, path: kind, name: { presence: 'value', value: 'Before' } },
    onGesture: options.onGesture ?? author.runGesture,
  }));
  t.after(() => editor.unmount());
  function render() {
    const { props } = editor.render();
    editor.flush();
    return props;
  }
  render().onChange({ target: { value: 'A' } });
  render().onChange({ target: { value: 'After' } });
  const input = render();
  const saves = runner(() => useSaveProgress({
    store, workspaceDirRef: ref(disk.workspace), mediaLibraryPathsRef: ref([]),
    savedSnapshotRef, autoSaveSnapshotRef: ref(null), isSavingRef: ref(false),
    setSaveToast: noop, setRecentProjects: noop, setMediaLibraryPaths: noop,
    maybeOfferTransferIntoProject: async project => ({ project, changed: false }),
  })).render();
  disk.answerSave(path);
  return {
    input, gestures, projects, saves, path, prompts, render,
    leave: (choice = 'cancel') => askSaveBeforeLeave(
      () => ({ project: store.readProject(), savedSnapshot: savedSnapshotRef.current, savePath: store.savePath }),
      saves.handleSave,
      dialog => { prompts.push(dialog); return prompts.length === 1 ? choice : 'cancel'; },
    ),
  };
}

for (const kind of ['stage', 'action']) {
  test('save includes the pending ' + kind + ' name once', async t => {
    const { input, gestures, projects, saves, path } = await setup(t, kind);
    if (kind === 'action') input.onBlur();
    assert.equal(await saves.handleSave(), path);
    const written = JSON.parse(readFileSync(path, 'utf8'));
    assert.equal(JSON.parse(written.authoring.payload).document[kind + 'Nodes'][0].name, 'After');
    input.onBlur();
    assert.equal(gestures.length, 1);
    assert.equal(projects.render().canUndo, true);
    projects.render().undo();
    assert.equal(JSON.parse(projects.render().readProject().authoring.payload).document[kind + 'Nodes'][0].name, 'Before');
    assert.equal(projects.render().canUndo, false);
  });
}

test('leaving checks the focused name', async t => {
  const { leave, prompts } = await setup(t);
  assert.equal(await leave(), false);
  assert.equal(prompts.length, 1);
});

test('Escape discards the name', async t => {
  const { input, leave, gestures } = await setup(t);
  input.onKeyDown({ key: 'Escape', nativeEvent: {}, preventDefault: noop, currentTarget: { blur: input.onBlur } });
  assert.equal(await leave(), true);
  assert.deepEqual(gestures, []);
});

test('busy names stay focusable and ignore edits', async t => {
  const options = { disabled: true };
  const { input, leave, gestures, render } = await setup(t, 'stage', options);
  assert.equal(input.disabled, false);
  assert.equal(input.readOnly, true);
  assert.equal(input.value, 'Before');
  assert.equal(await leave(), true);
  assert.deepEqual(gestures, []);
  options.disabled = false;
  assert.equal(render().readOnly, false);
  options.uniqueId = false;
  assert.equal(render().disabled, true);
});

for (const [failure, onGesture] of [
  ['refusal', async () => ({ status: 'refused' })],
  ['busy', async () => ({ status: 'busy' })],
  ['exception', () => { throw new Error('failed'); }],
  ['rejection', async () => { throw new Error('failed'); }],
]) {
  test(failure + ' keeps the draft and allows both saves', async t => {
    const { saves, path, render } = await setup(t, 'stage', { onGesture });
    const copy = path.replace('file.mbah', 'copy.mbah');
    assert.equal(await saves.handleSave(), path);
    assert.equal(await saves.handleSaveProjectAs({ targetPath: copy }), copy);
    for (const file of [path, copy]) {
      const written = JSON.parse(readFileSync(file, 'utf8'));
      assert.equal(JSON.parse(written.authoring.payload).document.stageNodes[0].name, 'Before');
    }
    assert.equal(render().value, 'After');
  });

  for (const choice of ['discard', 'save']) {
    test(failure + ' prompts once before leaving with ' + choice, async t => {
      const { leave, prompts, path } = await setup(t, 'stage', { onGesture });
      assert.equal(await leave(choice), true);
      assert.equal(prompts.length, 1);
      if (choice === 'save') assert.ok(JSON.parse(readFileSync(path, 'utf8')).authoring);
    });
  }
}
