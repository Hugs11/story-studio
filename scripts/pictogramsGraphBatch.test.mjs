// Un lot de pictogrammes sur les Écrans de l'éditeur graphe (application, cibles, bouton). Le store, la session d'auteur,
// l'hôte (`useProjectContextValue`), l'application du lot et la voie des fichiers sont ceux de production ;
// sont doublés : le codec Rust des gestes (mêmes refus que `bind_created_media` et `unique_stage_index`),
// la relecture de la vue, qui arrive en retard comme dans l'application, et le disque, en mémoire.
// Attentes écrites à la main.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { fileURLToPath } from 'node:url';
import { act, createElement as h, useEffect, useRef } from 'react';
import { createRoot } from 'react-dom/client';
import { installMountedDom } from './treeMountedDom.mjs';
import './chromeBench.mjs';

registerHooks({ resolve(id, ctx, next) { return next(id.endsWith('/projectModel') ? `${id}.js` : id, ctx); } });
const { useProjectStore } = await import('../src/store/projectStore.js');
const { useAdvancedAuthoring } = await import('../src/hooks/useAdvancedAuthoring.js');
const { useProjectContextValue } = await import('../src/hooks/useProjectContextValue.js');
const { applyAdvancedGesture, createAdvancedProject, readAuthoringPayload } = await import('../src/store/projectModel/authoring.js');
const { mediaBindingsByAssetRef } = await import('../src/store/projectModel/mediaBindings.js');
const { runStageMediaAssignment } = await import('../src/store/advancedAuthoring/advancedAudioActions.js');
const { beginProjectMediaOutput } = await import('../src/store/projectMediaOutput.js');
const { createProjectPictogramFiles } = await import('../src/pictograms/projectPictogramFiles.js');
const { applyPictogramBatch } = await import('../src/pictograms/pictogramBatchAssignment.js');
const { translateHistoryStep } = await import('../src/store/historyActions.js');
const { advancedStageBatchTargets } = await import('../src/pictograms/batchTargets.js');
const { ACTION_KIND, STAGE_KIND } = await import('../src/store/advancedGraphView/graphViewModel.js');
const { mountSurface } = await import('./chromeBench.mjs');
const { GraphSelectionEditor } = await import('../src/components/AdvancedWorkspace/GraphSelectionEditor.jsx');
const { ErrorDialogProvider } = await import('../src/components/common/Dialog.jsx');
const { ProjectContext } = await import('../src/store/ProjectContext.js');

const root = new URL('../', import.meta.url);
const manifest = JSON.parse(readFileSync(new URL('src/pictograms/manifest.json', root), 'utf8'));
const bytesOf = (key) => new Uint8Array(readFileSync(fileURLToPath(new URL(`public/pictograms/picto-${key}.png`, root))));

const LOUP = '1f43a';
const BALEINE = '1f40b';
const RENARD = '1f98a';
const LOUP_PNG = '/ws/images-generees/Mon projet/picto-1f43a.png';
const BALEINE_PNG = '/ws/images-generees/Mon projet/picto-1f40b.png';
const RENARD_PNG = '/ws/images-generees/Mon projet/picto-1f98a.png';

const tick = () => new Promise((resolve) => { setTimeout(resolve); });
const refuse = (code) => { throw Object.assign(new Error(code), { code }); };

// Le document : `{ stages: [{ uuid, name, image, audio }], note }`, plus un champ étranger qui ne doit pas bouger.
const documentOf = (project) => JSON.parse(readAuthoringPayload(project));

