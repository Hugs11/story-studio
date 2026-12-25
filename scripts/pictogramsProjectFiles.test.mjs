import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  beginProjectMediaOutput, isProjectMediaOutputBusy, lockProjectMediaStorage,
} from '../src/store/projectMediaOutput.js';
import { createProjectStorage } from '../src/store/projectStorage.js';
import { createProjectPictogramFiles, isPictogramFileOf } from '../src/pictograms/projectPictogramFiles.js';
import { assignPictogram, capturePictogramTarget, PICTOGRAM_ASSIGNMENT } from '../src/pictograms/pictogramAssignment.js';
import { buildPictogramEntries, normalizeSearchText, searchPictograms } from '../src/pictograms/library.js';
import { assignMediaTarget } from '../src/store/mediaFieldTargets.js';
import { createEntryMediaUpdate } from '../src/store/mediaFieldUpdates.js';
import { isAlreadyExistsError } from '../src/store/projectImageFiles.js';

// Octets réels d'un PNG du catalogue et son empreinte relue dans le manifeste versionné.
const KEY = '1f984';
const root = new URL('../', import.meta.url);
const manifest = JSON.parse(readFileSync(new URL('src/pictograms/manifest.json', root), 'utf8'));
const CATALOG_BYTES = new Uint8Array(readFileSync(fileURLToPath(new URL(`public/pictograms/picto-${KEY}.png`, root))));
const FOREIGN = new Uint8Array([1, 2, 3]);

test('les octets du PNG servi correspondent à l’empreinte du manifeste', () => {
  assert.equal(createHash('sha256').update(CATALOG_BYTES).digest('hex'), manifest.pictogrammes[KEY].sha256);
});

// Disque en mémoire : création exclusive comme le greffon (`createNew`), écritures journalisées.
// Le libellé de l'erreur « existe » est celui d'un Linux en français : seul le code est stable.
function memoryDisk({ failWrite = null, failBeforeCreate = null, delayWrite = 0 } = {}) {
  const files = new Map();
  const log = [];
  const fs = {
    async join(...parts) { return parts.join('/'); },
    async mkdir(path) { log.push(`mkdir:${path}`); },
    async writeFile(path, bytes, { createNew } = {}) {
      if (delayWrite) await new Promise((resolve) => setTimeout(resolve, delayWrite));
      if (failBeforeCreate) throw new Error(failBeforeCreate);
      if (createNew && files.has(path)) throw new Error('Le fichier existe (os error 17)');
      log.push(`write:${path}`);
      files.set(path, new Uint8Array(bytes.slice ? bytes.slice(0, failWrite ? 1 : bytes.length) : bytes));
      if (failWrite) throw new Error(failWrite);
    },
    async readFile(path) {
      if (!files.has(path)) throw new Error('No such file');
      return files.get(path);
    },
    async remove(path) { log.push(`remove:${path}`); files.delete(path); },
  };
  return { files, log, fs };
}

function setup(diskOptions) {
  const disk = memoryDisk(diskOptions);
  const storage = createProjectStorage();
  const calls = [];
  const invokeCommand = async (command, args) => { calls.push(args.category); return 'Mon projet'; };
  const files = createProjectPictogramFiles({
    fs: disk.fs,
    expectedHash: async (key) => manifest.pictogrammes[key]?.sha256 ?? null,
    loadCatalogBytes: async () => CATALOG_BYTES,
    begin: (context) => beginProjectMediaOutput(context, { invokeCommand }),
  });
  const mediaStorage = { root: '/ws', storage, ephemeral: false };
  return { disk, storage, files, mediaStorage, calls };
}

const DIR = '/ws/images-generees/Mon projet';
const PATH = `${DIR}/picto-${KEY}.png`;

test('même dessin demandé deux fois en parallèle : un seul fichier, une seule écriture', async () => {
  const { disk, files, mediaStorage, storage } = setup({ delayWrite: 5 });
  const [a, b] = await Promise.all([
    files.ensure({ key: KEY, mediaStorage }),
    files.ensure({ key: KEY, mediaStorage }),
  ]);
  assert.equal(a.path, PATH);
  assert.equal(b.path, PATH);
  assert.deepEqual([...disk.files.keys()], [PATH]);
  assert.equal(disk.log.filter((line) => line.startsWith('write:')).length, 1);
  assert.deepEqual(disk.files.get(PATH), CATALOG_BYTES);
  assert.equal(isProjectMediaOutputBusy(storage.workId), false);
  await a.settle({ assigned: true }); await b.settle({ assigned: true });
});

