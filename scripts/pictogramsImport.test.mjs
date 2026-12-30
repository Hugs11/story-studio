// Pictogrammes à l'import de podcasts et de YouTube. Vrais hooks d'import, vrai store, vraie
// voie des PNG et vrai disque (dossier temporaire) ; seuls les téléchargements, l'image intégrée et
// le service des PNG livrés avec l'application sont doublés. Attentes écrites à la main.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { fileURLToPath } from 'node:url';
import { runner } from './reactHookDriver.mjs';
import { createDiskHarness } from './tauriDiskHarness.mjs';
import i18next from 'i18next';
import { createTestI18n } from './i18nTestSetup.mjs';
import { lockProjectMediaStorage } from '../src/store/projectMediaOutput.js';

// Vite sait importer un JSON sans attribut ; l'instance i18n de l'application n'est pas éprouvée ici.
registerHooks({
  load(url, context, next) {
    if (url.endsWith('/src/i18n/index.js')) return { format: 'module', shortCircuit: true, source: 'export { default } from "i18next";' };
    if (url.endsWith('.json') && url.includes('/src/')) {
      return { format: 'module', shortCircuit: true, source: `export default ${readFileSync(fileURLToPath(url), 'utf8')};` };
    }
    return next(url, context);
  },
});

await i18next.init(createTestI18n().options);
const { useProjectStore } = await import('../src/store/projectStore.js');
const { useMediaTransferHandlers } = await import('../src/hooks/useMediaTransferHandlers.js');
const { useMediaImport } = await import('../src/hooks/useMediaImport.js');
const { buildProjectIndex } = await import('../src/store/projectModel.js');
const { readPictogramRecents } = await import('../src/pictograms/preferences.js');

const BALEINE = '1f40b';
const LOUP = '1f43a';
const noop = () => {};
const pngOf = (key) => readFileSync(new URL(`../public/pictograms/picto-${key}.png`, import.meta.url));

globalThis.fetch = async (url) => {
  const key = /^\/pictograms\/picto-(.+)\.png$/.exec(url)?.[1];
  assert.ok(key, `aucun accès réseau attendu : ${url}`);
  if (fetchFailures.has(key)) return { ok: false, status: 404 };
  const bytes = pngOf(key);
  return { ok: true, arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) };
};
const fetchFailures = new Set();

const episode = (n, fields = {}) => ({ id: `ep${n}`, title: `Titre ${n}`, audioUrl: `https://ex.test/${n}.mp3`, imageUrl: `https://ex.test/${n}.jpg`, ...fields });
const FEED = { title: 'Les contes', imageUrl: 'https://ex.test/feed.jpg' };
const pictograms = (...pairs) => ({ mode: 'pictograms', keys: new Map(pairs) });

