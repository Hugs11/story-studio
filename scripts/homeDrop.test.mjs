import test from 'node:test';
import assert from 'node:assert/strict';
import { runner } from './reactHookDriver.mjs';
import { createDiskHarness } from './tauriDiskHarness.mjs';

const { Window } = await import('@tauri-apps/api/window');
const { useProjectStore } = await import('../src/store/projectStore.js');
const { useWorkSession } = await import('../src/hooks/useWorkSession.js');
const { useMediaImport } = await import('../src/hooks/useMediaImport.js');
const { useAdvancedProjectEntry } = await import('../src/hooks/useAdvancedProjectEntry.js');
const { createAdvancedProject } = await import('../src/store/projectModel/authoring.js');
const { MAX_MENU_DEPTH } = await import('../src/store/projectModel/menuDepth.js');
const { presentStoredError } = await import('../src/i18n/userMessage.js');
const noop = () => {};
const ref = current => ({ current });
const audio = name => ({ type: 'audio', name, path: name });
// Comme le moteur : liste vide et compte nul sont omis de la réponse.
const folder = (name, children, skippedVideos) => ({ type: 'folder', name, ...(children.length && { children }), ...(skippedVideos && { skippedVideos }) });
const deep = depth => folder('n' + depth, depth ? [deep(depth - 1)] : [audio('a.wav')]);
// Contenu de chaque dossier : fichiers listés, puis arborescence lue par « Importer un dossier ».
const DIRS = {
  dirEmpty: [[], folder('dirEmpty', [])],
  dirVideos: [[], folder('dirVideos', [], 3)],
  dirImages: [['cover.jpg'], folder('dirImages', [])],
  dirTree: [['a.wav', 'sub/b.mp3', 'sub/x.png'], folder('dirTree', [audio('a.wav'), folder('sub', [audio('sub/b.mp3')])], 2)],
  dirPacks: [['bad1.zip', 'bad2.7z'], folder('dirPacks', [folder('sub', ['bad1.zip', 'bad2.7z'].map(path => ({ type: 'zip', name: path, path })))])],
  dirDeep: [['a.wav'], deep(MAX_MENU_DEPTH + 1)],
  dirUsb: [['dirUsb/a.wav', 'dirUsb/sub/b.mp3'], null],
};