function codec(hooks) {
  return async (command, { payload, mediaBindings, gesture }) => {
    assert.equal(command, 'apply_advanced_gesture');
    hooks.sent.push(gesture);
    await tick();
    await hooks.onGesture?.(gesture);
    const document = JSON.parse(payload);
    if (gesture.gesture === 'note') return { payload: JSON.stringify({ ...document, note: gesture.note }), mediaBindings, report: {} };
    assert.equal(gesture.gesture, 'set-stage-media');
    const stage = document.stages.find((item) => item.uuid === gesture.stageUuid) ?? refuse('STAGE_NOT_FOUND');
    const { assetRef, location } = gesture.update;
    const bound = mediaBindings.some((binding) => binding.assetRef === assetRef);
    if (location && bound) refuse('ASSET_REF_ALREADY_BOUND');
    if (!location && !bound) refuse('ASSET_REF_UNBOUND');
    stage[gesture.field] = assetRef;
    return {
      payload: JSON.stringify(document),
      mediaBindings: location ? [...mediaBindings, { assetRef, path: location.path, status: 'resolved' }] : mediaBindings,
      report: {},
    };
  };
}

const STAGES = [
  { uuid: 'u1', name: 'Le loup', image: 'vieille.png', audio: null },
  { uuid: 'u2', name: 'La baleine', image: 'autre.png', audio: null },
  { uuid: 'u3', name: 'Le renard', image: 'vieille.png', audio: null },
];
const BINDINGS = [
  { assetRef: 'vieille.png', path: '/ws/vieille.png', status: 'resolved' },
  { assetRef: 'autre.png', path: '/ws/autre.png', status: 'resolved' },
];
const graphProject = () => createAdvancedProject({
  payload: JSON.stringify({ stages: STAGES, actions: [{ id: 'a1', options: ['u2', 'u3'] }] }),
  projectName: 'Graphe', mediaBindings: BINDINGS,
});

async function workspace(t, { failFor = null } = {}) {
  const dom = installMountedDom();
  const hooks = { sent: [], onGesture: null };
  const live = {};
  const invokeCommand = codec(hooks);
  const applyGesture = (project, gesture) => applyAdvancedGesture(project, gesture, { invokeCommand });
  const mediaStorage = () => ({ root: '/ws', storage: live.store.readProject().storage, ephemeral: false });
  function App() {
    const store = useProjectStore();
    const authoring = useAdvancedAuthoring({ store, applyGesture });
    // Écrans remontés par l'espace graphe : une relecture asynchrone, donc en retard sur le projet.
    const stages = useRef(null);
    const payload = readAuthoringPayload(store.project);
    useEffect(() => {
      const timer = setTimeout(() => {
        stages.current = payload === null ? null : JSON.parse(payload).stages
          .map(({ uuid, name, image, audio }) => ({ uuid, label: name, name, imageRef: image, audioRef: audio }));
      });
      return () => clearTimeout(timer);
    }, [payload]);
    const context = useProjectContextValue({
      readMediaStorage: mediaStorage, project: store.project,
      advancedAuthoring: authoring, readAdvancedStages: () => stages.current,
      sdStore: { sdSettings: {}, jobs: [] }, xttsStore: { jobs: [] }, pathAudit: {},
      mediaMutations: { readProject: store.readProject }, workEpochRef: store.workEpochRef,
    });
    Object.assign(live, { store, authoring, context, stages });
    return null;
  }
  const container = createRoot(dom.document.createElement('div'));
  t.after(async () => { await act(() => container.unmount()); dom.restore(); });
  await act(() => container.render(h(App)));
  await act(async () => { live.store.loadProject(graphProject()); });
  await act(async () => { await tick(); await tick(); });

  const disk = { files: new Map(), removed: [], failFor };
  const files = createProjectPictogramFiles({
    fs: {
      async join(...parts) { return parts.join('/'); },
      async mkdir() {},
      async writeFile(path, bytes) {
        if (disk.failFor && path.includes(disk.failFor)) throw new Error('Disque plein (os error 112)');
        disk.files.set(path, bytes);
      },
      async readFile(path) { if (!disk.files.has(path)) throw new Error('No such file'); return disk.files.get(path); },
      async remove(path) { disk.removed.push(path); disk.files.delete(path); },
    },
    expectedHash: async (key) => manifest.pictogrammes[key]?.sha256 ?? null,
    loadCatalogBytes: async (key) => bytesOf(key),
    begin: (scope) => beginProjectMediaOutput(scope, { invokeCommand: async () => 'Mon projet' }),
  });
  const recents = [];
  const images = () => {
    const bindings = mediaBindingsByAssetRef(live.store.readProject());
    return documentOf(live.store.readProject()).stages.map((stage) => bindings.get(stage.image)?.path ?? null);
  };
  // `wanted` : `[uuid, clé, image observée, nom observé]`, comme la fenêtre les rendra.
  const apply = async (wanted) => {
    const { pictograms } = live.context;
    const work = pictograms.captureWork();
    let outcome;
    await act(async () => {
      outcome = await applyPictogramBatch({
        work, host: pictograms.host, files, onAssigned: (key) => recents.push(key),
        write: (items) => pictograms.writeAdvancedStages(items, work),
        changes: wanted.map(([uuid, key, observed, stageName]) => ({
          id: uuid, key, observed, target: { scope: 'advancedStage', entryId: uuid, stageId: uuid, field: 'image', stageName },
        })),
      });
      await tick();
      await tick();
    });
    return { ...outcome, statuses: wanted.map(([uuid]) => outcome.results.get(uuid)?.status ?? null) };
  };
  const steps = () => live.store.readHistoryMark().length;
  const undo = () => act(async () => { live.store.undo(); });
  const redo = () => act(async () => { live.store.redo(); });
  // Média qui revient de la file (audio de titre) : même voie que `assignStageMedia`, son étape à lui.
  const assignAudio = (stageUuid, path) => runStageMediaAssignment(live.authoring, { stageUuid, kind: 'audio', path });
  return { live, hooks, disk, recents, images, apply, steps, undo, redo, assignAudio };
}