async function bench({ graph = false, embedded = null, onAudio = noop, onSplit = null, brokenImages = [] } = {}) {
  const downloads = [];
  const notices = [];
  const library = [];
  const applied = [];
  const embeddedReads = [];
  let disk = null;
  const audio = async (url) => {
    downloads.push(url);
    await onAudio(url, bench);
    return disk.writeFile(`cache/${url.split('/').at(-1)}`, `audio ${url}`);
  };
  disk = await createDiskHarness({ commands: {
    split_youtube_audio: async ({ chapters, path }) => {
      if (onSplit) return onSplit(disk, chapters, path);
      return Promise.all(chapters.map(c => disk.writeFile(`cache/${c.startSec}.mp3`, c.title)));
    },
    download_youtube_audio: ({ videoUrl }) => audio(videoUrl),
    download_podcast_media: async ({ url }) => {
      if (url.endsWith('.mp3')) return audio(url);
      downloads.push(url);
      if (brokenImages.includes(url)) throw new Error('miniature introuvable');
      return disk.writeFile(`cache/${url.split('/').at(-1)}`, `image ${url}`);
    },
    // Contrat du greffon : octets bruts, chemin et options en en-têtes, `createNew` refusant l'écrasement.
    'plugin:fs|write_file': async (bytes, { headers }) => {
      const { createNew } = JSON.parse(headers.options ?? '{}');
      try {
        await fs.writeFile(decodeURIComponent(headers.path), Uint8Array.from(bytes), { flag: createNew ? 'wx' : 'w' });
      } catch (error) {
        throw error.code === 'EEXIST' ? 'failed to open file: File exists (os error 17)' : error;
      }
    },
    'plugin:event|listen': async () => 1,
    'plugin:event|unlisten': async () => {},
    'plugin:window|scale_factor': async () => 1,
  } });
  window.__TAURI_INTERNALS__.metadata = { currentWindow: { label: 'main' }, currentWebview: { label: 'main', windowLabel: 'main' } };
  window.__TAURI_INTERNALS__.transformCallback = () => 1;
  window.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener: noop };
  fetchFailures.clear();
  let store; let imports;
  const workspaceDirRef = { current: disk.workspace };
  const sessionModeRef = { current: 'project' };
  const app = runner(() => {
    store = useProjectStore();
    const transfers = useMediaTransferHandlers({
      store, sessionModeRef, copyImportedFilesEnabled: true, workspaceDir: disk.workspace, workspaceDirRef,
      savePathRef: { current: null }, setWorkspaceDirState: noop, setSaveToast: noop,
    });
    imports = useMediaImport({
      store, workspaceDirRef, sessionModeRef, projectIndex: buildProjectIndex(store.project), ...transfers,
      mediaLibraryPathsRef: { current: library },
      importedPackPendingMetaRef: { current: false },
      runFunnelLanding: async (type, land) => { store.setProjectType(type); app.render(); await land(disk.workspace); },
      extractAudioEmbeddedImage: async (path) => { embeddedReads.push(path.split(/[\\/]/).at(-1)); return embedded; },
      addPathsToMediaLibrary: (paths) => library.push(...paths),
      subscriptions: { prepareRequest: async (request) => request, applyRequest: (...args) => applied.push(args) },
      setImportNotice: (notice) => notices.push(notice),
      setActiveDropZone: noop, showErrorDialog: (error) => { throw error.technicalDetail ?? error; },
    });
  });
  app.render(); app.flush();
  store.setProjectType('pack'); app.render();
  store.updateProjectName('Mon pack'); app.render();
  if (graph) { store.setProject((project) => ({
    ...project, schemaVersion: 4, authoringMode: 'advanced', projectType: 'advanced', rootEntries: [],
    authoring: { formatVersion: 1, payload: '{}', mediaBindings: [], editorState: {} },
  })); app.render(); }
  const steps = () => { let count = 0; while (store.canUndo) { store.undo(); app.render(); count += 1; } return count; };
  const start = steps();
  for (let i = 0; i < start; i += 1) { store.redo(); app.render(); }
  return {
    disk, downloads, notices, library, applied, embeddedReads, workspaceDirRef, sessionModeRef, render: () => app.render(),
    get store() { return store; },
    get imports() { return imports; },
    stories: () => store.project.rootEntries,
    steps: () => steps() - start,
    async pngs() {
      const found = await fs.readdir(disk.workspace, { recursive: true });
      return found.filter((path) => /picto-.*\.png$/.test(path)).map((path) => path.replaceAll('\\', '/').split('/').at(-1)).sort();
    },
    async dispose() { app.unmount(); await disk.dispose(); },
  };
}

const text = (path) => fs.readFile(path, 'utf8');
async function isDrawing(path, key) { return (await fs.readFile(path)).equals(pngOf(key)); }

for (const [name, options] of [['sans option', {}], ['miniatures choisies', { images: { mode: 'original', keys: new Map() } }]]) {
  test(`défaut (${name}) : mêmes téléchargements, mêmes images, deux étapes d'historique par épisode`, async () => {
    const app = await bench();
    try {
      const result = await app.imports.handlePodcastEditorImport([episode(1), episode(2, { imageUrl: null })], FEED, options);
      app.render();
      assert.deepEqual(app.downloads, ['https://ex.test/1.mp3', 'https://ex.test/1.jpg', 'https://ex.test/2.mp3', 'https://ex.test/feed.jpg']);
      assert.deepEqual(await Promise.all(app.stories().map((story) => text(story.itemImage))), ['image https://ex.test/1.jpg', 'image https://ex.test/feed.jpg']);
      assert.deepEqual([result.imported, result.pictogramFallbacks], [2, 0]);
      assert.deepEqual(app.notices, []);
      assert.deepEqual(await app.pngs(), []);
      assert.deepEqual(readPictogramRecents(), []);
      assert.equal(app.steps(), 4);
    } finally { await app.dispose(); }
  });
}

for (const source of ['podcast', 'youtube']) {
  test(`${source} : dessin posé sans télécharger la miniature ni lire l'image intégrée, même nombre d'étapes`, async () => {
    const app = await bench({ embedded: '/intégrée.png' });
    try {
      const importing = app.imports[source === 'youtube' ? 'handleYoutubeEditorImport' : 'handlePodcastEditorImport'];
      await importing([episode(1), episode(2)], FEED, { images: pictograms(['ep1', BALEINE]) });
      app.render();
      // Le second n'a pas de proposition : sa miniature, comme aujourd'hui.
      assert.deepEqual(app.downloads, ['https://ex.test/1.mp3', 'https://ex.test/2.mp3', 'https://ex.test/2.jpg']);
      assert.deepEqual(app.embeddedReads, []);
      assert.equal(await isDrawing(app.stories()[0].itemImage, BALEINE), true);
      assert.equal(await text(app.stories()[1].itemImage), 'image https://ex.test/2.jpg');
      assert.deepEqual(readPictogramRecents(), [BALEINE]);
      assert.equal(app.steps(), 4);
    } finally { await app.dispose(); }
  });

  test(`${source} depuis l'accueil : dessins sur les histoires, couverture du pack inchangée`, async () => {
    const app = await bench();
    try {
      await app.imports[source === 'youtube' ? 'handleYoutubeFunnelImport' : 'handlePodcastFunnelImport'](
        [episode(1)], FEED, { images: pictograms(['ep1', LOUP]) });
      app.render();
      assert.deepEqual(app.downloads, ['https://ex.test/feed.jpg', 'https://ex.test/1.mp3']);
      assert.equal(await text(app.store.project.rootImage), 'image https://ex.test/feed.jpg');
      assert.equal(app.store.project.thumbnailImage, app.store.project.rootImage);
      assert.equal(await isDrawing(app.stories()[0].itemImage, LOUP), true);
    } finally { await app.dispose(); }
  });
}

