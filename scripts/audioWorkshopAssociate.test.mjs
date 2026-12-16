// « Remplacer ce son partout » (Mettre à jour les N endroits) et « Associer à… » sont chacun UNE étape
// d'historique de l'arbre, avec leur libellé ; les recettes restent hors historique. Le vrai `useProjectStore` est rejoué.
import test from 'node:test';
import assert from 'node:assert/strict';
import { runner } from './reactHookDriver.mjs';
import './tauriDiskHarness.mjs';

const { pathKey } = await import('../src/utils/fileUtils.js');

const { useProjectStore } = await import('../src/store/projectStore.js');
const { normalizeProjectData, findEntryById } = await import('../src/store/projectModel.js');
const { translateHistoryStep } = await import('../src/store/historyActions.js');
const { mediaRowMenu } = await import('../src/components/AudioWorkshop/workshopMenus.js');
const { audioFieldTargets, audioPlacesOf, replaceAudioEverywhere } = await import('../src/store/audioProjectActions.js');
const { useProjectContextValue } = await import('../src/hooks/useProjectContextValue.js');
const { assignEverywhere } = await import('../src/components/AudioWorkshop/fieldPublish.js');
const { findFieldRecipe } = await import('../src/components/AudioWorkshop/fieldMontage.js');
const { clampToFrame } = await import('../src/components/AudioWorkshop/workshopMenus.js');
const { createAdvancedProject } = await import('../src/store/projectModel.js');
const { emptyWorkshopRecipe } = await import('../src/components/AudioWorkshop/workshopRecipe.js');

const SHA = 'a'.repeat(64);
function validRecipe(sourcePath) {
  const recipe = emptyWorkshopRecipe();
  recipe.length = 44100;
  recipe.sources = [{
    id: 'source-1', path: sourcePath, stream: 0, nativeRate: 44100, channels: 2, nativeLength: 44100, length: 44100,
    identity: { sha256: SHA, quickKey: { size: 10, modifiedMs: null, createdMs: null, edgesSha256: SHA } },
    decode: { ffmpeg: { version: '7', sha256: SHA }, decoder: 'mp3', profile: 'v1', positionMarkers: [null, null, null, null] },
  }];
  recipe.tracks[0].blocks = [{ id: 'b1', sourceId: 'source-1', in: 0, out: 44100, at: 0, gainDb: 0, fadeIn: 0, fadeOut: 0, crossfadeIn: 0 }];
  return recipe;
}

const SHARED = 'C:/sons/partage.flac';
const NEW = 'C:/sons/nouveau.flac';

function loaded() {
  const driver = runner(() => useProjectStore());
  let store = driver.render();
  store.loadProject(normalizeProjectData({
    projectType: 'pack', projectName: 'Recueil',
    packMetadata: { uuid: '88888888-8888-4888-8888-888888888888' },
    rootEntries: [
      { id: 'a', type: 'story', name: 'Le loup', audio: SHARED, itemAudio: 'C:/sons/titre-loup.mp3' },
      { id: 'b', type: 'story', name: 'Barnabé', audio: 'C:/sons/b.mp3', itemAudio: SHARED },
      { id: 'c', type: 'story', name: 'Le renard', audio: 'C:/sons/c.mp3' },
      { id: 'd', type: 'story', name: 'Hayate', audio: SHARED },
    ],
  }));
  store = driver.render();
  return { driver, store };
}
const sentence = (step) => translateHistoryStep(step.action, step.direction);
const sound = (store, id, key) => { const value = findEntryById(store.project, id)[key]; return value ? pathKey(value) : value; };
const K = pathKey;

