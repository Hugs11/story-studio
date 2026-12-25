import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { beginProjectMediaOutput } from '../src/store/projectMediaOutput.js';
import { createProjectStorage } from '../src/store/projectStorage.js';
import { createProjectPictogramFiles } from '../src/pictograms/projectPictogramFiles.js';
import {
  assignPictogram, isPictogramTargetSupported, PICTOGRAM_ASSIGNMENT, preparePictogramDraft, PICTOGRAM_DRAFT,
} from '../src/pictograms/pictogramAssignment.js';
import { advancedStagePictogramSuggestion } from '../src/pictograms/suggestionContext.js';
import { useProjectContextValue } from '../src/hooks/useProjectContextValue.js';

// Écran de l'éditeur graphe. L'hôte est celui de l'application (`useProjectContextValue`),
// branché sur des mutations et une session factices. Attentes écrites à la main.
const KEY = '1f984';
const root = new URL('../', import.meta.url);
const manifest = JSON.parse(readFileSync(new URL('src/pictograms/manifest.json', root), 'utf8'));
const bytesOf = (key) => new Uint8Array(readFileSync(fileURLToPath(new URL(`public/pictograms/picto-${key}.png`, root))));
const DIR = '/ws/images-generees/Mon projet';
const PATH = `${DIR}/picto-${KEY}.png`;

function memoryDisk({ delayWrite = 0 } = {}) {
  const files = new Map();
  return {
    files,
    fs: {
      async join(...parts) { return parts.join('/'); },
      async mkdir() {},
      async writeFile(path, bytes, { createNew } = {}) {
        if (delayWrite) await new Promise((resolve) => setTimeout(resolve, delayWrite));
        if (createNew && files.has(path)) throw new Error('Le fichier existe (os error 17)');
        files.set(path, new Uint8Array(bytes));
      },
      async readFile(path) {
        if (!files.has(path)) throw new Error('No such file');
        return files.get(path);
      },
      async remove(path) { files.delete(path); },
    },
  };
}

function files(disk) {
  return createProjectPictogramFiles({
    fs: disk.fs,
    expectedHash: async (key) => manifest.pictogrammes[key]?.sha256 ?? null,
    loadCatalogBytes: async (key) => bytesOf(key),
    begin: (context) => beginProjectMediaOutput(context, { invokeCommand: async () => 'Mon projet' }),
  });
}

function contextValue({ state, mutations, mediaStorage, authoring = null, stages = null }) {
  return useProjectContextValue({
    mediaStorage,
    readMediaStorage: () => state.mediaStorage,
    project: state.project,
    advancedAuthoring: authoring,
    advancedStages: stages,
    readAdvancedStages: stages ? () => state.stages : null,
    sdStore: { sdSettings: {}, jobs: [] },
    xttsStore: { jobs: [] },
    pathAudit: {},
    mediaMutations: mutations,
    workEpochRef: { get current() { return state.epoch; } },
  });
}

test('cibles d’Écran : image seulement, Écran explicite', () => {
  assert.equal(isPictogramTargetSupported({ scope: 'advancedStage', entryId: 'u1', stageId: 'u1', field: 'image' }), true);
  assert.equal(isPictogramTargetSupported({ scope: 'advancedStage', entryId: 'u1', stageId: 'u1', field: 'audio' }), false);
  assert.equal(isPictogramTargetSupported({ scope: 'advancedStage', entryId: 'u1', field: 'image' }), false);
});

test('suggestion d’un Écran : nom d’auteur seulement, jamais le repli ni un nom automatique', () => {
  const stage = (name) => ({ uuid: 'u1', name: name === null ? { presence: 'null' } : { presence: 'value', value: name } });
  assert.equal(advancedStagePictogramSuggestion({}, stage('La lune')).title, 'La lune');
  assert.equal(advancedStagePictogramSuggestion({}, stage('Écran 4')).title, '');
  assert.equal(advancedStagePictogramSuggestion({}, stage(null)).title, '');
  assert.equal(advancedStagePictogramSuggestion({}, stage('u1')).title, '');
  assert.equal(advancedStagePictogramSuggestion({}, stage('Stage title')).title, '');
});

