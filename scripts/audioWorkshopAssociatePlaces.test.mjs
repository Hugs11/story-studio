// Atelier audio, défauts corrigés : « Associer à… » en projet Avancé (Écrans du graphe, gestes du graphe), endroits
// d'un son partagé comptés et listés en Avancé (pied jamais « les 0 endroits »), et son associé introuvable en Menus
// (catalogue resté à l'emplacement d'avant le rangement, association qui ne passait pas par l'import du champ).
import test from 'node:test';
import assert from 'node:assert/strict';
import { createDiskHarness } from './tauriDiskHarness.mjs';

const { pathKey } = await import('../src/utils/fileUtils.js');
const { createAdvancedProject } = await import('../src/store/projectModel.js');
const { useProjectContextValue } = await import('../src/hooks/useProjectContextValue.js');
const { loadProjectFromPath } = await import('../src/store/projectIO.js');
const { KEYS } = await import('../src/store/persistentSettings.js');
const menus = await import('../src/components/AudioWorkshop/workshopMenus.js');

const t = (key, values = {}) => `${key}${Object.keys(values).length ? ` ${JSON.stringify(values)}` : ''}`;
const K = pathKey;

// Projet graphe à la forme du cas réel (Azuro - graphe) : un son de fin cité par plusieurs Écrans par UNE référence,
// des Écrans sans audio.
const NIGHT = 'C:/ws/voix-generees/Azuro/fin-histoire.wav';
const TITLE = 'C:/ws/voix-generees/Azuro/titre.wav';
function graphProject() {
  const base = createAdvancedProject({ payload: '{}', projectName: 'Azuro' });
  return {
    ...base,
    authoring: {
      ...base.authoring,
      mediaBindings: [
        { assetRef: 'sim000002.wav', path: NIGHT, status: 'resolved' },
        { assetRef: 'sim000000.wav', path: TITLE, status: 'resolved' },
      ],
    },
  };
}
const STAGES = [
  { uuid: 'cover', path: 'cover', label: 'Cover node', audioRef: 'sim000000.wav' },
  { uuid: 's1', path: 's1', label: 'Fin 1', audioRef: 'sim000002.wav' },
  { uuid: 's2', path: 's2', label: 'Fin 2', audioRef: 'sim000002.wav' },
  { uuid: 's3', path: 's3', label: 'Fin 3', audioRef: 'sim000002.wav' },
  { uuid: 'e1', path: 'e1', label: 'Écran 1', audioRef: null },
  { uuid: 'e2', path: 'e2', label: 'Écran 2', audioRef: null },
];
const USAGES = [
  { assetRef: 'sim000000.wav', usages: [{ nodePath: 'cover', field: 'audio', label: 'Cover node' }] },
  { assetRef: 'sim000002.wav', usages: ['s1', 's2', 's3'].map((id, n) => ({ nodePath: id, field: 'audio', label: `Fin ${n + 1}` })) },
];

function fakeAuthoring(project) {
  const sent = [];
  return {
    sent,
    whenIdle: async () => {},
    runGestureFor: async (name, build) => { sent.push({ name, gesture: build(project) }); return { status: 'applied' }; },
    runGesture: async (gesture) => { sent.push({ name: gesture.gesture, gesture }); return { status: 'applied' }; },
  };
}

function contextOf(project, extra = {}) {
  return useProjectContextValue({
    project, sdStore: { sdSettings: {}, jobs: [] }, xttsStore: { jobs: [] }, readAudioRecipes: () => ({}),
    maybeCopyToProject: async (path) => path, ...extra,
  });
}

// ---- Défaut 1 : « Associer à… » en Avancé.