async function mount(t, { confirm = async () => true, modal = false, answer = 'pack', dialogs = [] } = {}) {
  const calls = { sessions: [], cleaned: [], errors: [], notices: [], packs: [], projects: [], zones: [], roots: [], library: [], questions: [], revealed: [], epochs: [] };
  let listener, store, homeFiles;
  const disk = await createDiskHarness({ commands: {
    list_session_recoveries: async () => [],
    create_session_workspace: async () => { calls.sessions.push('/session'); return '/session'; },
    cleanup_session_workspace: async ({ path }) => calls.cleaned.push(path),
    'plugin:dialog|open': async () => dialogs.shift(),
    path_kinds: async ({ paths }) => paths.map(p => p.startsWith('dir') ? 'folder' : 'file'),
    convert_folder_pack_to_zip: async ({ folderPath }) => {
      if (folderPath === 'dirPack') return '/cache/pack.zip';
      throw { code: 'IMPORT_EXTRACTED_LUNII_PACK_MISSING' };
    },
    list_folder_media_files: async ({ folderPath }) => DIRS[folderPath]?.[0] ?? ['a.wav', 'cover.jpg', 'b.mp3'],
    scan_import_folder: async ({ folderPath }) => {
      if (folderPath === 'dirUsb') throw { code: 'FILES_PATH_READ_FAILED' };
      return structuredClone(DIRS[folderPath]?.[1] ?? folder(folderPath, [audio('a.wav'), audio('b.mp3')]));
    },
    load_pack_zip: async ({ zipPath }) => {
      if (zipPath.startsWith('bad')) throw new Error('archive');
      return JSON.stringify({ title: zipPath });
    },
  } });
  window.__TAURI_INTERNALS__.metadata = { currentWindow: { label: 'main' } };
  t.mock.method(Window.prototype, 'scaleFactor', async () => 1);
  t.mock.method(Window.prototype, 'onDragDropEvent', async handler => { listener = handler; return noop; });
  globalThis.document = {
    elementFromPoint: () => ({ isConnected: true, closest: () => ({ dataset: { osDropZone: 'home' } }) }),
    querySelector: () => modal,
  };
  const mediaDir = ref('/before');
  const app = runner(() => {
    store = useProjectStore();
    const session = useWorkSession({
      store, workspaceDirRef: ref('/before'), savedSnapshotRef: ref(null), autoSavePathRef: ref(null),
      autoSaveSnapshotRef: ref(null), importedPackPendingMetaRef: ref(false), mediaLibraryPaths: [],
      mediaTags: {}, mediaLibraryCountRef: ref(0), configuredWorkspaceDir: '/before',
      setAutoSavedPath: noop, setConfiguredWorkspaceDir: noop, setWorkspaceDirState: noop,
    });
    const advanced = useAdvancedProjectEntry({
      store, runFunnelLanding: session.runFunnelLanding, savedSnapshotRef: ref(null), setMediaLibraryPaths: noop,
      acquireCreated: async ({ title }) => createAdvancedProject({ payload: JSON.stringify({ title }), projectName: title }),
    });
    ({ homeFiles } = useMediaImport({
      store, workspaceDirRef: mediaDir, sessionModeRef: session.sessionModeRef,
      runFunnelLanding: session.runFunnelLanding,
      homeDrop: {
        confirm, startAdvanced: options => advanced.startAdvancedProject(options),
        ask: async question => { calls.questions.push(question); return answer; },
        editPack: source => calls.packs.push(source), openProjectFromPath: path => calls.projects.push(path),
      },
      addPathsToMediaLibrary: paths => calls.library.push(...paths),
      onRevealImportedMedia: paths => calls.revealed.push(paths),
      maybeCopyToProject: async (path, { mediaStorage }) => { calls.roots.push(mediaStorage.root); calls.epochs.push(mediaStorage.projectEpoch); return path; },
      extractAudioEmbeddedImage: async path => path + '.png',
      setActiveDropZone: zone => calls.zones.push(zone), setImportNotice: notice => calls.notices.push(notice),
      showErrorDialog: error => calls.errors.push(error),
    }));
  });
  t.after(async () => { app.unmount(); delete globalThis.document; await disk.dispose(); });
  app.render();
  app.flush();
  const render = () => { app.render(); app.flush(); };
  const send = (type, paths) => listener({ payload: { type, paths, position: { x: 1, y: 1 } } });
  return { ...calls, render, homeFiles: () => homeFiles, send, drop: (...paths) => send('drop', paths), project: store.readProject, epoch: () => store.workEpochRef.current };
}

test('sons et dossier à leur place, pochette et destination de la session neuve', async t => {
  const c = await mount(t);
  await c.drop('z.mp3', 'dir.mp3', 'x.wav');
  assert.equal(c.project().projectType, 'pack');
  const [first, menu, last] = c.project().rootEntries;
  assert.equal(menu.name, 'dir.mp3');
  const entries = [first, ...menu.children, last];
  assert.deepEqual(entries.map(s => s.audio), ['z.mp3', 'a.wav', 'b.mp3', 'x.wav']);
  assert.ok(entries.every(s => s.itemImage === s.audio + '.png'));
  assert.deepEqual(c.library, ['cover.jpg']);
  assert.deepEqual(c.roots, Array(5).fill('/session'));
});

test('racine de clé USB au sous-dossier interdit, sons importés', async t => {
  const c = await mount(t);
  await c.drop('dirUsb');
  const [story, menu] = c.project().rootEntries;
  assert.deepEqual([story.audio, menu.name, menu.children[0].audio], ['dirUsb/a.wav', 'sub', 'dirUsb/sub/b.mp3']);
  assert.deepEqual(c.packs, []);
});

for (const paths of [['p.zip', 'a.mp3', 'x.png', 'p.mbah'], ['p.mbah', 'q.mbah'], ['p.mbah', 'lisez.txt']]) {
  test('un projet s’ouvre seul, rien de créé : ' + paths, async t => {
    const c = await mount(t);
    await c.drop(...paths);
    assert.deepEqual([c.projects, c.packs, c.questions, c.sessions, c.library], [[], [], [], [], []]);
    assert.equal(c.project().projectType, null);
    assert.equal(c.notices.at(-1).key, 'home:modeSelector.drop.projectAlone');
  });
}

