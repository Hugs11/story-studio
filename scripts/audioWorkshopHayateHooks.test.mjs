// Corrections du parcours Hayate, passe 2 : ce qui demande de monter un hook ou le vrai `useProjectStore`
// (bouton ✕ du fondu enchaîné, fraîcheur de la table des recettes, `crossfadeIn` gardé après Valider).
import test from 'node:test';
import assert from 'node:assert/strict';
import { runner } from './reactHookDriver.mjs';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { fileURLToPath } from 'node:url';
import './tauriDiskHarness.mjs';

// Les catalogues de langue sont importés sans attribut `type: json` (Vite) : lus ici comme JSON.
registerHooks({
  load(url, context, next) {
    if (url.endsWith('.json')) return { format: 'json', shortCircuit: true, source: readFileSync(fileURLToPath(url), 'utf8') };
    return next(url, context);
  },
});

const { TIMELINE_RATE } = await import('../src/audio/positionClock.js');
const { useWorkshopEditing } = await import('../src/components/AudioWorkshop/useWorkshopEditing.js');
const { timelineLanes } = await import('../src/components/AudioWorkshop/fieldMontage.js');
const { emptyWorkshopRecipe, projectRecipeTable } = await import('../src/components/AudioWorkshop/workshopRecipe.js');
const { publishFieldRecipe } = await import('../src/components/AudioWorkshop/fieldPublish.js');
const { useProjectStore } = await import('../src/store/projectStore.js');
const { useProjectContextValue } = await import('../src/hooks/useProjectContextValue.js');
const { normalizeProjectData } = await import('../src/store/projectModel.js');
const { useAudioWorkshopLauncher } = await import('../src/components/AudioWorkshop/useAudioWorkshopLauncher.js');
const { useFieldMontage } = await import('../src/components/AudioWorkshop/useFieldMontage.js');
const { readAudioRecipe } = await import('../src/store/audioRecipes.js');

const R = TIMELINE_RATE;
const S = (n) => n * R;
const SHA = 'a'.repeat(64);

test('atelier sans source : une piste sans blocs, pret sans analyse, aucune modification initiale', () => {
  const hook = runner(() => useFieldMontage({ file: null, blank: true, readAudioRecipes: () => { throw new Error('aucun produit a rouvrir'); } }));
  try {
    hook.render(); hook.flush();
    const montage = hook.render();
    assert.equal(montage.status, 'ready');
    assert.deepEqual(montage.recipe, emptyWorkshopRecipe());
    assert.deepEqual(montage.sources, {});
    assert.equal(montage.modified, false);
    assert.equal(montage.edits, 0);
  } finally { hook.unmount(); }
});

test('Nouveau montage : ouvre une seance sans item ni demande, puis selectionne le son produit', () => {
  const invalidated = []; const results = []; const selections = []; const popovers = [];
  const hook = runner(() => useAudioWorkshopLauncher({
    onInvalidateMediaToolRequest: (...args) => invalidated.push(args),
    setCreationNotice: (value) => results.push(value), setPendingSelectPaths: (paths) => selections.push(paths),
    setActivePopover: (value) => popovers.push(value),
    getMeta: () => { throw new Error('aucune source a sonder'); },
  }));
  try {
    let launcher = hook.render();
    assert.equal(launcher.session, null);
    launcher.openNewWorkshop();
    launcher = hook.render();
    assert.deepEqual(launcher.session, { item: null, request: null });
    assert.deepEqual(invalidated, [[]]);
    assert.deepEqual(results, [null]);
    assert.deepEqual(popovers, [null]);
    launcher.closeWorkshop(['C:/w/Montage.flac']);
    assert.equal(hook.render().session, null);
    assert.deepEqual(selections, [['C:/w/Montage.flac']]);
    assert.deepEqual(results, [null], 'no duplicate notice for extracts');
    launcher = hook.render();
    launcher.openNewWorkshop();
    launcher = hook.render();
    launcher.closeWorkshop(['C:/w/Montage.flac'], { savedPath: 'C:/w/Montage.flac' });
    assert.deepEqual(results.at(-1), { key: 'media:toolResult.workshopCreated.single', params: { name: 'Montage.flac' } });
  } finally { hook.unmount(); }
});

