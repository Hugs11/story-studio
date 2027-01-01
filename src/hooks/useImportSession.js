import { youtubeChapterPlan } from './youtubeChapterPlan.js';
import { IMPORT_IMAGE_MODE } from '../store/mediaSubscriptions.js';
import { getIntlLocale } from '../i18n/language.js';
import { IMPORT_BATCH_OUTCOME, retryPlacement, summarizeImportBatch } from '../store/importBatchResult.js';
import { translateImport as t, importPresentationError } from '../i18n/importPresentation.js';
import { presentUserMessage } from '../i18n/userMessage.js';
import { beginProjectMediaOutput, withProjectMediaOutput } from '../store/projectMediaOutput';
import { collectMediaLibrary } from '../store/mediaLibrary.js';
import { recordPictogramUse } from '../pictograms/preferences.js';
import { importEpisodeId } from '../pictograms/importChoices.js';
import { useCallback, useRef } from 'react';
import { invoke } from '@tauri-apps/api/core';
import {
  getExtractedZipsDir,
  getWorkspaceDir,
} from '../store/projectIO';
import {
  sanitizeImportedEntries,
  normalizeImportedTitle,
  sanitizeImportedName,
} from '../store/importedNames.js';
import { preferredPackTitle } from '../store/importedPackMetadata.js';
import {
  appendEntries,
  buildProjectIndex,
  validateMenuDepthPlacement,
  MENU_DEPTH_LIMIT_REACHED_REF,
  MENU_DEPTH_LIMIT_TITLE_REF,
  findEntryById,
  validateMenuHeightPlacement,
} from '../store/projectModel';
import { buildProjectAfterZipUnpack, getUnpackedPackDetails, isBlankProjectForZipPromotion } from '../store/unpackProject';
import { authoringWorkspaceMode } from '../store/projectWorkState';
import {
  MEDIA_LANDING_LIBRARY,
  mediaToolLanding,
  planProducedMediaLanding,
  selectedMediaMenuId,
} from '../store/mediaToolSurface';
import { KEYS, read as readSetting } from '../store/persistentSettings';
import { pickFolder, pickMultipleAudioOrZip, pickMultipleMediaFiles } from './useFileDialog';
import { importFilesToMediaLibrary, reportMediaLibraryImportFailure as reportSharedMediaLibraryImportFailure } from './mediaLibraryImport';
import { basename, pathKey } from '../utils/fileUtils';
import { keepFolderPackInProject } from '../utils/packFolder';
import { logger } from '../utils/logger';
import { errorMessage, isYoutubeBlocked, youtubeErrorCode } from '../utils/youtubeErrors.js';
import { isFreeEditorRefusal } from '../components/EditPack/importErrorPresentation';
import { HISTORY_TYPE, historyAction } from '../store/historyActions.js';

// Only labels restored from the pack are normalized. Recipe names are author data.
function sanitizeRestoredPackNames(entries, restoredIds = []) {
  const ids = new Set(restoredIds);
  function visit(entry, nameId = entry.id) {
    return {
      ...entry,
      ...(ids.has(nameId) ? { name: normalizeImportedTitle(entry.name) } : {}),
      ...(entry.children ? { children: entry.children.map(child => visit(child)) } : {}),
      ...(entry.afterPlaybackSequence ? { afterPlaybackSequence: entry.afterPlaybackSequence.map(step => visit(step, `${entry.id}/${step.id}`)) } : {}),
      ...(entry.afterPlaybackHomeStep ? { afterPlaybackHomeStep: visit(entry.afterPlaybackHomeStep, `${entry.id}/${entry.afterPlaybackHomeStep.id}`) } : {}),
    };
  }
  return entries.map(entry => visit(entry));
}

/**
 * Construit le projet résultant d'une extraction de ZIP à partir du résultat
 * Rust (`unpack_zip_to_entries`). Pur (aucune I/O, aucun store) : applique la
 * promotion en pack, les avertissements de transitions, autoNext et night-mode.
 * Réutilisé par l'extraction manuelle (`handleUnpackZip`) et par l'entrée
 * « Modifier un pack » (session éphémère). Retourne `null` si le pack ne
 * contient aucune entrée.
 */