// ── Éditeur graphe ──

function setupAdvanced({ busy = 0 } = {}) {
  const disk = memoryDisk();
  const storage = createProjectStorage();
  const mediaStorage = { root: '/ws', storage, ephemeral: false };
  const state = {
    epoch: 4,
    mediaStorage,
    gestures: [],
    project: {
      storage,
      authoringMode: 'advanced',
      packMetadata: { title: 'Graphe', language: 'fr' },
      authoring: { mediaBindings: [{ assetRef: 'vieille.png', path: '/ws/vieille.png', status: 'resolved' }] },
    },
    stages: [
      { uuid: 'u1', label: 'La lune', name: 'La lune', imageRef: 'vieille.png', audioRef: null },
      { uuid: 'u2', label: 'Écran 2', name: 'Écran 2', imageRef: 'vieille.png', audioRef: null },
    ],
  };
  let refusals = busy;
  const authoring = {
    async runGestureFor(name, build) {
      if (refusals > 0) { refusals -= 1; return { status: 'busy' }; }
      let gesture;
      try { gesture = build(state.project); } catch (error) { return { status: 'refused', error }; }
      state.gestures.push({ name, gesture });
      const location = gesture.update.location;
      if (location) {
        state.project = { ...state.project, authoring: { mediaBindings: [...state.project.authoring.mediaBindings, { assetRef: gesture.update.assetRef, path: location.path, status: 'resolved' }] } };
      }
      state.stages = state.stages.map((stage) => (stage.uuid === gesture.stageUuid ? { ...stage, imageRef: gesture.update.assetRef } : stage));
      return { status: 'applied' };
    },
    async whenIdle() {},
  };
  const mutations = { readProject: () => state.project };
  const value = () => contextValue({ state, mutations, mediaStorage, authoring, stages: state.stages });
  return { disk, state, value, files: files(disk) };
}

const advancedTarget = (stageId, stageName) => ({ scope: 'advancedStage', entryId: stageId, stageId, field: 'image', stageName });

test('éditeur graphe : un seul geste set-stage-media sur l’Écran, l’autre Écran garde l’ancienne référence', async () => {
  const context = setupAdvanced({ busy: 1 });
  const { pictograms } = context.value();
  const result = await assignPictogram({
    capture: pictograms.capture(advancedTarget('u1', 'La lune'), '/ws/vieille.png'), key: KEY, host: pictograms.host, files: context.files,
  });
  assert.equal(result.status, PICTOGRAM_ASSIGNMENT.ASSIGNED);
  assert.equal(context.state.gestures.length, 1);
  const { name, gesture } = context.state.gestures[0];
  assert.equal(name, 'set-stage-media');
  assert.equal(gesture.stageUuid, 'u1');
  assert.equal(gesture.field, 'image');
  assert.equal(gesture.update.location.path, PATH);
  assert.equal(context.state.stages[1].imageRef, 'vieille.png');
  assert.equal(context.state.project.authoring.mediaBindings[0].path, '/ws/vieille.png');
});

test('éditeur graphe : PNG déjà lié à un autre Écran → référence partagée sans chemin, jamais re-pointée', async () => {
  const context = setupAdvanced();
  const first = context.value().pictograms;
  await assignPictogram({ capture: first.capture(advancedTarget('u1', 'La lune'), '/ws/vieille.png'), key: KEY, host: first.host, files: context.files });
  const second = context.value().pictograms;
  const result = await assignPictogram({ capture: second.capture(advancedTarget('u2', 'Écran 2'), '/ws/vieille.png'), key: KEY, host: second.host, files: context.files });
  assert.equal(result.status, PICTOGRAM_ASSIGNMENT.ASSIGNED);
  const { gesture } = context.state.gestures[1];
  assert.equal(gesture.update.assetRef, context.state.gestures[0].gesture.update.assetRef);
  assert.equal(gesture.update.location, undefined);
});

