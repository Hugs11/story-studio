import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { beginProjectMediaOutput } from '../src/store/projectMediaOutput.js';
import { createProjectStorage } from '../src/store/projectStorage.js';
import { createProjectPictogramFiles } from '../src/pictograms/projectPictogramFiles.js';
import {
  assignPictogram, capturePictogramTarget, isPictogramTargetSupported, preparePictogramDraft, PICTOGRAM_ASSIGNMENT, PICTOGRAM_DRAFT,
} from '../src/pictograms/pictogramAssignment.js';
import { createPictogramDraftHolder } from '../src/pictograms/pictogramDraftHolder.js';
import {
  pictogramHomeStepSuggestionContext, pictogramRootSuggestionContext, pictogramSuggestionContext,
} from '../src/pictograms/suggestionContext.js';
import { assignMediaTarget } from '../src/store/mediaFieldTargets.js';
import { collectMediaLibrary } from '../src/store/mediaLibrary.js';

// Racine, Dossier, réaction au bouton Accueil et brouillon de la couverture du pack.
// Les attentes sont écrites à la main ; la mutation passe par la vraie voie des champs
// (`assignMediaTarget` → `createRootMediaUpdate`, `createEntryMediaUpdate`, `createHomeStepMediaUpdate`).
const KEY = '1f984';
const OTHER = '1f43a';
const root = new URL('../', import.meta.url);
const manifest = JSON.parse(readFileSync(new URL('src/pictograms/manifest.json', root), 'utf8'));
const bytesOf = (key) => new Uint8Array(readFileSync(fileURLToPath(new URL(`public/pictograms/picto-${key}.png`, root))));
const DIR = '/ws/images-generees/Mon projet';
const PATH = `${DIR}/picto-${KEY}.png`;
const OTHER_PATH = `${DIR}/picto-${OTHER}.png`;

function memoryDisk({ delayWrite = 0 } = {}) {
  const files = new Map();
  const log = [];
  return {
    files,
    log,
    fs: {
      async join(...parts) { return parts.join('/'); },
      async mkdir() {},
      async writeFile(path, bytes, { createNew } = {}) {
        if (delayWrite) await new Promise((resolve) => setTimeout(resolve, delayWrite));
        if (createNew && files.has(path)) throw new Error('Le fichier existe (os error 17)');
        log.push(`write:${path}`);
        files.set(path, new Uint8Array(bytes));
      },
      async readFile(path) {
        if (!files.has(path)) throw new Error('No such file');
        return files.get(path);
      },
      async remove(path) { log.push(`remove:${path}`); files.delete(path); },
    },
  };
}

function homeStep(fields = {}) {
  return {
    id: 'h1', name: 'Bonne nuit', audio: '/ws/attente.mp3', image: null,
    controlSettings: { autoplay: true, ok: true, home: true, pause: false, wheel: false },
    okTarget: 'menu:m2', okChoiceTargets: ['story:s2'], homeTarget: 'menu:m1', homeFollowsOk: false, homeNone: false,
    ...fields,
  };
}

function baseProject(storage) {
  return {
    storage,
    projectType: 'pack',
    rootName: 'Menu racine',
    rootImage: null,
    thumbnailImage: null,
    sameImage: true,
    packMetadata: { title: 'Les animaux', language: 'fr' },
    rootEntries: [
      {
        id: 'm1', type: 'menu', name: 'Les loups', image: null, autoBlackImage: false, children: [
          { id: 's1', type: 'story', name: 'Le petit loup', itemImage: '/ws/s1.png', audio: '/ws/s1.mp3', afterPlaybackHomeStep: homeStep() },
        ],
      },
      { id: 'm2', type: 'menu', name: 'Les ours', image: null, autoBlackImage: false, children: [] },
      { id: 's2', type: 'story', name: 'La chouette', itemImage: null },
    ],
  };
}

function mapEntries(entries, fn) {
  return entries.map((entry) => {
    const next = fn(entry);
    return next.children ? { ...next, children: mapEntries(next.children, fn) } : next;
  });
}