function projectFromUnpackResult({
  baseProject,
  menuId = null,
  itemId = null,
  zipPath = '',
  zipName = '',
  result = {},
  savedDuringUnpack = false,
}) {
  const rawEntries = result?.entries ?? [];
  const singleUntitledStory = rawEntries.length === 1 && rawEntries[0].type === 'story'
    && !String(rawEntries[0].name ?? '').trim();
  const promoting = isBlankProjectForZipPromotion(baseProject, menuId, { savedDuringUnpack });
  // Une histoire seule sans nom prend toujours le titre du pack ; la fiche du
  // catalogue n'y contribue que lorsque le pack devient le projet.
  const namingResult = promoting ? result : { ...result, catalogueMetadata: null };
  const entries = result?.recipeReopened ? sanitizeRestoredPackNames(rawEntries, result.restoredPackNameIds) : sanitizeImportedEntries(singleUntitledStory
    ? [{ ...rawEntries[0], name: getUnpackedPackDetails({ result: namingResult, zipPath, zipName }).packMetadata.title }]
    : rawEntries);
  if (!entries.length) return null;

  const unpacked = buildProjectAfterZipUnpack({
    project: baseProject,
    menuId,
    itemId,
    entries,
    zipPath,
    zipName,
    result,
    savedDuringUnpack,
  });
  let nextProject = unpacked.project;
  const unresolvedTransitions = Array.isArray(result?.unresolvedTransitions)
    ? result.unresolvedTransitions.map((warning) => ({
        ...warning,
        sourceRootId: result?.rootId ?? null,
        sourceName: unpacked.packName,
      }))
    : [];
  nextProject = {
    ...nextProject,
    importWarnings: [
      ...(nextProject.importWarnings ?? []).filter((warning) => warning?.sourceRootId !== result?.rootId),
      ...unresolvedTransitions.map(({ userMessage: _userMessage, ...warning }) => warning),
    ],
  };
  if (unpacked.promoted && !result?.recipeReopened && result?.autoNext) {
    nextProject = {
      ...nextProject,
      globalOptions: { ...nextProject.globalOptions, autoNext: true, nightMode: false },
    };
  }
  // Le message de fin partagé est repris même sans mode nuit : l'original le
  // joue après chaque histoire. `nightMode` reste ce que le pack déclare.
  // Ce drapeau reste utile quand toutes les histoires ont une fin personnelle
  // et qu'aucun écran ne joue le son global.
  // Réglage global : il n'est repris que lorsque le pack devient le projet
  // (promotion d'un projet vierge). Extrait dans un parent non vierge, il
  // s'appliquerait aussi aux histoires du parent, qui n'en ont jamais eu.
  if (
    unpacked.promoted
    && !result?.recipeReopened
    && (result?.nightModeAudio || result?.nightMode)
    && !result?.autoNext
    && !nextProject.globalOptions?.nightMode
    && !nextProject.nightModeAudio
  ) {
    nextProject = {
      ...nextProject,
      nightModeAudio: result.nightModeAudio,
      nightModeReturn: result.nightModeReturn ?? null,
      nightModeHomeReturn: result.nightModeHomeReturn ?? null,
      globalOptions: {
        ...nextProject.globalOptions,
        nightMode: !!result.nightMode,
        endMessageAutoplay: typeof result?.endMessageAutoplay === 'boolean'
          ? result.endMessageAutoplay
          : true,
      },
    };
  }
  return {
    project: nextProject,
    packName: unpacked.packName,
    promoted: unpacked.promoted,
    recipeReopened: !!result?.recipeReopened,
    autoNextNotAdopted: !!result?.autoNext && !unpacked.promoted,
    unresolvedTransitions,
    advancedTransitionsDetected: !!result?.advancedTransitionsDetected,
  };
}

