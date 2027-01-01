import test from 'node:test';
import assert from 'node:assert/strict';
import './chromeBench.mjs';
import { runner } from './reactHookDriver.mjs';
import { openNotebook, closeNotebook } from './chromeBenchJsx.mjs';
import './tauriDiskHarness.mjs';
import { createTestI18n } from './i18nTestSetup.mjs';

const { setI18n } = await import('react-i18next');
const i18n = createTestI18n();
setI18n(i18n);
const { AudioFieldDialogs } = await import('../src/components/editors/AudioFieldDialogs.jsx');
const { AudioField } = await import('../src/components/editors/AudioField.jsx');
const { ProjectContext } = await import('../src/store/ProjectContext.js');
const { useProjectStore } = await import('../src/store/projectStore.js');
const { useAiGeneration } = await import('../src/hooks/useAiGeneration.js');
const noop = () => {};

for (const action of ['record.replace', 'voice.replace', 'edit.action']) {
  test(`Audio field keeps its original target for ${action}`, async () => {
    const picks = [];
    let id = 'first';
    ProjectContext._currentValue = { ...ProjectContext._currentValue, workspaceDir: '/work', xttsSettings: { backend: 'piper' } };
    const host = runner(() => AudioFieldDialogs({}));
    const provider = host.render();
    provider.type._currentValue = provider.props.value;
    const field = runner(() => {
      const entryId = id;
      return AudioField({ file: '/' + id + '.wav', xttsTarget: { kind: 'story', entryId, field: 'audio' },
        onPick: path => picks.push([entryId, path]) });
    });
    function render() {
      openNotebook();
      field.render();
      return closeNotebook();
    }
    render().find(e => e.props['aria-label'] === i18n.t('tree:audio.' + action)).props.onClick();
    await new Promise(resolve => setImmediate(resolve));
    id = 'second';
    render();
    const dialog = host.render().props.children[1];
    const modal = dialog.props.children ?? dialog;
    assert.ok(modal);
    if (modal.props.target) {
      assert.equal(modal.props.target.entryId, 'first');
      assert.equal(modal.props.target.field, 'audio');
    } else {
      if (modal.props.field) assert.equal(modal.props.field.file, '/first.wav');
      await (modal.props.onSaved ?? modal.props.field.onPick)('/result.wav');
      assert.deepEqual(picks, [['first', '/result.wav']]);
    }
  });
}

for (const change of ['none', 'other', 'back', 'before queue']) {
  test(`Voice story respects selection: ${change}`, async () => {
    let store, ai, job;
    const app = runner(() => {
      store = useProjectStore();
      ai = useAiGeneration({ store, xttsStore: { addJob: value => { job = value; } },
        mediaStorageRef: { current: { root: '/work', storage: store.project.storage, ephemeral: true } },
        setBottomPanelOpen: noop, setBottomPanelTab: noop });
    });
    app.render();
    store.setProjectType('pack');
    const first = store.addStory(null, '/a.wav');
    const second = store.addStory(null, '/b.wav');
    app.render();
    const target = { kind: 'newStory' };
    if (change === 'before queue') {
      target.selectionRevision = store.selectionRef.current.revision;
      store.setSelectedId(first);
    }
    await ai.handleQueueXttsGenerate({ target, request: { text: 'Hello.' } });
    if (change === 'other' || change === 'back') store.setSelectedId(first);
    if (change === 'back') store.setSelectedId(second);
    ai.applyGeneratedAudioToTarget(job.target, '/result.wav', job);
    app.render();
    const added = store.project.rootEntries.at(-1);
    assert.equal(added.audio, '/result.wav');
    assert.equal(store.selectedId, change === 'none' ? added.id : change === 'back' ? second : first);
  });
}

const { useProjectContextValue } = await import('../src/hooks/useProjectContextValue.js');
const { MediaSlotEditor } = await import('../src/components/AdvancedWorkspace/MediaSlotEditor.jsx');
const { applyGeneratedAudioToTarget } = await import('../src/store/generatedAudioTarget.js');

