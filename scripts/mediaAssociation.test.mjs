import test from 'node:test';
import assert from 'node:assert/strict';
import { runner } from './reactHookDriver.mjs';
import './tauriDiskHarness.mjs';
const { useProjectStore } = await import('../src/store/projectStore.js');
const { normalizeProjectData, findEntryById } = await import('../src/store/projectModel.js');
const { mediaFieldTargets, assignMediaTarget } = await import('../src/store/mediaFieldTargets.js');
const { collectMediaLibrary } = await import('../src/store/mediaLibrary.js');
const { mediaUsageLabel } = await import('../src/components/MediaExplorer/usageLabel.js');
const { pathKey } = await import('../src/utils/fileUtils.js');
const { createRootMediaUpdate, createEntryMediaUpdate, createStoryAudioUpdate, createSequenceMediaUpdate, createHomeStepMediaUpdate } = await import('../src/store/mediaFieldUpdates.js');
const { createStorySelectionAudioUpdate } = await import('../src/store/storyTitleStage.js');
const { attachStoryEndToGlobalProject } = await import('../src/store/endMessageMutations.js');

test('story audio preserves hyphens and converts underscores', async () => {
  assert.equal((await createStoryAudioUpdate({}, '/Arc-en-ciel.mp3')).name, 'Arc-en-ciel');
  assert.equal((await createStoryAudioUpdate({}, '/le_loup.mp3')).name, 'le loup');
});

test('story audio without a usable file name keeps the current name', async () => {
  const entry = { name: 'Nouvelle histoire' };
  assert.equal({ ...entry, ...await createStoryAudioUpdate(entry, '/🎵.mp3') }.name, 'Nouvelle histoire');
});

const fixture = () => normalizeProjectData({ projectType: 'pack', projectName: 'Recueil', rootEntries: [
  { id: 'a', type: 'story', name: 'Hayate', audio: 'C:/sons/recit.flac', itemAudio: null, itemImage: null },
  { id: 'b', type: 'story', name: 'Autre', audio: null },
  { id: 'm', type: 'menu', name: 'Dossier', children: [] },
] });

test('Utilisation : aucun usage, un usage, plusieurs et usages inconnus (régression)', () => {
  const project = fixture();
  const item = collectMediaLibrary({ project }).find(item => item.kind === 'audio');
  assert.equal(mediaUsageLabel(item), 'Hayate — Récit');
  assert.equal(mediaUsageLabel({ ...item, projectUsedCount: 3 }), 'Hayate — Récit +2');
  assert.equal(mediaUsageLabel({ ...item, usages: [], projectUsedCount: 0 }), 'Associer…');
  assert.equal(mediaUsageLabel({ ...item, usageKnown: false }), '?');
  const generated = { ...item, usages: [{ source: 'XTTS', label: 'Voix' }, ...item.usages] };
  assert.equal(mediaUsageLabel(generated), 'Hayate — Récit', 'une génération n’est pas un usage du projet');
});

test('cibles compatibles : sons et images, champs vides inclus et sélection suggérée en tête', () => {
  const project = fixture();
  const audio = mediaFieldTargets(project, { kind: 'audio', mediaPath: 'C:/sons/neuf.flac', selectedId: 'b' });
  assert.deepEqual(audio.filter(t => t.entryId === 'a').map(t => t.field).sort(), ['afterPlaybackPromptAudio', 'recit', 'selection']);
  assert.equal(audio[0].entryId, 'b');
  assert.equal(audio[0].suggested, true);
  assert.ok(audio.some(t => t.field === 'selection' && t.current === null));
  const images = mediaFieldTargets(project, { kind: 'image', mediaPath: 'C:/images/neuf.png', selectedId: 'm' });
  assert.equal(images[0].entryId, 'm');
  assert.deepEqual(new Set(images.map(t => t.field)), new Set(['rootImage', 'image', 'itemImage']));
  assert.ok(images.some(t => t.entryId === 'a' && t.current === null));
  const same = mediaFieldTargets(project, { kind: 'audio', mediaPath: 'C:/sons/recit.flac' });
  assert.equal(same.find(t => t.entryId === 'a' && t.field === 'recit').disabled, 'same');
});

