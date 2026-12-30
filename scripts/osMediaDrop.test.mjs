import test from 'node:test';
import assert from 'node:assert/strict';
import './chromeBench.mjs';
import { runner } from './reactHookDriver.mjs';
import { openNotebook, closeNotebook } from './chromeBenchJsx.mjs';
import './tauriDiskHarness.mjs';
import { createTestI18n } from './i18nTestSetup.mjs';

const { setI18n } = await import('react-i18next');
setI18n(createTestI18n());
const { Window } = await import('@tauri-apps/api/window');
const { useOsFileDrop } = await import('../src/hooks/useOsFileDrop.js');
const { AudioField } = await import('../src/components/editors/AudioField.jsx');
const { ImageField } = await import('../src/components/editors/ImageField.jsx');
const { ProjectContext } = await import('../src/store/ProjectContext.js');
const noop = () => {};

function mount(t, kind, copy = async path => '/projet/' + path) {
  const menuTargets = [];
  const notices = [], picks = [], imports = [], drops = [];
  let listen, epoch = 0;
  const classes = new Set();
  const el = Object.assign(new EventTarget(), {
    dataset: {}, isConnected: true,
    classList: { add: name => classes.add(name), remove: name => classes.delete(name) },
    closest(selector) {
      if (selector.includes('aria-modal')) return this.modal;
      if (selector === '[data-drop-kind]') return this.dataset.dropKind ? this : null;
      if (selector === '[data-os-drop-zone]') return kind === 'tree' ? { dataset: { osDropZone: 'treepanel' } } : null;
      if (selector === '[data-tree-node-id]') return this.dataset.treeNodeId ? this : null;
      if (selector.includes('data-media-node-id')) return this.dataset.mediaNodeId ? this : null;
      if (selector.includes('disabled')) return this.disabled ? this : null;
      return null;
    },
  });
  const events = new EventTarget();
  window.addEventListener = events.addEventListener.bind(events);
  window.removeEventListener = events.removeEventListener.bind(events);
  window.__TAURI_INTERNALS__.metadata = { currentWindow: { label: 'main' } };
  window.__TAURI_INTERNALS__.invoke = async (command, args) => command === 'path_kinds'
    ? args.paths.map(path => path === 'dir.png' ? 'folder' : path === 'absent.png' ? 'other' : 'file') : [];
  const screen = { scale: 2 };
  t.mock.method(Window.prototype, 'scaleFactor', async () => screen.scale);
  t.mock.method(Window.prototype, 'onDragDropEvent', async handler => { listen = handler; return noop; });
  globalThis.document = {
    elementsFromPoint: (x, y) => x === 10 && y === 15 ? [el] : [],
    querySelector: () => null,
  };
  const app = runner(() => useOsFileDrop({
    captureImport: () => {
      const start = epoch;
      return { isCurrent: () => epoch === start, release: noop };
    },
    projectIndex: {
      entryById: new Map([['books', { type: 'menu' }], ['archive', { type: 'zip' }]]),
      parentMenuById: new Map([['archive', 'books']]),
    },
    dispatchFiles: (menuId, paths, request, options) => { menuTargets.push([menuId, options.folderMenuId]); imports.push(paths); },
    setImporting: noop, setActiveDropZone: noop, getImportDisplayName: String,
    setImportNotice: value => {
      const notice = typeof value === 'function' ? value(null) : value;
      if (notice) notices.push(notice.key);
    },
  }));
  app.render();
  app.flush();
  const previous = ProjectContext._currentValue;
  ProjectContext._currentValue = { ...previous, onImportFile: copy };
  const Field = kind === 'audio' ? AudioField : ImageField;
  const field = runner(() => Field({ onPick: path => picks.push(path) }));
  function render() {
    openNotebook();
    field.render();
    const elements = closeNotebook();
    const props = elements.find(item => item.props['data-drop-kind']).props;
    props.ref.current = el;
    el.dataset.dropKind = props['data-drop-kind'];
    field.flush();
    return elements.find(item => item.props.forceExport)?.props;
  }
  if (kind === 'tree') {
    el.dataset = { mediaNodeId: 'a', mediaNodeType: 'story' };
    el.addEventListener('media-drop', event => { if (event.bubbles) drops.push(event.detail); });
  } else {
    el.dataset.mediaEntry = 'a';
    render();
  }
  t.after(() => {
    field.unmount();
    app.unmount();
    ProjectContext._currentValue = previous;
    delete globalThis.document;
  });
  const send = async (type, paths, x = 20, y = 30) => {
    await Promise.resolve(); // scaleFactor de la fenêtre
    return listen({ payload: { type, paths, position: { x, y } } });
  };
  return { menuTargets, screen, send, drop: (...paths) => send('drop', paths), change: () => epoch++, el, classes, notices, picks, imports, drops, render };
}

test('fenêtre passée sur un écran d’une autre échelle : le dépôt vise toujours le champ sous la souris', async t => {
  const c = mount(t, 'audio');
  c.screen.scale = 1;
  await c.send('enter', ['voix.wav'], 10, 15);
  await c.send('drop', ['voix.wav'], 10, 15);
  assert.deepEqual(c.picks, ['/projet/voix.wav']);
});

test('image sur champ : éditeur puis copie à la confirmation', async t => {
  const c = mount(t, 'image');
  await c.drop('photo.jpg');
  const editor = c.render();
  assert.equal(editor.sourcePath, 'photo.jpg');
  assert.deepEqual(c.picks, []);
  await editor.onConfirm('recadree.png');
  assert.deepEqual(c.picks, ['/projet/recadree.png']);
});