test('Avancé : « Associer à… » liste les Écrans du graphe, vides compris, suggestion en tête, remplacé et déjà associé grisés', () => {
  const project = graphProject();
  const context = contextOf(project, { advancedMediaUsages: USAGES, advancedStages: STAGES });
  const targets = context.readAudioFieldTargets({ mediaPath: TITLE, replaced: { file: NIGHT, kind: 'other', name: 'Fin 2', stageId: 's2' } });
  assert.equal(targets.length, STAGES.length, 'un champ audio par Écran');
  assert.deepEqual(targets[0], {
    entryId: 'e1', field: 'stage', storyName: 'Écran 1', current: null, disabled: null, suggested: true,
  }, 'le premier Écran sans son est suggéré, en tête');
  const by = Object.fromEntries(targets.map((target) => [target.entryId, target]));
  assert.equal(by.s2.disabled, 'replaced', 'l’Écran que l’atelier remplace est interdit (par son identité)');
  assert.equal(by.s1.disabled, null, 'un autre Écran du même son partagé reste proposé');
  assert.equal(by.cover.disabled, 'same', 'l’Écran qui porte déjà ce son est « déjà associé »');
  assert.equal(K(by.s1.current), K(NIGHT));
  assert.deepEqual(contextOf(project, { advancedStages: null }).readAudioFieldTargets({ mediaPath: TITLE }), [],
    'vue pas encore lue : aucun Écran inventé');
});

test('Avancé : l’association passe par le geste set-stage-media du graphe (référence partagée si le fichier est déjà lié)', async () => {
  const disk = await createDiskHarness();
  try {
    const file = await disk.writeFile('workspace/voix-generees/Azuro/titre.wav', 'x');
    const project = graphProject();
    project.authoring.mediaBindings[1].path = file;
    const authoring = fakeAuthoring(project);
    const context = contextOf(project, { advancedMediaUsages: USAGES, advancedStages: STAGES, advancedAuthoring: authoring });
    const target = context.readAudioFieldTargets({ mediaPath: file }).find((candidate) => candidate.entryId === 'e2');
    assert.equal(await context.assignAudioToField(target, file), true);
    assert.equal(authoring.sent.length, 1);
    assert.equal(authoring.sent[0].name, 'set-stage-media');
    assert.deepEqual(authoring.sent[0].gesture, {
      gesture: 'set-stage-media', stageUuid: 'e2', field: 'audio', update: { form: 'set', assetRef: 'sim000000.wav' },
    });
  } finally { await disk.dispose(); }
});

test('médiathèque Avancé : images compatibles, vides comprises, sélection suggérée et même geste que le glisser', async () => {
  const disk = await createDiskHarness();
  try {
    const path = await disk.writeFile('workspace/image.png', 'image');
    const project = graphProject();
    const authoring = fakeAuthoring(project);
    const context = contextOf(project, { advancedStages: STAGES, advancedAuthoring: authoring });
    const targets = context.readMediaFieldTargets({ kind: 'image', mediaPath: path, selectedId: 's3' });
    assert.equal(targets.length, STAGES.length);
    assert.equal(targets[0].entryId, 's3');
    assert.equal(targets[0].suggested, true);
    assert.ok(targets.every(target => target.field === 'stageImage' && target.current === null));
    assert.equal(await context.assignMediaToField(targets[0], path), true);
    assert.equal(authoring.sent[0].gesture.gesture, 'set-stage-media');
    assert.equal(authoring.sent[0].gesture.field, 'image');
    assert.equal(authoring.sent[0].gesture.stageUuid, 's3');
    // Le lecteur propre à l'atelier reste audio : mêmes Écrans, exclusion du champ remplacé.
    const workshop = context.readAudioFieldTargets({ mediaPath: TITLE, replaced: { stageId: 's2' } });
    assert.ok(workshop.every(target => target.field === 'stage'));
    assert.equal(workshop.find(target => target.entryId === 's2').disabled, 'replaced');
  } finally { await disk.dispose(); }
});

// ---- Défaut 2 : endroits d'un son partagé en Avancé ; jamais « les 0 endroits ».

test('Avancé : les endroits du son partagé sont comptés et listés, et « tout mettre à jour » re-pointe sa référence', async () => {
  const project = graphProject();
  const authoring = fakeAuthoring(project);
  const context = contextOf(project, { advancedMediaUsages: USAGES, advancedStages: STAGES, advancedAuthoring: authoring });
  const { places } = context.readAudioPlaces(NIGHT);
  assert.deepEqual(places.map((place) => place.label), ['Fin 1', 'Fin 2', 'Fin 3']);
  const foot = menus.sharedFoot?.({ t, shared: true, places });
  assert.equal(foot?.shared, true, 'pied à deux boutons, actif');
  assert.equal(foot.allLabel, 'workshop:foot.all {"count":3}');
  assert.match(foot.allTip, /• Fin 1\\n• Fin 2\\n• Fin 3/);
  const NEW = 'C:/ws/voix-generees/Azuro/fin-histoire--2.wav';
  assert.equal(await context.replaceAudioEverywhere(NIGHT, NEW), 3, 'le nombre affiché est le nombre mis à jour');
  assert.deepEqual(authoring.sent.map((entry) => entry.gesture), [
    { gesture: 'repoint-media', assetRef: 'sim000002.wav', location: { path: NEW, present: true } },
  ], 'un seul geste du graphe, donc une seule étape d’annulation');
});

