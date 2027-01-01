import test from 'node:test';
import assert from 'node:assert/strict';
import { runner } from './reactHookDriver.mjs';
import './tauriDiskHarness.mjs';

const guard = await import('../src/hooks/useWindowCloseGuard.js');
const { useRenderQueueStore } = await import('../src/store/renderQueueStore.js');
const { createNativeGenerationLock } = await import('../src/store/nativeGenerationLock.js');

for (const nature of ['free', 'advanced']) {
  for (const status of ['done', 'error', 'canceled']) {
    test(`${nature} blocks close until ${status}`, async () => {
      const queue = runner(useRenderQueueStore);
      const api = queue.render();
      const id = api.addJob({ nature });
      const calls = [];
      const lock = createNativeGenerationLock();
      const current = {
        isGenerating: api.isGenerating,
        isCloseBlocked: () => queue.render().advancedWorkActive,
        showChoiceDialog: async dialog => {
          calls.push(dialog.actions.map(action => action.label));
          assert.match(dialog.message, /attends.*annule/i);
          return 'quit';
        },
        confirmClose: async () => { calls.push('other'); return true; },
        askSaveBeforeLeave: async () => { calls.push('save'); return true; },
        saveHandlerRef: {},
      };
      const handler = guard.createWindowCloseHandler({
        readCurrent: () => current, lock, win: { destroy: () => calls.push('destroy') },
      });
      const close = () => handler({ preventDefault() {} });
      await close();
      assert.deepEqual(calls, [['Rester']]);
      const permit = lock.acquire({ owner: nature });
      api.updateJob(id, { status: 'running' });
      await close();
      assert.deepEqual(calls, [['Rester'], ['Rester']]);
      assert.equal(lock.holder.owner, nature);
      api.updateJob(id, { status });
      permit.release();
      await close();
      assert.deepEqual(calls.slice(2), ['other', 'save', 'destroy']);
    });
  }
}

test('leaving a project keeps generation running', async () => {
  const leave = await guard.confirmBackgroundWorkDialog(async dialog => {
    assert.match(dialog.message, /génération continue.*pack sera écrit/i);
    assert.deepEqual(dialog.actions.map(action => action.label), ['Rester', 'Quitter quand même']);
    return 'quit';
  }, { generating: true });
  assert.equal(leave, true);
});

test('other background tasks keep both choices', async () => {
  const leave = await guard.confirmBackgroundWorkDialog(async dialog => {
    assert.match(dialog.message, /interrompra/);
    assert.deepEqual(dialog.actions.map(action => action.label), ['Rester', 'Quitter quand même']);
    return 'stay';
  }, { generating: false });
  assert.equal(leave, false);
});

test('queued graph export allows home and keeps editing locked', async () => {
  const { buildToolbarInventory, toolbarAvailability } = await import('../src/store/toolbarModel.js');
  const table = toolbarAvailability(buildToolbarInventory({
    workspaceMode: 'advanced', editingLocked: true, advancedWorkActive: true,
  }));
  const { useAuthorCommandLock } = await import('../src/hooks/useAuthorCommandLock.js');
  const commands = runner(() => useAuthorCommandLock({
    isLocked: () => true, advancedWorkActive: true,
    commands: { newProject: () => 'home', openProject: assert.fail, save: assert.fail },
  })).render();
  assert.equal(commands.newProject(), 'home');
  assert.equal(commands.openProject(), null);
  assert.equal(commands.save(), null);
  assert.equal(table.newProject.available, true);
  assert.equal(table.openProject.available, false);
  assert.equal(table.saveProject.available, false);
});

test('generation starting during a close decision prevents destruction', async () => {
  const queue = runner(useRenderQueueStore).render();
  let notices = 0;
  const close = guard.createWindowCloseHandler({
    readCurrent: () => ({
      isGenerating: queue.isGenerating, saveHandlerRef: {},
      askSaveBeforeLeave: () => { queue.addJob({}); return true; },
      showChoiceDialog: dialog => { notices++; assert.equal(dialog.actions.length, 1); },
      beforeClose: assert.fail,
    }),
    win: { destroy: assert.fail },
  });
  await close({ preventDefault() {} });
  assert.equal(notices, 1);
});

test('aggregate blocks closing but closing does not count as generation', async () => {
  const { nativeGenerationLock } = await import('../src/store/nativeGenerationLock.js');
  const queue = runner(useRenderQueueStore).render();
  const calls = [];
  const close = guard.createWindowCloseHandler({
    readCurrent: () => ({
      isGenerating: queue.isGenerating, saveHandlerRef: {},
      askSaveBeforeLeave: () => { calls.push('save'); return true; },
      showChoiceDialog: dialog => calls.push(dialog.actions.map(action => action.label)),
    }),
    win: { destroy: () => calls.push('destroy') },
  });
  const permit = nativeGenerationLock.acquire({ owner: 'aggregate' });
  try {
    await close({ preventDefault() {} });
    assert.deepEqual(calls, [['Rester']]);
  } finally { permit.release(); }
  await close({ preventDefault() {} });
  assert.deepEqual(calls.slice(1), ['save', 'destroy']);
});