const U1 = ['u1', LOUP, '/ws/vieille.png', 'Le loup'];
const U2 = ['u2', BALEINE, '/ws/autre.png', 'La baleine'];
const U3 = ['u3', RENARD, '/ws/vieille.png', 'Le renard'];
const BEFORE = ['/ws/vieille.png', '/ws/autre.png', '/ws/vieille.png'];

test('deux succès : une étape, Annuler rend les deux images, Rétablir les remet', async (t) => {
  const space = await workspace(t);
  const before = documentOf(space.live.store.readProject());
  const { stale, statuses } = await space.apply([U1, U2]);
  assert.deepEqual([stale, statuses], [false, ['assigned', 'assigned']]);
  assert.deepEqual(space.images(), [LOUP_PNG, BALEINE_PNG, '/ws/vieille.png']);
  assert.equal(space.steps(), 1);
  assert.deepEqual([...space.disk.files.keys()], [LOUP_PNG, BALEINE_PNG]);
  assert.deepEqual(space.recents, [BALEINE, LOUP]);
  await space.undo();
  assert.deepEqual(documentOf(space.live.store.readProject()), before, 'tout le document revient');
  assert.deepEqual(space.images(), BEFORE);
  assert.equal(space.live.store.canUndo, false);
  await space.redo();
  assert.deepEqual(space.images(), [LOUP_PNG, BALEINE_PNG, '/ws/vieille.png']);
  assert.equal(space.live.store.canRedo, false);
  assert.deepEqual(space.disk.removed, []);
});

test('un même dessin pour deux Écrans : un fichier, une référence, une étape', async (t) => {
  const space = await workspace(t);
  await space.apply([U1, ['u2', LOUP, '/ws/autre.png', 'La baleine']]);
  assert.deepEqual(space.images(), [LOUP_PNG, LOUP_PNG, '/ws/vieille.png']);
  const [first, second] = documentOf(space.live.store.readProject()).stages;
  assert.equal(first.image, second.image);
  assert.equal(space.hooks.sent[1].update.location, undefined, 'la référence partagée ne reçoit pas de chemin');
  assert.equal(space.steps(), 1);
});

test('lot suivant : une nouvelle étape, jamais fondue dans la précédente', async (t) => {
  const space = await workspace(t);
  await space.apply([U1]);
  await space.apply([U2]);
  assert.equal(space.steps(), 2);
  await space.undo();
  assert.deepEqual(space.images(), [LOUP_PNG, '/ws/autre.png', '/ws/vieille.png']);
});