export function useImportSession({
  store,
  projectIndex,
  maybeCopyToProject,
  copyGeneratedMediaToProject,
  extractAudioEmbeddedImage,
  setImporting,
  setUnpacking,
  setImportNotice,
  addPathsToMediaLibrary,
  persistProjectSnapshot,
  workspaceDirRef,
  mediaStorageRef = null,
  sessionModeRef = null,
  mediaLibraryPathsRef = null,
  showErrorDialog,
  getImportDisplayName,
  isImportedPackPath,
  onImportedPackPromoted,
}) {
  const activeImports = useRef(new Set());
  const captureImport = useCallback(() => {
    const project = store.readProject?.() ?? store.project;
    const epoch = store.workEpochRef?.current;
    const mediaStorage = {
      ...(mediaStorageRef?.current ?? {}), root: workspaceDirRef?.current ?? '',
      storage: project.storage, ephemeral: sessionModeRef?.current !== 'project',
      // Lue ici : juste après l'ouverture d'un projet neuf, le contexte du dernier rendu garde celle d'avant.
      projectEpoch: epoch,
    };
    const mediaOutput = mediaStorage.root ? beginProjectMediaOutput(mediaStorage) : null;
    const token = {};
    activeImports.current.add(token);
    return {
      folderFailures: [],
      copies: { mediaStorage, mediaOutput },
      isCurrent: () => (epoch == null || store.workEpochRef.current === epoch)
        && workspaceDirRef?.current === mediaStorage.root
        && (sessionModeRef?.current !== 'project') === mediaStorage.ephemeral,
      release: () => {
        if (activeImports.current.delete(token)) mediaOutput?.release();
      },
    };
  }, [mediaStorageRef, sessionModeRef, store, workspaceDirRef]);

  // Un pack ajouté à l'arbre : titre, couverture et identité lus dans l'archive, ou refus nommé.
  const addPack = useCallback(async (menuId, file, request, progress, archivePath = null) => {
    let zipTitle = null;
    let zipCoverImage = null;
    let zipCoverAudio = null;
    let zipIdentity = {};
    try {
      setImporting({
        ...progress,
        get phase() { return t('import:pack.metadata.progress'); },
      });
      const json = await invoke('load_pack_zip', { zipPath: file });
      const data = JSON.parse(json);
      zipTitle = preferredPackTitle(data.title);
      const sq = (data.stageNodes || []).find(n => n.squareOne === true);
      zipCoverImage = sq?.image || null;
      zipCoverAudio = sq?.audio || null;
      zipIdentity = { packUuid: sq?.uuid || data.uuid || '', officialProvenance: data.officialProvenance ?? 'unknown', ...(data.officialOriginUuid ? { officialOriginUuid: data.officialOriginUuid } : {}) };
    } catch (e) {
      if (!request.isCurrent()) return;
      const presented = presentUserMessage(e);
      const failure = {
        get title() {
          return presented.code === 'IMPORT_BUNDLE_SELECTION_REQUIRED'
            ? t('import:bundle.archive.title') : t('import:pack.invalid.title');
        },
        get message() {
          const reason = presented.code ? presentUserMessage(e).message : t('import:pack.invalid.message');
          return archivePath ? t('import:media.batch.item.failedReason', { title: archivePath, reason }) : reason;
        },
        technicalDetail: [file, presented.technicalDetail].filter(Boolean).join('\n'),
      };
      if (archivePath) request.folderFailures.push(failure);
      else showErrorDialog(failure);
      return;
    }
    if (!request.isCurrent()) return;
    store.addZip(menuId, file, zipTitle, zipCoverImage, zipCoverAudio, zipIdentity);
  }, [setImporting, showErrorDialog, store]);

  function reportFolderFailures({ folderFailures, isCurrent }) {
    if (!folderFailures.length || !isCurrent()) return;
    if (folderFailures.length === 1) return showErrorDialog(folderFailures[0]);
    showErrorDialog({
      get title() { return t('import:folder.import.title'); },
      get message() { return folderFailures.map(failure => failure.message).join('\n\n'); },
      technicalDetail: folderFailures.map(failure => failure.technicalDetail).filter(Boolean).join('\n\n'),
    });
  }

  // `folders` : chemins de `files` qui sont des dossiers (type réel lu par le moteur).
  // Un dossier de pack vaut une archive : converti par le lecteur unique, puis
  // rangé avec les fichiers importés (le cache applicatif est purgé après un
  // jour) et traité comme le `.zip` qu'il est devenu.
  const dispatchFiles = useCallback(async (menuId, files, capturedRequest = null, { folders = null, folderMenuId = menuId } = {}) => {
    const request = capturedRequest ?? captureImport();
    const folderSet = new Set(folders ?? []);
    try {
      for (let index = 0; index < files.length; index += 1) {
        const f = files[index];
        const displayName = getImportDisplayName(f);
        setImporting({
          name: displayName,
          index: index + 1,
          total: files.length,
          get phase() {
            if (folderSet.has(f)) return t('import:folder.analysis.progress');
            return isImportedPackPath(f) ? t('import:pack.analysis.progress') : t('import:audio.import.progress');
          },
        });

        let file;
        if (folderSet.has(f)) {
          try {
            file = await keepFolderPackInProject(f, (staged) => copyGeneratedMediaToProject(staged, request.copies), {
              isCurrent: request.isCurrent,
              workspaceDir: request.copies.mediaStorage.root,
            });
            if (!file) break;
          } catch (e) {
            if (!request.isCurrent()) break;
            if (e?.code === 'IMPORT_EXTRACTED_LUNII_PACK_MISSING' && store.project.projectType === 'pack') {
              await importFolderAt(f, folderMenuId, request);
              if (!request.isCurrent()) break;
            } else {
              request.folderFailures.push({
                get title() { return t('import:folder.import.title'); },
                get message() {
                  return t('import:folder.pack.invalid.message', { path: f, reason: presentUserMessage(e).message });
                },
                technicalDetail: presentUserMessage(e).technicalDetail,
              });
            }
            continue;
          }
        } else {
          file = await maybeCopyToProject(f, request.copies);
        }
        if (isImportedPackPath(file)) {
          await addPack(menuId, file, request, { name: displayName, index: index + 1, total: files.length });
          if (!request.isCurrent()) break;
        } else {
          setImporting({
            name: displayName,
            index: index + 1,
            total: files.length,
            get phase() { return t('import:audio.analysis.progress'); },
          });
          const embeddedImage = await extractAudioEmbeddedImage(file, request.copies);
          if (!request.isCurrent()) break;
          const storyId = store.addStory(menuId, file);
          if (embeddedImage && storyId) store.updateItem(storyId, { itemImage: embeddedImage });
        }
      }
      reportFolderFailures(request);
    } finally { request.release(); }
  }, [addPack, captureImport, copyGeneratedMediaToProject, extractAudioEmbeddedImage, getImportDisplayName, isImportedPackPath, maybeCopyToProject, projectIndex, setImporting, setImportNotice, showErrorDialog, store]);

  const handleAddStory = useCallback(async () => {
    const request = captureImport();
    try {
      const files = await pickMultipleAudioOrZip();
      if (files.length === 0) return;
      logger.info(`import:pick-root count=${files.length}`);
      setImporting({
        name: getImportDisplayName(files[0]),
        index: 0,
        total: files.length,
        get phase() { return t('import:media.preparation.progress'); },
      });
      try {
        await dispatchFiles(null, files, request);
      } finally {
        setImporting(null);
      }
    } finally { request.release(); }
  }, [captureImport, dispatchFiles, getImportDisplayName, setImporting]);

  const handleAddStoryToMenu = useCallback(async (menuId) => {
    const request = captureImport();
    try {
      const files = await pickMultipleAudioOrZip();
      if (files.length === 0) return;
      setImporting({
        name: getImportDisplayName(files[0]),
        index: 0,
        total: files.length,
        get phase() { return t('import:media.preparation.progress'); },
      });
      try {
        await dispatchFiles(menuId ?? null, files, request);
      } finally {
        setImporting(null);
      }
    } finally { request.release(); }
  }, [captureImport, dispatchFiles, getImportDisplayName, setImporting]);

  function countFolderFiles(node) {
    if (node.type === 'folder') return (node.children ?? []).reduce((s, c) => s + countFolderFiles(c), 0);
    return 1;
  }

  function getImportFolderMenuHeight(node) {
    if (!node || typeof node !== 'object') return 0;
    const stack = [{ node, parentHeight: 0 }];
    let height = 0;
    while (stack.length > 0) {
      const current = stack.pop();
      const isFolder = current.node?.type === 'folder';
      const currentHeight = current.parentHeight + (isFolder ? 1 : 0);
      height = Math.max(height, currentHeight);
      if (!isFolder) continue;
      for (const child of current.node.children ?? []) {
        stack.push({ node: child, parentHeight: currentHeight });
      }
    }
    return height;
  }

  async function processFolderNode(node, parentMenuId, counter, total, request) {
    if (!request.isCurrent()) return;
    if (node.type === 'folder') {
      const menuId = store.addMenu(parentMenuId);
      if (!menuId) throw importPresentationError(MENU_DEPTH_LIMIT_REACHED_REF, {}, { code: 'VALIDATION_MENU_DEPTH_LIMIT' });
      store.updateMenu(menuId, { name: node.name });
      for (const child of (node.children ?? [])) {
        await processFolderNode(child, menuId, counter, total, request);
      }
    } else if (node.type === 'audio') {
      counter.value += 1;
      setImporting({ name: node.name, index: counter.value, total, get phase() { return t('import:audio.import.progress'); } });
      const copiedPath = await maybeCopyToProject(node.path, request.copies);
      const embeddedImage = await extractAudioEmbeddedImage(copiedPath, request.copies);
      if (!request.isCurrent()) return;
      const storyId = store.addStory(parentMenuId, copiedPath);
      if (embeddedImage) store.updateItem(storyId, { itemImage: embeddedImage });
    } else if (node.type === 'zip') {
      counter.value += 1;
      setImporting({ name: node.name, index: counter.value, total, get phase() { return t('import:archive.import.progress'); } });
      const copiedPath = await maybeCopyToProject(node.path, request.copies);
      if (!request.isCurrent()) return;
      await addPack(parentMenuId, copiedPath, request, { name: node.name, index: counter.value, total }, node.path);
    }
  }

  // Avis affiché si ces dossiers dépassent la profondeur permise sous `targetMenuId`.
  function isFolderTooDeep(nodes, project, targetMenuId = null, index = null) {
    const height = Math.max(0, ...nodes.map(getImportFolderMenuHeight));
    if (validateMenuHeightPlacement(project, targetMenuId, height, index).allowed) return false;
    setImportNotice({ kind: 'operation', severity: 'warning',
      title: MENU_DEPTH_LIMIT_TITLE_REF,
      message: MENU_DEPTH_LIMIT_REACHED_REF,
    });
    return true;
  }

  // Dossier déposé sur l'accueil, déjà lu : ses nœuds arrivent à la racine du projet neuf.
  async function importFolderNodes(nodes) {
    const request = captureImport();
    const total = nodes.reduce((sum, node) => sum + countFolderFiles(node), 0);
    const counter = { value: 0 };
    try {
      for (const node of nodes) await processFolderNode(node, null, counter, total, request);
      reportFolderFailures(request);
    } finally {
      setImporting(null);
      request.release();
    }
  }

  // Un dossier de photos contient souvent des vidéos : elles ne sont pas ajoutées d'office, mais on le dit.
  function videosLeftOut(count) {
    return t('import:folder.import.videosSkipped', { count });
  }

  async function handleImportFolder(targetMenuId = null) {
    const request = captureImport();
    try {
      const folderPath = await pickFolder();
      if (folderPath && request.isCurrent()) await importFolderAt(folderPath, targetMenuId, request);
      reportFolderFailures(request);
    } finally { request.release(); }
  }

  async function importFolderAt(folderPath, targetMenuId, request) {
    logger.info(`import-folder:start path='${folderPath}' targetMenuId=${targetMenuId ?? 'root'}`);
    let tree;
    try {
      tree = await invoke('scan_import_folder', { folderPath, proposedFolderName: t('import:names.folder.fallback') });
    } catch (e) {
      if (!request.isCurrent()) return;
      logger.error(`import-folder:scan-error path='${folderPath}' error=${presentUserMessage(e).message}`);
      showErrorDialog({
        get title() { return t('import:folder.import.title'); },
        message: { userMessage: e, prefix: { key: 'import:folder.read.prefix' }, suffix: `` },
      });
      return;
    }
    if (!request.isCurrent()) return;
    const total = countFolderFiles(tree);
    if (total === 0) {
      logger.warn(`import-folder:empty path='${folderPath}'`);
      setImportNotice({ kind: 'operation', severity: 'warning',
        get title() { return t('import:folder.import.title'); },
        get message() { return tree.skippedVideos ? videosLeftOut(tree.skippedVideos) : t('import:folder.import.empty'); },
        variant: 'info',
      });
      return;
    }
    if (isFolderTooDeep([tree], store.project, targetMenuId, projectIndex)) return;
    logger.info(`import-folder:found count=${total}`);
    setImporting({ name: tree.name, index: 0, total, get phase() { return t('import:folder.analysis.progress'); } });
    try {
      await processFolderNode(tree, targetMenuId, { value: 0 }, total, request);
    } finally {
      setImporting(null);
    }
    if (tree.skippedVideos && request.isCurrent()) {
      setImportNotice({ kind: 'operation', severity: 'warning',
        get title() { return t('import:folder.import.title'); },
        get message() { return videosLeftOut(tree.skippedVideos); },
        variant: 'info',
      });
    }
  }

  async function handleUnpackZip(itemId) {
    const zipItem = projectIndex.entryById.get(itemId) ?? null;
    if (!zipItem?.zipPath) return;
    const menuId = projectIndex.parentMenuById.get(itemId) ?? null;

    // Persistance différée : extraire un ZIP n'impose JAMAIS d'enregistrer
    // le projet. En session éphémère (savePath == null) on extrait dans le workspace
    // de session et l'autosave écrit le snapshot de récupération. Forcer un save ici
    // déclenchait la promotion via handleSaveProject, donc le nettoyage du dossier
    // de session — ce qui supprimait le ZIP source avant même son
    // extraction (« Archive introuvable »).
    const baseProject = store.readProject?.() ?? store.project;
    const workEpoch = store.workEpochRef?.current;
    const capturedStorage = { ...(mediaStorageRef?.current ?? {}), storage: baseProject.storage, ephemeral: sessionModeRef?.current !== 'project' };
    const savePath = store.savePath;
    const currentZipItem = findEntryById(baseProject, itemId) ?? zipItem;
    if (!currentZipItem?.zipPath) return;

    // Hors session, l'extraction va dans l'emplacement de travail, jamais à
    // côté du `.mbah`.
    const wsDir = workspaceDirRef.current || await getWorkspaceDir().catch(() => '');
    if (!wsDir) {
      setImportNotice({ kind: 'operation', severity: 'warning',
        get title() { return t('import:pack.extraction.title'); },
        get message() { return t('import:pack.workspace.missing'); },
      });
      return;
    }

    setUnpacking({ get name() { return currentZipItem.name || t('import:pack.zip.default'); } });
    try {
      const extractedDirName = sanitizeImportedName(currentZipItem.name || itemId, itemId).replace(/[/\\:*?"<>|]/g, '_');
      const destDir = `${getExtractedZipsDir(wsDir)}/${extractedDirName}`;
      const result = await withProjectMediaOutput({ ...capturedStorage, root: wsDir }, async (output) => invoke('unpack_zip_to_entries', {
        zipPath: currentZipItem.zipPath, destDir, proposedPackName: null,
        catalogueMetadata: isBlankProjectForZipPromotion(baseProject, menuId), ...await output.arguments(),
      }));
      if (workEpoch != null && store.workEpochRef.current !== workEpoch) return;
      const transformed = projectFromUnpackResult({
        baseProject,
        menuId,
        itemId,
        zipPath: currentZipItem.zipPath,
        zipName: currentZipItem.name,
        result,
        savedDuringUnpack: false,
      });
      if (!transformed) {
        setImportNotice({ kind: 'operation', severity: 'warning',
          get title() { return t('import:pack.extraction.title'); },
          get message() { return t('import:pack.entries.empty'); },
          variant: 'warning',
        });
        return;
      }
      const depthOutcome = store.setProjectWithDepthGuard(transformed.project, historyAction(HISTORY_TYPE.PACK_IMPORT));
      if (!depthOutcome.allowed) return;
      store.setSelectedId('root');
      // Extraire un pack qui promeut le projet vierge = importer un pack à modifier :
      // on marque la méta comme « à confirmer » pour que la génération force la modal
      // et propose de régénérer l'UUID (nouvelle révision), comme « Modifier un pack ».
      if (transformed.promoted) onImportedPackPromoted?.(transformed);
      // Projet déjà enregistré : autosave .mbah immédiat. Éphémère/non-enregistré :
      // pas de save forcé, le snapshot de session suit via l'autosave.
      if (savePath) {
        await persistProjectSnapshot(transformed.project, savePath);
      }
      const notices = [];
      if (transformed.advancedTransitionsDetected) {
        const firstWarning = transformed.unresolvedTransitions[0];
        notices.push(firstWarning
          ? { key: 'import:pack.transitions.example', params: { notice: { key: 'import:pack.transitions.notice' }, example: { importWarning: firstWarning } } }
          : { key: 'import:pack.transitions.notice' });
      }
      if (transformed.autoNextNotAdopted) {
        notices.push({ key: 'import:pack.autoNext.notice' });
      }
      if (notices.length) setImportNotice({ parts: notices, separator: '\n\n' });
    } catch (e) {
      if (isFreeEditorRefusal(e)) {
        setImportNotice({ kind: 'operation', severity: 'warning',
          get title() { return t('import:pack.extraction.title'); },
          get message() { return presentUserMessage(e).message; },
          technicalDetail: presentUserMessage(e).technicalDetail,
          variant: 'warning',
        });
        return;
      }
      const presented = presentUserMessage(e);
      showErrorDialog({
        technicalDetail: presented.technicalDetail,
        get title() { return e?.code === 'VALIDATION_MENU_DEPTH_LIMIT' ? MENU_DEPTH_LIMIT_TITLE_REF : t('import:pack.extraction.title'); },
        get message() { return e?.code === 'VALIDATION_MENU_DEPTH_LIMIT'
          ? { userMessage: e }
          : t('import:pack.extraction.message', { reason: presentUserMessage(e).message }); },
      });
    } finally {
      setUnpacking(null);
    }
  }

  // Extrait un pack dans un projet de session vierge (« Modifier un pack ») :
  // aucune sauvegarde forcée, l'écriture va dans le dossier de
  // session. Retourne le projet promu (ou `null` si aucune entrée). L'appelant
  // (App.jsx) gère le store et la persistance éphémère.
  async function unpackZipIntoBlankProject({
    zipPath,
    zipName,
    workspaceDir,
    baseProject,
    ephemeral = true,
  }) {
    const extractedDirName = sanitizeImportedName(zipName || zipPath, zipPath).replace(/[/\\:*?"<>|]/g, '_');
    const destDir = `${getExtractedZipsDir(workspaceDir)}/${extractedDirName}`;
    const result = await withProjectMediaOutput({ root: workspaceDir, storage: baseProject.storage, ephemeral }, async (output) => invoke('unpack_zip_to_entries', {
      zipPath, destDir, proposedPackName: null, catalogueMetadata: true, ...await output.arguments(),
    }));
    return projectFromUnpackResult({
      baseProject,
      menuId: null,
      itemId: null,
      zipPath,
      zipName,
      result,
      savedDuringUnpack: false,
    });
  }

  // Échec d'un import vers la médiathèque : canal partagé avec le dépôt de fichiers (mediaLibraryImport.js).
  function reportMediaLibraryImportFailure(error, request, title) {
    logger.error('media-library:import-error', error);
    reportSharedMediaLibraryImportFailure({ error, request, addPathsToMediaLibrary, setImportNotice, title });
    return request.isCurrent() ? error?.importedPaths : undefined;
  }

  // Les deux imports vers la médiathèque rendent les chemins ajoutés ; rien si le projet de départ n'est plus ouvert.
  async function handleImportMediaLibrary() {
    const request = captureImport();
    try {
      const files = await pickMultipleMediaFiles();
      if (files.length === 0) return;
      const total = files.length;
      setImporting({ name: basename(files[0]) || files[0], index: 0, total, get phase() { return t('import:media.preparation.progress'); } });
      try {
        const nextPaths = await importFilesToMediaLibrary({
          files,
          maybeCopyToProject: (path) => maybeCopyToProject(path, request.copies),
          copyGeneratedMediaToProject: (path) => copyGeneratedMediaToProject(path, request.copies),
          extractAudioEmbeddedImage: (path) => extractAudioEmbeddedImage(path, request.copies),
          setImporting,
          getImportDisplayName: (path) => basename(path) || path,
        });
        if (!request.isCurrent()) return;
        addPathsToMediaLibrary(nextPaths);
        return nextPaths;
      } catch (e) {
        return reportMediaLibraryImportFailure(e, request, () => t('import:media.files.failed.title'));
      } finally {
        setImporting(null);
      }
    } finally { request.release(); }
  }

  async function handleImportMediaLibraryFolder() {
    const request = captureImport();
    try {
      const folderPath = await pickFolder();
      if (!folderPath) return;
      try {
        const files = await invoke('list_folder_media_files', { folderPath });
        if (!files.length) {
          // Même avertissement que l'import d'un dossier dans l'éditeur.
          if (request.isCurrent()) setImportNotice({ kind: 'operation', severity: 'warning',
            get title() { return t('import:folder.import.title'); },
            get message() { return t('import:folder.import.empty'); },
          });
          return;
        }
        const total = files.length;
        const folderName = basename(folderPath) || folderPath;
        setImporting({ name: folderName, index: 0, total, get phase() { return t('import:folder.scan.progress'); } });
        const nextPaths = await importFilesToMediaLibrary({
          files,
          maybeCopyToProject: (path) => maybeCopyToProject(path, request.copies),
          copyGeneratedMediaToProject: (path) => copyGeneratedMediaToProject(path, request.copies),
          extractAudioEmbeddedImage: (path) => extractAudioEmbeddedImage(path, request.copies),
          setImporting,
          getImportDisplayName: (path) => basename(path) || path,
        });
        if (!request.isCurrent()) return;
        addPathsToMediaLibrary(nextPaths);
        return nextPaths;
      } catch (e) {
        return reportMediaLibraryImportFailure(e, request, () => t('import:folder.import.title'));
      } finally {
        setImporting(null);
      }
    } finally { request.release(); }
  }

  // Télécharge l'audio d'une entrée selon sa source et renvoie un chemin temp.
  // Podcast : flux direct (`download_podcast_media`). YouTube : via yt-dlp
  // (`download_youtube_audio`, qui garde la piste audio d’origine, sans réencodage).
  async function downloadEntryAudio(source, entry, displayName) {
    if (source === 'youtube') {
      const ytdlpPath = readSetting(KEYS.YTDLP_CUSTOM_PATH, { defaultValue: '' });
      return invoke('download_youtube_audio', {
        videoUrl: entry.audioUrl,
        fileName: displayName,
        ytdlpPath,
        audioLanguage: entry.audioLanguage || null,
      });
    }
    return invoke('download_podcast_media', { url: entry.audioUrl, fileName: displayName });
  }

  // PNG du dessin choisi pour un épisode, par la voie commune des pictogrammes : trouvé ou créé dans
  // le projet capturé par l'import. L'appelant doit rendre la prise (`release`) dans tous les cas :
  // un fichier créé et finalement sans usage est alors retiré.
  async function takePictogram(key, request) {
    const { appProjectPictogramFiles } = await import('../pictograms/appPictograms.js');
    const readPaths = () => collectMediaLibrary({
      project: store.readProject?.() ?? store.project, extraPaths: mediaLibraryPathsRef?.current ?? [],
    }).map((item) => item.path);
    const handle = await appProjectPictogramFiles().ensure({
      key, mediaStorage: request.copies.mediaStorage, knownPaths: readPaths(),
    });
    return {
      path: handle.path,
      release: (assigned) => handle.settle({
        assigned, isReferenced: (path) => readPaths().some((known) => pathKey(known) === pathKey(path)),
      }),
    };
  }

  async function copyChapterAudio(path, chapters, request) {
    const paths = await invoke('split_youtube_audio', { path, chapters });
    if (paths.length !== chapters.length) throw importPresentationError('rust:YOUTUBE_CHAPTER_SPLIT_FAILED');
    const parts = [];
    for (const part of paths) {
      if (!request.isCurrent()) break;
      parts.push(await copyGeneratedMediaToProject(part, request.copies));
    }
    return parts;
  }

  async function prepareChapterDrawings(chapters, packLanguage, request) {
    const drawings = [];
    let missed = false;
    try {
      const { appPictogramListSuggestions } = await import('../pictograms/appPictograms.js');
      const suggestions = await appPictogramListSuggestions({
        titles: chapters.map(c => c.title), packLanguage,
      }, getIntlLocale());
      for (const [index, { reliableKey }] of suggestions.entries()) {
        if (!request.isCurrent()) break;
        if (!reliableKey) continue;
        try {
          const drawing = await takePictogram(reliableKey, request);
          drawings.push({ index, key: reliableKey, drawing });
        } catch {
          missed = true;
        }
      }
    } catch {
      missed = true;
    }
    return { drawings, missed };
  }

  // Importe une liste d'entrées média (podcast ou YouTube) en histoires.
  // Source-agnostique : le funnel podcast, la modale podcast historique
  // et le funnel YouTube partagent ce gestionnaire. Les entrées exposent un
  // format commun (`title`, `audioUrl`, `imageUrl`) ; seul le téléchargement audio
  // diffère (`options.source`).
  // `options` :
  //   - `source` : 'podcast' (défaut) | 'youtube'.
  //   - `targetMenuId` : menu cible explicite (`null` = racine). Si absent, on
  //     déduit la cible de la sélection courante (comportement éditeur).
  //   - `onProgress` : reçoit la progression à la place de la modale globale
  //     `setImporting` (le funnel l'affiche dans son propre écran).
  //   - `landing` : point d'arrivée. Par défaut, celui de l'éditeur
  //     ouvert — l'arbre côté Libre, la bibliothèque côté graphe. Les funnels
  //     d'accueil créent une session de pack et retombent donc sur l'arbre
  //     sans avoir à le dire.
  //   - `pictogramKeys` : `Map` identifiant d'épisode → dessin à poser. Il remplace le
  //     téléchargement de la miniature et l'image intégrée ; si le PNG échoue, l'épisode reprend son
  //     image d'origine et le bilan le dit (`pictogramFallbacks`). Ignoré hors de l'arbre, et pour
  //     un identifiant absent ou présent deux fois dans le lot.
  //   - `ranks`, `entryIds` : relance des manquants. Rang de chaque épisode dans la sélection d'origine, et
  //     entrée créée à chaque rang, complétée ici : l'épisode récupéré reprend sa place entre ses voisins.
  // Retourne aussi les chemins réellement importés (audio et jaquette), pour
  // que la bibliothèque puisse révéler ces fichiers sans deviner leurs noms.
  // Un blocage YouTube interrompt le lot (`blocked`) : les vidéos restantes
  // (`notAttempted`) ne sont pas tentées, chaque requête prolongeant le blocage.
  async function handleImportMediaEpisodes(episodes, feed, options = {}) {
    if (!Array.isArray(episodes) || episodes.length === 0) {
      return {
        ...summarizeImportBatch([]), blocked: false, stopReason: null,
        firstError: null, firstErrorCode: null, importedPaths: [], importedEpisodeIds: [], pictogramFallbacks: 0,
      };
    }

    const {
      source = 'podcast',
      targetMenuId: explicitTargetMenuId,
      fixedDestination = explicitTargetMenuId !== undefined && !options.fromHome,
      onProgress = null,
      landing = mediaToolLanding(authoringWorkspaceMode(store.project)),
      pictogramKeys = null,
    } = options;
    const request = captureImport();
    const toLibrary = landing === MEDIA_LANDING_LIBRARY;
    const report = onProgress ?? setImporting;
    const isYoutube = source === 'youtube';

    // La cible d'arbre n'est déduite que lorsqu'il y a un arbre : sur un
    // document de graphe, la sélection courante désigne un Écran, qui n'est
    // pas un dossier et ne doit surtout pas en tenir lieu.
    let targetMenuId = null;
    if (!toLibrary) {
      if (explicitTargetMenuId !== undefined) {
        targetMenuId = explicitTargetMenuId;
      } else {
        targetMenuId = selectedMediaMenuId(projectIndex, store.selectedId);
      }
    }

    function isStorySlotOccupied() {
      if (toLibrary || targetMenuId) return false;
      const project = store.readProject?.() ?? store.project;
      return project.projectType === 'simple' && Boolean(project.rootEntries?.[0]?.audio);
    }

    const total = episodes.length;
    const { ranks, entryIds = Array(total).fill(null) } = options;
    const feedTitle = feed?.title || (isYoutube ? 'YouTube' : 'Podcast');
    const feedImage = feed?.imageUrl || null;
    logger.info(`import-media:start source=${source} count=${total} landing=${landing} target=${toLibrary ? 'library' : (targetMenuId ?? 'root')}`);
    report({ name: feedTitle, index: 0, total, get phase() { return t('import:media.preparation.progress'); } });

    const items = episodes.map((episode, index) => ({
      title: episode.title || (isYoutube
        ? t('import:names.video.numbered', { number: (ranks?.[index] ?? index) + 1 })
        : t('import:names.episode.numbered', { number: (ranks?.[index] ?? index) + 1 })),
      outcome: IMPORT_BATCH_OUTCOME.NOT_ATTEMPTED,
    }));
    let blocked = false;
    let stopReason = null;
    let firstError = null;
    let firstErrorCode = null;
    const importedPaths = [];
    const importedEpisodeIds = [];
    // Un projet simple n'a pas d'histoire créée par l'import : aucun dessin n'y est posé.
    const takesPictograms = Boolean(pictogramKeys?.size) && !toLibrary
      && (store.readProject?.() ?? store.project).projectType !== 'simple';
    const episodeIds = episodes.map(importEpisodeId);
    const pictogramKeyAt = (index) => {
      const id = episodeIds[index];
      return takesPictograms && id && episodeIds.indexOf(id) === episodeIds.lastIndexOf(id) ? pictogramKeys.get(id) ?? null : null;
    };
    const placedPictograms = [];
    let pictogramFallbacks = 0;
    try {
      for (let index = 0; index < episodes.length; index += 1) {
        if (!request.isCurrent()) break;
        if (isStorySlotOccupied()) {
          stopReason = importPresentationError('home:project.audio.alreadySet');
          break;
        }
        const episode = episodes[index];
        const item = items[index];
        const displayName = item.title;
        let pictogram = null;
        let pictogramPlaced = false;
        let drawings = [];
        try {
          report({ name: displayName, index: index + 1, total, get phase() { return isYoutube ? t('import:youtube.download.progress') : t('import:podcast.download.progress'); } });
          const tmpAudio = await downloadEntryAudio(source, episode, displayName);
          if (isStorySlotOccupied()) throw importPresentationError('home:project.audio.alreadySet');
          if (isYoutube && episode.selectedChapters?.length && !request.isCurrent()) {
            item.outcome = IMPORT_BATCH_OUTCOME.FAILED;
            break;
          }
          const project = store.readProject?.() ?? store.project;
          const chapters = isYoutube && project.projectType !== 'simple' && episode.selectedChapters?.length
            ? episode.selectedChapters : null;
          const atRoot = Boolean(chapters && options.fromHome && total === 1);
          const parts = chapters ? await copyChapterAudio(tmpAudio, chapters, request) : null;
          if (chapters && !request.isCurrent()) {
            item.outcome = IMPORT_BATCH_OUTCOME.FAILED;
            break;
          }
          const audio = chapters ? tmpAudio : await copyGeneratedMediaToProject(tmpAudio, request.copies);

          let itemImage = null;
          let pictogramMissed = false;
          const images = [];
          if (chapters && !toLibrary && options.imageMode === IMPORT_IMAGE_MODE.PICTOGRAMS && request.isCurrent()) {
            const prepared = await prepareChapterDrawings(chapters, project.packMetadata?.language, request);
            pictogramMissed = prepared.missed;
            drawings = prepared.drawings;
            for (const entry of drawings) images[entry.index] = entry.drawing.path;
          }
          const pictogramKey = atRoot ? null : pictogramKeyAt(index);
          if (pictogramKey && request.isCurrent()) {
            report({ name: displayName, index: index + 1, total, get phase() { return t('import:images.pictogram.progress'); } });
            try {
              pictogram = await takePictogram(pictogramKey, request);
              itemImage = pictogram.path;
            } catch (pictogramError) {
              pictogramMissed = true;
              logger.warn(`import-media:pictogram-error source=${source} name='${displayName}' key=${pictogramKey} error=${errorMessage(pictogramError)}`);
            }
          }
          const imageUrl = atRoot || itemImage ? null : episode.imageUrl || feedImage;
          if (imageUrl) {
            report({ name: displayName, index: index + 1, total, get phase() { return t('import:media.thumbnail.progress'); } });
            try {
              // download_podcast_media est un téléchargeur HTTP générique : il sert
              // aussi à récupérer les miniatures YouTube.
              const tmpImage = await invoke('download_podcast_media', { url: imageUrl, fileName: `${displayName}-vignette` });
              itemImage = await copyGeneratedMediaToProject(tmpImage, request.copies);
            } catch (imageError) {
              logger.warn(`import-media:cover-error source=${source} name='${displayName}' error=${imageError}`);
            }
          }
          if (!atRoot && !itemImage) {
            itemImage = await extractAudioEmbeddedImage(audio, request.copies);
          }

          if (!request.isCurrent()) {
            item.outcome = IMPORT_BATCH_OUTCOME.FAILED;
            break;
          }
          const rank = ranks?.[index] ?? index;
          const { menuId, anchor } = ranks && !toLibrary
            ? retryPlacement(buildProjectIndex(store.readProject()), entryIds, rank, targetMenuId, fixedDestination)
            : { menuId: targetMenuId };
          const plan = chapters ? youtubeChapterPlan({
            chapters, audio: parts, images, title: displayName, cover: itemImage, atRoot, toLibrary,
          }) : planProducedMediaLanding({
            landing,
            audioPath: audio,
            imagePath: itemImage,
            targetMenuId: menuId,
          });
          if (toLibrary) {
            addPathsToMediaLibrary(plan.paths);
            importedPaths.push(...plan.paths);
          } else if (chapters) {
            const current = store.readProject?.() ?? store.project;
            if (current.projectType === 'simple' || !validateMenuDepthPlacement(current, menuId, plan.entries).allowed) {
              throw importPresentationError(MENU_DEPTH_LIMIT_REACHED_REF, {}, { code: 'VALIDATION_MENU_DEPTH_LIMIT' });
            }
            store.setProject(value => appendEntries(value, menuId, plan.entries, anchor), {
              action: historyAction(HISTORY_TYPE.MEDIA_LIST_IMPORT),
            });
            entryIds[rank] = plan.entries[0].id;
            if (!atRoot) store.setSelectedId(plan.entries[0].id);
            pictogramPlaced = true;
            if (pictogram) placedPictograms.push(pictogramKey);
            placedPictograms.push(...drawings.map(d => d.key));
          } else {
            if (isStorySlotOccupied()) throw importPresentationError('home:project.audio.alreadySet');
            const storyId = store.addStory(plan.menuId, plan.audioPath, {
              name: normalizeImportedTitle(episode.title), anchor,
            });
            entryIds[rank] = storyId;
            if (plan.imagePath) store.updateItem(storyId, { itemImage: plan.imagePath });
            if (pictogram && storyId) {
              pictogramPlaced = true;
              placedPictograms.push(pictogramKey);
            }
          }
          if (pictogramMissed) pictogramFallbacks += 1;
          item.outcome = IMPORT_BATCH_OUTCOME.IMPORTED;
          importedEpisodeIds.push(episode.id);
        } catch (episodeError) {
          item.outcome = IMPORT_BATCH_OUTCOME.FAILED;
          item.reason = episodeError;
          logger.error(`import-media:item-error source=${source} name='${displayName}' error=${errorMessage(episodeError)}`);
          if (isYoutube && isYoutubeBlocked(episodeError)) {
            // La cause du blocage prime : elle explique aussi l'arrêt du lot.
            blocked = true;
            firstError = episodeError;
            firstErrorCode = youtubeErrorCode(episodeError);
            logger.warn(`import-media:blocked source=${source} skipped=${total - index - 1}`);
            break;
          }
          if (firstError === null) {
            firstError = episodeError;
            firstErrorCode = youtubeErrorCode(episodeError);
          }
        } finally {
          for (const { drawing } of drawings) await drawing.release(pictogramPlaced);
          await pictogram?.release(pictogramPlaced);
        }
      }
    } finally {
      // Récents : les seuls dessins posés, le premier du lot en tête (comme un lot de l'éditeur).
      for (const key of [...new Set(placedPictograms)].reverse()) recordPictogramUse(key);
      request.release();
      // Ne nettoie que la modale globale ; le funnel gère lui-même son écran.
      if (!onProgress) setImporting(null);
    }

    return {
      ...summarizeImportBatch(items), blocked, stopReason,
      firstError, firstErrorCode, importedPaths, importedEpisodeIds, pictogramFallbacks,
      entryIds, targetMenuId, fixedDestination,
    };
  }

  return {
    captureImport,
    isImportActive: () => activeImports.current.size > 0,
    dispatchFiles,
    isFolderTooDeep,
    importFolderNodes,
    handleAddStory,
    handleAddStoryToMenu,
    handleImportFolder,
    handleUnpackZip,
    unpackZipIntoBlankProject,
    handleImportMediaLibrary,
    handleImportMediaLibraryFolder,
    handleImportMediaEpisodes,
  };
}