/** Recette v1 valide : deux blocs jointifs de la même source, `b` porte éventuellement un fondu enchaîné. */
function junctionRecipe(crossfadeIn = 0) {
  const recipe = emptyWorkshopRecipe();
  recipe.length = S(20);
  recipe.sources = [{
    id: 'source-1', path: 'C:/sons/hayate.wav', stream: 0, nativeRate: R, channels: 2, nativeLength: S(30), length: S(30),
    identity: { sha256: SHA, quickKey: { size: 10, modifiedMs: null, createdMs: null, edgesSha256: SHA } },
    decode: { ffmpeg: { version: '7', sha256: SHA }, decoder: 'pcm', profile: 'v1', positionMarkers: [null, null, null, null] },
  }];
  recipe.tracks[0].blocks = [
    { id: 'a', sourceId: 'source-1', in: S(0), out: S(10), at: 0, gainDb: 0, fadeIn: 0, fadeOut: 0, crossfadeIn: 0 },
    { id: 'b', sourceId: 'source-1', in: S(12), out: S(22), at: S(10), gainDb: 0, fadeIn: 0, fadeOut: 0, crossfadeIn },
  ];
  return recipe;
}

/** Monte `useWorkshopEditing` sur une jonction, `b` sélectionné ; `maxFrames` : réponse du moteur à `crossfadeMax`. */
function crossfadeButton(maxFrames) {
  const runs = []; const notes = []; const queries = [];
  const recipe = junctionRecipe();
  const montage = {
    status: 'ready', recipe,
    query: async (request) => { queries.push(request); return { frames: maxFrames }; },
    undo() {}, redo() {},
  };
  const hook = runner(() => useWorkshopEditing({
    montage, lanes: timelineLanes(recipe), run: async (gestures, after, select, label) => { runs.push({ gestures, label }); },
    transport: { time: 0, seek() {} }, targetIndex: 0, setTarget() {}, markIn: null, markOut: null, extent: 60, setView() {},
    notify: (text) => notes.push(text), busy: false, isLocked: () => false, pose() {}, t: (key) => key, keys: {},
  }));
  let value = hook.render(); hook.flush();
  value.select(['b']);
  value = hook.render(); hook.flush();
  return { value, runs, notes, queries, unmount: () => hook.unmount() };
}
const settle = () => new Promise((resolve) => setImmediate(resolve));

test('bouton ✕ sans marge dans les sources : aucune étape d’historique, le message s’affiche', async () => {
  const ui = crossfadeButton(0);
  assert.equal(ui.value.canCrossfade, true, 'le ✕ est actif sur la jonction');
  ui.value.actions.crossfade();
  await settle();
  assert.equal(ui.queries.length, 1, 'la limite est demandée au moteur avant de poser');
  assert.deepEqual(ui.runs, [], 'rien n’est envoyé au moteur, donc rien à annuler');
  assert.deepEqual(ui.notes, ['workshop:refusal.noCrossfadeMargin']);
  ui.unmount();
});

test('bouton ✕ avec marges : l’enchaîné est posé, une étape « fondu enchaîné »', async () => {
  const ui = crossfadeButton(S(3));
  ui.value.actions.crossfade();
  await settle();
  assert.deepEqual(ui.notes, []);
  assert.equal(ui.runs.length, 1);
  assert.deepEqual(ui.runs[0].gestures, [{ kind: 'setCrossfade', track: 'track-1', rightBlock: 'b', duration: S(1) }]);
  assert.equal(ui.runs[0].label, 'workshop:hist.crossfade');
  ui.unmount();
});