test('refus puis succès : les succès suivants tiennent en une étape', async (t) => {
  const space = await workspace(t);
  const { statuses, results } = await space.apply([['u1', LOUP, '/ws/perso.png', 'Le loup'], U2, U3]);
  assert.deepEqual(statuses, ['conflict', 'assigned', 'assigned']);
  assert.equal(results.get('u1').value, '/ws/vieille.png');
  assert.deepEqual(space.images(), ['/ws/vieille.png', BALEINE_PNG, RENARD_PNG]);
  assert.equal(space.steps(), 1);
  assert.deepEqual(space.disk.removed, [LOUP_PNG], 'le PNG sans usage est retiré');
  await space.undo();
  assert.deepEqual(space.images(), BEFORE);
});

test('premier geste refusé par le moteur : le deuxième Écran ouvre l’étape', async (t) => {
  const space = await workspace(t);
  space.hooks.onGesture = (gesture) => { if (gesture.stageUuid === 'u1') refuse('STAGE_NOT_FOUND'); };
  const { statuses, results } = await space.apply([U1, U2, U3]);
  assert.deepEqual(statuses, ['failed', 'assigned', 'assigned']);
  assert.equal(results.get('u1').error.code, 'STAGE_NOT_FOUND');
  assert.equal(space.steps(), 1);
  await space.undo();
  assert.deepEqual(space.images(), BEFORE);
});

test('tout refusé : zéro étape, aucun geste, projet intact', async (t) => {
  const space = await workspace(t);
  const before = space.live.store.readProject();
  const { statuses } = await space.apply([
    ['u1', LOUP, '/ws/perso.png', 'Le loup'], ['u2', BALEINE, '/ws/autre.png', 'Le cachalot'], ['parti', RENARD, null, ''],
  ]);
  assert.deepEqual(statuses, ['conflict', 'conflict', 'missing']);
  assert.equal(space.live.store.readProject(), before);
  assert.deepEqual([space.steps(), space.hooks.sent.length, space.recents.length, space.disk.files.size], [0, 0, 0, 0]);
});

test('audio intercalé entre deux succès : trois opérations annulables séparément', async (t) => {
  const space = await workspace(t);
  let audio = null;
  // L'audio revient de la file pendant le premier geste : il attend le repos et passe avant le deuxième Écran.
  space.hooks.onGesture = (gesture) => { if (!audio) { assert.equal(gesture.stageUuid, 'u1'); audio = space.assignAudio('u3', '/ws/titre.wav'); } };
  const { statuses } = await space.apply([U1, U2]);
  assert.equal((await audio).status, 'applied');
  assert.deepEqual(statuses, ['assigned', 'assigned']);
  assert.deepEqual(space.hooks.sent.map(({ stageUuid, field }) => `${stageUuid} ${field}`), ['u1 image', 'u3 audio', 'u2 image']);
  const audios = () => documentOf(space.live.store.readProject()).stages.map((stage) => stage.audio);
  assert.equal(space.steps(), 3);
  await space.undo();
  assert.deepEqual([space.images(), audios()], [[LOUP_PNG, '/ws/autre.png', '/ws/vieille.png'], [null, null, 'titre.wav']]);
  await space.undo();
  assert.deepEqual([space.images(), audios()], [[LOUP_PNG, '/ws/autre.png', '/ws/vieille.png'], [null, null, null]]);
  await space.undo();
  assert.deepEqual([space.images(), audios()], [BEFORE, [null, null, null]]);
  assert.equal(space.live.store.canUndo, false);
});