test('dossier d’images et un son : l’image dans Médias, le son dans l’arbre', async t => {
  const c = await mount(t);
  await c.drop('dirImages', 'a.mp3');
  assert.deepEqual(c.project().rootEntries.map(s => s.audio), ['a.mp3']);
  assert.deepEqual([c.library, c.errors], [['cover.jpg'], []]);
});

test('échec de copie rattaché au projet neuf, pas à celui d’avant', async t => {
  for (const answer of ['pack', 'advanced', 'simple']) {
    const c = await mount(t, { answer });
    await c.drop('a.mp3');
    assert.deepEqual([...new Set(c.epochs)], [c.epoch()], answer);
  }
});

test('packs, son et image : éditeur par menus sans question, ordre gardé, image dans Médias', async t => {
  const c = await mount(t);
  await c.drop('p.zip', 'a.mp3', 'x.png', 'b.7z');
  assert.deepEqual(c.project().rootEntries.map(s => s.type), ['zip', 'story', 'zip']);
  assert.deepEqual([c.library, c.questions, c.packs], [['x.png'], [], []]);
});

test('pack et image : réunis dans l’éditeur par menus', async t => {
  const c = await mount(t);
  await c.drop('p.zip', 'x.png');
  c.render();
  assert.deepEqual(c.revealed, [['x.png']]);
  assert.deepEqual(c.project().rootEntries.map(s => s.type), ['zip']);
  assert.deepEqual([c.library, c.packs], [['x.png'], []]);
});

test('fichiers non pris en charge : le reste importé, les premiers nommés puis comptés', async t => {
  const c = await mount(t);
  await c.drop('a.mp3', 'a.txt', 'photo.heic');
  assert.deepEqual(c.project().rootEntries.map(s => s.audio), ['a.mp3']);
  assert.equal(presentStoredError(c.notices.at(-1).message), 'Non pris en charge : a.txt, photo.heic.');
  const many = await mount(t);
  await many.drop('a.mp3', '1.txt', '2.txt', '3.txt', '4.txt', '5.txt');
  assert.equal(presentStoredError(many.notices.at(-1).message), 'Non pris en charge : 1.txt, 2.txt, 3.txt. 2 autres fichiers ne sont pas pris en charge.');
});

test('fichiers laissés de côté et vidéos du dossier dans le même avis', async t => {
  const c = await mount(t);
  await c.drop('dirTree', 'a.txt');
  assert.match(presentStoredError(c.notices.at(-1).message), /a\.txt\.\n\n2 vidéos de ce dossier/);
});

test('pack seul avec un fichier non pris en charge : l’avis suit dans « Modifier un pack »', async t => {
  const c = await mount(t);
  await c.drop('p.zip', 'a.txt');
  assert.equal(c.packs[0].path, 'p.zip');
  assert.equal(presentStoredError(c.packs[0].notice.message), 'Non pris en charge : a.txt.');
});

test('dossier seul : contenu à la racine, sous-dossier en menu, nom du projet, vidéos signalées', async t => {
  const c = await mount(t);
  await c.drop('dirTree');
  const project = c.project();
  assert.deepEqual([project.projectName, project.rootName, project.packMetadata.title], Array(3).fill('dirTree'));
  assert.deepEqual(project.rootEntries.map(s => s.name), ['a', 'sub']);
  assert.deepEqual(project.rootEntries[1].children.map(s => s.audio), ['sub/b.mp3']);
  assert.deepEqual(c.library, ['sub/x.png']);
  assert.match(presentStoredError(c.notices.at(-1).message), /^2 vidéos/);
});

test('dossier de vidéos seules : avis, aucune session', async t => {
  const c = await mount(t);
  await c.drop('dirVideos');
  assert.match(presentStoredError(c.notices.at(-1).message), /^3 vidéos/);
  assert.deepEqual([c.sessions, c.questions], [[], []]);
});

test('dossier trop profond : refusé avant toute session', async t => {
  const c = await mount(t, { confirm: () => assert.fail('aucun abandon du travail en cours') });
  await c.drop('dirDeep');
  assert.equal(c.notices.at(-1).message.key, 'tree:depth.limit.reached');
  assert.deepEqual(c.sessions, []);
});

