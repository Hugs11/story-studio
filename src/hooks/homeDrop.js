import { invoke } from '@tauri-apps/api/core';
import { translateImport as t } from '../i18n/importPresentation.js';
import { translateHome } from '../i18n/homePresentation.js';
import { classifyOsDroppedFiles } from '../store/projectHelpers';
import { basename } from '../utils/fileUtils';
import { isHeicPath } from '../utils/mediaFormats.js';
import { convertFolderPackToZip } from '../utils/packFolder';

const NOT_A_PACK = 'IMPORT_EXTRACTED_LUNII_PACK_MISSING';
const NAMED_LEFT_OUT = 3;

const isProject = (path, kinds) => /\.mbah$/i.test(path) && (!kinds || kinds.get(path) === 'file');
const classify = (paths, kinds) => classifyOsDroppedFiles(paths.filter(path => kinds?.get(path) !== 'other'), kinds);

/** Vrai quand les extensions suffisent à annoncer le dépôt, sans lire le disque. */
export function isHomeDragReadable(paths) {
  const { audio, images, archives } = classify(paths, null);
  return audio.length + images.length + archives.length + paths.filter(path => isProject(path, null)).length === paths.length;
}

/** Ce que fera le dépôt, annoncé pendant le glisser. */
export function describeHomeDrag(paths, kinds) {
  if (paths.some(path => isProject(path, kinds))) {
    return { key: paths.length > 1 ? 'home:modeSelector.drop.projectAlone' : 'home:modeSelector.drop.project' };
  }
  const { audio, images, archives, folders } = classify(paths, kinds);
  if (archives.length) {
    return { key: archives.length + audio.length + images.length + folders.length > 1
      ? 'home:modeSelector.drop.packs' : 'home:modeSelector.edit.label' };
  }
  if (folders.length) return { key: 'home:modeSelector.drop.folder' };
  if (audio.length && images.length) return { key: 'home:modeSelector.drop.soundsAndImages' };
  if (audio.length) return { key: 'home:modeSelector.drop.sounds', params: { count: audio.length } };
  if (images.length) return { key: 'home:modeSelector.drop.images', params: { count: images.length } };
  return { key: 'home:modeSelector.drop.accepted' };
}

// `scan_import_folder` refuse tout le dossier pour un seul sous-dossier interdit (racine d'une clé USB) :
// la même arborescence se déduit alors des fichiers que le moteur a pu lister.
function treeFromFiles(folder, files) {
  const slashes = path => path.replace(/\\/g, '/');
  const root = `${slashes(folder).replace(/\/+$/, '')}/`;
  const tree = { type: 'folder', name: basename(folder), children: [] };
  const { audio, archives } = classifyOsDroppedFiles(files);
  const sounds = new Set(audio);
  const packs = new Set(archives);
  for (const path of files) {
    const type = sounds.has(path) ? 'audio' : packs.has(path) ? 'zip' : null;
    if (!type) continue;
    const parts = (slashes(path).startsWith(root) ? slashes(path).slice(root.length) : basename(path)).split('/');
    const name = parts.pop();
    let parent = tree;
    for (const part of parts) {
      let next = parent.children.find(child => child.type === 'folder' && child.name === part);
      if (!next) parent.children.push(next = { type: 'folder', name: part, children: [] });
      parent = next;
    }
    parent.children.push({ type, name, path });
  }
  return tree;
}

// Le lecteur de packs reconnaît aussi les dossiers enveloppes. Ne jamais
// transformer les pistes internes d'un pack reconnu en histoires séparées.
async function readFolder(path, read) {
  try {
    const zip = await convertFolderPackToZip(path);
    read.packs.push({ path: zip, packLabel: basename(path) });
    read.items.push({ path, packFolder: true });
    return;
  } catch (error) {
    if (error?.code !== NOT_A_PACK) {
      read.packs.push({ path, kind: 'folder' });
      read.items.push({ path, packFolder: true });
      return;
    }
  }
  const files = await invoke('list_folder_media_files', { folderPath: path });
  const tree = await invoke('scan_import_folder', { folderPath: path, proposedFolderName: t('import:names.folder.fallback') })
    .catch(() => treeFromFiles(path, files));
  // Le moteur omet la liste quand elle est vide (dossier d'images seules).
  tree.children ??= [];
  const { audio, images, archives } = classifyOsDroppedFiles(files);
  read.skippedVideos += tree.skippedVideos ?? 0;
  if (!files.length) {
    if (!tree.skippedVideos) read.leftOut.push(path);
    return;
  }
  for (const file of audio) read.sounds.push(file);
  for (const file of images) read.images.push(file);
  for (const file of archives) read.packs.push({ path: file, kind: 'archive' });
  read.folders.push(tree);
  // Des images seules ne font pas un menu : elles vont dans « Médias ».
  if (tree.children.length) read.items.push({ path, nodes: [tree] });
}

