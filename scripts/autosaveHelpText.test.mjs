// Régression : l'aide « Enregistrement automatique » (Préférences → Enregistrement)
// décrit ce que fait réellement l'échéance de 5 minutes pour un projet jamais
// enregistré, selon « Utiliser l'emplacement de travail pour les nouveaux projets » :
// - désactivé (défaut) : le travail reste dans l'instantané de sa session
//   temporaire, proposé en reprise ; rien n'est écrit dans `sauvegardes/` ;
// - activé : une copie est écrite dans `sauvegardes/` de l'emplacement de travail.
//
// Session, store et enregistrement automatique réels, sur de vrais fichiers.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { runner } from './reactHookDriver.mjs';
import { createDiskHarness } from './tauriDiskHarness.mjs';

const { useWorkSession } = await import('../src/hooks/useWorkSession.js');
const { useProjectStore } = await import('../src/store/projectStore.js');
const { useAutosave } = await import('../src/hooks/useAutosave.js');
const { createWorkSnapshot } = await import('../src/store/projectHelpers.js');
const noop = () => {};
const ref = current => ({ current });
const help = JSON.parse(await fs.readFile(new URL('../src/locales/fr/settings.json', import.meta.url)))['save.auto.description'];

async function autosaveNewProject(t, useWorkspaceForNewProjects) {
  const relative = 'sessions/story_studio_session_4242_1_0';
  const disk = await createDiskHarness({ commands: {
    create_session_workspace: () => disk.mkdirp(relative),
    list_session_recoveries: () => [],
  } });
  t.after(() => disk.dispose());
  const snapshotPath = disk.dir(relative) + '/.session-recovery.mbah';
  const refs = {
    savedSnapshotRef: ref(null), autoSavePathRef: ref(null), autoSaveSnapshotRef: ref(null),
    workspaceDirRef: ref(disk.workspace), mediaLibraryCountRef: ref(0), setAutoSavedPath: noop,
  };
  const app = runner(() => {
    const store = useProjectStore();
    const session = useWorkSession({
      ...refs, store, configuredWorkspaceDir: disk.workspace, useWorkspaceForNewProjects,
      setConfiguredWorkspaceDir: noop, setWorkspaceDirState: noop, importedPackPendingMetaRef: ref(false),
      mediaLibraryPaths: [], mediaTags: store.mediaTags, audioRecipes: store.audioRecipes,
      currentWorkSnapshot: createWorkSnapshot(store.project, [], store.mediaTags, store.audioRecipes),
      showErrorDialog: noop, showChoiceDialog: async () => null,
    });
    return { store, session };
  });
  t.after(() => app.unmount());
  const render = () => { const result = app.render(); app.flush(); return result; };
  await render().session.prepareNewWorkSession('pack');
  render().store.markPristine();
  render().store.updateProjectName('Renard');
  render().store.addStory(null, '/usr/share/sounds/alsa/Front_Left.wav');
  const { store, session } = render();
  await session.ephemeralSnapshotSeedStateRef.current.writeChain;
  // L'échéance de 5 minutes est capturée puis déclenchée, sans attente réelle.
  const timer = t.mock.method(globalThis, 'setInterval', () => 0);
  const autosave = runner(() => useAutosave({
    acquireRecoverySlot: async () => () => {},
    ...refs, ...session, enabled: true, backupLimit: 3, projectRef: ref(store.project),
    workEpochRef: store.workEpochRef, mediaTagsRef: ref(store.mediaTags),
    mediaLibraryPathsRef: ref([]), readAudioRecipes: store.readAudioRecipes,
    savePathRef: ref(store.savePath), isSavingRef: ref(false),
  }));
  autosave.render();
  autosave.flush();
  const [tick, delay] = timer.mock.calls[0].arguments;
  timer.mock.restore();
  assert.equal(delay, 300000);
  await tick();
  autosave.unmount();
  const dir = disk.workspace + '/sauvegardes';
  const copies = (await disk.exists(dir) ? await fs.readdir(dir) : []).filter(name => name.endsWith('.mbah'));
  return { copies, snapshotPath };
}

test('aide de l’enregistrement automatique : emplacement de travail désactivé (défaut), le filet est la session temporaire', async t => {
  const { copies, snapshotPath } = await autosaveNewProject(t, false);
  assert.deepEqual(copies, []);
  const data = JSON.parse(await fs.readFile(snapshotPath));
  assert.equal(data.projectName, 'Renard');
  assert.equal(data.rootEntries.length, 1);
  assert.match(help, /session temporaire/);
  assert.match(help, /reprise/);
  assert.doesNotMatch(help, /Un projet jamais enregistré est copié dans le dossier sauvegardes\//);
});

test('aide de l’enregistrement automatique : emplacement de travail activé, une copie dans sauvegardes/', async t => {
  const { copies } = await autosaveNewProject(t, true);
  assert.equal(copies.length, 1);
  assert.match(help, /emplacement de travail/);
  assert.match(help, /sauvegardes\//);
});