test('après une rupture, les succès suivants se fondent dans la nouvelle étape', async (t) => {
  const space = await workspace(t);
  let note = null;
  space.hooks.onGesture = () => {
    note ??= space.live.authoring.whenIdle().then(() => space.live.authoring.runGesture({ gesture: 'note', note: 'auteur' }));
  };
  await space.apply([U1, U2, U3]);
  assert.equal((await note).status, 'applied');
  assert.equal(space.hooks.sent[1].gesture, 'note');
  assert.equal(space.steps(), 3);
  await space.undo();
  assert.deepEqual(space.images(), [LOUP_PNG, '/ws/autre.png', '/ws/vieille.png'], 'u2 et u3 partent ensemble');
  assert.equal(documentOf(space.live.store.readProject()).note, 'auteur', 'le geste de l’auteur reste');
});

test('projet changé pendant le premier geste : rien n’est écrit, plus aucun geste ne part', async (t) => {
  const space = await workspace(t);
  space.hooks.onGesture = () => { space.live.store.loadProject(graphProject()); };
  const { stale, statuses } = await space.apply([U1, U2, U3]);
  assert.equal(stale, true);
  assert.deepEqual(statuses, ['stale', 'stale', 'stale']);
  assert.equal(space.hooks.sent.length, 1);
  assert.deepEqual(space.images(), BEFORE);
  assert.deepEqual([space.steps(), space.recents.length, space.disk.files.size], [0, 0, 0]);
});

test('projet changé après un premier succès : la suite est abandonnée, le PNG déjà affecté est gardé', async (t) => {
  const space = await workspace(t);
  space.hooks.onGesture = (gesture) => { if (gesture.stageUuid === 'u2') space.live.store.loadProject(graphProject()); };
  const { stale, statuses } = await space.apply([U1, U2, U3]);
  assert.equal(stale, true);
  assert.deepEqual(statuses, ['assigned', 'stale', 'stale']);
  assert.equal(space.hooks.sent.length, 2);
  assert.deepEqual(space.images(), BEFORE, 'le nouveau projet n’est pas touché');
  assert.equal(space.steps(), 0);
  assert.deepEqual([...space.disk.files.keys()], [LOUP_PNG]);
});

test('image changée pendant l’attente du repos : la garde rejouée refuse, sans écrasement', async (t) => {
  const space = await workspace(t);
  let other = null;
  // Pendant l'écriture de u1, une image arrive sur u2 ; elle passe la première, et la vue la relit.
  space.hooks.onGesture = (gesture) => {
    if (gesture.stageUuid === 'u1') {
      other = runStageMediaAssignment(space.live.authoring, { stageUuid: 'u2', kind: 'image', path: '/ws/photo.png' });
    } else {
      assert.equal(gesture.update.assetRef, 'photo.png');
      space.live.stages.current = space.live.stages.current.map((stage) => (stage.uuid === 'u2' ? { ...stage, imageRef: 'photo.png' } : stage));
    }
  };
  const { statuses, results } = await space.apply([U1, U2]);
  assert.equal((await other).status, 'applied');
  assert.deepEqual(statuses, ['assigned', 'conflict']);
  assert.equal(results.get('u2').value, '/ws/photo.png');
  assert.deepEqual(space.images(), [LOUP_PNG, '/ws/photo.png', '/ws/vieille.png']);
  assert.deepEqual(space.disk.removed, [BALEINE_PNG]);
});

test('sortie durable en échec : la ligne échoue, aucune liaison, les autres sont appliquées', async (t) => {
  const space = await workspace(t, { failFor: BALEINE });
  const { statuses } = await space.apply([U1, U2, U3]);
  assert.deepEqual(statuses, ['assigned', 'failed', 'assigned']);
  assert.deepEqual(space.images(), [LOUP_PNG, '/ws/autre.png', RENARD_PNG]);
  assert.deepEqual(space.live.store.readProject().authoring.mediaBindings.map((binding) => binding.path),
    ['/ws/vieille.png', '/ws/autre.png', LOUP_PNG, RENARD_PNG]);
  assert.equal(space.steps(), 1);
});

test('toutes les sorties en échec : aucun geste, aucune liaison', async (t) => {
  const space = await workspace(t, { failFor: 'picto-' });
  const { statuses } = await space.apply([U1, U2]);
  assert.deepEqual(statuses, ['failed', 'failed']);
  assert.deepEqual([space.hooks.sent.length, space.steps()], [0, 0]);
  assert.deepEqual(space.live.store.readProject().authoring.mediaBindings, BINDINGS);
});