test('son sur champ : copie et pose unique, survol effacé à la sortie et à l’annulation', async t => {
  const c = mount(t, 'audio');
  await c.send('enter', ['voix.wav']);
  assert.ok(c.classes.has('is-drop-over'));
  await c.send('over', null, 0);
  assert.equal(c.classes.size, 0);
  await c.send('over');
  await c.send('cancel');
  assert.equal(c.classes.size, 0);
  await c.drop('voix.wav');
  assert.deepEqual(c.picks, ['/projet/voix.wav']);
});

test('image sur une ligne, plusieurs images, mélange et fond de l’arbre', async t => {
  const c = mount(t, 'tree');
  await c.send('enter', ['photo.jpg']);
  assert.ok(c.classes.has('is-drop-over'));
  await c.drop('photo.jpg');
  assert.equal(c.classes.size, 0);
  await c.drop('a.png', 'b.png');
  await c.drop('a.wav', 'b.png', 'c.mp3');
  delete c.el.dataset.mediaNodeId;
  await c.drop('a.png');
  assert.deepEqual(c.drops, [{ kind: 'image', nodeId: 'a', nodeType: 'story', path: 'photo.jpg' }]);
  assert.deepEqual(c.imports, [['a.wav', 'c.mp3']]);
  assert.deepEqual(c.notices, ['media:drop.tree.image', 'media:drop.tree.skipped', 'media:drop.tree.image']);
});

test('champ image : mauvais type, dossier, chemin absent ou plusieurs images', async t => {
  const c = mount(t, 'image');
  await c.drop('a.wav');
  await c.drop('dir.png');
  await c.drop('absent.png');
  await c.drop('a.jpg', 'b.png');
  assert.deepEqual(c.notices, Array(4).fill('media:drop.image.single'));
  assert.equal(c.render(), undefined);
});

test('photo HEIC d’iPhone : le refus dit quoi faire, sur un champ image comme dans l’arbre', async t => {
  const image = mount(t, 'image');
  await image.drop('IMG_1.HEIC');
  assert.deepEqual(image.notices, ['media:drop.image.heic']);
  const tree = mount(t, 'tree');
  await tree.drop('IMG_1.heif');
  assert.deepEqual(tree.notices, ['media:drop.image.heic']);
  const audio = mount(t, 'audio');
  await audio.drop('IMG_1.heic');
  assert.deepEqual(audio.notices, ['media:drop.audio.single']);
});

test('une vidéo se pose sur un champ son et s’importe dans l’arbre', async t => {
  const audio = mount(t, 'audio');
  await audio.drop('mamie.MOV');
  assert.deepEqual(audio.picks, ['/projet/mamie.MOV']);
  const tree = mount(t, 'tree');
  await tree.drop('mamie.mp4', 'cd.wma');
  assert.deepEqual(tree.imports, [['mamie.mp4', 'cd.wma']]);
});

test('mêmes formats que le bouton du champ : BMP et GIF vont à l’éditeur d’image, qui juge', async t => {
  for (const name of ['dessin.bmp', 'anime.gif']) {
    const c = mount(t, 'image');
    await c.drop(name);
    assert.equal(c.render().sourcePath, name);
    assert.deepEqual(c.notices, []);
  }
});

test('aperçu d’un média ouvert : carte flottante sans voile, le reste reçoit toujours', async t => {
  const c = mount(t, 'audio');
  const popover = { contains: () => false };
  document.querySelector = selector => (selector.includes(':not(.media-popover)') ? null : popover);
  await c.drop('voix.wav');
  assert.deepEqual(c.picks, ['/projet/voix.wav']);
});

test('fenêtre au-dessus : seul son champ actif reçoit le son', async t => {
  const c = mount(t, 'audio');
  const modal = { contains: el => el === c.el };
  document.querySelector = () => modal;
  await c.drop('dessous.wav');
  c.el.modal = modal;
  c.el.disabled = true;
  await c.drop('verrouille.wav');
  c.el.disabled = false;
  await c.drop('dessus.wav');
  assert.deepEqual(c.picks, ['/projet/dessus.wav']);
});

test('champ réutilisé par une autre histoire pendant la copie', async t => {
  const c = mount(t, 'audio', async path => {
    c.el.dataset.mediaEntry = 'b';
    return path;
  });
  await c.drop('son.wav');
  assert.equal(c.el.dataset.mediaEntry, 'b');
  assert.deepEqual(c.picks, []);
});

for (const kind of ['audio', 'image']) {
  test('projet changé pendant la copie du champ ' + kind, async t => {
    const c = mount(t, kind, async path => { c.change(); return path; });
    await c.drop(kind === 'audio' ? 'son.wav' : 'photo.png');
    if (kind === 'image') await c.render().onConfirm('image.png');
    assert.deepEqual(c.picks, []);
  });
}

test('folder drop targets the hovered menu', async t => {
  const c = mount(t, 'tree');
  c.el.dataset = { treeNodeId: 'books', mediaNodeId: 'books', mediaNodeType: 'menu' };
  await c.drop('dir.png', 'track.wav');
  assert.deepEqual(c.menuTargets, [[null, 'books']]);
  assert.deepEqual(c.imports, [['dir.png', 'track.wav']]);
});

test('folder drop on an archive targets its parent menu', async t => {
  const c = mount(t, 'tree');
  c.el.dataset = { treeNodeId: 'archive' };
  await c.drop('dir.png');
  assert.deepEqual(c.menuTargets, [[null, 'books']]);
});