test('échec du PNG : miniature reprise une fois, audio gardé, auteur prévenu, pas de récent', async () => {
  const app = await bench();
  try {
    fetchFailures.add(BALEINE);
    const result = await app.imports.handlePodcastEditorImport([episode(1)], FEED, { images: pictograms(['ep1', BALEINE]) });
    app.render();
    assert.deepEqual(app.downloads, ['https://ex.test/1.mp3', 'https://ex.test/1.jpg']);
    assert.equal(await text(app.stories()[0].itemImage), 'image https://ex.test/1.jpg');
    assert.equal(await text(app.stories()[0].audio), 'audio https://ex.test/1.mp3');
    assert.deepEqual([result.imported, result.failed, result.pictogramFallbacks], [1, 0, 1]);
    assert.equal(app.notices.length, 1);
    assert.deepEqual(readPictogramRecents(), []);
    assert.deepEqual(await app.pngs(), []);
  } finally { await app.dispose(); }
});

test('échec du PNG puis de la miniature : image intégrée au fichier audio', async () => {
  const app = await bench({ embedded: '/integree.png', brokenImages: ['https://ex.test/1.jpg'] });
  try {
    app.disk.injectFailure({ cmd: 'plugin:fs|mkdir', match: 'images-generees' });
    await app.imports.handlePodcastEditorImport([episode(1)], FEED, { images: pictograms(['ep1', BALEINE]) });
    app.render();
    assert.deepEqual(app.downloads, ['https://ex.test/1.mp3', 'https://ex.test/1.jpg']);
    assert.deepEqual(app.embeddedReads, ['1.mp3']);
    assert.equal(app.stories()[0].itemImage, '/integree.png');
  } finally { await app.dispose(); }
});

test('miniature en erreur sans dessin proposé : image intégrée, sans avertissement de pictogramme', async () => {
  const app = await bench({ embedded: '/integree.png', brokenImages: ['https://ex.test/1.jpg'] });
  try {
    const result = await app.imports.handlePodcastEditorImport([episode(1)], FEED, { images: pictograms() });
    app.render();
    assert.equal(app.stories()[0].itemImage, '/integree.png');
    assert.equal(result.pictogramFallbacks, 0);
    assert.deepEqual(app.notices, []);
  } finally { await app.dispose(); }
});

test('projet remplacé pendant l’écriture du dessin : rien dans le nouveau projet, aucun PNG orphelin', async () => {
  const app = await bench();
  try {
    const original = window.__TAURI_INTERNALS__.invoke;
    window.__TAURI_INTERNALS__.invoke = async (cmd, args, options) => {
      const done = await original(cmd, args, options).catch((error) => { throw error; });
      if (cmd === 'plugin:fs|write_file') {
        assert.deepEqual(await app.pngs(), [`picto-${BALEINE}.png`], 'le PNG vient bien d’être écrit');
        app.store.loadProject({ projectType: 'pack', projectName: 'Autre', rootEntries: [] }); app.render();
      }
      return done;
    };
    const result = await app.imports.handlePodcastEditorImport([episode(1), episode(2)], FEED, { images: pictograms(['ep1', BALEINE], ['ep2', LOUP]) });
    app.render();
    assert.equal(result.imported, 0);
    assert.equal(app.store.project.projectName, 'Autre');
    assert.deepEqual(app.stories(), []);
    assert.deepEqual(await app.pngs(), []);
    assert.deepEqual(app.applied, []);
    assert.deepEqual(readPictogramRecents(), []);
    assert.deepEqual(app.downloads.filter((url) => url.includes('/2')), []);
  } finally { await app.dispose(); }
});

test('blocage YouTube en cours de lot : dessins des vidéos importées seulement, le reste non tenté', async () => {
  const app = await bench({ onAudio: (url) => { if (url.endsWith('/2.mp3')) throw { code: 'blocked', params: {} }; } });
  try {
    const result = await app.imports.handleYoutubeEditorImport([episode(1), episode(2), episode(3)], FEED, {
      images: pictograms(['ep1', LOUP], ['ep2', BALEINE], ['ep3', BALEINE]),
      subscriptionRequest: { source: 'youtube' },
    });
    app.render();
    assert.deepEqual([result.imported, result.failed, result.notAttempted, result.blocked], [1, 1, 1, true]);
    assert.deepEqual(app.downloads, ['https://ex.test/1.mp3', 'https://ex.test/2.mp3']);
    assert.deepEqual(await app.pngs(), [`picto-${LOUP}.png`]);
    assert.deepEqual(app.applied, [[{ source: 'youtube', imageMode: 'pictograms' }, ['ep1']]]);
    assert.equal(app.notices.length, 1);
  } finally { await app.dispose(); }
});

