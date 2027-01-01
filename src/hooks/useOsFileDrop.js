import { translateImport as t } from '../i18n/importPresentation.js';
import { useEffect, useRef, useState } from 'react';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { selectedMediaMenuId } from '../store/mediaToolSurface';
import { classifyOsDroppedFiles } from '../store/projectHelpers';
import { logger } from '../utils/logger';
import { releaseTauriListener } from '../utils/tauriListener';
import { isTauriRuntime } from '../utils/tauriRuntime';
import { importDropIntoMediaLibrary } from './mediaLibraryImport';
import { isHeicPath } from '../utils/mediaFormats.js';
import { dropElementAt, inModal } from '../utils/osDropTarget.js';
import { translateHome } from '../i18n/homePresentation.js';
import { readPathKinds } from '../utils/packFolder';
import { describeHomeDrag, isHomeDragReadable, routeHomeDrop } from './homeDrop.js';
import { pickHomeFiles } from './useFileDialog';

const MEDIA_DROP = 'media-drop';
const DISABLED = '[disabled], [inert], [aria-disabled="true"], [data-locked="true"]';

function targetAt(point) {
  const el = dropElementAt(point);
  if (!el) return {};
  const field = el.closest('[data-drop-kind]');
  if (field?.dataset.dropKind) return field.closest(DISABLED) ? {} : { target: field };
  const zone = el.closest('[data-os-drop-zone]')?.dataset.osDropZone;
  // Le conteneur de l'arbre porte aussi l'id root pour le collage depuis Médias.
  const target = zone === 'treepanel' ? el.closest('[data-tree-node-id][data-media-node-id]') : null;
  return { el, zone, target };
}

async function dropMedia(paths, target, treeNodeId, captureImport, importTree, notify) {
  let request;
  // React peut réutiliser le même élément pour une autre histoire ou un autre Écran.
  const identity = JSON.stringify(target?.dataset);
  const isCurrent = () => (!request || request.isCurrent()) && (!target ||
    (target.isConnected && !target.closest(DISABLED) && JSON.stringify(target.dataset) === identity));
  // L'avis d'un import partiel porte « Réessayer » : un dépôt réussi ne doit pas l'effacer.
  notify(current => (current?.action ? current : null));
  try {
    request = captureImport?.();
    const kinds = await readPathKinds(paths);
    if (!isCurrent()) return;
    const files = classifyOsDroppedFiles(paths.filter(path => kinds?.get(path) !== 'other'), kinds);
    const kind = target?.dataset.dropKind;
    if (kind) {
      const accepted = kind === 'image' ? files.images : files.audio;
      if (paths.length !== 1 || !accepted.length) {
        if (kind !== 'image') return notify({ key: 'media:drop.audio.single' });
        return notify({ key: paths.some(isHeicPath) ? 'media:drop.image.heic' : 'media:drop.image.single' });
      }
      target.dispatchEvent(new CustomEvent(MEDIA_DROP, { detail: { kind, path: paths[0], isCurrent } }));
      return;
    }
    const relevant = treePaths(paths, files);
    if (relevant.length) {
      if (files.images.length) notify({ key: 'media:drop.tree.skipped' });
      return importTree(relevant, files.folders, treeNodeId);
    }
    if (!files.images.length) {
      return notify({ key: paths.some(isHeicPath) ? 'media:drop.image.heic' : 'media:drop.tree.accepted' });
    }
    if (!target || paths.length !== 1) return notify({ key: 'media:drop.tree.image' });
    const { mediaNodeId: nodeId, mediaNodeType: nodeType } = target.dataset;
    target.dispatchEvent(new CustomEvent(MEDIA_DROP, {
      bubbles: true, detail: { nodeId, nodeType, path: paths[0], kind: 'image' },
    }));
  } catch (error) {
    if (error?.code === 'MEDIA_OUTPUT_PROJECT_LOCKED') return notify({ key: 'media:output.project.locked' });
    throw error;
  } finally {
    request?.release();
  }
}

function treePaths(paths, { audio, archives, folders }) {
  const wanted = new Set([...audio, ...archives, ...folders]);
  return paths.filter((path) => wanted.has(path));
}