test('dossier de packs illisibles : pas de projet fait de menus vides', async t => {
  const c = await mount(t);
  await c.drop('dirPacks');
  assert.equal(c.errors.length, 1);
  assert.match(c.errors[0].message, /bad1\.zip/);
  assert.match(c.errors[0].message, /bad2\.7z/);
  assert.equal(c.project().projectType, null);
  assert.deepEqual(c.cleaned, ['/session']);
});

for (const [paths, values, last] of [
  [['a.mp3'], ['pack', 'advanced', 'simple', null], 'Éditeur simplifié : ce son devient l’unique histoire.'],
  [['a.mp3', 'x.png'], ['pack', 'advanced', 'simple', null], 'L’image sera rangée dans « Médias ». L’éditeur simplifié la pose directement sur l’histoire.'],
  [['a.mp3', 'b.mp3'], ['pack', 'advanced', null], 'Éditeur graphe : tu places toi-même les sons sur les Écrans.'],
  [['a.mp3', 'x.png', 'y.png'], ['pack', 'advanced', null], 'Les images seront rangées dans « Médias ».'],
  [['x.png'], ['pack', 'advanced', null], 'Éditeur graphe : tu les places sur les Écrans.'],
  [['dirTree'], ['pack', 'advanced', null], 'Les images seront rangées dans « Médias ».'],
]) {
  test('éditeurs proposés : ' + paths, async t => {
    const c = await mount(t, { answer: null, confirm: () => assert.fail('la question vient avant l’abandon') });
    await c.drop(...paths);
    assert.equal(c.questions.length, 1);
    assert.deepEqual(c.questions[0].actions.map(a => a.value), values);
    assert.equal(c.questions[0].actions[0].kind, 'primary');
    assert.equal(c.questions[0].message.split('\n\n').at(-1), last);
    assert.deepEqual(c.sessions, []);
    assert.equal(c.project().projectType, null);
  });
}

test('graphe : sons et images dans Médias, volet ouvert après le rendu', async t => {
  const c = await mount(t, { answer: 'advanced' });
  await c.drop('dirTree', 'z.mp3');
  assert.equal(c.project().authoringMode, 'advanced');
  const paths = ['a.wav', 'a.wav.png', 'sub/b.mp3', 'sub/b.mp3.png', 'z.mp3', 'z.mp3.png', 'sub/x.png'];
  assert.deepEqual(c.library, paths);
  assert.ok(c.roots.every(root => root === '/session'));
  assert.deepEqual(c.revealed, []);
  c.render();
  assert.deepEqual(c.revealed, [paths]);
});

test('simple home drop keeps hyphens in the story and pack names', async t => {
  const c = await mount(t, { answer: 'simple' });
  await c.drop('Arc-en-ciel_bleu.mp3');
  const project = c.project();
  assert.deepEqual([project.projectName, project.packMetadata.title], ['Arc-en-ciel bleu', 'Arc-en-ciel bleu']);
});

test('simplifié : le son devient l’histoire, l’image son image', async t => {
  const c = await mount(t, { answer: 'simple' });
  await c.drop('x.png', 'Mon_conte.mp3');
  const project = c.project();
  assert.deepEqual([project.projectType, project.projectName, project.rootImage], ['simple', 'Mon conte', 'x.png']);
  assert.deepEqual(project.rootEntries.map(s => s.audio), ['Mon_conte.mp3']);
  assert.deepEqual(c.roots, ['/session', '/session']);
});

for (const path of ['x.png', 'dirImages']) {
  test('images seules, éditeur par menus : dans Médias, sans menu vide : ' + path, async t => {
    const c = await mount(t);
    await c.drop(path);
    c.render();
    assert.equal(c.project().projectType, 'pack');
    assert.deepEqual(c.project().rootEntries, []);
    assert.equal(c.library.length, 1);
    assert.deepEqual(c.revealed, [c.library]);
    assert.deepEqual(c.cleaned, []);
  });
}

test('carte cliquée : les fichiers choisis suivent le chemin d’un dépôt', async t => {
  const c = await mount(t, { dialogs: [['a.mp3', 'b.mp3']] });
  await c.homeFiles().pick({ isConnected: true });
  assert.equal(c.questions.length, 1);
  assert.deepEqual(c.project().rootEntries.map(s => s.audio), ['a.mp3', 'b.mp3']);
  const cancelled = await mount(t, { dialogs: [null] });
  await cancelled.homeFiles().pick({ isConnected: true });
  assert.deepEqual([cancelled.questions, cancelled.sessions], [[], []]);
});