test('identifiants absents ou en double : image d’origine, sans dessin attribué au hasard', async () => {
  const app = await bench();
  try {
    await app.imports.handleYoutubeEditorImport(
      [episode(1, { id: '' }), episode(2, { id: 'x' }), episode(3, { id: 'x' }), episode(4)], FEED,
      { images: pictograms(['', LOUP], ['x', LOUP], ['ep4', LOUP]) });
    app.render();
    assert.deepEqual(await Promise.all(app.stories().slice(0, 3).map((story) => text(story.itemImage))),
      ['image https://ex.test/1.jpg', 'image https://ex.test/2.jpg', 'image https://ex.test/3.jpg']);
    assert.equal(await isDrawing(app.stories()[3].itemImage, LOUP), true);
  } finally { await app.dispose(); }
});

test('un même dessin pour deux épisodes, puis un second import : un seul fichier', async () => {
  const app = await bench();
  try {
    await app.imports.handlePodcastEditorImport([episode(1), episode(2)], FEED, { images: pictograms(['ep1', LOUP], ['ep2', LOUP]) });
    app.render();
    await app.imports.handlePodcastEditorImport([episode(3), episode(4)], FEED, { images: pictograms(['ep3', LOUP], ['ep4', BALEINE]) });
    app.render();
    assert.deepEqual(await app.pngs(), [`picto-${LOUP}.png`, `picto-${BALEINE}.png`].sort());
    assert.equal(new Set(app.stories().slice(0, 3).map((story) => story.itemImage.replaceAll('\\', '/'))).size, 1);
    // Récents : le premier dessin du dernier lot en tête, sans doublon.
    assert.deepEqual(readPictogramRecents(), [LOUP, BALEINE]);
  } finally { await app.dispose(); }
});

test('arrivée dans Médias : aucun pictogramme et aucun mode retenu, même si l’option parvient à l’import', async () => {
  const app = await bench({ graph: true });
  try {
    await app.imports.handlePodcastEditorImport([episode(1)], FEED, {
      images: pictograms(['ep1', LOUP]), subscriptionRequest: { source: 'podcast' },
    });
    assert.deepEqual(app.stories(), []);
    assert.deepEqual(app.downloads, ['https://ex.test/1.mp3', 'https://ex.test/1.jpg']);
    assert.equal(app.library.length, 2);
    assert.deepEqual(await app.pngs(), []);
    assert.equal(app.applied[0][0].imageMode, undefined);
  } finally { await app.dispose(); }
});

// ── Liste : propositions, choix relus et image annoncée ──

const { useImportPictograms } = await import('../src/pictograms/useImportPictograms.js');
const { identifiedEpisodes, importImageOrigin, restoreImportChoices } = await import('../src/pictograms/importChoices.js');
const { createBatchDraft, setRowChecked, chooseRowPictogram } = await import('../src/pictograms/batchDraft.js');
const { setProjectSubscriptionLookup } = await import('../src/store/mediaSubscriptionSource.js');

const SERIE = [
  { id: 'a', title: 'Léo la licorne, La baleine', imageUrl: 'https://ex.test/a.jpg' },
  { id: 'b', title: 'Léo la licorne, Les poux' },
  { id: 'c', title: 'Léo la licorne, La chasse aux œufs' },
  { id: 'd', title: 'Le loup', imageUrl: FEED.imageUrl },
];

async function choicesBench(props) {
  let current = props;
  let images;
  const app = runner(() => { images = useImportPictograms(current); });
  const render = async () => {
    app.render(); app.flush();
    for (let turn = 0; turn < 200; turn += 1) {
      await new Promise((resolve) => { setTimeout(resolve, 2); });
      app.render(); app.flush();
      if (!images.pending) break;
    }
  };
  await render();
  return { render, get images() { return images; }, set(next) { current = { ...current, ...next }; return render(); }, unmount: () => app.unmount() };
}
const listOf = (images, items) => items.map((item) => images.imageOf(item).key ?? images.imageOf(item).origin);

test('liste : seul le fiable est présélectionné, le nom de série ne l’est jamais, l’image annoncée est la vraie source', async () => {
  const bench2 = await choicesBench({ source: 'podcast', url: 'https://ex.test/feed', pages: [SERIE], sourceImageUrl: FEED.imageUrl });
  try {
    assert.equal(bench2.images.mode, 'original');
    assert.deepEqual(bench2.images.importRequest(SERIE), { mode: 'original', keys: new Map() });
    bench2.images.setMode('pictograms'); await bench2.render();
    assert.deepEqual(listOf(bench2.images, SERIE), [BALEINE, 'source', '1f95a', LOUP]);
    assert.deepEqual(bench2.images.importRequest(SERIE.slice(1)), { mode: 'pictograms', keys: new Map([['c', '1f95a'], ['d', LOUP]]) });
    // Une sélection d'un seul épisode garde le contexte de la série entière.
    assert.deepEqual(bench2.images.importRequest([SERIE[1]]).keys, new Map());
  } finally { bench2.unmount(); }
  assert.equal(importImageOrigin(SERIE[1], null), 'embedded');
  assert.equal(importImageOrigin(SERIE[3], FEED.imageUrl), 'source');
});