test('ancienne image partagée par deux Écrans, un seul visé : l’autre est intact', async (t) => {
  const space = await workspace(t);
  await space.apply([U1]);
  const { stages, actions } = documentOf(space.live.store.readProject());
  assert.deepEqual(stages[2], { uuid: 'u3', name: 'Le renard', image: 'vieille.png', audio: null });
  assert.deepEqual(actions, [{ id: 'a1', options: ['u2', 'u3'] }]);
  assert.deepEqual(space.live.store.readProject().authoring.mediaBindings.slice(0, 2), BINDINGS);
  assert.deepEqual(space.images(), [LOUP_PNG, '/ws/autre.png', '/ws/vieille.png']);
});

test('verrou d’export : lignes en échec, aucune écriture, puis relance possible', async (t) => {
  const space = await workspace(t);
  await act(() => { space.live.authoring.hold('export'); });
  assert.deepEqual((await space.apply([U1, U2])).statuses, ['failed', 'failed']);
  assert.equal(space.steps(), 0);
  await act(() => { space.live.authoring.releaseHold(); });
  assert.deepEqual((await space.apply([U1, U2])).statuses, ['assigned', 'assigned']);
  assert.equal(space.steps(), 1);
});

test('Annuler et Rétablir nomment le lot ; une image posée seule garde son libellé', async (t) => {
  const space = await workspace(t);
  const step = async (action, direction) => { let done; await act(async () => { done = action(); }); return translateHistoryStep(done.action, direction); };
  await space.apply([U1, U2]);
  assert.equal(await step(space.live.store.undo, 'undo'), 'Annulé : application de pictogrammes à des Écrans');
  assert.equal(await step(space.live.store.redo, 'redo'), 'Rétabli : application de pictogrammes à des Écrans');
  await act(async () => { await runStageMediaAssignment(space.live.authoring, { stageUuid: 'u3', kind: 'image', path: '/ws/photo.png' }); });
  assert.equal(await step(space.live.store.undo, 'undo'), 'Annulé : changement de média d’un Écran');
});

// Nœuds de l'index du graphe, comme les rend `selectedEntries`.
const stageEntry = (uuid, name, label = name ?? uuid) => ({
  kind: STAGE_KIND, path: `/stageNodes/@uuid=${uuid}#0`,
  node: { uuid, name: name === null ? { presence: 'absent' } : { presence: 'value', value: name } },
  label: { label, isFallback: name === null },
});
const actionEntry = { kind: ACTION_KIND, path: '/actionNodes/@id=a1#0', node: { id: 'a1' }, label: { label: 'Liste 1', isFallback: false } };
// Hôte minimal : `stages` dans l'ordre du document, `images` par identifiant.
const hostOf = (stages, images = {}) => ({
  readAdvancedStages: () => stages.map(([uuid]) => ({ uuid })),
  readAdvancedStageImage: (uuid) => ({ value: null, name: stages.find(([id]) => id === uuid)[1] ?? '', ...images[uuid] }),
  readProject: () => null,
});

test('cibles : ordre du document quel que soit l’ordre des clics, Actions écartées et comptées', () => {
  const host = hostOf([['u1', 'Le loup'], ['u2', 'La baleine'], ['u3', 'Le renard']], { u2: { value: '/ws/autre.png' } });
  const { targets, ignored } = advancedStageBatchTargets(null, [stageEntry('u3', 'Le renard'), actionEntry, stageEntry('u1', 'Le loup'), stageEntry('u2', 'La baleine')], host);
  assert.deepEqual(targets.map(({ name, observed }) => [name, observed]), [['Le loup', null], ['La baleine', '/ws/autre.png'], ['Le renard', null]]);
  assert.deepEqual(targets.map(({ suggestion }) => suggestion.title), ['Le loup', 'La baleine', 'Le renard']);
  assert.deepEqual(targets[0].target, { scope: 'advancedStage', entryId: 'u1', stageId: 'u1', field: 'image', stageName: 'Le loup' });
  assert.deepEqual(ignored, { actions: 1 });
});