function setup({ delayWrite = 0, project: patch = null } = {}) {
  const disk = memoryDisk({ delayWrite });
  const storage = createProjectStorage();
  const files = createProjectPictogramFiles({
    fs: disk.fs,
    expectedHash: async (key) => manifest.pictogrammes[key]?.sha256 ?? null,
    loadCatalogBytes: async (key) => bytesOf(key),
    begin: (context) => beginProjectMediaOutput(context, { invokeCommand: async () => 'Mon projet' }),
  });
  const mediaStorage = { root: '/ws', storage, ephemeral: false };
  const state = { epoch: 7, project: { ...baseProject(storage), ...(patch ?? {}) }, mediaStorage, calls: [] };
  const update = (id, fields) => {
    state.project = { ...state.project, rootEntries: mapEntries(state.project.rootEntries, (entry) => (entry.id === id ? { ...entry, ...fields } : entry)) };
  };
  const mutations = {
    readProject: () => state.project,
    updateItem: (id, fields) => { state.calls.push(['item', id, fields]); update(id, fields); },
    updateMenu: (id, fields) => { state.calls.push(['menu', id, fields]); update(id, fields); },
    updateRootMedia: (fields) => { state.calls.push(['root', fields]); state.project = { ...state.project, ...fields }; },
  };
  const host = {
    readWorkEpoch: () => state.epoch,
    readProject: () => state.project,
    readMediaStorage: () => state.mediaStorage,
    readMediaPaths: () => collectMediaLibrary({ project: state.project }).map((item) => item.path),
    // Même hôte que l'application (`useProjectContextValue`).
    assign: (target, path) => assignMediaTarget(mutations, target, path),
  };
  const capture = (target, observed = null) => capturePictogramTarget({ target, observed, workEpoch: 7, mediaStorage });
  return { disk, state, host, files, capture, mediaStorage };
}

const ROOT = Object.freeze({ nodeType: 'root', entryId: 'root', field: 'rootImage' });
const MENU = Object.freeze({ nodeType: 'menu', entryId: 'm1', field: 'image' });
const HOME = Object.freeze({ nodeType: 'story', entryId: 's1', field: 'image', scope: 'storyHomeStep', stepId: 'h1' });
const findEntry = (project, id) => {
  let found = null;
  const walk = (entries) => entries.forEach((entry) => { if (entry.id === id) found = entry; walk(entry.children ?? []); });
  walk(project.rootEntries);
  return found;
};

test('cibles prises en charge : racine, Dossier, Histoire et réaction Accueil, rien d’autre', () => {
  assert.equal(isPictogramTargetSupported(ROOT), true);
  assert.equal(isPictogramTargetSupported(MENU), true);
  assert.equal(isPictogramTargetSupported(HOME), true);
  assert.equal(isPictogramTargetSupported({ nodeType: 'story', entryId: 's2', field: 'itemImage' }), true);
  assert.equal(isPictogramTargetSupported({ ...ROOT, entryId: 'm1' }), false);
  assert.equal(isPictogramTargetSupported({ ...MENU, entryId: 'root' }), false);
  assert.equal(isPictogramTargetSupported({ ...ROOT, field: 'thumbnailImage' }), false);
  assert.equal(isPictogramTargetSupported({ ...MENU, field: 'itemImage' }), false);
  assert.equal(isPictogramTargetSupported({ ...HOME, stepId: undefined }), false);
  assert.equal(isPictogramTargetSupported({ ...HOME, field: 'audio' }), false);
  assert.equal(isPictogramTargetSupported({ ...HOME, scope: 'storySequence' }), false);
  assert.equal(isPictogramTargetSupported({ draft: true }), false);
});

// ── Racine ──

test('racine : l’image de présentation est posée, la miniature non personnalisée la suit', async () => {
  const context = setup();
  const result = await assignPictogram({ capture: context.capture(ROOT), key: KEY, host: context.host, files: context.files });
  assert.equal(result.status, PICTOGRAM_ASSIGNMENT.ASSIGNED);
  assert.equal(context.state.project.rootImage, PATH);
  assert.equal(context.state.project.thumbnailImage, PATH);
  assert.equal(context.state.project.sameImage, true);
  assert.equal(context.state.project.autoGenerateRootImage, false);
  assert.deepEqual(context.state.calls.map((call) => call[0]), ['root']);
});