test('mettre à jour les N endroits : un seul Annuler rend les N champs, libellé avec le nombre', () => {
  let { driver, store } = loaded();
  const before = store.project;
  const count = store.replaceAudioEverywhere(SHARED, NEW);
  store = driver.render();
  assert.equal(count, 3);
  assert.equal(sound(store, 'a', 'audio'), K(NEW));
  assert.equal(sound(store, 'b', 'itemAudio'), K(NEW));
  assert.equal(sound(store, 'd', 'audio'), K(NEW));
  assert.equal(sound(store, 'a', 'itemAudio'), K('C:/sons/titre-loup.mp3'), 'les autres sons ne bougent pas');

  assert.equal(sentence(store.undo()), 'Annulé : remplacement d’un son à 3 endroits');
  store = driver.render();
  assert.deepEqual(store.project, before, 'une seule étape défait tout');
  assert.equal(store.canUndo, false, 'aucune étape supplémentaire n’a été empilée');
  assert.equal(sentence(store.redo()), 'Rétabli : remplacement d’un son à 3 endroits');
  store = driver.render();
  assert.equal(sound(store, 'b', 'itemAudio'), K(NEW));
  assert.equal(sound(store, 'd', 'audio'), K(NEW));
});

test('remplacer un son que rien n’emploie ne crée aucune étape', () => {
  let { driver, store } = loaded();
  assert.equal(store.replaceAudioEverywhere('C:/sons/inconnu.flac', NEW), 0);
  store = driver.render();
  assert.equal(store.canUndo, false);
  const { project, count } = replaceAudioEverywhere(store.project, SHARED, SHARED);
  assert.equal(count, 0);
  assert.equal(project, store.project);
});

test('associer à… : une étape, annuler rend l’ancien champ, rétablir le nouveau, libellé par champ', () => {
  let { driver, store } = loaded();
  const recipes = { [NEW]: { length: 10 } };
  store.setAudioRecipes(recipes);
  assert.equal(store.assignAudioToField({ entryId: 'c', field: 'selection', storyName: 'Le renard' }, NEW), true);
  store = driver.render();
  assert.equal(sound(store, 'c', 'itemAudio'), K(NEW));
  assert.equal(findEntryById(store.project, 'c').silentTitleStage, false);
  assert.equal(store.assignAudioToField({ entryId: 'c', field: 'recit', storyName: 'Le renard' }, NEW), true);
  store = driver.render();

  assert.equal(sentence(store.undo()), 'Annulé : association du récit de “Le renard”');
  store = driver.render();
  assert.equal(sound(store, 'c', 'audio'), K('C:/sons/c.mp3'));
  assert.equal(sound(store, 'c', 'itemAudio'), K(NEW), 'seule la dernière association est défaite');
  assert.equal(sentence(store.undo()), 'Annulé : association de l’audio de sélection de “Le renard”');
  store = driver.render();
  assert.ok(!sound(store, 'c', 'itemAudio'));
  assert.equal(sentence(store.redo()), 'Rétabli : association de l’audio de sélection de “Le renard”');
  store = driver.render();
  assert.equal(sound(store, 'c', 'itemAudio'), K(NEW));
  assert.deepEqual(store.readAudioRecipes(), recipes, 'les recettes sont hors historique');
});

test('associer à un champ inconnu ne change rien', () => {
  let { driver, store } = loaded();
  assert.equal(store.assignAudioToField({ entryId: 'absent', field: 'recit', storyName: 'x' }, NEW), false);
  store = driver.render();
  assert.equal(store.canUndo, false);
});

test('champs proposés : le champ remplacé par l’atelier est interdit, l’autre champ de l’histoire d’origine est suggéré en tête', () => {
  const { store } = loaded();
  const targets = audioFieldTargets(store.project, { mediaPath: NEW, replaced: { file: 'C:/sons/b.mp3', kind: 'recit', name: 'Barnabé' } });
  assert.equal(targets.length, 8);
  assert.deepEqual([targets[0].entryId, targets[0].field, targets[0].suggested], ['b', 'selection', true]);
  const replaced = targets.filter((target) => target.disabled === 'replaced');
  assert.deepEqual(replaced.map((target) => `${target.entryId}:${target.field}`), ['b:recit']);
  assert.equal(K(targets.find((target) => target.entryId === 'a' && target.field === 'recit').current), K(SHARED));
});