test('« Vérifier… » validé : choix gardés au retour et par source ; annulé : rien ne change', async () => {
  const props = { source: 'podcast', url: 'https://ex.test/feed', pages: [SERIE], sourceImageUrl: null };
  const bench2 = await choicesBench(props);
  try {
    bench2.images.setMode('pictograms'); await bench2.render();
    const open = () => restoreImportChoices(createBatchDraft(bench2.images.reviewTargets(SERIE).targets), bench2.images.choices);
    const before = listOf(bench2.images, SERIE);
    chooseRowPictogram(setRowChecked(open(), 'a', false), 'b', LOUP);
    await bench2.render();
    assert.deepEqual(listOf(bench2.images, SERIE), before, 'fermer sans valider n’enregistre rien');
    bench2.images.saveDraft(chooseRowPictogram(setRowChecked(open(), 'a', false), 'b', LOUP)); await bench2.render();
    assert.deepEqual(listOf(bench2.images, SERIE), ['episode', LOUP, '1f95a', LOUP]);
    assert.deepEqual(open().rows.map((row) => row.checked), [false, true, true, true], 'la relecture suivante repart des choix');
    bench2.images.setMode('original'); await bench2.render();
    assert.deepEqual(bench2.images.importRequest(SERIE).keys, new Map());
    bench2.images.setMode('pictograms'); await bench2.render();
    assert.equal(bench2.images.imageOf(SERIE[1]).key, LOUP);
    await bench2.set({ url: 'https://ex.test/autre', pages: [[{ id: 'b', title: 'Les poux' }]] });
    assert.equal(bench2.images.mode, 'original');
    assert.equal(bench2.images.choices.size, 0);
    await bench2.set(props);
    assert.equal(bench2.images.imageOf(SERIE[1]).key, LOUP);
  } finally { bench2.unmount(); }
});

test('pagination : propositions des pages chargées, vidéo répétée laissée à son image d’origine', async () => {
  const second = [{ id: 'd', title: 'Le loup' }, { id: 'e', title: 'La baleine' }];
  const bench2 = await choicesBench({ source: 'youtube', url: 'https://www.youtube.com/playlist?list=PLx', pages: [SERIE], sourceImageUrl: null });
  try {
    bench2.images.setMode('pictograms'); await bench2.render();
    assert.equal(bench2.images.imageOf(SERIE[3]).key, LOUP);
    await bench2.set({ pages: [SERIE, second] });
    assert.equal(bench2.images.imageOf(SERIE[0]).key, BALEINE);
    assert.equal(bench2.images.imageOf(second[1]).key, BALEINE);
    assert.equal(bench2.images.imageOf(SERIE[3]).origin, 'episode');
    const { targets, ignored } = bench2.images.reviewTargets([SERIE[0], SERIE[3], second[0]]);
    assert.deepEqual([targets.map((target) => target.id), ignored], [['a'], { unidentified: 2 }]);
  } finally { bench2.unmount(); }
  assert.deepEqual([...identifiedEpisodes([{ id: ' ' }, {}, { id: 'x' }, { id: 'x' }, { id: 'y' }]).keys()], ['y']);
});

test('le mode retenu par le suivi ouvre la liste ; Médias ne propose rien', async () => {
  const release = setProjectSubscriptionLookup(() => ({ subscriptionId: 's', state: 'active', imageMode: 'pictograms' }), () => []);
  try {
    const props = { source: 'podcast', url: 'https://ex.test/feed', pages: [SERIE] };
    const bench2 = await choicesBench(props);
    assert.deepEqual([bench2.images.mode, bench2.images.importRequest([SERIE[0]]).keys.get('a')], ['pictograms', BALEINE]);
    bench2.unmount();
    const library = await choicesBench({ ...props, offered: false });
    assert.deepEqual([library.images.active, library.images.importRequest(SERIE)], [false, null]);
    library.unmount();
  } finally { release(); }
});

const compilation = episode(1, {
  title: '🐺 Histoires | du soir 🌙',
  selectedChapters: [
    { title: 'Le loup', startSec: 10, endSec: 30 },
    { title: 'La baleine', startSec: 50, endSec: 90 },
  ],
});