function mountField(store, props, readAdvancedStages, context = {}) {
  ProjectContext._currentValue = useProjectContextValue({
    project: store.project, workEpochRef: store.workEpochRef, mediaMutations: store,
    readAdvancedStages, workspaceDir: '/work', pathAudit: {}, xttsSettings: { backend: 'piper' },
    sdStore: { jobs: [] }, xttsStore: { jobs: [] }, ...context,
  });
  const host = runner(() => AudioFieldDialogs({ projectEpoch: store.workEpochRef.current }));
  const provider = host.render();
  provider.type._currentValue = provider.props.value;
  return async action => {
    const field = runner(() => AudioField(props));
    openNotebook();
    field.render();
    closeNotebook().find(e => e.props['aria-label'] === i18n.t('tree:audio.' + action)).props.onClick();
    field.unmount();
    await new Promise(resolve => setImmediate(resolve));
    const dialog = host.render().props.children[1];
    return (dialog.props.children ?? dialog).props;
  };
}

for (const action of ['record.replace', 'voice.replace', 'edit.action']) {
  test(`Removed story rejects ${action} after unmount`, async () => {
    const app = runner(useProjectStore);
    const store = app.render();
    store.setProjectType('pack');
    const entryId = store.addStory(null, '/a.wav');
    store.addStory(null, '/b.wav');
    const open = mountField(app.render(), { file: '/a.wav', onPick: assert.fail,
      xttsTarget: { kind: 'story', entryId, field: 'itemAudio' } });
    const modal = await open(action);
    store.deleteItem(entryId);
    const before = store.readProject();
    if (modal.target) applyGeneratedAudioToTarget({ store, target: modal.target, path: '/result.wav' });
    else if (modal.field) assert.equal((await modal.field.onPick('/result.wav')).status, 'refused');
    else await modal.onSaved('/result.wav');
    assert.equal(store.readProject(), before);
    assert.equal(app.render().mutationError.messageRef.key, 'tree:audio.target.removed');
  });
}

test('Graph recording keeps the stage UUID and checks removal', async () => {
  const app = runner(useProjectStore);
  const store = app.render();
  const writes = [];
  let stages = [{ uuid: 'first' }, { uuid: 'second' }];
  const editor = runner(() => MediaSlotEditor({
    stage: { uuid: 'first', audio: { assetRef: 'asset' } }, field: 'audio',
    projectEpoch: store.workEpochRef.current, usage: new Map([['asset', { path: '/first.wav' }]]),
    onAssignMedia: (...args) => writes.push(args),
  }));
  openNotebook();
  editor.render();
  const props = closeNotebook().find(e => e.type === AudioField).props;
  const open = mountField(store, props, () => stages);
  const recording = await open('record.replace');
  editor.unmount();
  await recording.onSaved('/take.wav');
  const voice = await open('voice.replace');
  stages = stages.slice(1);
  await applyGeneratedAudioToTarget({ store, target: voice.target, path: '/voice.wav' });
  assert.deepEqual(writes, [['first', 'audio', '/take.wav']]);
  assert.equal(app.render().mutationError.messageRef.key, 'tree:audio.target.removed');
});

test('Cover and end message stay separate after removal', async () => {
  const app = runner(useProjectStore);
  const store = app.render();
  store.setProjectType('pack');
  store.addGlobalEndMessage();
  const cover = await mountField(app.render(), { file: '/a.wav', xttsTarget: { kind: 'root', field: 'rootAudio' } })('voice.replace');
  const end = await mountField(app.render(), { file: '/b.wav', xttsTarget: { kind: 'root', field: 'nightModeAudio' } })('voice.replace');
  store.removeGlobalEndMessage();
  applyGeneratedAudioToTarget({ store, target: cover.target, path: '/cover.wav' });
  applyGeneratedAudioToTarget({ store, target: end.target, path: '/end.wav' });
  assert.equal(store.readProject().rootAudio, '/cover.wav');
  assert.ok(!store.readProject().nightModeAudio);
  assert.equal(app.render().mutationError.messageRef.key, 'tree:audio.target.removed');
});

test('A deleted folder cannot receive a late story', () => {
  const app = runner(useProjectStore);
  const store = app.render();
  store.setProjectType('pack');
  store.addMenu(null);
  const menuId = store.readProject().rootEntries[0].id;
  store.deleteMenu(menuId);
  const before = store.readProject();
  applyGeneratedAudioToTarget({ store, target: { kind: 'newStory', menuId }, path: '/story.wav' });
  assert.equal(store.readProject(), before);
  assert.equal(app.render().selectedId, 'root');
  assert.equal(app.render().mutationError.messageRef.key, 'tree:audio.target.removed');
});