test('Écrans sans nom : un repère distinct chacun, jamais une suggestion', () => {
  const stages = [['u1', null], ['u2', 'Stage title'], ['u3', 'Stage title'], ['u4', 'Écran 4'], ['u5', 'Le loup'], ['u6', 'Le loup']];
  const { targets } = advancedStageBatchTargets(null, stages.map(([uuid, name]) => stageEntry(uuid, name)), hostOf(stages));
  assert.deepEqual(targets.map(({ name }) => name), ['u1', 'Stage title · 1', 'Stage title · 2', 'Écran 4', 'Le loup', 'Le loup']);
  assert.deepEqual(targets.map(({ suggestion }) => suggestion.title), ['', '', '', '', 'Le loup', 'Le loup']);
});

test('image dont le fichier est inconnu : protégée à l’ouverture, remplacée seulement si elle est choisie', async (t) => {
  const space = await workspace(t);
  await act(async () => {
    const project = graphProject();
    project.authoring.mediaBindings = [{ assetRef: 'vieille.png', path: null, status: 'missing' }, BINDINGS[1]];
    space.live.store.loadProject(project);
  });
  await act(async () => { await tick(); await tick(); });
  const { host } = space.live.context.pictograms;
  const { targets, unbound } = advancedStageBatchTargets(host.readProject(), [stageEntry('u1', 'Le loup')], host);
  assert.equal(targets[0].observed, 'vieille.png');
  assert.deepEqual([...unbound], ['vieille.png']);
  assert.deepEqual((await space.apply([['u1', LOUP, null, 'Le loup']])).statuses, ['conflict']);
  assert.deepEqual((await space.apply([['u1', LOUP, targets[0].observed, 'Le loup']])).statuses, ['assigned']);
  assert.deepEqual(space.images(), [LOUP_PNG, '/ws/autre.png', null]);
});

function panel(entries, { pictograms = { writeAdvancedStages() {}, host: hostOf([]) }, disabled = false } = {}) {
  const { html, elements } = mountSurface(h(ProjectContext.Provider, { value: { pictograms, xttsSettings: { backend: 'piper', piperVoice: 'fr_FR-test' } } },
    h(ErrorDialogProvider, null, h(GraphSelectionEditor, { entries, disabled, onSetColor() {}, onAssignMedia() {}, onDelete() {} }))));
  const buttons = elements.filter((element) => element.props?.className === 'batch-generate-btn')
    .map(({ props }) => [[].concat(props.children).at(-1), !!props.disabled]);
  return { html, buttons };
}

test('bouton Pictogrammes… : au milieu, actif pour des Écrans sans nom, absent sans Écran', () => {
  const unnamed = panel([stageEntry('u1', null), actionEntry]);
  assert.deepEqual(unnamed.buttons, [['Images-titres', true], ['Pictogrammes…', false], ['Audios titres', true]]);
  assert.match(unnamed.html, /il n’y a pas de titre à générer\. Tu peux quand même choisir des pictogrammes\./);
  const mixed = panel([stageEntry('u1', null), stageEntry('u2', 'La baleine')]);
  assert.deepEqual(mixed.buttons, [['Images-titres', false], ['Pictogrammes…', false], ['Audios titres', false]]);
  assert.match(mixed.html, /Choisis des pictogrammes, ou crée d’un coup .* pour 1 Écran nommé\./);
  assert.match(mixed.html, /1 Écran sans nom est ignoré pour les titres : son pictogramme se choisit à la main\./);
  assert.deepEqual(panel([stageEntry('u1', 'Le loup'), actionEntry], { disabled: true }).buttons.map(([, off]) => off), [true, true, true]);
  assert.deepEqual(panel([actionEntry, { ...actionEntry, path: '/actionNodes/@id=a2#0' }]).buttons, []);
});