test('collision de nom : un homonyme aux octets étrangers est conservé, la copie prend _2', async () => {
  const { disk, files, mediaStorage } = setup();
  disk.files.set(PATH, FOREIGN);
  const handle = await files.ensure({ key: KEY, mediaStorage });
  assert.equal(handle.path, `${DIR}/picto-${KEY}_2.png`);
  assert.equal(handle.created, true);
  assert.deepEqual(disk.files.get(PATH), FOREIGN);
  assert.deepEqual(disk.files.get(handle.path), CATALOG_BYTES);
  await handle.settle({ assigned: true });
});

test('pas d’écrasement : un PNG identique déjà présent est réutilisé sans réécriture', async () => {
  const { disk, files, mediaStorage } = setup();
  disk.files.set(PATH, CATALOG_BYTES);
  const handle = await files.ensure({ key: KEY, mediaStorage });
  assert.equal(handle.path, PATH);
  assert.equal(handle.created, false);
  assert.equal(disk.log.some((line) => line.startsWith('write:')), false);
  // Refus ensuite : un fichier qui n'a pas été créé par l'opération n'est jamais retiré.
  await handle.settle({ assigned: false, isReferenced: () => false });
  assert.equal(disk.files.has(PATH), true);
});

test('un PNG du projet rangé ailleurs (projet déplacé) est retrouvé par ses octets', async () => {
  const { disk, files, mediaStorage, calls } = setup();
  const moved = '/ailleurs/medias/picto-1f984_3.png';
  disk.files.set(moved, CATALOG_BYTES);
  disk.files.set('/ailleurs/medias/picto-1f984.png', FOREIGN);
  const handle = await files.ensure({ key: KEY, mediaStorage, knownPaths: ['/ailleurs/medias/picto-1f984.png', moved, '/x/autre.png'] });
  assert.equal(handle.path, moved);
  assert.equal(handle.created, false);
  assert.deepEqual(calls, [], 'aucun dossier du projet créé pour une réutilisation');
  await handle.settle({ assigned: true });
});

test('échec d’écriture : réservation libérée, rien n’est effacé (un PNG partiel orphelin est accepté)', async () => {
  const { disk, files, mediaStorage, storage } = setup({ failWrite: 'Aucun espace disponible sur le périphérique (os error 28)' });
  await assert.rejects(files.ensure({ key: KEY, mediaStorage }), /os error 28/);
  assert.equal(disk.log.some((line) => line.startsWith('remove:')), false);
  assert.equal(isProjectMediaOutputBusy(storage.workId), false);
});

test('échec avant création sur un nom déjà pris : le fichier préexistant est conservé', async () => {
  const { disk, files, mediaStorage, storage } = setup({ failBeforeCreate: 'Permission non accordée (os error 13)' });
  disk.files.set(PATH, CATALOG_BYTES);
  await assert.rejects(files.ensure({ key: KEY, mediaStorage }), /os error 13/);
  assert.deepEqual(disk.files.get(PATH), CATALOG_BYTES);
  assert.equal(disk.log.some((line) => line.startsWith('remove:')), false);
  assert.equal(isProjectMediaOutputBusy(storage.workId), false);
});

test('« existe déjà » reconnu par son code, quelle que soit la langue du système', () => {
  for (const message of ['Le fichier existe (os error 17)', 'File exists (os error 17)', 'Il file esiste (os error 80)',
    'Impossibile creare un file, se il file esiste già. (os error 183)', 'already exists']) {
    assert.equal(isAlreadyExistsError(new Error(message)), true, message);
  }
  for (const message of ['Aucun espace disponible (os error 28)', 'Permission non accordée (os error 13)', 'x (os error 170)']) {
    assert.equal(isAlreadyExistsError(new Error(message)), false, message);
  }
});

test('PNG du catalogue altéré : refus sans rien écrire', async () => {
  const disk = memoryDisk();
  const storage = createProjectStorage();
  const files = createProjectPictogramFiles({
    fs: disk.fs,
    expectedHash: async () => manifest.pictogrammes[KEY].sha256,
    loadCatalogBytes: async () => FOREIGN,
    begin: (context) => beginProjectMediaOutput(context, { invokeCommand: async () => 'P' }),
  });
  await assert.rejects(files.ensure({ key: KEY, mediaStorage: { root: '/ws', storage } }),
    (error) => error.presentationRef?.key === 'media:pictograms.error.catalog');
  assert.equal(disk.files.size, 0);
  assert.equal(isProjectMediaOutputBusy(storage.workId), false);
});