for (const [paths, key, count] of [
  [['a.mp3', 'b.wav', 'c.ogg'], 'sounds', 3], [['x.png'], 'images', 1], [['a.mp3', 'x.png'], 'soundsAndImages'],
  [['a.zip', 'b.zip'], 'packs'], [['a.zip', 'x.png'], 'packs'], [['p.mbah'], 'project'], [['p.mbah', 'a.mp3'], 'projectAlone'],
  [['dirTree', 'a.mp3'], 'folder'], [['a.txt'], 'accepted'],
]) {
  test('annonce pendant le glisser : ' + paths, async t => {
    const c = await mount(t);
    await c.send('enter', paths);
    await new Promise(setImmediate); // type réel d'un chemin sans extension connue
    c.render();
    assert.equal(c.homeFiles().drag.key, 'home:modeSelector.drop.' + key);
    assert.equal(c.homeFiles().drag.params?.count, count);
    await c.send('leave');
    c.render();
    assert.equal(c.homeFiles().drag, null);
  });
}

test('annonce : un pack seul reprend « Modifier un pack existant »', async t => {
  const c = await mount(t);
  await c.send('enter', ['a.zip']);
  c.render();
  assert.equal(c.homeFiles().drag.key, 'home:modeSelector.edit.label');
});

for (const path of ['p.zip', 'p.7Z', 'dirPack']) {
  test('source unique vers Modifier un pack : ' + path, async t => {
    const c = await mount(t);
    await c.drop(path);
    assert.deepEqual(c.packs, [path === 'dirPack' ? { path: '/cache/pack.zip', packLabel: path } : { path, kind: 'archive' }]);
    assert.deepEqual(c.sessions, []);
  });
}

test('projet transmis au chargeur', async t => {
  const c = await mount(t);
  await c.drop('test.MBAH');
  assert.deepEqual(c.projects, ['test.MBAH']);
  assert.deepEqual(c.sessions, []);
});

test('archives multiples, une illisible signalée et les autres conservées', async t => {
  const c = await mount(t);
  await c.drop('a.zip', 'bad.zip', 'b.7z');
  assert.equal(c.errors.length, 1);
  assert.deepEqual(c.project().rootEntries.map(s => s.type), ['zip', 'zip']);
  assert.deepEqual(c.cleaned, []);
});

test('échec total, avis de l’arbre et session supprimée', async t => {
  const c = await mount(t);
  await c.drop('bad.zip', 'bad.7z');
  assert.equal(c.errors.length, 2);
  assert.equal(c.project().projectType, null);
  assert.deepEqual(c.cleaned, ['/session']);
});

test('fichier inconnu ou dossier vide, avis sans session', async t => {
  const c = await mount(t);
  await c.drop('a.txt');
  await c.drop('dirEmpty');
  assert.deepEqual(c.notices.filter(Boolean).map(n => n.key), Array(2).fill('home:modeSelector.drop.accepted'));
  assert.deepEqual(c.sessions, []);
});

test('deux dépôts pendant la confirmation, seul le premier crée un projet', async t => {
  const answer = Promise.withResolvers();
  const asked = Promise.withResolvers();
  const c = await mount(t, { confirm: () => { asked.resolve(); return answer.promise; } });
  const first = c.drop('first.mp3');
  await asked.promise;
  await c.drop('other.mp3');
  answer.resolve(true);
  await first;
  assert.deepEqual(c.sessions, ['/session']);
  assert.deepEqual(c.project().rootEntries.map(s => s.audio), ['first.mp3']);
});

test('confirmation refusée, aucune session', async t => {
  const c = await mount(t, { confirm: async () => false });
  await c.drop('a.wav');
  assert.deepEqual(c.sessions, []);
  assert.equal(c.project().projectType, null);
});

test('survol puis sortie', async t => {
  const c = await mount(t);
  await c.send('over');
  await c.send('leave');
  assert.deepEqual(c.zones, ['home', null]);
});

test('fenêtre au-dessus, aucun survol ni import de l’accueil', async t => {
  const c = await mount(t, { modal: true });
  await c.send('over');
  await c.drop('a.wav');
  assert.deepEqual(c.zones, []);
  assert.deepEqual(c.sessions, []);
});