// `items` : sons, packs et dossiers à leur place dans le dépôt ; un dossier ordinaire y porte ses `nodes`.
async function readHomeDrop(paths, kinds, setImporting) {
  const files = classify(paths, kinds);
  const [audio, images, archives, folders] = [files.audio, files.images, files.archives, files.folders].map(list => new Set(list));
  const read = { items: [], sounds: [], images: [], packs: [], folders: [], leftOut: [], skippedVideos: 0, name: '' };
  let loose = 0;
  try {
    for (const path of paths) {
      if (folders.has(path)) {
        // `reading` : rien n'est encore commencé, `confirm` ne doit pas y voir un travail en cours.
        setImporting({ reading: true, name: basename(path), index: 0, total: paths.length, get phase() { return t('import:folder.analysis.progress'); } });
        await readFolder(path, read);
      } else if (audio.has(path)) {
        read.sounds.push(path);
        read.items.push({ path });
        loose += 1;
      } else if (images.has(path)) {
        read.images.push(path);
        loose += 1;
      } else if (archives.has(path)) {
        read.packs.push({ path, kind: 'archive' });
        read.items.push({ path });
        loose += 1;
      } else read.leftOut.push(path);
    }
  } finally {
    setImporting(null);
  }
  // Un dossier déposé seul devient le projet : son contenu à la racine, son nom pour titre.
  if (!loose && read.folders.length === 1 && !read.items.some(item => item.packFolder)) {
    const [tree] = read.folders;
    read.name = tree.name || t('import:names.folder.fallback');
    for (const item of read.items) item.nodes = tree.children;
  }
  return read;
}

function leftOutNotice({ leftOut, skippedVideos }) {
  const videos = skippedVideos > 0 && { key: 'import:folder.import.videosSkipped', params: { count: skippedVideos } };
  if (!leftOut.length) {
    return videos && { kind: 'operation', severity: 'warning', title: { key: 'import:folder.import.title' }, message: videos };
  }
  const names = leftOut.slice(0, NAMED_LEFT_OUT).map(basename).join(', ');
  const count = leftOut.length - NAMED_LEFT_OUT;
  const files = { parts: [
    { key: 'home:modeSelector.drop.leftOut', params: { names } },
    ...(count > 0 ? [{ key: 'home:modeSelector.drop.leftOutMore', params: { count } }] : []),
  ], separator: ' ' };
  return { kind: 'operation', severity: 'warning',
    title: { key: 'home:modeSelector.drop.leftOutTitle' },
    message: videos ? { parts: [files, videos], separator: '\n\n' } : files,
  };
}

function askEditor(ask, { sounds, images, folders }) {
  const single = sounds.length === 1 && images.length <= 1 && !folders.length;
  return ask({
    get title() { return t('import:edit.editorChoice.title'); },
    get message() {
      if (!sounds.length) return translateHome('home:modeSelector.drop.imagesChoice');
      const choice = single ? translateHome('home:modeSelector.drop.soundChoice') : translateHome('home:modeSelector.drop.soundsChoice');
      if (!images.length) return choice;
      const media = single ? translateHome('home:modeSelector.drop.soundWithImage') : translateHome('home:modeSelector.drop.soundsWithImages');
      return [choice, media].join('\n\n');
    },
    variant: 'info',
    cancelValue: null,
    actions: [
      { value: 'pack', get label() { return t('import:edit.menuEditor.action'); }, kind: 'primary', autoFocus: true },
      { value: 'advanced', get label() { return t('import:edit.graphEditor.action'); }, kind: 'secondary' },
      ...(single ? [{ value: 'simple', get label() { return t('import:edit.simpleEditor.action'); }, kind: 'secondary' }] : []),
      { value: null, get label() { return t('common:dialog.cancel.label'); }, kind: 'ghost' },
    ],
  });
}

/** Dépôt sur l'accueil, ou fichiers choisis depuis sa carte. */
export async function routeHomeDrop(paths, kinds, home, notify) {
  if (paths.some(path => isProject(path, kinds))) {
    if (paths.length > 1) return notify({ key: 'home:modeSelector.drop.projectAlone' });
    return home.openProjectFromPath(paths[0]);
  }
  const read = await readHomeDrop(paths, kinds, home.setImporting);
  if (!home.current()) return;
  const { sounds, images, packs } = read;
  const notice = leftOutNotice(read);
  if (!sounds.length && !images.length && !packs.length) {
    if (read.skippedVideos) return notify(notice);
    return notify({ key: paths.some(isHeicPath) ? 'media:drop.image.heic' : 'home:modeSelector.drop.accepted' });
  }
  if (packs.length === 1 && !sounds.length && !images.length) {
    return home.editPack(notice ? { ...packs[0], notice } : packs[0]);
  }
  // Seul l'éditeur par menus réunit des packs : il n'y a alors rien à demander.
  const editor = packs.length ? 'pack' : await askEditor(home.ask, read);
  if (!editor || !home.current()) return;
  if (editor === 'pack' && home.isTooDeep(read.items.flatMap(item => item.nodes ?? []))) return;
  if (!await home.confirm() || !home.current()) return;
  if (await home.land(editor, read) && notice) notify(notice);
}