test('verrou de sauvegarde : refus immédiat, avant toute attente', async () => {
  const { disk, files, mediaStorage, storage } = setup();
  const release = lockProjectMediaStorage(storage.workId);
  try {
    assert.throws(() => beginProjectMediaOutput(mediaStorage, { invokeCommand: async () => '' }));
    await assert.rejects(files.ensure({ key: KEY, mediaStorage }), (error) => error.code === 'MEDIA_OUTPUT_PROJECT_LOCKED');
    assert.equal(disk.files.size, 0);
  } finally { release(); }
});

test('copie créée puis refusée : retirée seulement quand plus personne ne la tient', async () => {
  const { disk, files, mediaStorage } = setup({ delayWrite: 5 });
  const [a, b] = await Promise.all([files.ensure({ key: KEY, mediaStorage }), files.ensure({ key: KEY, mediaStorage })]);
  await a.settle({ assigned: false, isReferenced: () => false });
  assert.equal(disk.files.has(PATH), true, 'la seconde demande tient encore le fichier');
  // Une troisième demande arrive avant le règlement : elle rejoint la même entrée.
  const c = await files.ensure({ key: KEY, mediaStorage });
  assert.equal(c.path, PATH);
  await b.settle({ assigned: true });
  await c.settle({ assigned: false, isReferenced: () => false });
  assert.equal(disk.files.has(PATH), true, 'une affectation a eu lieu : le fichier reste');
});

test('copie créée puis refusée par tous : retirée, la demande suivante recrée', async () => {
  const { disk, files, mediaStorage } = setup();
  const a = await files.ensure({ key: KEY, mediaStorage });
  await a.settle({ assigned: false, isReferenced: () => false });
  assert.equal(disk.files.has(PATH), false);
  const b = await files.ensure({ key: KEY, mediaStorage });
  assert.equal(b.path, PATH);
  assert.equal(b.created, true);
  await b.settle({ assigned: true });
});

test('deux projets indépendants : chacun son fichier', async () => {
  const { disk, files, mediaStorage } = setup();
  const other = { root: '/ws2', storage: createProjectStorage(), ephemeral: false };
  const [a, b] = await Promise.all([files.ensure({ key: KEY, mediaStorage }), files.ensure({ key: KEY, mediaStorage: other })]);
  assert.notEqual(a.path, b.path);
  assert.equal(disk.files.size, 2);
});

test('session éphémère : dossier plat de la session, sans dossier de projet', async () => {
  const { disk, files, calls } = setup();
  const handle = await files.ensure({ key: KEY, mediaStorage: { root: '/cache/session', storage: createProjectStorage(), ephemeral: true } });
  assert.equal(handle.path, `/cache/session/images-generees/picto-${KEY}.png`);
  assert.deepEqual(calls, []);
  assert.equal(disk.files.size, 1);
});

test('nom de fichier d’un pictogramme et de ses copies numérotées', () => {
  assert.equal(isPictogramFileOf('/a/picto-1f984.png', KEY), true);
  assert.equal(isPictogramFileOf('C:\\a\\picto-1f984_12.png', KEY), true);
  assert.equal(isPictogramFileOf('/a/picto-1f984-200d.png', KEY), false);
  assert.equal(isPictogramFileOf('/a/x-picto-1f984.png', KEY), false);
});

// ── Affectation : cible capturée, recontrôle du projet vivant avant mutation ──

function liveProject(setupResult, itemImage = null) {
  const state = {
    epoch: 4,
    project: { storage: setupResult.storage, rootEntries: [{ id: 's1', type: 'story', name: 'Léo', itemImage }] },
    mediaStorage: setupResult.mediaStorage,
    assigned: [],
  };
  const host = {
    readWorkEpoch: () => state.epoch,
    readProject: () => state.project,
    readMediaStorage: () => state.mediaStorage,
    readMediaPaths: () => state.project.rootEntries.map((item) => item.itemImage).filter(Boolean),
    // Voie réelle des champs : `assignMediaTarget` → `updateItem` avec `createEntryMediaUpdate`.
    assign: (target, path) => {
      state.assigned.push(path);
      assignMediaTarget({
        readProject: () => state.project,
        updateItem: (id, fields) => {
          state.project = { ...state.project, rootEntries: state.project.rootEntries.map((item) => (item.id === id ? { ...item, ...fields } : item)) };
        },
      }, target, path);
      return true;
    },
  };
  return { state, host };
}