test('pied du son partagé : jamais « les 0 endroits » ; sans autre endroit, pied simple', () => {
  assert.equal(typeof menus.sharedFoot, 'function');
  for (const places of [[], [{ label: 'Seul' }]]) {
    const foot = menus.sharedFoot({ t, shared: true, places });
    assert.equal(foot.shared, false, `${places.length} endroit(s) : Valider seul`);
    assert.doesNotMatch(foot.allLabel, /"count":0/);
  }
  assert.equal(menus.sharedFoot({ t, shared: false, places: [{ label: 'a' }, { label: 'b' }] }).shared, false);
});

// ---- Défaut 3 : son associé introuvable.

test('Menus : « Associer à… » écrit ce qu’écrirait le champ — le chemin rendu par l’import du projet, jamais un fichier absent', async () => {
  const disk = await createDiskHarness();
  try {
    const original = await disk.writeFile('documents/voix.wav', 'x');
    const imported = disk.dir('workspace/fichiers-importes/Azuro/voix.wav');
    const written = [];
    const context = contextOf({ projectType: 'pack', rootEntries: [] }, {
      maybeCopyToProject: async (path) => (K(path) === K(original) ? imported : path),
      assignAudioToField: (target, path) => { written.push(path); return true; },
    });
    const target = { entryId: 'a', field: 'selection', storyName: 'Azuro' };
    assert.equal(await context.assignAudioToField(target, original), true);
    assert.deepEqual(written.map(K), [K(imported)], 'la copie du dossier de travail, comme AudioField.handlePicked');
    assert.equal(await context.assignAudioToField(target, disk.dir('workspace/voix-generees/absent.wav')), false,
      'un fichier absent n’est pas écrit dans le projet');
    assert.equal(written.length, 1);
  } finally { await disk.dispose(); }
});

test('ouverture : une entrée du catalogue restée avant le rangement du projet désigne le fichier rangé dans son dossier', async () => {
  const disk = await createDiskHarness();
  try {
    disk.settings.setItem(KEYS.WORKSPACE_DIR, disk.workspace);
    const moved = await disk.writeFile('workspace/voix-generees/Azuro/azuro__selection-titre--1.wav', 'x');
    const stale = disk.dir('workspace/voix-generees/azuro__selection-titre--1.wav');
    const gone = disk.dir('workspace/voix-generees/azuro__selection-perdu--2.wav');
    const projectPath = await disk.writeFile('workspace/sauvegardes/Azuro.mbah', JSON.stringify({
      schemaVersion: 4, authoringMode: 'free', projectType: 'pack', projectName: 'Azuro',
      storage: { version: 1, workId: '9ebc10f8-02e6-41d8-86e2-5d479b27a5b9', folder: 'Azuro', provisional: false },
      packMetadata: { uuid: '88888888-8888-4888-8888-888888888888' },
      rootEntries: [{ id: 'a', type: 'story', name: 'Titre', audio: '' }],
      mediaLibraryPaths: [stale, gone],
    }));
    const { mediaLibraryPaths } = await loadProjectFromPath(projectPath);
    const keys = mediaLibraryPaths.map(K);
    assert.ok(keys.includes(K(moved)), 'le fichier rangé remplace l’entrée périmée');
    assert.ok(!keys.includes(K(stale)));
    assert.ok(keys.includes(K(gone)), 'sans fichier rangé du même nom, l’entrée reste telle quelle (à relier)');
  } finally { await disk.dispose(); }
});

// ---- Cas limites.

const { assignEverywhere, attemptAssociation, FIELD_ASSIGN_REFUSED_CODE } = await import('../src/components/AudioWorkshop/fieldPublish.js');
const { storedFolderCandidateForLegacyPath } = await import('../src/store/projectPathCompatibility.js');

