import test from 'node:test';
import assert from 'node:assert/strict';
import { TIMELINE_RATE as rate } from '../src/audio/positionClock.js';
import { inspectTrimSources, parseTrimSeconds, trimPreview, trimRange, trimSounds } from '../src/store/soundTrim.js';
import { collectMediaLibrary } from '../src/store/mediaLibrary.js';
import { commitAudioReplacements } from '../src/store/audioProjectActions.js';
import { replaceAdvancedTrimmedSounds } from '../src/store/advancedAuthoring/advancedAudioActions.js';
import { acquireStoryMergeLock, readStoryMergeNotice, registerStoryMergeNoticeHost } from '../src/store/storyMergeLock.js';

test('durées en secondes, avec un point ou une virgule', () => {
  for (const [input, seconds] of [[' 90 ', 90], ['9,5', 9.5], ['0.25', 0.25], ['0', 0]]) {
    assert.equal(parseTrimSeconds(input), seconds);
  }
  for (const input of ['', '-1', '1:30', '3s', '1e2', '1.', 'Infinity']) {
    assert.equal(parseTrimSeconds(input), null);
  }
});

function setup(paths = ['A.mp3', 'B.mp3']) {
  const project = { projectType: 'pack', rootEntries: paths.map((audio, i) => ({
    type: 'story', id: String(i), name: 'Épisode ' + i, audio,
  })) };
  const selection = collectMediaLibrary({ project });
  const controller = new AbortController();
  const calls = { publish: [], media: [], recipes: new Map(), updates: [], progress: [], inspect: [] };
  const options = {
    signal: controller.signal,
    env: {
      workspaceDir: '/work', isSameProject: () => true,
      addAudioRecipe: (path, recipe) => calls.recipes.set(path, recipe), onMediaCreated: path => calls.media.push(path),
      replaceTrimmedSounds(products) {
        calls.updates.push([...products.keys()]);
        commitAudioReplacements({ read: () => project, setProject: next => Object.assign(project, next) }, products);
        return new Set();
      },
    },
    invoke: async (command, args) => {
      if (command === 'audio_workshop_apply_gesture') return { recipe: args.gesture };
      assert.equal(command, 'audio_workshop_publish');
      calls.publish.push(args);
      await options.duringPublish?.(args);
      return { output: args.outputStem + '.flac' };
    },
    runWithOutput: (_, run) => run({ arguments: async () => ({}) }),
    onProgress: n => calls.progress.push(n),
  };
  async function prepare(rows = selection) {
    const inspected = await inspectTrimSources(rows, async (id, path) => {
      calls.inspect.push(path);
      return { id, path, length: 60 * rate - Number(path === 'short.mp3') };
    }, controller.signal);
    return inspected.map(row => ({ ...row, range: trimRange(row.source.length, 40, 15) }));
  }
  return { selection, project, controller, calls, options, prepare };
}

test('cinq secondes gardées sont acceptées, une trame de moins laisse l’histoire intacte', async () => {
  const { project, calls, options, prepare } = setup(['short.mp3', 'B.mp3']);
  assert.deepEqual(await trimSounds(await prepare(), options), []);
  assert.deepEqual(calls.updates, [['B.mp3']]);
  assert.equal(project.rootEntries[0].audio, 'short.mp3');
  assert.equal(calls.publish.length, 1);
});