const TARGET = { nodeType: 'story', entryId: 's1', field: 'itemImage', name: 'Léo' };

test('affectation : le PNG écrit est posé sur la cible capturée', async () => {
  const context = setup();
  const { state, host } = liveProject(context);
  const capture = capturePictogramTarget({ target: TARGET, observed: null, workEpoch: 4, mediaStorage: context.mediaStorage });
  const result = await assignPictogram({ capture, key: KEY, host, files: context.files });
  assert.equal(result.status, PICTOGRAM_ASSIGNMENT.ASSIGNED);
  assert.deepEqual(state.assigned, [PATH]);
  assert.deepEqual(state.project.rootEntries[0], { id: 's1', type: 'story', name: 'Léo', ...createEntryMediaUpdate('itemImage', PATH) });
  assert.equal(context.disk.files.has(PATH), true);
});

test('projet changé pendant l’attente : aucune affectation, copie inédite retirée', async () => {
  const context = setup({ delayWrite: 5 });
  const { state, host } = liveProject(context);
  const capture = capturePictogramTarget({ target: TARGET, observed: null, workEpoch: 4, mediaStorage: context.mediaStorage });
  const pending = assignPictogram({ capture, key: KEY, host, files: context.files });
  state.epoch = 5;
  state.project = { storage: createProjectStorage(), rootEntries: [{ id: 's1', type: 'story', name: 'Autre', itemImage: null }] };
  const result = await pending;
  assert.equal(result.status, PICTOGRAM_ASSIGNMENT.STALE);
  assert.deepEqual(state.assigned, []);
  assert.equal(context.disk.files.has(PATH), false);
  assert.equal(isProjectMediaOutputBusy(context.storage.workId), false);
});

test('image remplacée pendant l’attente : la nouvelle valeur est préservée, refus signalé', async () => {
  const context = setup({ delayWrite: 5 });
  const { state, host } = liveProject(context);
  const capture = capturePictogramTarget({ target: TARGET, observed: null, workEpoch: 4, mediaStorage: context.mediaStorage });
  const pending = assignPictogram({ capture, key: KEY, host, files: context.files });
  state.project = { ...state.project, rootEntries: [{ id: 's1', type: 'story', name: 'Léo', itemImage: '/ws/autre.png' }] };
  const result = await pending;
  assert.equal(result.status, PICTOGRAM_ASSIGNMENT.CONFLICT);
  assert.deepEqual(state.assigned, []);
  assert.equal(state.project.rootEntries[0].itemImage, '/ws/autre.png');
  assert.equal(context.disk.files.has(PATH), false);
});

test('cible supprimée pendant l’attente : refus, rien n’est recréé', async () => {
  const context = setup({ delayWrite: 5 });
  const { state, host } = liveProject(context);
  const capture = capturePictogramTarget({ target: TARGET, observed: null, workEpoch: 4, mediaStorage: context.mediaStorage });
  const pending = assignPictogram({ capture, key: KEY, host, files: context.files });
  state.project = { ...state.project, rootEntries: [] };
  assert.equal((await pending).status, PICTOGRAM_ASSIGNMENT.CONFLICT);
  assert.deepEqual(state.assigned, []);
});

test('emplacement des médias changé (session enregistrée) pendant l’attente : refus', async () => {
  const context = setup({ delayWrite: 5 });
  const { state, host } = liveProject(context);
  const capture = capturePictogramTarget({ target: TARGET, observed: null, workEpoch: 4, mediaStorage: context.mediaStorage });
  const pending = assignPictogram({ capture, key: KEY, host, files: context.files });
  state.mediaStorage = { ...context.mediaStorage, root: '/ws-final' };
  assert.equal((await pending).status, PICTOGRAM_ASSIGNMENT.STALE);
  assert.deepEqual(state.assigned, []);
  assert.equal(context.disk.files.size, 0);
});