test('champs proposés : son partagé, l’histoire d’origine repérée par son nom ; « déjà associé » grisé', () => {
  const { store } = loaded();
  const targets = audioFieldTargets(store.project, { mediaPath: SHARED, replaced: { file: SHARED, kind: 'recit', name: 'Hayate' } });
  const status = (id, field) => targets.find((target) => target.entryId === id && target.field === field).disabled;
  assert.equal(status('d', 'recit'), 'replaced');
  assert.equal(status('a', 'recit'), 'same', 'un autre champ au même son : déjà associé, pas interdit');
  assert.equal(status('b', 'selection'), 'same');
  assert.deepEqual([targets[0].entryId, targets[0].field], ['d', 'selection'], 'suggestion : l’autre champ de Hayate');
});

test('champs proposés depuis la médiathèque : premier champ vide suggéré, aucun champ interdit', () => {
  const { store } = loaded();
  const targets = audioFieldTargets(store.project, { mediaPath: NEW });
  assert.ok(targets.every((target) => target.disabled === null));
  assert.deepEqual([targets[0].entryId, targets[0].field, targets[0].current], ['c', 'selection', null]);
});

test('clic droit du panneau Médias : « Associer à… » après un séparateur, absent sans geste', () => {
  const t = (key) => key;
  const reopen = { visible: false, disabled: true, tip: '' };
  const withAssoc = mediaRowMenu({ t, reopen, onOpen() {}, onReopen() {}, onAssociate() {} });
  assert.deepEqual(withAssoc.map((item) => item.action ?? 'sep'), ['openSource', 'sep', 'associate']);
  assert.deepEqual(mediaRowMenu({ t, reopen, onOpen() {}, onReopen() {} }).map((item) => item.action), ['openSource']);
});

// ---- « Mettre à jour les N endroits » : N est exactement ce que l'action remplace ----

const contextOf = (store, extra = {}) => useProjectContextValue({
  project: store.project, sdStore: { sdSettings: {}, jobs: [] }, xttsStore: { jobs: [] },
  readAudioRecipes: store.readAudioRecipes, setAudioRecipes: store.setAudioRecipes,
  replaceAudioEverywhere: store.replaceAudioEverywhere, assignAudioToField: store.assignAudioToField, ...extra,
});

test('les N endroits : la liste est celle des références remplacées (XTTS exclu, coverAudio de ZIP compté)', () => {
  const driver = runner(() => useProjectStore());
  let store = driver.render();
  store.loadProject(normalizeProjectData({
    projectType: 'pack', projectName: 'Recueil', packMetadata: { uuid: '88888888-8888-4888-8888-888888888888' },
    rootEntries: [
      { id: 'a', type: 'story', name: 'Le loup', audio: SHARED },
      { id: 'b', type: 'story', name: 'Barnabé', audio: SHARED },
      { id: 'z', type: 'zip', name: 'Archive', zipPath: 'C:/sons/archive.zip', coverAudio: SHARED },
    ],
  }));
  store = driver.render();
  // Un résultat XTTS terminé sur le même fichier ajoute un usage au catalogue, mais rien n'y est remplacé.
  const xttsJobs = [{ status: 'done', resultPath: SHARED, label: 'Voix générée' }];
  const library = contextOf(store, { xttsStore: { jobs: xttsJobs } }).readMediaLibrary().items.find((item) => K(item.path) === K(SHARED));
  assert.ok(library.usages.some((usage) => usage.source === 'XTTS'), 'le catalogue compte bien l’usage XTTS');
  const { places, advanced } = contextOf(store, { xttsStore: { jobs: xttsJobs } }).readAudioPlaces(SHARED);
  assert.equal(advanced, false);
  const replaced = replaceAudioEverywhere(store.project, SHARED, NEW).count;
  assert.equal(places.length, replaced, 'N affiché = nombre remplacé');
  assert.equal(replaced, 3);
  assert.ok(places.some((place) => place.key === 'coverAudio'), 'le coverAudio de ZIP remplacé est listé');
  assert.ok(!places.some((place) => /Voix générée/.test(place.label)));
  assert.equal(store.replaceAudioEverywhere(SHARED, NEW), places.length);
});

