// Fermer une session éphémère qui porte une recette que ce build ne sait pas
// lire : le dossier n'est pas nettoyé, le repère de conservation est posé par la
// commande Rust (la portée fs ne couvre pas les fichiers cachés sous Unix).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { runner } from './reactHookDriver.mjs';
import { createDiskHarness } from './tauriDiskHarness.mjs';

const { useProjectStore } = await import('../src/store/projectStore.js');
const { useWorkSession } = await import('../src/hooks/useWorkSession.js');
const { KEYS } = await import('../src/store/persistentSettings.js');
const noop = () => {};
const ref = (current) => ({ current });

async function withSession(run) {
  const cleaned = [];
  const retained = [];
  const harness = await createDiskHarness({ commands: {
    list_session_recoveries: () => [],
    create_session_workspace: () => harness.mkdirp('session-1'),
    cleanup_session_workspace: async ({ path }) => { cleaned.push(path); await fs.rm(path, { recursive: true, force: true }); },
    retain_session_workspace: async ({ path }) => { retained.push(path); },
  } });
  harness.settings.setItem(KEYS.WORKSPACE_DIR, harness.workspace);
  const stores = runner(() => useProjectStore());
  let store = stores.render();
  const refs = {
    workspaceDirRef: ref(''), savedSnapshotRef: ref(null), autoSavePathRef: ref(null),
    autoSaveSnapshotRef: ref(null), mediaLibraryCountRef: ref(0), importedPackPendingMetaRef: ref(false),
  };
  const sessions = runner(() => useWorkSession({
    store, ...refs, sdStore: { clearDone: noop }, xttsStore: { clearDone: noop },
    showErrorDialog: noop, showChoiceDialog: async () => 'cancel',
    useWorkspaceForNewProjects: false, configuredWorkspaceDir: harness.workspace,
    setConfiguredWorkspaceDir: noop, setWorkspaceDirState: noop, setAutoSavedPath: noop,
    setMediaLibraryPaths: noop, mediaLibraryPaths: [], mediaTags: {}, currentWorkSnapshot: null,
  }));
  const current = () => { store = stores.render(); return sessions.render(); };
  try {
    await run({ cleaned, retained, current, setRecipes: (recipes) => { stores.render().setAudioRecipes(recipes); store = stores.render(); } });
  } finally { await harness.dispose(); }
}

async function openSession(current) {
  let folder;
  await current().runFunnelLanding('pack', async (dir) => { folder = dir; }, { forceEphemeral: true, applyProjectType: false });
  assert.equal(current().sessionMode, 'ephemeral');
  return folder;
}

test('la fermeture d’une session avec recette opaque pose le repère et ne nettoie pas', async () => {
  await withSession(async ({ cleaned, retained, current, setRecipes }) => {
    const folder = await openSession(current);
    setRecipes({ './futur.flac': { version: 99, sources: [] } });
    await current().cleanupEphemeralSession();
    assert.deepEqual(retained, [folder]);
    assert.deepEqual(cleaned, []);
  });
});

test('la fermeture d’une session sans recette opaque nettoie et ne pose aucun repère', async () => {
  await withSession(async ({ cleaned, retained, current }) => {
    const folder = await openSession(current);
    await current().cleanupEphemeralSession();
    assert.deepEqual(retained, []);
    assert.deepEqual(cleaned, [folder]);
  });
});