test('YouTube : une vidéo, un dossier, une modification, un seul identifiant suivi', async () => {
  const app = await bench();
  try {
    const progress = [];
    const result = await app.imports.handleYoutubeEditorImport([compilation], FEED, {
      onProgress: step => progress.push(step), subscriptionRequest: { source: 'youtube' },
    });
    app.render();
    assert.equal(result.imported, 1);
    assert.deepEqual(result.importedEpisodeIds, ['ep1']);
    assert.deepEqual(app.applied[0][1], ['ep1']);
    assert.ok(progress.every(step => step.total === 1 && step.index <= 1));
    const [folder] = app.stories();
    assert.equal(folder.name, '🐺 Histoires | du soir 🌙');
    assert.equal(app.store.selectedId, folder.id);
    assert.equal(await text(folder.image), 'image https://ex.test/1.jpg');
    assert.deepEqual(folder.children.map(s => s.name), ['Le loup', 'La baleine']);
    assert.deepEqual(await Promise.all(folder.children.map(s => text(s.audio))), ['Le loup', 'La baleine']);
    assert.ok(folder.children.every(s => !s.itemImage));
    assert.equal(app.steps(), 1);
  } finally { await app.dispose(); }
});

test('YouTube accueil : une compilation à la racine avec sa couverture et son titre', async () => {
  const app = await bench();
  try {
    await app.imports.handleYoutubeFunnelImport([compilation], FEED);
    app.render();
    assert.equal(app.store.project.rootName, compilation.title);
    assert.equal(await text(app.store.project.rootImage), 'image https://ex.test/1.jpg');
    assert.deepEqual(app.stories().map(s => s.name), ['Le loup', 'La baleine']);
    assert.ok(app.stories().every(s => s.returnAfterPlay === 'root'));
    assert.equal(app.downloads.length, 2);
  } finally { await app.dispose(); }
});

test('YouTube accueil : plusieurs vidéos, dessin du dossier et suggestions propres aux chapitres', async () => {
  const app = await bench();
  try {
    await app.imports.handleYoutubeFunnelImport([compilation, episode(2)], FEED, {
      images: pictograms(['ep1', '1f332']),
    });
    app.render();
    const [folder, story] = app.stories();
    assert.equal(story.name, 'Titre 2');
    assert.ok(await isDrawing(folder.image, '1f332'));
    assert.ok(await isDrawing(folder.children[0].itemImage, LOUP));
    assert.ok(await isDrawing(folder.children[1].itemImage, BALEINE));
  } finally { await app.dispose(); }
});

test('YouTube graphe : seuls les extraits et la miniature arrivent dans Médias', async () => {
  const app = await bench({ graph: true });
  try {
    const result = await app.imports.handleYoutubeEditorImport([compilation], FEED);
    app.render();
    assert.deepEqual(result.importedPaths, app.library);
    assert.deepEqual(await Promise.all(app.library.map(text)), ['Le loup', 'La baleine', 'image https://ex.test/1.jpg']);
    assert.deepEqual(app.stories(), []);
  } finally { await app.dispose(); }
});

test('YouTube : une copie impossible au deuxième extrait écarte toute la vidéo', async () => {
  const app = await bench({ onSplit: async disk => [await disk.writeFile('cache/ok.mp3', 'ok'), disk.dir('absent.mp3')] });
  try {
    const result = await app.imports.handleYoutubeEditorImport([compilation, episode(2)], FEED);
    app.render();
    assert.deepEqual(result.importedEpisodeIds, ['ep2']);
    assert.deepEqual(app.stories().map(s => s.name), ['Titre 2']);
    assert.equal(result.failed, 1);
  } finally { await app.dispose(); }
});

test('YouTube : un changement de projet pendant la découpe empêche toute pose', async () => {
  const app = await bench({ onSplit: async disk => {
    app.store.loadProject({ projectType: 'pack', projectName: 'Autre', rootEntries: [] });
    app.render();
    return [await disk.writeFile('cache/a.mp3', 'a'), await disk.writeFile('cache/b.mp3', 'b')];
  } });
  try {
    const result = await app.imports.handleYoutubeEditorImport([compilation], FEED);
    app.render();
    assert.equal(result.imported, 0);
    assert.deepEqual(app.applied, []);
    assert.deepEqual(app.stories(), []);
    assert.deepEqual(app.library, []);
  } finally { await app.dispose(); }
});

test('Relance podcast : seuls les manquants, rangs et dessins conservés sur trois relances', async () => {
  let failures = [1, 3, 5];
  const app = await bench({ onAudio(url) {
    if (failures.some(n => url === episode(n).audioUrl)) throw new Error('réseau');
  } });
  try {
    const episodes = [1, 2, 3, 4, 5].map(n => episode(n));
    const request = { source: 'podcast', enabled: true, enabledTouched: true };
    await app.imports.handlePodcastEditorImport(episodes, FEED, {
      images: pictograms(['ep3', LOUP]), subscriptionRequest: request,
    });
    app.render();
    const first = app.notices.at(-1).action;
    assert.deepEqual(first.label, { key: 'import:media.batch.retry' });
    failures = [3];
    app.downloads.length = 0;
    const pending = first.run();
    assert.equal(app.notices.at(-1), null);
    await Promise.all([pending, first.run()]);
    app.render();
    assert.deepEqual(app.downloads, [episode(1).audioUrl, episode(1).imageUrl, episode(3).audioUrl,
      episode(5).audioUrl, episode(5).imageUrl]);
    assert.deepEqual(app.stories().map(s => s.name), ['Titre 1', 'Titre 2', 'Titre 4', 'Titre 5']);
    assert.deepEqual(app.notices.at(-1).items.map(i => i.outcome), ['imported', 'failed', 'imported']);
    await app.notices.at(-1).action.run();
    assert.equal(app.notices.at(-1).items[0].outcome, 'failed');
    failures = [];
    await app.notices.at(-1).action.run();
    app.render();
    assert.equal(app.notices.at(-1), null);
    assert.deepEqual(app.stories().map(s => s.name), episodes.map(e => e.title));
    assert.ok(await isDrawing(app.stories()[2].itemImage, LOUP));
    assert.deepEqual(app.applied.map(([, ids]) => ids), [['ep2', 'ep4'], ['ep1', 'ep5'], ['ep3']]);
    assert.deepEqual(app.applied.at(-1)[0], { ...request, imageMode: 'pictograms', enabled: false, enabledTouched: false });
    assert.equal(app.steps(), 10);
  } finally { await app.dispose(); }
});