const { createAdvancedAuthoringSession } = await import('../src/store/advancedAuthoring/authoringSession.js');

function graphField(store, disabled, onAssignMedia, context) {
  const stage = { uuid: 'first', audio: { assetRef: 'asset' } };
  const editor = runner(() => MediaSlotEditor({
    stage, field: 'audio', disabled, onAssignMedia, projectEpoch: store.workEpochRef.current,
    usage: new Map([['asset', { path: '/first.wav' }]]),
  }));
  openNotebook();
  editor.render();
  const props = closeNotebook().find(e => e.type === AudioField).props;
  return mountField(store, props, () => [stage], context);
}

for (const action of ['record.replace', 'edit.action']) {
  test(`Graph accepts ${action} once idle`, async () => {
    const store = runner(useProjectStore).render();
    const writes = [];
    let busy = true;
    const modal = await graphField(store, busy, (...args) => {
      assert.equal(busy, false);
      writes.push(args);
      return { status: 'applied' };
    })(action);
    busy = false;
    await (modal.onSaved ?? modal.field.onPick)('/take.wav');
    assert.deepEqual(writes, [['first', 'audio', '/take.wav']]);
  });
}

for (const reason of ['removed', 'refused', 'held']) {
  test(`Unassigned recording remains in Media: ${reason}`, async () => {
    const app = runner(useProjectStore);
    const store = app.render();
    store.setProjectType('pack');
    const created = [];
    const session = createAdvancedAuthoringSession({
      readProject: store.readProject, readTicket: () => ({ projectEpoch: 0, document: 'graph' }),
      applyGesture: async () => { throw new Error('Rejected'); }, commit: assert.fail,
    });
    const context = { handleMediaCreated: path => created.push(path), advancedAuthoring: session };
    const entryId = store.addStory(null, '/a.wav');
    const open = reason === 'removed'
      ? mountField(app.render(), { file: '/a.wav', onPick: assert.fail, xttsTarget: { kind: 'story', entryId, field: 'audio' } }, null, context)
      : graphField(app.render(), false, () => session.run({ gesture: { gesture: 'set-stage-media' } }), context);
    const modal = await open('record.replace');
    if (reason === 'removed') store.deleteItem(entryId);
    if (reason === 'held') session.hold();
    const before = store.readProject();
    const outcome = await modal.onSaved('/take.wav');
    assert.equal(outcome.status, reason === 'held' ? 'held' : 'refused');
    assert.equal(store.readProject(), before);
    assert.deepEqual(created, ['/take.wav']);
    assert.equal(app.render().mutationError.messageRef.key, 'tree:audio.target.recordingKept');
    assert.equal(session.state.refusal, null);
  });
}

for (const choose of [false, true]) {
  test(`Two voice stories respect manual selection: ${choose}`, () => {
    const app = runner(useProjectStore);
    const store = app.render();
    store.setProjectType('pack');
    const target = { kind: 'newStory', selectionRevision: store.selectionRef.current.revision };
    applyGeneratedAudioToTarget({ store, target, path: '/one.wav' });
    if (choose) store.setSelectedId('root');
    applyGeneratedAudioToTarget({ store, target, path: '/two.wav' });
    assert.equal(app.render().selectedId, choose ? 'root' : store.readProject().rootEntries[1].id);
  });
}

test('voice suggestions omit emoji only when text remains', async () => {
  ProjectContext._currentValue = { ...ProjectContext._currentValue, workspaceDir: '/work', xttsSettings: { backend: 'piper' } };
  for (const [title, expected] of [
    ['🌙 La 👩🏾‍🚀 nuit 🇫🇷 12 © ™ ❤️', 'La nuit 12 © ™'],
    ['🌙 🎵', '🌙 🎵'],
    ['Loup🐺garou', 'Loup garou'],
  ]) {
    const host = runner(() => AudioFieldDialogs({}));
    const provider = host.render();
    provider.type._currentValue = provider.props.value;
    openNotebook();
    runner(() => AudioField({ file: '/title.wav', ttsTextSuggestion: title })).render();
    closeNotebook().find(e => e.props['aria-label'] === i18n.t('tree:audio.voice.replace')).props.onClick();
    await new Promise(resolve => setImmediate(resolve));
    const dialog = host.render().props.children[1];
    assert.equal((dialog.props.children ?? dialog).props.initialText, expected);
  }
});
