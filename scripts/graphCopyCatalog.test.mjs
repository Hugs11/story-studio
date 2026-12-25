// Copie graphe d'un projet par menus, sur fichiers réels : la copie reprend la
// médiathèque de l'original (tags, sons gardés en réserve) et ses recettes
// audio (montages de l'atelier), comme un enregistrement complet.
//
// Le moteur (`copy_project_to_graph`, rangement, garde) est doublé : ce banc
// éprouve l'écriture et la relecture du fichier de la copie, pas la conversion.

import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import test from 'node:test';
import './reactHookDriver.mjs';
import { createDiskHarness } from './tauriDiskHarness.mjs';

const recipeFixture = JSON.parse(await fs.readFile(new URL('./fixtures/audio-recipe-v1.json', import.meta.url), 'utf8'));
const PAYLOAD = JSON.stringify({ payloadVersion: 1, document: {}, context: {} });

const { useGraphCopy } = await import('../src/hooks/useGraphCopy.js');
const { createGraphCopyFlow } = await import('../src/hooks/graphCopyFlow.js');
const io = await import('../src/store/projectIO.js');
const { normalizeWorkProject } = await import('../src/store/projectWorkState.js');

const CREATE_COPY = 'copy';

async function setUp() {
  const harness = await createDiskHarness({
    commands: {
      copy_project_to_graph: ({ projectJson }) => {
        const exported = JSON.parse(projectJson);
        return {
          payload: PAYLOAD,
          mediaBindings: [{ assetRef: 'conte.wav', path: exported.rootEntries[0].audio, status: 'resolved' }],
        };
      },
      read_advanced_graph_view: () => ({ stages: [], actions: [] }),
      verify_project_graph_copy: () => null,
      validate_advanced_payload: () => ({}),
    },
  });
  const dir = await harness.mkdirp('projet');
  await harness.writeFile('projet/medias/conte.wav', 'conte');
  await harness.writeFile('projet/medias/voix.wav', 'voix');
  await harness.writeFile('projet/medias/pluie.wav', 'pluie');
  const story = `${dir}/medias/conte.wav`;
  const reserve = `${dir}/medias/pluie.wav`;
  const recipe = structuredClone(recipeFixture);
  recipe.sources[0].path = `${dir}/medias/voix.wav`;
  const project = normalizeWorkProject({
    projectType: 'pack',
    projectName: 'Contes',
    packMetadata: { title: 'Contes' },
    rootEntries: [{ id: 'histoire-1', type: 'story', name: 'Le conte', audio: story }],
  });
  const catalog = {
    mediaTags: { [story]: ['voix'] },
    mediaLibraryPaths: [reserve],
    audioRecipes: { [story]: recipe },
  };
  const original = `${dir}/Contes.mbah`;
  await io.saveProject(project, original, null, catalog);
  return { harness, dir, story, reserve, project, catalog, original };
}

function assertCatalogKept(opened, { story, reserve }) {
  assert.equal(opened.data.authoringMode, 'advanced');
  assert.ok(opened.audioRecipes?.[story], 'le montage de l’atelier reste éditable dans la copie');
  assert.deepEqual(opened.mediaTags[story], ['voix']);
  assert.ok(opened.mediaLibraryPaths.includes(reserve), 'le son gardé en réserve reste dans la médiathèque');
}

test('« Continuer dans l’éditeur graphe… » : la copie garde tags, sons en réserve et montages', async () => {
  const setup = await setUp();
  const { harness, dir, project, catalog, original } = setup;
  try {
    // L'original enregistré porte bien les trois.
    const saved = await io.loadProjectFromPath(original);
    assert.ok(saved.audioRecipes?.[setup.story] && saved.mediaTags[setup.story] && saved.mediaLibraryPaths.includes(setup.reserve));

    let opened = null;
    const flow = useGraphCopy({
      projectRef: { current: project },
      savePathRef: { current: original },
      mediaTagsRef: { current: catalog.mediaTags },
      mediaLibraryPathsRef: { current: catalog.mediaLibraryPaths },
      readAudioRecipes: () => catalog.audioRecipes,
      handleSave: async () => original,
      confirmSaveBeforeLeaveCurrent: async () => true,
      applyLoadedProject: async (result) => { opened = result; },
      showChoiceDialog: async () => CREATE_COPY,
      showErrorDialog: (dialog) => assert.fail(dialog.message),
    });
    assert.equal(await flow.continueInGraph(), true);

    const copyPath = `${dir}/Contes - graphe.mbah`;
    assert.equal(opened.path, copyPath);
    assertCatalogKept(opened, setup);
    assertCatalogKept(await io.loadProjectFromPath(copyPath), setup);
    // Même dossier que l'original : mêmes chemins relatifs dans le fichier.
    const written = JSON.parse(await fs.readFile(copyPath, 'utf8'));
    assert.deepEqual(written.mediaLibraryPaths.includes('./medias/pluie.wav'), true);
    assert.deepEqual(Object.keys(written.audioRecipes), ['./medias/conte.wav']);
  } finally {
    await harness.dispose();
  }
});

test('depuis le graphe, un projet par menus ouvert puis copié garde aussi sa médiathèque', async () => {
  const setup = await setUp();
  const { harness, dir, original } = setup;
  try {
    const loaded = await io.loadProjectFromPath(original);
    let opened = null;
    const run = createGraphCopyFlow({
      currentProject: () => ({ authoringMode: 'advanced' }),
      currentSavePath: () => null,
      choose: async () => CREATE_COPY,
      showError: (dialog) => assert.fail(dialog.message),
      fileExists: async (path) => fs.access(path).then(() => true, () => false),
      buildCopy: async () => {
        const { buildGraphCopy } = await import('../src/store/graphCopy.js');
        const { invoke } = await import('@tauri-apps/api/core');
        return buildGraphCopy(loaded.data, { invokeCommand: invoke });
      },
      writeNewFile: io.writeNewProjectFile,
      openCopy: async (path) => { opened = await io.loadProjectFromPath(path); },
    });
    assert.equal(await run.routeLoadedProject(loaded), true);
    assert.equal(opened.path, `${dir}/Contes - graphe.mbah`);
    assertCatalogKept(opened, setup);
  } finally {
    await harness.dispose();
  }
});