test('racine : une miniature personnalisée n’est jamais écrasée', async () => {
  const context = setup({ project: { rootImage: '/ws/ancienne.png', sameImage: false, thumbnailImage: '/ws/vignette.png' } });
  const result = await assignPictogram({ capture: context.capture(ROOT, '/ws/ancienne.png'), key: KEY, host: context.host, files: context.files });
  assert.equal(result.status, PICTOGRAM_ASSIGNMENT.ASSIGNED);
  assert.equal(context.state.project.rootImage, PATH);
  assert.equal(context.state.project.thumbnailImage, '/ws/vignette.png');
  assert.equal(context.state.project.sameImage, false);
});

test('racine : le suivi de la miniature est relu sur le projet vivant, pas à l’ouverture', async () => {
  const context = setup({ delayWrite: 5 });
  const pending = assignPictogram({ capture: context.capture(ROOT), key: KEY, host: context.host, files: context.files });
  // Vignette personnalisée pendant que la fenêtre écrit.
  context.state.project = { ...context.state.project, sameImage: false, thumbnailImage: '/ws/vignette.png' };
  assert.equal((await pending).status, PICTOGRAM_ASSIGNMENT.ASSIGNED);
  assert.equal(context.state.project.thumbnailImage, '/ws/vignette.png');
});

test('racine : image remplacée ou projet changé pendant l’attente → refus, rien n’est écrit', async () => {
  const replaced = setup({ delayWrite: 5 });
  const first = assignPictogram({ capture: replaced.capture(ROOT), key: KEY, host: replaced.host, files: replaced.files });
  replaced.state.project = { ...replaced.state.project, rootImage: '/ws/autre.png' };
  assert.equal((await first).status, PICTOGRAM_ASSIGNMENT.CONFLICT);
  assert.equal(replaced.state.project.rootImage, '/ws/autre.png');
  assert.equal(replaced.disk.files.has(PATH), false);

  const changed = setup({ delayWrite: 5 });
  const second = assignPictogram({ capture: changed.capture(ROOT), key: KEY, host: changed.host, files: changed.files });
  changed.state.epoch = 8;
  changed.state.project = { ...baseProject(createProjectStorage()) };
  assert.equal((await second).status, PICTOGRAM_ASSIGNMENT.STALE);
  assert.deepEqual(changed.state.calls, []);
  assert.equal(changed.disk.files.has(PATH), false);
});

// ── Dossier ──

test('Dossier : seule son image change, le reste du projet est intact', async () => {
  const context = setup();
  const before = context.state.project;
  const used = [];
  const result = await assignPictogram({
    capture: context.capture(MENU), key: KEY, host: context.host, files: context.files, onAssigned: (key) => used.push(key),
  });
  assert.equal(result.status, PICTOGRAM_ASSIGNMENT.ASSIGNED);
  assert.deepEqual(used, [KEY]);
  assert.deepEqual(context.state.calls, [['menu', 'm1', { image: PATH, autoGenerateImage: false }]]);
  const menu = findEntry(context.state.project, 'm1');
  assert.equal(menu.image, PATH);
  assert.deepEqual(menu.children, findEntry(before, 'm1').children);
  assert.equal(findEntry(context.state.project, 'm2').image, null);
  assert.equal(context.state.project.rootImage, null);
});