test('graph export locks its own opening only', async t => {
  const { useProjectStore } = await import('../src/store/projectStore.js');
  const { useAdvancedAuthoring } = await import('../src/hooks/useAdvancedAuthoring.js');
  const { useAuthorCommandLock } = await import('../src/hooks/useAuthorCommandLock.js');
  const { createAdvancedProject } = await import('../src/store/projectModel/authoring.js');
  const graph = createAdvancedProject({ payload: '{"document":{"stageNodes":[],"actionNodes":[]}}' });
  const applyGesture = async project => ({ project: { ...project, projectName: 'edited' }, report: {} });
  const app = runner(() => {
    const store = useProjectStore();
    const queue = useRenderQueueStore(store.workEpochRef.current);
    const advancedWorkActive = queue.advancedWorkActive;
    const author = useAdvancedAuthoring({ store, applyGesture, advancedWorkActive });
    const commands = useAuthorCommandLock({
      isLocked: author.isLocked, advancedWorkActive,
      commands: { newProject: store.resetProject, openProject: store.loadProject,
        openRecentProject: store.loadProject, openPack: () => true, save: () => true,
        saveAs: () => true, undo: store.undo },
    });
    return { store, queue, author, commands };
  });
  t.after(() => app.unmount());
  const render = () => { app.render(); app.flush(); return app.render(); };
  render().store.loadProject(graph);
  let live = render();
  live.author.hold('export');
  live.queue.addJob({ nature: 'advanced', epoch: live.store.workEpochRef.current });
  live = render();
  assert.equal(live.commands.save(), null);
  assert.equal((await live.author.runGesture({ gesture: 'note' })).status, 'held');
  live.commands.newProject();
  live = render();
  assert.equal(live.queue.advancedWorkActive, false);
  assert.equal(live.author.isLocked(), false);
  for (const [command, project] of [['openProject', { projectType: 'pack', rootEntries: [] }],
    ['openRecentProject', createAdvancedProject({ payload: '{"document":{"title":"B"}}' })], ['openProject', graph]]) {
    assert.ok(live.commands[command](project).allowed);
    live = render();
    assert.equal(live.queue.activeCount, 1);
    assert.ok(live.commands.openPack() && live.commands.save() && live.commands.saveAs());
    const before = live.store.project.projectName;
    if (project.projectType === 'pack') live.store.setProject({ ...live.store.project, projectName: 'edited' });
    else assert.equal((await live.author.runGesture({ gesture: 'note' })).status, 'applied');
    assert.equal(render().store.project.projectName, 'edited');
    render().commands.undo();
    live = render();
    assert.equal(live.store.project.projectName, before);
  }
  const staleEpoch = live.store.workEpochRef.current;
  live.author.hold('export');
  live.store.resetProject();
  live.queue.addJob({ nature: 'advanced', epoch: staleEpoch });
  live = render();
  assert.equal(live.author.isLocked(), false);
});

test('a graph failure still notifies after leaving its project', async () => {
  const { trackGenerationFailures, createGenerationFailureState } = await import('../src/store/production/generationFailureNotice.js');
  const jobs = [{ id: 'a', nature: 'advanced', epoch: 1, status: 'error' }];
  assert.ok(trackGenerationFailures(createGenerationFailureState([]), { jobs, queueVisible: false }).notice);
});

test('a completed export stays with the previous opening', async t => {
  const { useRenderQueueExecutor } = await import('../src/hooks/useRenderQueueExecutor.js');
  const { useAdvancedExport } = await import('../src/hooks/useAdvancedExport.js');
  const { useProjectStore } = await import('../src/store/projectStore.js');
  const { createAdvancedProject } = await import('../src/store/projectModel/authoring.js');
  const project = createAdvancedProject({ payload: '{"document":{"title":"A"}}' });
  const result = Promise.withResolvers();
  const lock = createNativeGenerationLock();
  const receipts = [];
  const app = runner(() => {
    const store = useProjectStore();
    const queue = useRenderQueueStore(store.workEpochRef.current);
    const view = useAdvancedExport({ store });
    useRenderQueueExecutor({
      jobs: queue.jobs, updateJob: queue.updateJob, appendLog: queue.appendLog,
      readAdvancedTicket: view.readTicket, lock, isRuntime: () => true,
      invoke: () => result.promise, subscribeProgress: () => () => {}, notify: () => {},
    });
    return { store, queue, view };
  });
  t.after(() => app.unmount());
  const render = () => { const live = app.render(); app.flush(); return live; };
  render().store.loadProject(project);
  const { store, queue, view } = render();
  const ticket = view.readTicket();
  queue.addJob({ nature: 'advanced', epoch: ticket.projectEpoch, ticketDocument: ticket.document,
    request: {}, onGenerated: data => receipts.push(data), sourceStorage: project.storage });
  render();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(render().queue.jobs[0].status, 'running');
  store.resetProject();
  store.loadProject(project);
  store.setProject({ ...store.readProject(), projectName: 'changed' });
  const current = store.readProject();
  result.resolve({ zipPath: '/pack.zip', packIdentity: 'old', conversions: [], destinations: [], warnings: [] });
  await new Promise(resolve => setImmediate(resolve));
  const job = render().queue.jobs[0];
  assert.equal(job.status, 'done');
  assert.equal(job.ownership, 'other-revision');
  assert.equal(job.result.packIdentity, 'old');
  assert.deepEqual(receipts, []);
  assert.equal(store.readProject(), current);
});