test('projet Avancé : aucun endroit, « tout remplacer » signalé impossible (bouton grisé, pas d’échec à l’usage)', () => {
  const advanced = createAdvancedProject({ payload: '{}', projectName: 'essai' });
  assert.deepEqual(audioPlacesOf(advanced, SHARED), []);
  assert.equal(replaceAudioEverywhere(advanced, SHARED, NEW).count, 0);
  const context = useProjectContextValue({
    project: advanced, sdStore: { sdSettings: {}, jobs: [] }, xttsStore: { jobs: [] }, readAudioRecipes: () => ({}),
  });
  assert.deepEqual(context.readAudioPlaces(SHARED), { places: [], advanced: true });
});

test('Mettre à jour les N endroits (validate all) : une étape ; Annuler rend l’ancien champ et sa recette, Rétablir le nouveau', async () => {
  let { driver, store } = loaded();
  const recipeOf = validRecipe;
  store.setAudioRecipes({ [SHARED]: recipeOf('C:/m/a.mp3') });
  store = driver.render();
  const before = store.project;
  const created = [];
  const assign = assignEverywhere({
    from: SHARED, replaceEverywhere: (from, to) => store.replaceAudioEverywhere(from, to),
    addRecipe: (output, recipe) => contextOf(store).addAudioRecipe(output, recipe), onMediaCreated: (path) => created.push(path),
  });
  await assign({ output: NEW, recipe: recipeOf('C:/m/b.mp3') });
  store = driver.render();
  assert.equal(sound(store, 'a', 'audio'), K(NEW));
  assert.equal(sound(store, 'b', 'itemAudio'), K(NEW));
  assert.equal(findFieldRecipe(store.readAudioRecipes(), NEW).sources[0].path, 'C:/m/b.mp3');
  assert.deepEqual(created, [NEW, SHARED]);

  assert.equal(sentence(store.undo()), 'Annulé : remplacement d’un son à 3 endroits');
  store = driver.render();
  assert.deepEqual(store.project, before, 'les champs reviennent à l’ancien son');
  assert.equal(store.canUndo, false, 'une seule étape');
  assert.equal(findFieldRecipe(store.readAudioRecipes(), SHARED).sources[0].path, 'C:/m/a.mp3', 'l’ancien champ garde sa recette');
  assert.equal(findFieldRecipe(store.readAudioRecipes(), NEW).sources[0].path, 'C:/m/b.mp3', 'les recettes sont hors historique');

  store.redo();
  store = driver.render();
  assert.equal(sound(store, 'd', 'audio'), K(NEW));
  assert.equal(findFieldRecipe(store.readAudioRecipes(), NEW).sources[0].path, 'C:/m/b.mp3', 'le nouveau champ retrouve sa recette');

  // Rien à remplacer : l'affectation est refusée (roll_back de la publication), sans étape ni recette.
  const refused = assignEverywhere({ from: 'C:/sons/inconnu.flac', replaceEverywhere: (from, to) => store.replaceAudioEverywhere(from, to) });
  await assert.rejects(() => refused({ output: NEW, recipe: {} }), (error) => error.code !== undefined);
});

test('fenêtre Associer : bornée au corps de l’atelier, ni en-tête ni pied', () => {
  const frame = { left: 100, right: 900, top: 60, bottom: 600 }; // corps seul : l'en-tête finit à 60, le pied commence à 600
  assert.deepEqual(clampToFrame({ x: 880, y: 590, width: 340, height: 300, frame }), { left: 552, top: 294 });
  assert.deepEqual(clampToFrame({ x: 0, y: 0, width: 340, height: 300, frame }), { left: 106, top: 66 });
  const bottom = clampToFrame({ x: 200, y: 590, width: 340, height: 300, frame });
  assert.ok(bottom.top + 300 <= frame.bottom - 6, 'ne couvre pas le pied');
});