test('Dossier supprimé ou passé en « Écran transparent » pendant l’attente : refus, aucun récent', async () => {
  for (const change of [
    (project) => ({ ...project, rootEntries: project.rootEntries.filter((entry) => entry.id !== 'm1') }),
    (project) => ({ ...project, rootEntries: mapEntries(project.rootEntries, (entry) => (entry.id === 'm1' ? { ...entry, autoBlackImage: true } : entry)) }),
    (project) => ({ ...project, rootEntries: mapEntries(project.rootEntries, (entry) => (entry.id === 'm1' ? { ...entry, image: '/ws/m1.png' } : entry)) }),
  ]) {
    const context = setup({ delayWrite: 5 });
    const used = [];
    const pending = assignPictogram({
      capture: context.capture(MENU), key: KEY, host: context.host, files: context.files, onAssigned: (key) => used.push(key),
    });
    context.state.project = change(context.state.project);
    assert.equal((await pending).status, PICTOGRAM_ASSIGNMENT.CONFLICT);
    assert.deepEqual(context.state.calls, []);
    assert.deepEqual(used, []);
    assert.equal(context.disk.files.has(PATH), false);
  }
});

// ── Réaction au bouton Accueil ──

test('réaction Accueil : seule l’image de l’étape change (son, destinations, boutons, illustration intacts)', async () => {
  const context = setup();
  const result = await assignPictogram({ capture: context.capture(HOME), key: KEY, host: context.host, files: context.files });
  assert.equal(result.status, PICTOGRAM_ASSIGNMENT.ASSIGNED);
  const story = findEntry(context.state.project, 's1');
  assert.deepEqual(story.afterPlaybackHomeStep, { ...homeStep(), image: PATH });
  assert.equal(story.itemImage, '/ws/s1.png');
  assert.equal(story.audio, '/ws/s1.mp3');
  assert.deepEqual(context.state.calls.map((call) => [call[0], call[1], Object.keys(call[2])]), [['item', 's1', ['afterPlaybackHomeStep']]]);
});

test('réaction Accueil retirée, ou recréée sous un autre identifiant, pendant l’attente : refus, rien n’est recréé', async () => {
  for (const step of [null, homeStep({ id: 'h2' })]) {
    const context = setup({ delayWrite: 5 });
    const pending = assignPictogram({ capture: context.capture(HOME), key: KEY, host: context.host, files: context.files });
    context.state.project = { ...context.state.project, rootEntries: mapEntries(context.state.project.rootEntries, (entry) => (entry.id === 's1' ? { ...entry, afterPlaybackHomeStep: step } : entry)) };
    assert.equal((await pending).status, PICTOGRAM_ASSIGNMENT.CONFLICT);
    assert.deepEqual(context.state.calls, []);
    assert.deepEqual(findEntry(context.state.project, 's1').afterPlaybackHomeStep, step);
    assert.equal(context.disk.files.has(PATH), false);
  }
});

test('réaction Accueil : histoire supprimée pendant l’attente → refus', async () => {
  const context = setup({ delayWrite: 5 });
  const pending = assignPictogram({ capture: context.capture(HOME), key: KEY, host: context.host, files: context.files });
  context.state.project = { ...context.state.project, rootEntries: mapEntries(context.state.project.rootEntries, (entry) => (entry.id === 'm1' ? { ...entry, children: [] } : entry)) };
  assert.equal((await pending).status, PICTOGRAM_ASSIGNMENT.CONFLICT);
  assert.deepEqual(context.state.calls, []);
});

// ── Couverture du pack : brouillon de la fenêtre parente ──

const DRAFT = Object.freeze({ draft: true, name: 'Les animaux' });

test('couverture : le PNG est prêt dans le projet, aucun champ n’est écrit avant la validation parente', async () => {
  const context = setup();
  const prepared = await preparePictogramDraft({ capture: context.capture(DRAFT), key: KEY, host: context.host, files: context.files });
  assert.equal(prepared.status, PICTOGRAM_DRAFT.PREPARED);
  assert.equal(prepared.path, PATH);
  assert.equal(prepared.key, KEY);
  assert.equal(context.disk.files.has(PATH), true);
  assert.deepEqual(context.state.calls, []);
  assert.equal(context.state.project.thumbnailImage, null);
});

const settleTicks = () => new Promise((resolve) => setTimeout(resolve, 0));

