// Copie consolidée d'un projet, parcourue comme dans l'application.
//
// Préférences → Projets et médias → « Consolider le projet », puis ouverture de
// la copie et enregistrement avec versions de sécurité. Les hooks réels
// (`useProjectStore`, `useMediaLibraryPaths`, `useSaveProgress`,
// `useAppPreferences`) et le vrai `projectIO` travaillent sur un disque
// temporaire ; seuls les dialogues et le transport IPC sont doublés.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { runner } from './reactHookDriver.mjs';
import { createDiskHarness } from './tauriDiskHarness.mjs';
import { validAudioRecipe } from './fixtures/validAudioRecipe.mjs';

const { useProjectStore } = await import('../src/store/projectStore.js');
const { useMediaLibraryPaths } = await import('../src/hooks/useMediaLibraryPaths.js');
const { useAppPreferences } = await import('../src/hooks/useAppPreferences.js');
const { useSaveProgress } = await import('../src/hooks/useSaveProgress.js');
const { loadProject } = await import('../src/store/projectIO.js');
const { KEYS } = await import('../src/store/persistentSettings.js');
const { normalizeWindowsPath } = await import('../src/utils/fileUtils.js');
const { createMediaTagLookup } = await import('../src/store/mediaTags.js');
const { findFieldRecipe } = await import('../src/components/AudioWorkshop/fieldMontage.js');

const noop = () => {};
const ref = (current) => ({ current });

async function consolidatedSession(t, { catalog = false } = {}) {
  const disk = await createDiskHarness();
  t.after(() => disk.dispose());
  disk.settings.setItem(KEYS.WORKSPACE_DIR, disk.workspace);
  const used = await disk.writeFile('medias/Front_Left.wav', 'son-utilise');
  const reserve = await disk.writeFile('medias/Front_Right.wav', 'son-en-reserve');
  const destination = await disk.mkdirp('portable');
  const source = `${disk.workspace}/Renard.mbah`;
  const options = {
    configuredWorkspaceDir: disk.workspace,
    autoSaveEnabled: true,
    autoSaveBackupLimit: 3,
    savedSnapshotRef: ref(null),
    autoSaveSnapshotRef: ref(null),
    isSavingRef: ref(false),
    setSaveToast: noop,
    setRecentProjects: noop,
    showErrorDialog: (error) => assert.fail(JSON.stringify(error)),
    showConfirmDialog: () => assert.fail('confirmation inattendue'),
    maybeOfferTransferIntoProject: async (project) => ({ project, changed: false, copies: [] }),
  };
  let store; let library; let saves; let preferences;
  const app = runner(() => {
    store = useProjectStore();
    library = useMediaLibraryPaths({ store });
    saves = useSaveProgress({ ...options, store, ...library });
    preferences = useAppPreferences({
      ...options,
      store,
      mediaLibraryPathsRef: library.mediaLibraryPathsRef,
      setSaveProgress: noop,
    });
  });
  const render = () => app.render();
  render();
  store.setProjectType('pack');
  render();
  store.updateProjectName('Renard');
  render();
  store.addStory(null, used);
  if (catalog) {
    library.addPathsToMediaLibrary([used, reserve]);
    store.addMediaTag(used, 'Papa');
    store.setAudioRecipes({ [used]: validAudioRecipe() });
  }
  render();

  async function open(path) {
    disk.answerOpen(path);
    const result = await loadProject();
    store.loadProject(result.data);
    store.setSavePath(result.path);
    store.setMediaTags(result.mediaTags);
    store.setAudioRecipes(result.audioRecipes);
    library.setMediaLibraryPaths(result.mediaLibraryPaths);
    render();
    return store.project.rootEntries;
  }

  disk.answerSave(source);
  assert.equal(await saves.handleSave(), source);
  assert.equal((await open(source))[0].audio, normalizeWindowsPath(used));
  if (catalog) {
    assert.ok(library.mediaLibraryPaths.includes(reserve), 'réserve gardée par l’enregistrement normal');
    assert.deepEqual(store.mediaTags[used], ['Papa'], 'tag gardé par l’enregistrement normal');
  }
  disk.answerOpen(destination);
  const consolidated = await preferences.handleConsolidateProject();
  assert.deepEqual(consolidated.errors, []);
  const copy = consolidated.path;
  const audio = (await open(copy))[0].audio;
  assert.ok(audio.startsWith(normalizeWindowsPath(`${destination}/assets/audio/`)), audio);
  await fs.access(audio);

  return {
    disk, copy, audio, destination, used, reserve, store, library, open,
    async addStoryAndSave() {
      store.addStory(null, reserve);
      render();
      assert.equal(await saves.handleSave(), copy);
      assert.equal((await open(copy)).length, 2);
    },
  };
}

test('la copie consolidée garde les tags des médias et les sons en réserve de la médiathèque', async (t) => {
  const session = await consolidatedSession(t, { catalog: true });
  const { store, library, audio, destination, used, reserve, disk } = session;
  assert.deepEqual(createMediaTagLookup(store.mediaTags)(audio), ['Papa'], 'le tag suit le son copié');
  const kept = library.mediaLibraryPaths.find((path) => path.endsWith('/Front_Right.wav'));
  assert.ok(kept, 'le son en réserve reste dans la médiathèque');
  assert.ok(kept.startsWith(`${destination}/assets/audio/`), `réserve copiée dans assets/ : ${kept}`);
  assert.equal(await disk.readFile(kept), 'son-en-reserve');
  assert.ok(!library.mediaLibraryPaths.includes(used), 'aucune entrée ne désigne encore l’original');
  assert.equal(await disk.readFile(reserve), 'son-en-reserve', 'l’original reste en place');
});

test('une version de sécurité d’une copie consolidée rouverte retrouve ses médias', async (t) => {
  const session = await consolidatedSession(t);
  await session.addStoryAndSave();
  const dir = `${session.disk.workspace}/sauvegardes/versions-securite`;
  const files = await fs.readdir(dir);
  assert.equal(files.length, 1);
  const stories = await session.open(`${dir}/${files[0]}`);
  assert.equal(stories.length, 1, 'la version précédente, à une histoire');
  assert.equal(stories[0].audio, session.audio, 'le son de la copie, pas un chemin sous versions-securite');
  assert.equal(await session.disk.exists(stories[0].audio), true, stories[0].audio);
});

test('an audio edit stays editable in the consolidated copy', async (t) => {
  const { store, audio } = await consolidatedSession(t, { catalog: true });
  assert.deepEqual(findFieldRecipe(store.audioRecipes, audio), validAudioRecipe());
});