test('YouTube depuis l’accueil : blocage puis relance explicite avec les chapitres dans leur dossier', async () => {
  let blocked = true;
  const app = await bench({ onAudio(url) {
    if (blocked && url === compilation.audioUrl) throw { code: 'blocked' };
  } });
  try {
    await app.imports.handleYoutubeFunnelImport([episode(2), compilation, episode(3)], FEED);
    app.render();
    assert.ok(!app.downloads.includes(episode(3).audioUrl));
    const action = app.notices.at(-1).action;
    assert.deepEqual(action.label, { key: 'import:media.batch.retry' });
    blocked = false;
    app.downloads.length = 0;
    await action.run();
    app.render();
    assert.deepEqual(app.downloads.filter(path => path.endsWith('.mp3')), [compilation.audioUrl, episode(3).audioUrl]);
    assert.deepEqual(app.stories()[1].children.map(c => c.name), ['Le loup', 'La baleine']);
    assert.equal(app.stories()[2].name, 'Titre 3');
    assert.equal(app.notices.at(-1), null);
  } finally { await app.dispose(); }
});

test('Relance dans le graphe : seuls le son et la miniature manquants rejoignent Médias', async () => {
  let fail = true;
  const app = await bench({ graph: true, onAudio(url) {
    if (fail && url === episode(1).audioUrl) throw new Error('réseau');
  } });
  try {
    await app.imports.handlePodcastEditorImport([episode(1), episode(2)], FEED);
    app.render();
    fail = false;
    const action = app.notices.at(-1).action;
    const other = app.imports.captureImport();
    await action.run();
    assert.equal(app.library.length, 2);
    other.release();
    await action.run();
    app.render();
    assert.deepEqual(await Promise.all(app.library.slice(2).map(text)), ['audio https://ex.test/1.mp3', 'image https://ex.test/1.jpg']);
    assert.deepEqual(app.stories(), []);
    assert.equal(app.notices.at(-1), null);
  } finally { await app.dispose(); }
});

test('Une action périmée ne télécharge rien dans le projet suivant', async () => {
  const app = await bench({ onAudio(url) {
    if (url === episode(1).audioUrl) throw new Error('réseau');
  } });
  try {
    await app.imports.handlePodcastFunnelImport([episode(1), episode(2)], FEED);
    app.store.resetProject();
    app.render();
    app.downloads.length = 0;
    assert.equal(app.notices.at(-1).action.isCurrent(), false, 'la notification se masque');
    await app.notices.at(-1).action.run();
    assert.deepEqual(app.downloads, []);
  } finally { await app.dispose(); }
});