test('association : mêmes mutations que les champs et une seule annulation, média déjà employé ajoute un usage', async () => {
  const driver = runner(() => useProjectStore());
  let store = driver.render();
  store.loadProject(fixture());
  store = driver.render();
  const target = mediaFieldTargets(store.project, { kind: 'audio' }).find(t => t.entryId === 'b' && t.field === 'selection');
  const original = store.project;
  await assignMediaTarget(store, target, 'C:/sons/recit.flac');
  store = driver.render();
  assert.equal(pathKey(findEntryById(store.project, 'b').itemAudio), pathKey('C:/sons/recit.flac'));
  assert.equal(findEntryById(store.project, 'b').silentTitleStage, false);
  assert.equal(collectMediaLibrary({ project: store.project }).find(item => item.kind === 'audio').projectUsedCount, 2);
  const associated = store.project;
  store.undo();
  store = driver.render();
  assert.deepEqual(store.project, original);
  store.updateItem('b', createStorySelectionAudioUpdate('C:/sons/recit.flac'));
  store = driver.render();
  assert.deepEqual(store.project, associated, 'le onPick du champ et l’association produisent le même projet');
  const calls = [];
  const mutations = { readProject: fixture, ...Object.fromEntries(['updateItem', 'updateMenu', 'updateRootMedia'].map(name => [name, (...args) => calls.push([name, ...args])])) };
  await assignMediaTarget(mutations, { entryId: 'a', field: 'itemImage', nodeType: 'story' }, 'image.png');
  await assignMediaTarget(mutations, { entryId: 'm', field: 'audio', nodeType: 'menu' }, 'son.flac');
  await assignMediaTarget(mutations, { entryId: 'root', field: 'rootAudio' }, 'son.flac');
  assert.deepEqual(calls, [
    ['updateItem', 'a', { itemImage: 'image.png', autoGenerateImage: false }],
    ['updateMenu', 'm', { audio: 'son.flac' }], ['updateRootMedia', { rootAudio: 'son.flac' }],
  ]);
});

test('couverture liée et récit automatique avec pochette, effets complets et annulation unique', async () => {
  const project = fixture();
  Object.assign(project, { sameImage: true, rootImage: 'old.png', thumbnailImage: 'old.png', autoGenerateRootImage: true });
  Object.assign(project.rootEntries[1], { name: 'Nouvelle histoire', itemImage: null });
  const driver = runner(() => useProjectStore());
  let store = driver.render();
  store.loadProject(project);
  store = driver.render();
  const original = store.project;
  const extractAudioEmbeddedImage = async () => 'cover.png';
  await assignMediaTarget({ ...store, extractAudioEmbeddedImage }, { entryId: 'b', field: 'recit' }, 'C:/Mon-recit.mp3');
  store = driver.render();
  const story = findEntryById(store.project, 'b');
  assert.equal(story.name, 'Mon-recit');
  assert.equal(story.itemImage, 'cover.png');
  const associated = store.project;
  store.undo(); store = driver.render();
  assert.deepEqual(store.project, original);
  store.updateItem('b', await createStoryAudioUpdate(findEntryById(original, 'b'), 'C:/Mon-recit.mp3', extractAudioEmbeddedImage));
  store = driver.render();
  assert.deepEqual(store.project, associated);
  await assignMediaTarget(store, { entryId: 'root', field: 'rootImage' }, 'new.png');
  store = driver.render();
  assert.equal(store.project.thumbnailImage, 'new.png');
  assert.equal(store.project.autoGenerateRootImage, false);
  store.undo(); store = driver.render();
  assert.deepEqual(store.project, associated);
  store.updateRootMedia(createRootMediaUpdate(store.project, 'rootImage', 'new.png'));
  store = driver.render();
  assert.equal(store.project.thumbnailImage, 'new.png');
});

test('toutes les cibles utilisent le constructeur de leur éditeur et une seule étape annulable', async () => {
  let project = fixture();
  project.nightModeAudio = 'C:/media/end.wav';
  project.globalOptions.nightMode = true;
  project.globalOptions.endNode = true;
  project = attachStoryEndToGlobalProject(project, 'b');
  Object.assign(project.rootEntries[0], {
    afterPlaybackPromptAudio: project.nightModeAudio,
    afterPlaybackSequence: [{ id: 'step', name: '', audio: null }, { id: 'step2', name: '', audio: null }],
    afterPlaybackHomeStep: { id: 'home', name: 'Accueil histoire', audio: null, image: null },
  });
  const targets = ['audio', 'image'].flatMap(kind => mediaFieldTargets(project, { kind }));
  assert.ok(targets.some(t => t.field === 'nightModeAudio'));
  assert.ok(targets.some(t => t.field === 'afterPlaybackPromptAudio'));
  assert.ok(targets.some(t => t.scope === 'storyHomeStep'));
  for (const target of targets) {
    const driver = runner(() => useProjectStore());
    let store = driver.render(); store.loadProject(project); store = driver.render();
    const original = store.project;
    const path = 'C:/media/new.wav';
    await assignMediaTarget({ ...store, extractAudioEmbeddedImage: async () => null }, target, path);
    store = driver.render(); const associated = store.project;
    if (target.field === 'nightModeAudio') {
      assert.equal(pathKey(findEntryById(associated, 'b').afterPlaybackPromptAudio), pathKey(path), 'le message de fin lié suit le mode nuit');
    }
    store.undo(); store = driver.render(); assert.deepEqual(store.project, original);
    const entry = findEntryById(original, target.entryId);
    const field = target.field === 'recit' ? 'audio' : target.field === 'selection' ? 'itemAudio' : target.field;
    if (target.scope === 'storySequence') store.updateItem(entry.id, createSequenceMediaUpdate(entry.afterPlaybackSequence, target.stepId, path));
    else if (target.scope === 'storyHomeStep') store.updateItem(entry.id, createHomeStepMediaUpdate(entry.afterPlaybackHomeStep, field, path));
    else if (field === 'nightModeAudio') store.updateGlobalEndMessage(createEntryMediaUpdate(field, path));
    else if (target.entryId === 'root') store.updateRootMedia(createRootMediaUpdate(original, field, path));
    else if (field === 'audio' && entry.type === 'story') store.updateItem(entry.id, await createStoryAudioUpdate(entry, path));
    else if (field === 'itemAudio') store.updateItem(entry.id, createStorySelectionAudioUpdate(path));
    else store[entry.type === 'menu' ? 'updateMenu' : 'updateItem'](entry.id, createEntryMediaUpdate(field, path));
    store = driver.render();
    assert.deepEqual(store.project, associated, `${target.entryId}/${target.scope || ''}/${field}`);
    assert.notDeepEqual(associated, original);
  }
});