test('couverture annulée ou remplacée : aucun récent, et aucun fichier jamais retiré (orphelin accepté)', async () => {
  const context = setup();
  const used = [];
  const holder = createPictogramDraftHolder({ field: 'catalogImage', record: (key) => used.push(key) });
  assert.equal(holder.accept(await preparePictogramDraft({ capture: context.capture(DRAFT), key: KEY, host: context.host, files: context.files })), PATH);
  // Autre dessin, puis fiche fermée sans appliquer.
  assert.equal(holder.accept(await preparePictogramDraft({ capture: context.capture(DRAFT, PATH), key: OTHER, host: context.host, files: context.files })), OTHER_PATH);
  holder.close();
  await settleTicks();
  assert.deepEqual(used, []);
  assert.equal(context.disk.files.has(PATH), true);
  assert.equal(context.disk.files.has(OTHER_PATH), true);
  assert.equal(context.disk.log.some((line) => line.startsWith('remove:')), false);
  assert.deepEqual(context.state.calls, []);
});

test('couverture retouchée puis appliquée : le PNG source de la retouche reste dans le projet', async () => {
  const context = setup();
  const used = [];
  const holder = createPictogramDraftHolder({ field: 'catalogImage', record: (key) => used.push(key) });
  holder.accept(await preparePictogramDraft({ capture: context.capture(DRAFT), key: KEY, host: context.host, files: context.files }));
  // L'éditeur d'image remplace le brouillon par une retouche dont la source est le PNG du dessin ;
  // la médiathèque ne remonte pas cette source.
  const edited = '/ws/images-editees/couverture.png';
  const choice = holder.submit();
  context.state.project = { ...context.state.project, thumbnailImage: edited, sameImage: false };
  choice.settle({ catalogImage: edited });
  await settleTicks();
  assert.equal(context.disk.files.has(PATH), true);
  assert.deepEqual(used, []);
});

test('couverture validée : récents après le succès seulement, et seulement si la vignette envoyée est ce dessin', async () => {
  const context = setup();
  const used = [];
  const holder = createPictogramDraftHolder({ field: 'catalogImage', record: (key) => used.push(key) });
  holder.accept(await preparePictogramDraft({ capture: context.capture(DRAFT), key: KEY, host: context.host, files: context.files }));
  // Validation refusée (identité du pack…) : le choix revient au brouillon, aucun récent.
  holder.submit().abort();
  assert.equal(holder.pendingPath, PATH);
  await settleTicks();
  assert.deepEqual(used, []);
  // « Retirer » puis valider : la vignette envoyée n'est pas ce dessin.
  holder.submit().settle({ catalogImage: null });
  await settleTicks();
  assert.deepEqual(used, []);
  // Validation réussie : la fiche applique la vignette puis se ferme pendant l'attente.
  holder.accept(await preparePictogramDraft({ capture: context.capture(DRAFT), key: KEY, host: context.host, files: context.files }));
  const choice = holder.submit();
  holder.close();
  choice.settle({ catalogImage: PATH });
  await settleTicks();
  assert.deepEqual(used, [KEY]);
  assert.equal(context.disk.files.has(PATH), true);
});

test('couverture : même dessin que la vignette affichée → rien à faire ; projet changé → refus', async () => {
  const context = setup();
  context.disk.files.set(PATH, bytesOf(KEY));
  context.state.project = { ...context.state.project, thumbnailImage: PATH, sameImage: false };
  const same = await preparePictogramDraft({ capture: context.capture(DRAFT, PATH), key: KEY, host: context.host, files: context.files });
  assert.equal(same.status, PICTOGRAM_DRAFT.UNCHANGED);
  assert.equal(context.disk.files.has(PATH), true);

  const stale = setup({ delayWrite: 5 });
  const pending = preparePictogramDraft({ capture: stale.capture(DRAFT), key: KEY, host: stale.host, files: stale.files });
  stale.state.epoch = 8;
  assert.equal((await pending).status, PICTOGRAM_DRAFT.STALE);
  assert.equal(stale.disk.files.has(PATH), false);
});