function loadedStore() {
  const driver = runner(() => useProjectStore());
  let store = driver.render();
  store.loadProject(normalizeProjectData({
    projectType: 'pack', projectName: 'Hayate',
    packMetadata: { uuid: '99999999-9999-4999-8999-999999999999' },
    rootEntries: [{ id: 'h', type: 'story', name: 'Hayate', audio: 'C:/sons/hayate.wav' }],
  }));
  store = driver.render();
  return { driver, store };
}
// Le contexte tel qu'App le construit (`App.jsx` : `readAudioRecipes`, `audioRecipes: store.audioRecipes`, `setAudioRecipes`).
const contextOf = (store) => useProjectContextValue({
  project: store.project, sdStore: { sdSettings: {}, jobs: [] }, xttsStore: { jobs: [] },
  readAudioRecipes: store.readAudioRecipes, audioRecipes: store.audioRecipes, setAudioRecipes: store.setAudioRecipes,
});

test('D3 : la table des recettes de l’atelier suit un ajout (extrait, Valider) au rendu suivant', () => {
  const { driver, store: first } = loadedStore();
  const before = projectRecipeTable(contextOf(first));
  assert.deepEqual(Object.keys(before), []);
  contextOf(first).addAudioRecipe('C:/sons/extrait.flac', junctionRecipe());
  const second = driver.render();
  // Cause du défaut : la fonction de lecture est stable d'un rendu à l'autre, donc un `useMemo` qui n'en dépendait
  // pas gardait l'ancienne table.
  assert.equal(second.readAudioRecipes, first.readAudioRecipes);
  const after = projectRecipeTable(contextOf(second));
  assert.notEqual(after, before, 'nouvel objet : la puce Montages et ✎ se redessinent');
  assert.deepEqual(Object.keys(after), ['C:/sons/extrait.flac']);
  driver.unmount();
});

test('Valider : la recette publiée et enregistrée garde le crossfadeIn de la jonction', async () => {
  const { driver, store } = loadedStore();
  const recipe = junctionRecipe(S(1.5));
  const sent = [];
  await publishFieldRecipe({
    invoke: async (command, args) => { sent.push({ command, recipe: args.recipe }); return { publicationId: null, output: 'C:/sons/Hayate partie 1.flac' }; },
    runWithOutput: async (context, run) => run({ arguments: async () => ({}) }),
    outputContext: {}, newRequestId: () => 'r1',
    // Même affectation que Valider sur un seul champ (`AudioWorkshop.jsx`) : la recette rejoint la table du projet.
    assign: async ({ output, recipe: published }) => contextOf(store).addAudioRecipe(output, published),
    recipe, sources: recipe.sources, previousField: 'C:/sons/hayate.wav', sharedField: false, outputStem: 'hayate', project: 'p',
  });
  assert.equal(sent[0].recipe.tracks[0].blocks[1].crossfadeIn, S(1.5), 'envoyé au moteur');
  const stored = driver.render().audioRecipes['C:/sons/Hayate partie 1.flac'];
  assert.equal(stored.tracks[0].blocks[1].crossfadeIn, S(1.5), 'dans la table du projet');
  assert.equal(readAudioRecipe(stored)?.tracks[0].blocks[1].crossfadeIn, S(1.5), 'relu tel quel par le lecteur v1 du .mbah');
  driver.unmount();
});


test('fit button frames the entire montage even with a marked range', () => {
  let view;
  const hook = runner(() => useWorkshopEditing({
    montage: { status: 'ready', recipe: { timelineRate: 48000, length: 480000 } },
    lanes: [], transport: { time: 0 }, keys: {}, markIn: 2, markOut: 3,
    extent: 60, setView: next => { view = next; },
  }));
  hook.render().actions.fitAll();
  assert.deepEqual(view, { zoom: 5, anchor: { time: 0, x: 0 } });
});