test('même produit déjà monté, une analyse et un extrait partagé avec sa recette', async () => {
  const { project, calls, options, prepare } = setup(['montage.mp3', 'montage.mp3']);
  project.audioRecipes = { 'montage.mp3': { sources: [{ path: 'original.mp3' }] } };
  assert.deepEqual(await trimSounds(await prepare(), options), []);
  assert.deepEqual(calls.inspect, ['montage.mp3']);
  assert.deepEqual(calls.progress, [1]);
  assert.deepEqual(calls.updates, [['montage.mp3']]);
  assert.deepEqual([...calls.recipes.keys()], ['montage.flac']);
  assert.deepEqual(project.rootEntries.map(e => e.audio), ['montage.flac', 'montage.flac']);
  assert.equal(calls.publish.length, 1);
  const library = collectMediaLibrary({ project, extraPaths: calls.media });
  assert.deepEqual(library.map(item => [item.name, item.projectUsedCount]), [['montage.flac', 2], ['montage.mp3', 0]]);
  for (const { kind, sources, recipe } of calls.publish) {
    assert.equal(kind, 'extract');
    assert.deepEqual(sources, { 'source-1': 'montage.mp3' });
    assert.equal(recipe.kind, 'place');
    assert.equal(recipe.sourceIn, 40 * rate);
    assert.equal(recipe.sourceOut, 45 * rate);
  }
});

test('relance limitée aux échecs sans recouper les réussites', async () => {
  const { options, calls, prepare } = setup();
  options.duringPublish = ({ outputStem }) => { if (outputStem === 'B') throw Error('disque plein'); };
  const failed = await trimSounds(await prepare(), options);
  assert.deepEqual(failed.map(row => row.name), ['B.mp3']);
  assert.equal(failed[0].error.message, 'disque plein');
  delete options.duringPublish;
  assert.deepEqual(await trimSounds(await prepare(failed), options), []);
  assert.deepEqual(calls.updates, [['A.mp3'], ['B.mp3']]);
  assert.deepEqual(calls.inspect, ['A.mp3', 'B.mp3', 'B.mp3']);
});

test('annulation pendant la dernière publication, aucun changement dans l’arbre', async () => {
  const { options, calls, controller, prepare } = setup();
  options.duringPublish = () => { if (calls.publish.length === 2) controller.abort(); };
  assert.equal(await trimSounds(await prepare(), options), null);
  assert.equal(calls.publish.length, 2);
  assert.deepEqual(calls.updates, []);
});

test('annulation une fois les remplacements commencés : la série va au bout', async () => {
  const { project, options, controller, prepare } = setup();
  const replace = options.env.replaceTrimmedSounds;
  options.env.replaceTrimmedSounds = (products, isLive) => {
    controller.abort();
    assert.ok(isLive());
    return replace(products);
  };
  assert.deepEqual(await trimSounds(await prepare(), options), []);
  assert.deepEqual(project.rootEntries.map(e => e.audio), ['A.flac', 'B.flac']);
});

test('voix et image arrivées pendant le rendu conservées, nouvel usage remplacé', async () => {
  const { project, options, prepare } = setup();
  options.duringPublish = () => {
    Object.assign(project.rootEntries[0], { itemAudio: 'titre.mp3', image: 'image.png' });
    project.rootAudio = 'B.mp3';
  };
  assert.deepEqual(await trimSounds(await prepare(), options), []);
  assert.equal(project.rootEntries[0].itemAudio, 'titre.mp3');
  assert.equal(project.rootEntries[0].image, 'image.png');
  assert.equal(project.rootEntries[0].audio, 'A.flac');
  assert.equal(project.rootAudio, 'B.flac');
});

test('sons non employés, originaux et extraits restent dans Médias', async () => {
  const { project, options, calls, prepare } = setup();
  project.rootEntries = [];
  assert.deepEqual(await trimSounds(await prepare(), options), []);
  assert.deepEqual(project.rootEntries, []);
  const library = collectMediaLibrary({ project, extraPaths: calls.media });
  assert.deepEqual(library.map(item => item.name), ['A.flac', 'A.mp3', 'B.flac', 'B.mp3']);
  assert.equal(calls.recipes.size, 2);
});