test('Premier enregistrement avant le clic : même projet, la relance part dans le nouveau dossier', async () => {
  let fail = true;
  const app = await bench({ onAudio(url) { if (fail && url === episode(1).audioUrl) throw new Error('réseau'); } });
  try {
    app.sessionModeRef.current = 'ephemeral';
    await app.imports.handlePodcastFunnelImport([episode(1), episode(2)], FEED);
    app.render();
    fail = false;
    // Ce que fait la promotion d'une session : mode et dossier de travail changent, pas l'époque.
    app.sessionModeRef.current = 'project';
    app.workspaceDirRef.current = await app.disk.mkdirp('enregistre');
    await app.notices.at(-1).action.run();
    app.render();
    assert.deepEqual(app.stories().map(s => s.name), ['Titre 1', 'Titre 2']);
    assert.match(app.stories()[0].audio.replaceAll('\\', '/'), /\/enregistre\//);
    assert.equal(app.notices.at(-1), null);
  } finally { await app.dispose(); }
});

test('Clic pendant un enregistrement : l’avis revient avec sa cause et reste relançable', async () => {
  let fail = true;
  const app = await bench({ onAudio(url) { if (fail && url === episode(1).audioUrl) throw new Error('réseau'); } });
  try {
    await app.imports.handlePodcastEditorImport([episode(1), episode(2)], FEED);
    app.render();
    fail = false;
    app.downloads.length = 0;
    const unlock = lockProjectMediaStorage(app.store.project.storage.workId);
    await app.notices.at(-1).action.run();
    assert.equal(app.notices.at(-1).stopDetail.key, 'media:output.project.locked');
    assert.deepEqual(app.downloads, []);
    unlock();
    await app.notices.at(-1).action.run();
    app.render();
    assert.deepEqual(app.stories().map(s => s.name), ['Titre 1', 'Titre 2']);
  } finally { await app.dispose(); }
});

test('Voisine déplacée dans un dossier : l’histoire récupérée la suit, avec la lecture d’un dossier', async () => {
  let fail = true;
  const app = await bench({ onAudio(url) { if (fail && url === episode(2).audioUrl) throw new Error('réseau'); } });
  try {
    await app.imports.handlePodcastEditorImport([episode(1), episode(2), episode(3)], FEED);
    app.render();
    fail = false;
    app.store.setProject(p => ({ ...p, rootEntries: [
      { id: 'dossier', type: 'menu', name: 'Dossier', children: [p.rootEntries[0]] }, p.rootEntries[1],
    ] }));
    app.render();
    await app.notices.at(-1).action.run();
    app.render();
    assert.deepEqual(app.stories().map(s => s.name), ['Dossier', 'Titre 3']);
    const [, recovered] = app.stories()[0].children;
    assert.equal(recovered.name, 'Titre 2');
    assert.notEqual(recovered.returnAfterPlay, 'root');
    assert.equal(app.stories()[1].returnAfterPlay, 'root');
  } finally { await app.dispose(); }
});

test('Projet simplifié déjà rempli : pas de relance proposée, elle ne pourrait rien poser', async () => {
  const app = await bench();
  try {
    app.store.setProjectType('simple'); app.render();
    await app.imports.handlePodcastEditorImport([episode(1), episode(2)], FEED);
    assert.equal(app.notices.at(-1).items[1].outcome, 'notAttempted');
    assert.equal(app.notices.at(-1).action, undefined);
  } finally { await app.dispose(); }
});

function prepareFolders(app) {
  app.store.setProject(p => ({ ...p, rootEntries: ['jour', 'soir'].map(id => ({
    type: 'menu', id, name: id, children: [],
  })) }));
  app.store.setSelectedId('jour');
  app.render();
}

test('Podcast : le dossier choisi reste celui du lot et de la relance malgré la sélection et une voisine déplacée', async () => {
  let fail = true;
  const app = await bench({ onAudio(url) {
    app.store.setSelectedId('jour');
    app.render();
    if (fail && url === episode(2).audioUrl) throw new Error('réseau');
  } });
  try {
    prepareFolders(app);
    await app.imports.handlePodcastEditorImport([episode(1), episode(2), episode(3)], FEED, {
      targetMenuId: 'soir', subscriptionRequest: { source: 'podcast' },
    });
    app.render();
    assert.deepEqual(app.stories().map(m => m.children.map(s => s.name)), [[], ['Titre 1', 'Titre 3']]);
    assert.equal(app.applied[0][0].targetMenuId, 'soir');
    const [jour, soir] = app.stories();
    app.store.setProject(p => ({ ...p, rootEntries: [
      { ...jour, children: [soir.children[0]] }, { ...soir, children: [soir.children[1]] },
    ] }));
    app.store.setSelectedId('jour');
    app.render();
    fail = false;
    await app.notices.at(-1).action.run();
    app.render();
    assert.deepEqual(app.stories().map(m => m.children.map(s => s.name)), [['Titre 1'], ['Titre 2', 'Titre 3']]);
    assert.equal(app.applied.at(-1)[0].targetMenuId, 'soir');
  } finally { await app.dispose(); }
});

test('YouTube : le dossier des chapitres est créé dans la destination choisie, racine comprise', async () => {
  for (const targetMenuId of ['soir', null]) {
    const app = await bench();
    try {
      prepareFolders(app);
      await app.imports.handleYoutubeEditorImport([compilation], FEED, {
        targetMenuId, subscriptionRequest: { source: 'youtube' },
      });
      app.render();
      const [jour, soir, root] = app.stories();
      assert.equal(jour.children.length, 0);
      assert.equal(soir.children.length, targetMenuId ? 1 : 0);
      const folder = targetMenuId ? soir.children[0] : root;
      assert.deepEqual(folder.children.map(s => s.name), ['Le loup', 'La baleine']);
      assert.equal(app.applied[0][0].targetMenuId, targetMenuId);
    } finally { await app.dispose(); }
  }
});

test('Dossier supprimé en cours de téléchargement : aucune insertion ailleurs, histoire comptée importée', async () => {
  const app = await bench({ onAudio() {
    app.store.setProject(p => ({ ...p, rootEntries: p.rootEntries.slice(0, 1) }));
    app.render();
  } });
  try {
    prepareFolders(app);
    const result = await app.imports.handlePodcastEditorImport([episode(1)], FEED, { targetMenuId: 'soir' });
    app.render();
    assert.equal(result.imported, 1);
    assert.deepEqual(app.stories().map(m => [m.id, m.children.length]), [['jour', 0]]);
  } finally { await app.dispose(); }
});