for (const [label, change] of [
  ['Écran supprimé', (state) => { state.stages = state.stages.slice(1); }],
  ['Écran renommé', (state) => { state.stages = state.stages.map((stage, i) => (i === 0 ? { ...stage, name: 'Le soleil' } : stage)); }],
  ['image remplacée', (state) => {
    state.project = { ...state.project, authoring: { mediaBindings: [...state.project.authoring.mediaBindings, { assetRef: 'comfy.png', path: '/ws/comfy.png', status: 'resolved' }] } };
    state.stages = state.stages.map((stage, i) => (i === 0 ? { ...stage, imageRef: 'comfy.png' } : stage));
  }],
]) {
  test(`éditeur graphe : ${label} avant l’écriture → refus, aucun geste`, async () => {
    const context = setupAdvanced();
    const opened = context.value().pictograms;
    const capture = opened.capture(advancedTarget('u1', 'La lune'), '/ws/vieille.png');
    change(context.state);
    const live = context.value().pictograms;
    const result = await assignPictogram({ capture, key: KEY, host: live.host, files: context.files });
    assert.equal(result.status, PICTOGRAM_ASSIGNMENT.CONFLICT);
    assert.equal(context.state.gestures.length, 0);
    assert.equal(context.disk.files.has(PATH), false);
  });
}

test('éditeur graphe : image changée entre le contrôle et l’envoi du geste → le geste est refusé à l’assemblage', async () => {
  const context = setupAdvanced({ busy: 1 });
  const { pictograms } = context.value();
  const capture = pictograms.capture(advancedTarget('u1', 'La lune'), '/ws/vieille.png');
  const host = {
    ...pictograms.host,
    // Le geste attend le repos ; pendant ce temps, l’Écran reçoit une autre image.
    assign: (target, path, options) => {
      const pending = pictograms.host.assign(target, path, options);
      context.state.stages = context.state.stages.map((stage, i) => (i === 0 ? { ...stage, imageRef: null } : stage));
      return pending;
    },
  };
  const result = await assignPictogram({ capture, key: KEY, host, files: context.files });
  assert.equal(result.status, PICTOGRAM_ASSIGNMENT.CONFLICT);
  assert.equal(context.state.gestures.length, 0);
});

test('projet changé pendant l’écriture → périmé, aucun geste', async () => {
  const context = setupAdvanced();
  const { pictograms } = context.value();
  const capture = pictograms.capture(advancedTarget('u1', 'La lune'), '/ws/vieille.png');
  context.state.epoch = 5;
  const result = await assignPictogram({ capture, key: KEY, host: context.value().pictograms.host, files: context.files });
  assert.equal(result.status, PICTOGRAM_ASSIGNMENT.STALE);
  assert.equal(context.state.gestures.length, 0);
});

test('l’hôte d’un projet graphe refuse les cibles de l’arbre', async () => {
  const context = setupAdvanced();
  const { pictograms } = context.value();
  assert.equal(pictograms.host.assign({ nodeType: 'root', entryId: 'root', field: 'rootImage' }, PATH), false);
});

// ── Couverture d'un projet graphe (brouillon de la fiche du pack) ──

test('couverture d’un projet graphe : PNG prêt dans le projet, aucun geste ni champ écrit avant « Appliquer »', async () => {
  const context = setupAdvanced();
  const { pictograms } = context.value();
  const before = context.state.project;
  const prepared = await preparePictogramDraft({
    capture: pictograms.capture({ draft: true, name: 'Graphe' }, null), key: KEY, host: pictograms.host, files: context.files,
  });
  assert.equal(prepared.status, PICTOGRAM_DRAFT.PREPARED);
  assert.equal(prepared.path, PATH);
  assert.equal(context.disk.files.has(PATH), true);
  assert.equal(context.state.gestures.length, 0);
  assert.equal(context.state.project, before);
});

test('couverture d’un projet graphe : projet changé pendant l’écriture → périmé, copie inédite retirée', async () => {
  const context = setupAdvanced();
  const { pictograms } = context.value();
  const capture = pictograms.capture({ draft: true, name: 'Graphe' }, null);
  context.state.epoch = 9;
  const prepared = await preparePictogramDraft({ capture, key: KEY, host: context.value().pictograms.host, files: context.files });
  assert.equal(prepared.status, PICTOGRAM_DRAFT.STALE);
  assert.equal(context.disk.files.has(PATH), false);
});
