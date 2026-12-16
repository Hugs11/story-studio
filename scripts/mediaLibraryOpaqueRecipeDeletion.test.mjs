// Une recette que ce build ne sait pas lire peut dépendre de n'importe quel
// fichier : la suppression disque est refusée, mais retirer un média du
// catalogue n'efface rien et reste possible.
import test from 'node:test';
import assert from 'node:assert/strict';
import { runner } from './reactHookDriver.mjs';
import { createDiskHarness } from './tauriDiskHarness.mjs';

const { useMediaLibraryPaths } = await import('../src/hooks/useMediaLibraryPaths.js');
const { pathKey } = await import('../src/utils/fileUtils.js');
const { validAudioRecipe } = await import('./fixtures/validAudioRecipe.mjs');

async function withLibrary(recipes, run) {
  const deleted = [];
  const harness = await createDiskHarness({ commands: {
    delete_workspace_media_file: ({ path }) => { deleted.push(path); },
  } });
  try {
    const tagsDeleted = [];
    const store = {
      project: { schemaVersion: 3, projectType: 'pack', rootEntries: [] },
      readAudioRecipes: () => recipes,
      deleteMediaTagsForPath: (path) => tagsDeleted.push(path),
    };
    const library = runner(() => useMediaLibraryPaths({
      store, sdStore: { jobs: [] }, xttsStore: { jobs: [], removeJob() {} }, workspaceDirRef: { current: harness.workspace },
    }));
    const media = harness.dir('workspace/fichiers-importes/sans-rapport.mp3');
    let api = library.render();
    api.addPathsToMediaLibrary([media]);
    api = library.render();
    await run({ api: () => { api = library.render(); return api; }, media, deleted, tagsDeleted });
  } finally {
    await harness.dispose();
  }
}

const opaque = { './futur.flac': { version: 99, sources: [] } };

test('avec une recette opaque, le retrait du catalogue réussit et la suppression disque est refusée', async () => {
  await withLibrary(opaque, async ({ api, media, deleted, tagsDeleted }) => {
    const refused = await api().handleDeleteMedia({ path: media }, { deleteFromDisk: true });
    assert.equal(refused.blocked, true);
    assert.equal(refused.removed, false);
    assert.deepEqual(deleted, []);
    assert.ok(api().mediaLibraryPathsRef.current.some((path) => pathKey(path) === pathKey(media)));

    const removed = await api().handleDeleteMedia({ path: media });
    assert.equal(removed.removed, true);
    assert.equal(removed.blocked ?? false, false);
    assert.deepEqual(deleted, []);
    assert.deepEqual(tagsDeleted, [media]);
    assert.equal(api().mediaLibraryPathsRef.current.some((path) => pathKey(path) === pathKey(media)), false);
  });
});

test('sans recette opaque, la suppression disque d’un média sans rapport reste possible', async () => {
  await withLibrary({ './produit.flac': validAudioRecipe(['./voix.wav']) }, async ({ api, media, deleted }) => {
    const result = await api().handleDeleteMedia({ path: media }, { deleteFromDisk: true });
    assert.equal(result.removed, true);
    assert.deepEqual(deleted, [media]);
  });
});

test('une source de recette lisible est protégée du geste de suppression disque', async () => {
  const recipes = {};
  await withLibrary(recipes, async ({ api, media, deleted }) => {
    recipes['./produit.flac'] = validAudioRecipe([media]);
    const result = await api().handleDeleteMedia({ path: media }, { deleteFromDisk: true });
    assert.equal(result.blocked, true);
    assert.equal(result.removed, false);
    assert.deepEqual(deleted, []);
    assert.ok(api().mediaLibraryPathsRef.current.some((path) => pathKey(path) === pathKey(media)));
  });
});

test('une source protégée reste retirable du catalogue sans effacer le disque', async () => {
  const recipes = {};
  await withLibrary(recipes, async ({ api, media, deleted }) => {
    recipes['./mediatheque.flac'] = validAudioRecipe([media]);
    const result = await api().handleDeleteMedia({ path: media });
    assert.equal(result.removed, true);
    assert.deepEqual(deleted, []);
    assert.deepEqual(api().mediaLibraryPathsRef.current, []);
    assert.ok(recipes['./mediatheque.flac']);
  });
});

test('retirer la recette libère la source au prochain geste, même avec un ancien item protégé', async () => {
  const recipes = {};
  await withLibrary(recipes, async ({ api, media, deleted }) => {
    recipes['./mediatheque.flac'] = validAudioRecipe([media]);
    assert.equal((await api().handleDeleteMedia({ path: media }, { deleteFromDisk: true })).blocked, true);
    delete recipes['./mediatheque.flac'];
    const result = await api().handleDeleteMedia({ path: media, recipeSource: true }, { deleteFromDisk: true });
    assert.equal(result.removed, true);
    assert.deepEqual(deleted, [media]);
  });
});