test('dossier en image noire automatique : audio proposé, image exclue', () => {
  const project = fixture();
  project.rootEntries.find(entry => entry.id === 'm').autoBlackImage = true;
  assert.ok(mediaFieldTargets(project, { kind: 'audio' }).some(t => t.entryId === 'm'));
  assert.ok(!mediaFieldTargets(project, { kind: 'image' }).some(t => t.entryId === 'm'));
});

test('mode nuit : cible proposée seulement si le nœud de fin est visible', () => {
  const project = fixture();
  const hasTarget = () => mediaFieldTargets(project, { kind: 'audio' }).some(t => t.field === 'nightModeAudio');
  assert.equal(hasTarget(), false, 'associer ne doit pas créer le nœud de fin');
  for (const fields of [
    { globalOptions: { nightMode: true } },
    { globalOptions: { endNode: true } },
    { nightModeAudio: 'C:/sons/fin.flac', globalOptions: {} },
  ]) {
    Object.assign(project, fields);
    assert.equal(hasTarget(), true);
    project.globalOptions.autoNext = true;
    assert.equal(hasTarget(), false, 'autoNext masque le nœud de fin');
  }
});

test('question de fin : cible exclue avec autoNext ou des étapes de fin', () => {
  const project = fixture();
  const story = project.rootEntries[0];
  const hasTarget = () => mediaFieldTargets(project, { kind: 'audio' })
    .some(t => t.entryId === story.id && t.field === 'afterPlaybackPromptAudio');
  assert.equal(hasTarget(), true, 'le champ vide reste proposé');
  story.afterPlaybackPromptAudio = 'C:/sons/question.flac';
  assert.equal(hasTarget(), true);
  story.afterPlaybackSequence = [{ id: 'end', audio: 'C:/sons/fin.flac' }];
  assert.equal(hasTarget(), false, 'la séquence masque la question');
  story.afterPlaybackSequence = [];
  project.globalOptions.autoNext = true;
  assert.equal(hasTarget(), false, 'autoNext masque la question');
});

test('étapes de fin : autoNext masque les cibles audio de la séquence', () => {
  const project = fixture();
  project.rootEntries[0].afterPlaybackSequence = [{ id: 'end', audio: null }];
  const sequenceTargets = () => mediaFieldTargets(project, { kind: 'audio' }).filter(t => t.scope === 'storySequence');
  assert.equal(sequenceTargets().length, 1);
  project.globalOptions.autoNext = true;
  assert.equal(sequenceTargets().length, 0);
});

test('réaction Accueil : seules les cibles actives de l’éditeur sont proposées en audio et image', () => {
  const project = fixture();
  const story = project.rootEntries[0];
  story.afterPlaybackSequence = [{ id: 'one', audio: null }, { id: 'two', audio: null }];
  story.afterPlaybackHomeStep = { id: 'home', audio: null, image: null };
  for (const kind of ['audio', 'image']) {
    const hasHome = () => mediaFieldTargets(project, { kind }).some(t => t.scope === 'storyHomeStep');
    assert.equal(hasHome(), true);
    project.globalOptions.autoNext = true;
    assert.equal(hasHome(), false);
    project.globalOptions.autoNext = false;
    story.controlSettings = { home: false };
    assert.equal(hasHome(), false);
    story.controlSettings.home = true;
    story.afterPlaybackSequence.pop();
    assert.equal(hasHome(), false);
    story.afterPlaybackSequence.push({ id: 'two', audio: null });
    assert.equal(hasHome(), true);
  }
});

test('remplacement d’une image : même action du champ, une annulation restaure le fichier précédent', async () => {
  const driver = runner(() => useProjectStore());
  let store = driver.render();
  const project = fixture();
  project.rootEntries[0].itemImage = 'C:/images/ancienne.png';
  store.loadProject(project);
  store = driver.render();
  const target = mediaFieldTargets(store.project, { kind: 'image' }).find(t => t.entryId === 'a');
  assert.equal(pathKey(target.current), pathKey('C:/images/ancienne.png'), 'le popover annonce le fichier remplacé');
  await assignMediaTarget(store, target, 'C:/images/neuve.png');
  store = driver.render();
  assert.equal(pathKey(findEntryById(store.project, 'a').itemImage), pathKey('C:/images/neuve.png'));
  store.undo();
  store = driver.render();
  assert.equal(pathKey(findEntryById(store.project, 'a').itemImage), pathKey('C:/images/ancienne.png'));
});