export function useOsFileDrop({
  projectIndex,
  homeDrop,
  dispatchFiles,
  captureImport = null,
  maybeCopyToProject,
  copyGeneratedMediaToProject,
  extractAudioEmbeddedImage,
  addPathsToMediaLibrary,
  onMediaPanelDrop = null,
  setImporting,
  setActiveDropZone,
  getImportDisplayName,
  setImportNotice = null,
}) {
  const osDropScaleFactorRef = useRef(typeof window !== 'undefined' ? (window.devicePixelRatio || 1) : 1);
  const osFileDropHandlerRef = useRef(null);
  const activeDropZoneRef = useRef(null);
  const homeBusy = useRef(false);
  const homeRef = useRef(null);
  homeRef.current = homeDrop;

  // Annonce du dépôt pendant le glisser, posée une seule fois par glisser pour ne pas clignoter.
  const [homeDrag, setHomeDrag] = useState(null);
  const dragToken = useRef(null);
  const hover = useRef(null);
  const dragFiles = useRef(null);

  async function importTree(relevant, folders, targetId) {
    if (!relevant.length) return;
    setImporting({ name: getImportDisplayName(relevant[0]), index: 0, total: relevant.length, get phase() { return t('import:media.preparation.progress'); } });
    try {
      const menuId = folders.length ? selectedMediaMenuId(projectIndex, targetId) : null;
      if (menuId) await dispatchFiles(null, relevant, null, { folders, folderMenuId: menuId });
      else await dispatchFiles(null, relevant, null, { folders });
    } finally {
      setImporting(null);
    }
  }

  async function announceHomeDrag(paths) {
    const token = {};
    dragToken.current = token;
    setHomeDrag(null);
    if (!homeDrop || !paths?.length) return;
    const kinds = isHomeDragReadable(paths) ? null : await readPathKinds(paths);
    if (dragToken.current === token) setHomeDrag(describeHomeDrag(paths, kinds));
  }

  function endHomeDrag() {
    dragToken.current = null;
    setHomeDrag(null);
  }

  // Dépôt et carte « choisir » suivent ce même chemin, un seul à la fois.
  async function openHomeFiles(el, readPaths) {
    if (homeBusy.current || !homeRef.current) return;
    homeBusy.current = true;
    setImportNotice(null);
    try {
      const paths = await readPaths();
      const home = homeRef.current;
      if (!paths.length || !home) return;
      const current = () => el.isConnected && !!homeRef.current;
      await routeHomeDrop(paths, await readPathKinds(paths), { ...home, current, setImporting }, setImportNotice);
    } catch (error) {
      homeRef.current?.showErrorDialog({ get title() { return translateHome('home:project.creation.title'); }, message: error });
    } finally {
      homeBusy.current = false;
    }
  }

  function setDropZone(zone, target = null) {
    if (hover.current !== target) {
      hover.current?.classList.remove('is-drop-over');
      target?.classList.add('is-drop-over');
      hover.current = target;
    }
    const normalizedZone = zone || null;
    if (activeDropZoneRef.current === normalizedZone) return;
    activeDropZoneRef.current = normalizedZone;
    logger.info('os-drop:zone', { zone: normalizedZone });
    setActiveDropZone(normalizedZone);
  }

  osFileDropHandlerRef.current = async ({ type, paths, position }) => {
    const cssPosition = position
      ? {
          x: position.x / (osDropScaleFactorRef.current || 1),
          y: position.y / (osDropScaleFactorRef.current || 1),
        }
      : null;
    if ((type === 'enter' || type === 'over') && position) {
      // Seul enter donne les chemins. L'extension suffit pour le survol.
      if (type === 'enter') {
        dragFiles.current = paths?.length === 1 ? classifyOsDroppedFiles(paths) : {};
        void announceHomeDrag(paths);
      }
      const { zone, target } = targetAt(cssPosition);
      const files = dragFiles.current;
      const image = files?.images?.length;
      const compatible = !files || (target?.dataset.dropKind === 'audio' ? files.audio?.length : image);
      setDropZone((zone === 'home' && (!homeDrop || homeBusy.current)) || (zone === 'treepanel' && image) ? null : zone,
        compatible ? target : null);
      return;
    }
    dragFiles.current = null;
    endHomeDrag();
    if (type === 'cancel' || type === 'leave') {
      setDropZone(null);
      return;
    }
    if (type === 'drop') {
      setDropZone(null);
      if (!paths?.length || !cssPosition) return;
      const { el, zone, target } = targetAt(cssPosition);
      if (homeBusy.current) return;
      if (target || zone === 'treepanel') {
        const treeNodeId = el?.closest('[data-tree-node-id]')?.dataset.treeNodeId;
        return dropMedia(paths, target, treeNodeId, captureImport, importTree, setImportNotice);
      }
      if (!zone) return;
      if (zone === 'home') return openHomeFiles(el, () => paths);
      // Le type réel vient du moteur : un dossier nommé `x.mp3` n'est pas de l'audio.
      const kinds = await readPathKinds(paths);
      const files = classifyOsDroppedFiles(paths, kinds);
      if (zone === 'mediaexplorer') {
        const { audio, images, archives, folders } = files;
        await importDropIntoMediaLibrary({
          audio, images, archives, folders,
          unsupportedMessage: paths.some(isHeicPath) ? { key: 'media:drop.image.heic' } : null,
          captureImport,
          maybeCopyToProject,
          copyGeneratedMediaToProject,
          extractAudioEmbeddedImage,
          // L'atelier audio s'ouvre dans le panneau Médias : un dépôt sur sa fenêtre ne change pas la liste derrière.
          addPathsToMediaLibrary: (added) => {
            addPathsToMediaLibrary(added);
            if (!inModal(el)) onMediaPanelDrop?.(added);
          },
          setImporting,
          getImportDisplayName,
          setImportNotice,
          onFailure: (error) => logger.error('media-library:drop-import-error', error),
        });
      }
    }
  };

  useEffect(() => {
    if (!isTauriRuntime()) return undefined;
    let unlisten;
    let cancelled = false;
    const win = getCurrentWindow();
    // Un écouteur resté branché traiterait chaque dépôt une fois de plus.
    const releaseListener = (fn) => releaseTauriListener(fn, {
      onError: (error) => logger.warn('os-drop:unlisten-error', error),
    });
    const readScale = () => win.scaleFactor()
      .then((factor) => {
        if (!cancelled && Number.isFinite(factor) && factor > 0) {
          osDropScaleFactorRef.current = factor;
        }
      })
      .catch(() => {});
    void readScale();
    win.onDragDropEvent((event) => {
      // La fenêtre a pu changer d'écran depuis le dernier glisser.
      if (event.payload.type === 'enter') void readScale();
      return osFileDropHandlerRef.current(event.payload);
    })
      .then((fn) => {
        if (cancelled) releaseListener(fn);
        else unlisten = fn;
      })
      .catch((error) => logger.error('os-drop:listen-error', error));
    return () => {
      cancelled = true;
      releaseListener(unlisten);
      setDropZone(null);
    };
  }, []);

  return { drag: homeDrag, pick: (el) => openHomeFiles(el, pickHomeFiles) };
}