test('« Associer à… » : un geste qui lève vaut un refus (message « Association impossible »), sans promesse rejetée', async () => {
  const boom = new Error('import refusé');
  assert.deepEqual(await attemptAssociation(async () => { throw boom; }, { field: 'stage' }, NIGHT), { ok: false, error: boom });
  assert.deepEqual(await attemptAssociation(() => { throw boom; }, { field: 'stage' }, NIGHT), { ok: false, error: boom });
  assert.deepEqual(await attemptAssociation(async () => false, { field: 'stage' }, NIGHT), { ok: false, error: null });
  assert.deepEqual(await attemptAssociation(async () => true, { field: 'stage' }, NIGHT), { ok: true, error: null });
  assert.deepEqual(await attemptAssociation(undefined, { field: 'stage' }, NIGHT), { ok: false, error: null });
});

test('Avancé : « Mettre à jour les N endroits » partiel — ce qui est fait reste fait, signalé comme incomplet', async () => {
  // Projet ancien : deux références liées au même fichier ; le second geste est refusé.
  const project = graphProject();
  project.authoring.mediaBindings.push({ assetRef: 'sim000009.wav', path: NIGHT, status: 'resolved' });
  const usages = [...USAGES, { assetRef: 'sim000009.wav', usages: [{ nodePath: 's9', field: 'audio', label: 'Fin 9' }] }];
  const sent = [];
  const authoring = {
    whenIdle: async () => {},
    runGesture: async (gesture) => { sent.push(gesture); return { status: sent.length === 1 ? 'applied' : 'refused' }; },
  };
  const context = contextOf(project, { advancedMediaUsages: usages, advancedAuthoring: authoring });
  const NEW = 'C:/ws/voix-generees/Azuro/fin-histoire--2.wav';
  const partials = [];
  const recipes = [];
  const assign = assignEverywhere({
    from: NIGHT, replaceEverywhere: context.replaceAudioEverywhere, addRecipe: (output) => recipes.push(output),
    onMediaCreated: () => {}, onPartial: (info) => partials.push(info),
  });
  await assign({ output: NEW, recipe: {} });
  assert.equal(sent.length, 2);
  assert.deepEqual(partials, [{ updated: 3, total: 4 }], 'l’échec partiel est signalé, pas compté comme une réussite');
  assert.deepEqual(recipes, [NEW], 'la publication est gardée : des endroits emploient déjà le fichier produit');

  // Tout réussi : aucun signal ; rien de fait : refus (roll_back).
  const quiet = [];
  const ok = contextOf(project, { advancedMediaUsages: usages, advancedAuthoring: { whenIdle: async () => {}, runGesture: async () => ({ status: 'applied' }) } });
  assert.equal(await ok.replaceAudioEverywhere(NIGHT, NEW, { onPartial: (info) => quiet.push(info) }), 4);
  assert.deepEqual(quiet, []);
  const none = contextOf(project, { advancedMediaUsages: usages, advancedAuthoring: { whenIdle: async () => {}, runGesture: async () => ({ status: 'refused' }) } });
  await assert.rejects(assignEverywhere({ from: NIGHT, replaceEverywhere: none.replaceAudioEverywhere, onPartial: (info) => quiet.push(info) })({ output: NEW, recipe: {} }),
    (error) => error.code === FIELD_ASSIGN_REFUSED_CODE);
  assert.deepEqual(quiet, [], 'rien de fait : un refus, pas un partiel');
});

test('catalogue redirigé : le chemin garde le séparateur de l’entrée d’origine', () => {
  assert.equal(storedFolderCandidateForLegacyPath('C:\\ws\\voix-generees\\x.wav', 'C:\\ws', 'Azuro'), 'C:\\ws\\voix-generees\\Azuro\\x.wav');
  assert.equal(storedFolderCandidateForLegacyPath('C:/ws/voix-generees/x.wav', 'C:/ws', 'Azuro'), 'C:/ws/voix-generees/Azuro/x.wav');
  assert.equal(storedFolderCandidateForLegacyPath('/home/u/ws/voix-generees/x.wav', '/home/u/ws', 'Azuro'), '/home/u/ws/voix-generees/Azuro/x.wav');
  assert.equal(storedFolderCandidateForLegacyPath('C:\\ws\\autre\\x.wav', 'C:\\ws', 'Azuro'), null, 'dossier non géré : aucune redirection');
});