test('même dessin déjà en place : aucune mutation, aucun fichier retiré', async () => {
  const context = setup();
  context.disk.files.set(PATH, CATALOG_BYTES);
  const { state, host } = liveProject(context, PATH);
  const capture = capturePictogramTarget({ target: TARGET, observed: PATH, workEpoch: 4, mediaStorage: context.mediaStorage });
  const result = await assignPictogram({ capture, key: KEY, host, files: context.files });
  assert.equal(result.status, PICTOGRAM_ASSIGNMENT.UNCHANGED);
  assert.deepEqual(state.assigned, []);
  assert.equal(context.disk.files.has(PATH), true);
});

test('choisir, annuler, rechoisir le même dessin : même fichier, toujours présent, une seule écriture', async () => {
  const context = setup();
  const { state, host } = liveProject(context);
  const pick = (observed) => assignPictogram({
    capture: capturePictogramTarget({ target: TARGET, observed, workEpoch: 4, mediaStorage: context.mediaStorage }),
    key: KEY, host, files: context.files,
  });
  assert.equal((await pick(null)).status, PICTOGRAM_ASSIGNMENT.ASSIGNED);
  // Annuler : le champ revient vide, le fichier reste (l'historique le désigne encore).
  state.project = { ...state.project, rootEntries: state.project.rootEntries.map((entry) => ({ ...entry, itemImage: null })) };
  const again = await pick(null);
  assert.equal(again.status, PICTOGRAM_ASSIGNMENT.ASSIGNED);
  assert.equal(again.path, PATH);
  assert.equal(state.project.rootEntries[0].itemImage, PATH);
  assert.deepEqual(context.disk.files.get(PATH), CATALOG_BYTES);
  assert.equal(context.disk.log.filter((line) => line.startsWith('write:')).length, 1);
  assert.equal(context.disk.log.some((line) => line.startsWith('remove:')), false);
});

test('deux fiches, même dessin en parallèle : un fichier partagé, deux affectations', async () => {
  const context = setup({ delayWrite: 5 });
  const { state, host } = liveProject(context);
  state.project = { ...state.project, rootEntries: [...state.project.rootEntries, { id: 's2', type: 'story', name: 'Lou', itemImage: null }] };
  const first = capturePictogramTarget({ target: TARGET, observed: null, workEpoch: 4, mediaStorage: context.mediaStorage });
  const second = capturePictogramTarget({ target: { ...TARGET, entryId: 's2' }, observed: null, workEpoch: 4, mediaStorage: context.mediaStorage });
  const results = await Promise.all([
    assignPictogram({ capture: first, key: KEY, host, files: context.files }),
    assignPictogram({ capture: second, key: KEY, host, files: context.files }),
  ]);
  assert.deepEqual(results.map((result) => result.status), ['assigned', 'assigned']);
  assert.deepEqual(state.assigned, [PATH, PATH]);
  assert.deepEqual(state.project.rootEntries.map((entry) => [entry.id, entry.itemImage]), [['s1', PATH], ['s2', PATH]]);
  assert.equal(context.disk.files.size, 1);
});

test('cible non prise en charge : refus sans écriture', async () => {
  const context = setup();
  const { host } = liveProject(context);
  const capture = capturePictogramTarget({ target: { ...TARGET, field: 'audio' }, observed: null, workEpoch: 4, mediaStorage: context.mediaStorage });
  assert.equal((await assignPictogram({ capture, key: KEY, host, files: context.files })).status, PICTOGRAM_ASSIGNMENT.CONFLICT);
  assert.equal(context.disk.files.size, 0);
});

// ── Recherche de la bibliothèque ──