test('un titre avec des caractères interdits donne un nom de fichier valable', async () => {
  const { selection, options, calls, prepare } = setup();
  selection[0].name = 'Où est le loup ?';
  selection[1].name = '???';
  assert.deepEqual(await trimSounds(await prepare(), options), []);
  assert.equal(calls.publish[0].outputStem, 'Où est le loup');
  assert.doesNotMatch(calls.publish[1].outputStem, /[?:<>|*"/\\]|^$/);
});

test('projet remplacé en cours de route', async () => {
  const { options, calls, prepare } = setup();
  options.duringPublish = () => { options.env.isSameProject = () => false; };
  assert.equal((await trimSounds(await prepare(), options)).length, 2);
  assert.deepEqual(calls.updates, []);
  assert.equal(calls.recipes.size, 0);
  assert.deepEqual(calls.media, []);
});

test('la coupe exclut la fusion sans afficher sa notice', () => {
  const unregister = registerStoryMergeNoticeHost('tree');
  const lock = acquireStoryMergeLock({ notice: false });
  assert.equal(acquireStoryMergeLock(), null);
  assert.equal(readStoryMergeNotice().host, '');
  lock.release();
  const merge = acquireStoryMergeLock();
  assert.equal(readStoryMergeNotice().host, 'tree');
  assert.equal(acquireStoryMergeLock({ notice: false }), null);
  merge.release();
  unregister();
});

test('un seul Annuler du store restaure toute la série', async t => {
  await import('./chromeBench.mjs');
  const { registerHooks } = await import('node:module');
  registerHooks({ resolve(id, ctx, next) { return next(id.endsWith('/projectModel') ? id + '.js' : id, ctx); } });
  const { installMountedDom } = await import('./treeMountedDom.mjs');
  const { act, createElement } = await import('react');
  const { createRoot } = await import('react-dom/client');
  const { useProjectStore } = await import('../src/store/projectStore.js');
  const dom = installMountedDom();
  let store;
  function App() { store = useProjectStore(); return null; }
  const root = createRoot(dom.document.createElement('div'));
  t.after(async () => { await act(() => root.unmount()); dom.restore(); });
  await act(() => root.render(createElement(App)));
  const { options, project, prepare } = setup();
  project.rootAudio = 'A.mp3';
  project.rootEntries[1].afterPlaybackPromptAudio = 'A.mp3';
  project.rootEntries.push({ type: 'menu', id: 'm', name: 'Menu', audio: 'B.mp3', children: [] });
  await act(() => store.loadProject(project));
  const before = store.readProject();
  options.env.replaceTrimmedSounds = products => {
    store.replaceTrimmedSounds(products);
    return new Set();
  };
  const rows = await prepare();
  await act(async () => { assert.deepEqual(await trimSounds(rows, options), []); });
  assert.deepEqual(store.readProject().rootEntries.map(e => e.audio), ['A.flac', 'B.flac', 'B.flac']);
  assert.equal(store.readProject().rootAudio, 'A.flac');
  assert.equal(store.readProject().rootEntries[1].afterPlaybackPromptAudio, 'A.flac');
  await act(() => store.undo());
  assert.deepEqual(store.readProject(), before);
});

test('80 sons, quatre analyses à la fois et abandon pendant la lecture des durées', async () => {
  const { selection, controller } = setup(Array.from({ length: 80 }, (_, i) => i + '.mp3'));
  let active = 0;
  let peak = 0;
  let calls = 0;
  const inspect = async (id, path) => {
    calls++;
    peak = Math.max(peak, ++active);
    await new Promise(resolve => setImmediate(resolve));
    active--;
    return { id, path, length: rate * 60 };
  };
  const counts = [];
  const rows = await inspectTrimSources(selection, inspect, controller.signal, (_, count) => counts.push(count));
  assert.deepEqual(rows.map(row => row.source.path), selection.map(row => row.path));
  assert.deepEqual(counts, Array.from({ length: 80 }, (_, i) => i + 1));
  assert.equal(peak, 4);
  await inspectTrimSources(selection, inspect, controller.signal, () => controller.abort());
  assert.equal(calls, 84);
});

test('les deux écoutes restent dans la partie gardée', () => {
  const range = trimRange(120 * rate, 40, 15);
  assert.deepEqual(trimPreview(range, false), [40, 48]);
  assert.deepEqual(trimPreview(range, true), [97, 105]);
  const short = trimRange(60 * rate, 40, 15);
  assert.deepEqual(trimPreview(short, true), [40, 45]);
  assert.deepEqual(trimPreview(short, false), [40, 45]);
});

test('graphe : gestes groupés, refus nommé, relance sans nouvelle publication', async () => {
  const { options, calls, prepare } = setup(['A.mp3', 'B.mp3', 'C.mp3', 'D.mp3']);
  const mediaBindings = ['A', 'B', 'C'].map(assetRef => ({ assetRef, path: assetRef + '.mp3' }));
  const usages = mediaBindings.map(({ assetRef }) => ({ assetRef, usages: [{}, {}] }));
  let project = { authoring: { payload: '{}', mediaBindings } };
  const history = [];
  let refuse = true;
  const authoring = {
    async runGestureFor(name, build, intent) {
      const gesture = build(project);
      assert.equal(name, 'repoint-media');
      if (refuse && gesture.assetRef === 'B') return { status: 'refused' };
      const next = structuredClone(project);
      next.authoring.mediaBindings.find(b => b.assetRef === gesture.assetRef).path = gesture.location.path;
      history.push(intent.history({ from: project, to: next, historyMark: 1 }));
      project = next;
      intent.onCommitted({ project, historyMark: 1 });
      return { status: 'applied' };
    },
  };
  options.env.replaceTrimmedSounds = (products, live) =>
    replaceAdvancedTrimmedSounds(authoring, () => project, usages, products, live);
  const failed = await trimSounds(await prepare(), options);
  assert.deepEqual(failed.map(r => r.name), ['B.mp3']);
  assert.deepEqual(history, [true, false]);
  assert.deepEqual(project.authoring.mediaBindings.map(b => b.path), ['A.flac', 'B.mp3', 'C.flac']);
  refuse = false;
  assert.deepEqual(await trimSounds(await prepare(failed), options), []);
  assert.equal(calls.publish.length, 4);
  assert.equal(calls.inspect.length, 4);
  assert.equal(project.authoring.mediaBindings[1].path, 'B.flac');
  assert.deepEqual(history, [true, false, true]);
});

test('graphe occupé : aucun geste dans le projet ouvert pendant l’attente', async () => {
  const { options, prepare } = setup();
  const project = { authoring: { mediaBindings: [{ assetRef: 'a', path: 'A.mp3' }] } };
  let same = true;
  let applied = 0;
  const authoring = {
    whenIdle: async () => { same = false; },
    async runGestureFor(name, build) {
      if (same) return { status: 'busy' };
      build(project);
      applied++;
      return { status: 'applied' };
    },
  };
  options.env.isSameProject = () => same;
  options.env.replaceTrimmedSounds = (products, live) =>
    replaceAdvancedTrimmedSounds(authoring, () => project, [{ assetRef: 'a', usages: [{}] }], products, live);
  const failed = await trimSounds(await prepare(), options);
  assert.deepEqual(failed.map(row => row.name), ['A.mp3', 'B.mp3']);
  assert.equal(applied, 0);
});

test('la table de remplacement suit les chemins du projet, en une passe', () => {
  const project = { rootAudio: 'C:/Sons/A.mp3', nightModeAudio: '/sons/A.mp3' };
  let next;
  commitAudioReplacements({ read: () => project, setProject: value => { next = value; } },
    new Map([['c:/sons/a.mp3', 'B.flac'], ['B.flac', 'C.flac'], ['/sons/a.mp3', 'D.flac']]));
  assert.equal(next.rootAudio, 'B.flac');
  assert.equal(next.nightModeAudio, '/sons/A.mp3');
});

test('un rond et un texte signalent chaque attente, du clic sur « Appliquer » à l’annulation', async t => {
  await import('./chromeBench.mjs');
  const { installMountedDom, click } = await import('./treeMountedDom.mjs');
  const { act, createElement } = await import('react');
  const { createRoot } = await import('react-dom/client');
  const { default: i18next } = await import('i18next');
  const { createTestI18n } = await import('./i18nTestSetup.mjs');
  const { ProjectContext } = await import('../src/store/ProjectContext.js');
  const dom = installMountedDom();
  const proto = Object.getPrototypeOf(dom.document.createElement('dialog'));
  proto.showModal = function () { this.setAttribute('open', ''); };
  proto.close = function () { this.removeAttribute('open'); };
  // React lit les options du choix « Son témoin ».
  Object.defineProperty(proto, 'options', { configurable: true, get() { return this.children; } });
  if (!i18next.isInitialized) await i18next.init({ ...createTestI18n().options, lng: 'fr' });
  await i18next.changeLanguage('fr');
  const { SoundTrimDialog } = await import('../src/components/AudioWorkshop/SoundTrimDialog.jsx');

  const waiting = [];
  window.__TAURI_INTERNALS__ = {
    transformCallback: () => 1, unregisterCallback() {},
    invoke: (command, args) => {
      if (command === 'audio_workshop_inspect_source' || command === 'audio_workshop_publish') {
        return new Promise(resolve => waiting.push(() => resolve(command.endsWith('publish')
          ? { output: args.outputStem + '.flac' } : { id: args.id, path: args.path, length: 60 * rate })));
      }
      return Promise.resolve(command === 'audio_workshop_apply_gesture' ? { recipe: args.gesture } : null);
    },
  };
  const settle = () => act(() => new Promise(resolve => setTimeout(resolve, 5)));
  const answer = async () => { waiting.shift()(); await settle(); };

  const host = dom.document.createElement('div');
  dom.document.body.appendChild(host);
  const root = createRoot(host);
  t.after(async () => { await act(() => root.unmount()); dom.restore(); });
  let closed = 0;
  const epoch = () => 1;
  const env = { workspaceDir: '/work', readWorkEpoch: epoch, addAudioRecipe() {}, onMediaCreated() {}, replaceTrimmedSounds: () => new Set() };
  const { selection } = setup(['A.mp3', 'B.mp3', 'C.mp3']);
  const status = () => {
    const node = host.querySelectorAll('span').find(n => n.getAttribute('role') === 'status');
    const spinner = node.querySelector('.sound-trim-spinner');
    if (spinner) assert.equal(spinner.getAttribute('aria-hidden'), 'true');
    return [Boolean(spinner), node.textContent];
  };
  const button = label => host.querySelectorAll('button').find(n => n.textContent === label);
  const apply = async () => {
    const input = host.querySelector('input');
    const props = input[Object.keys(input).find(k => k.startsWith('__reactProps'))];
    await act(() => props.onChange({ target: { value: '40' } }));
    // Lu dès le clic, avant toute réponse du moteur.
    await act(() => { click(button('Appliquer')); });
  };

  await act(() => root.render(createElement(ProjectContext.Provider, { value: env },
    createElement(SoundTrimDialog, { selection, onCreated() {}, onClose() { closed++; } }))));
  assert.deepEqual(status(), [true, 'Durées lues · 0 sur 3']);
  await answer(); await answer();
  assert.deepEqual(status(), [true, 'Durées lues · 2 sur 3']);
  await answer();
  assert.deepEqual(status(), [false, '']);
  await apply();
  assert.deepEqual(status(), [true, 'Découpe 1 sur 3…']);
  await settle();
  for (const n of [1, 2, 3]) {
    assert.deepEqual(status(), [true, `Découpe ${n} sur 3…`]);
    if (n < 3) await answer();
  }
  await act(() => { click(button('Annuler')); });
  assert.deepEqual(status(), [true, 'Annulation en cours…']);
  await answer();
  assert.equal(closed, 1);
});