test('couverture : un choix arrivé après la fermeture de la fiche n’est pas posé, sans récent', async () => {
  const context = setup();
  const used = [];
  const holder = createPictogramDraftHolder({ field: 'catalogImage', record: (key) => used.push(key) });
  holder.close();
  const prepared = await preparePictogramDraft({ capture: context.capture(DRAFT), key: KEY, host: context.host, files: context.files });
  assert.equal(holder.accept(prepared), null);
  holder.submit().settle({ catalogImage: PATH });
  await settleTicks();
  assert.deepEqual(used, []);
});

// ── Contexte des suggestions ──

test('suggestions de la racine : vrai titre du pack, jamais le nom par défaut de la racine', () => {
  const storage = createProjectStorage();
  assert.deepEqual(pictogramRootSuggestionContext(baseProject(storage)), { title: 'Les animaux', neighbours: [], packLanguage: 'fr' });
  const untitled = { ...baseProject(storage), packMetadata: { language: 'it' } };
  assert.deepEqual(pictogramRootSuggestionContext(untitled), { title: '', neighbours: [], packLanguage: 'it' });
  assert.equal(pictogramRootSuggestionContext({ ...untitled, rootName: 'Le château' }).title, 'Le château');
  // Mode simplifié : le nom que montre la fiche (`packMetadata.title || projectName`), sans nom automatique.
  assert.equal(pictogramRootSuggestionContext({ projectType: 'simple', packMetadata: { title: 'Le dragon' }, rootEntries: [] }).title, 'Le dragon');
  assert.equal(pictogramRootSuggestionContext({ projectType: 'simple', projectName: 'Le dragon', packMetadata: { title: '' }, rootEntries: [] }).title, 'Le dragon');
  for (const name of ['Nouveau projet', 'New project', 'Pack', 'Nouvelle histoire', 'Nouveau dossier']) {
    assert.equal(pictogramRootSuggestionContext({ projectType: 'simple', projectName: name, packMetadata: {}, rootEntries: [] }).title, '', name);
  }
  // Mode menus : inchangé, le nom de projet seul ne sert pas.
  assert.equal(pictogramRootSuggestionContext({ projectType: 'pack', rootName: 'Menu racine', projectName: 'Le dragon', packMetadata: {}, rootEntries: [] }).title, '');
});

test('suggestions d’un Dossier : son nom, les seuls Dossiers frères, pas de nom automatique', () => {
  const project = baseProject(createProjectStorage());
  project.rootEntries.push({ id: 'm3', type: 'menu', name: 'Nouveau dossier', children: [] });
  assert.deepEqual(pictogramSuggestionContext(project, 'm1', { neighbourTypes: ['menu'] }), {
    title: 'Les loups', neighbours: ['Les ours'], packLanguage: 'fr',
  });
  for (const name of ['Nouveau dossier', 'New folder', 'Nuova cartella']) {
    const named = { ...project, rootEntries: project.rootEntries.map((entry) => (entry.id === 'm3' ? { ...entry, name } : entry)) };
    assert.equal(pictogramSuggestionContext(named, 'm3', { neighbourTypes: ['menu'] }).title, '');
  }
});

test('suggestions de la réaction Accueil : son nom d’auteur seulement, jamais le nom de création', () => {
  const project = baseProject(createProjectStorage());
  assert.deepEqual(pictogramHomeStepSuggestionContext(project, 's1', 'h1'), { title: 'Bonne nuit', neighbours: [], packLanguage: 'fr' });
  for (const name of ['Écran d’attente', 'Waiting Screen', 'Schermata di attesa', '']) {
    const named = { ...project, rootEntries: mapEntries(project.rootEntries, (entry) => (entry.id === 's1' ? { ...entry, afterPlaybackHomeStep: homeStep({ name }) } : entry)) };
    assert.equal(pictogramHomeStepSuggestionContext(named, 's1', 'h1').title, '');
  }
  assert.equal(pictogramHomeStepSuggestionContext(project, 's1', 'autre').title, '');
  assert.equal(pictogramHomeStepSuggestionContext(project, 's2', 'h1').title, '');
});