test('recherche : accents, ligatures et débuts de mots', () => {
  const entries = buildPictogramEntries({
    manifest: { pictogrammes: {
      '1f3f0': { groupe: 'travel-places' }, '1f43a': { groupe: 'animals-nature' },
      '1f95a': { groupe: 'food-drink' }, '1f984': { groupe: 'animals-nature' },
    } },
    keywords: { '1f43a': ['loup', 'animal'], '1f95a': ['œuf', 'petit-déjeuner'], '1f984': ['licorne', 'conte'] },
    nameOf: (key) => ({ '1f3f0': 'château', '1f43a': 'tête de loup', '1f95a': 'œuf', '1f984': 'licorne' })[key],
  });
  assert.deepEqual(entries.map((entry) => entry.key), ['1f43a', '1f984', '1f95a', '1f3f0'], 'familles dans l’ordre d’affichage (animaux, nourriture, lieux…)');
  assert.deepEqual(searchPictograms(entries, 'chateau').map((entry) => entry.key), ['1f3f0']);
  assert.deepEqual(searchPictograms(entries, 'lou').map((entry) => entry.key), ['1f43a']);
  assert.deepEqual(searchPictograms(entries, 'oeuf').map((entry) => entry.key), ['1f95a']);
  assert.deepEqual(searchPictograms(entries, 'LICORNE').map((entry) => entry.key), ['1f984']);
  assert.deepEqual(searchPictograms(entries, 'conte').map((entry) => entry.key), ['1f984']);
  assert.deepEqual(searchPictograms(entries, 'icor'), [], 'un fragment au milieu d’un mot ne suffit pas (« licorne »)');
  assert.deepEqual(searchPictograms(entries, 'lico').map((entry) => entry.key), ['1f984'], 'le début du mot suffit');
  assert.equal(searchPictograms(entries, '  ').length, 4);
  assert.equal(normalizeSearchText('Cœur d’Été'), 'coeur d ete');
});

test('affectation rejetée par la voie média : échec annoncé, copie inédite retirée, aucun rejet perdu', async () => {
  const context = setup();
  const { state, host } = liveProject(context);
  const capture = capturePictogramTarget({ target: TARGET, observed: null, workEpoch: 4, mediaStorage: context.mediaStorage });
  const refusing = { ...host, assign: async () => { throw new Error('mutation refusée'); } };
  const result = await assignPictogram({ capture, key: KEY, host: refusing, files: context.files });
  assert.equal(result.status, PICTOGRAM_ASSIGNMENT.FAILED);
  assert.match(result.error.message, /mutation refusée/);
  assert.equal(state.project.rootEntries[0].itemImage, null);
  assert.equal(context.disk.files.has(PATH), false);
  const declining = { ...host, assign: () => false };
  assert.equal((await assignPictogram({ capture, key: KEY, host: declining, files: context.files })).status, PICTOGRAM_ASSIGNMENT.CONFLICT);
});

test('récents : annoncés seulement après une affectation effective du champ', async () => {
  const context = setup({ delayWrite: 5 });
  const { state, host } = liveProject(context);
  const used = [];
  const onAssigned = (key) => used.push(key);
  const capture = capturePictogramTarget({ target: TARGET, observed: null, workEpoch: 4, mediaStorage: context.mediaStorage });
  // Refus : image remplacée pendant l'attente.
  const conflict = assignPictogram({ capture, key: KEY, host, files: context.files, onAssigned });
  state.project = { ...state.project, rootEntries: [{ id: 's1', type: 'story', name: 'Léo', itemImage: '/ws/autre.png' }] };
  assert.equal((await conflict).status, PICTOGRAM_ASSIGNMENT.CONFLICT);
  // Échec de la voie média.
  const failing = { ...host, assign: async () => { throw new Error('refus'); } };
  const again = capturePictogramTarget({ target: TARGET, observed: '/ws/autre.png', workEpoch: 4, mediaStorage: context.mediaStorage });
  assert.equal((await assignPictogram({ capture: again, key: KEY, host: failing, files: context.files, onAssigned })).status, PICTOGRAM_ASSIGNMENT.FAILED);
  // Projet changé.
  const stale = capturePictogramTarget({ target: TARGET, observed: '/ws/autre.png', workEpoch: 3, mediaStorage: context.mediaStorage });
  assert.equal((await assignPictogram({ capture: stale, key: KEY, host, files: context.files, onAssigned })).status, PICTOGRAM_ASSIGNMENT.STALE);
  assert.deepEqual(used, []);
  // Succès : une seule annonce.
  assert.equal((await assignPictogram({ capture: again, key: KEY, host, files: context.files, onAssigned })).status, PICTOGRAM_ASSIGNMENT.ASSIGNED);
  assert.deepEqual(used, [KEY]);
  // Même dessin déjà en place : aucune nouvelle annonce.
  const same = capturePictogramTarget({ target: TARGET, observed: PATH, workEpoch: 4, mediaStorage: context.mediaStorage });
  assert.equal((await assignPictogram({ capture: same, key: KEY, host, files: context.files, onAssigned })).status, PICTOGRAM_ASSIGNMENT.UNCHANGED);
  assert.deepEqual(used, [KEY]);
});
