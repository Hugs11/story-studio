import { missingImportItems, partialImportBatchNotice } from '../store/importBatchResult.js';
import { presentUserMessage } from '../i18n/userMessage.js';
import { translateImport as t, importPresentationError } from '../i18n/importPresentation.js';
import { useEffect, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { nameFromPath, normalizeImportedTitle, sanitizeImportedName } from '../store/importedNames.js';
import { MEDIA_LANDING_LIBRARY, MEDIA_LANDING_TREE, mediaToolLanding } from '../store/mediaToolSurface';
import { authoringWorkspaceMode } from '../store/projectWorkState';
import { isFallbackProjectName } from '../store/projectSaveName.js';
import { projectSessionGuard } from '../store/projectScopedState.js';
import { basename } from '../utils/fileUtils';
import { createRootMediaUpdate } from '../store/mediaFieldUpdates.js';
import { importDropIntoMediaLibrary } from './mediaLibraryImport';
import { logger } from '../utils/logger';
import { youtubeImportFailureRef as mediaImportFailureRef } from '../utils/youtubeErrors.js';
import { useImportSession } from './useImportSession';
import { useOsFileDrop } from './useOsFileDrop';
import { OWN_PACK } from './importedUuidRevision.js';
import { HISTORY_TYPE, historyAction } from '../store/historyActions.js';

// Dépôt sur l'accueil dont rien n'a pu être lu : la session neuve est abandonnée.
class EmptyDropError extends Error {}

const hasContent = entries => entries.some(entry => entry.type !== 'menu' || hasContent(entry.children ?? []));

function isImportedPackPath(filePath) {
  return /\.(zip|7z)$/i.test(filePath || '');
}

function getImportDisplayName(filePath) {
  const fileName = basename(filePath);
  return sanitizeImportedName(fileName, fileName || t('import:media.current.label'));
}

// Textes des funnels média d'accueil (podcast/YouTube) : flux identiques,
// seul le vocabulaire change. Consommé par landMediaFunnel (et l'import éditeur
// YouTube pour les mêmes messages d'échec).
const MEDIA_FUNNEL_COPY = {
  podcast: {
    defaultTitle: 'Podcast',
    coverFilePrefix: 'podcast',
    logPrefix: 'podcast-funnel',
    allFailedRef: { key: 'import:podcast.import.failure' },
  },
  youtube: {
    defaultTitle: 'YouTube',
    coverFilePrefix: 'youtube',
    logPrefix: 'youtube-funnel',
    allFailedRef: { key: 'import:youtube.import.failure' },
  },
};

// Seuls les choix proposés pour la création d'histoires accompagnent le suivi.
function withStorySettings(request, images, targetMenuId) {
  if (!request || (!images && targetMenuId === undefined)) return request;
  return {
    ...request,
    ...(images ? { imageMode: images.mode } : {}),
    ...(targetMenuId !== undefined ? { targetMenuId } : {}),
  };
}

function podcastImportOrder(episodes, feed) {
  if (episodes.length < 2) return episodes;
  const dated = episodes.map((episode, index) => ({ episode, index, time: Date.parse(episode.pubDate) }));
  if (dated.some(item => Number.isNaN(item.time))) return episodes;

  // Equal timestamps need the direction of the whole feed, even for a single-day selection.
  let direction = 0;
  let previous;
  for (const episode of feed?.episodes ?? episodes) {
    const time = Date.parse(episode.pubDate);
    if (Number.isNaN(time)) continue;
    if (previous !== undefined) direction += Math.sign(time - previous);
    previous = time;
  }
  return dated.sort((a, b) => a.time - b.time || (direction < 0 ? b.index - a.index : a.index - b.index))
    .map(item => item.episode);
}

function checkBatchResult(source, result) {
  if (result.total > 0 && !result.imported) {
    if (result.stopReason && !result.failed) throw result.stopReason;
    const copy = MEDIA_FUNNEL_COPY[source];
    throw importPresentationError(mediaImportFailureRef(result, copy.allFailedRef), {}, {
      code: 'IMPORT_MEDIA_BATCH_FAILED', cause: result.firstError,
      detail: result.firstError ? presentUserMessage(result.firstError).technicalDetail : '',
    });
  }
}

// Coordonne les funnels média d'accueil et les hooks d'import
// (useImportSession/useOsFileDrop), puis ré-expose leurs sorties pour
// ProjectActionsContext et useProjectLifecycle.
//
// Fournisseurs en amont : les gestionnaires de copie de useMediaTransferHandlers
// (maybeCopyToProject/copyGeneratedMediaToProject/extractAudioEmbeddedImage),
// persistProjectSnapshot (useSaveProgress) et runFunnelLanding (useWorkSession).
// Le hook doit donc être appelé APRÈS ces trois-là, et AVANT ses consommateurs
// (ProjectActionsContext, useProjectLifecycle qui lit unpackZipIntoBlankProject).
//
// HORS de ce hook (restent dans App.jsx) : le cycle de sauvegarde/promotion
// (useSaveProgress, useSessionMediaTriage) — ce n'est pas de l'import.
export function useMediaImport({
  homeDrop,
  store,
  mediaStorageRef,
  sessionModeRef,
  mediaLibraryPathsRef = null,
  subscriptions,
  projectIndex,
  maybeCopyToProject,
  copyGeneratedMediaToProject,
  extractAudioEmbeddedImage,
  addPathsToMediaLibrary,
  persistProjectSnapshot,
  workspaceDirRef,
  importedPackPendingMetaRef,
  runFunnelLanding,
  onRevealImportedMedia,
  onMediaPanelImport = null,
  setImportNotice,
  setActiveDropZone,
  showErrorDialog,
}) {
  const [importing, setImporting] = useState(null);
  const [unpacking, setUnpacking] = useState(null);
  const liveStoreRef = useRef(store);
  liveStoreRef.current = store;

  const importSession = useImportSession({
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
    mediaStorageRef,
    sessionModeRef,
    mediaLibraryPathsRef,
    showErrorDialog,
    getImportDisplayName,
    isImportedPackPath,
    onImportedPackPromoted: ({ recipeReopened }) => { importedPackPendingMetaRef.current = recipeReopened ? OWN_PACK : true; },
  });

  const { dispatchFiles, handleImportMediaEpisodes } = importSession;

  const latest = useRef(null);
  latest.current = { handleImportMediaEpisodes, onRevealImportedMedia };

  // Après le rendu du projet neuf : le volet Médias s'ouvre dans l'éditeur choisi, pas dans celui d'avant.
  const [homeReveal, setHomeReveal] = useState(null);
  useEffect(() => {
    if (homeReveal) latest.current.onRevealImportedMedia?.(homeReveal);
  }, [homeReveal]);

  // Annonce le bilan d'un lot, avec de quoi relancer ses manquants, puis acquitte ses succès auprès du suivi.
  // `ranks` : rangs dans la sélection d'origine, présents seulement pour une relance.
  function finishBatch(source, items, list, images, request, result, ranks) {
    if (!ranks) checkBatchResult(source, result);
    // L'époque seule : un premier enregistrement change le dossier de travail, pas le projet.
    const isCurrent = projectSessionGuard(liveStoreRef.current.workEpochRef);

    async function start() {
      if (!isCurrent() || importSession.isImportActive()) return;
      setImportNotice(null);
      const missing = missingImportItems(items, result.items, ranks);
      let next;
      try {
        next = await latest.current.handleImportMediaEpisodes(missing.episodes, list, {
          source, targetMenuId: result.targetMenuId, fixedDestination: result.fixedDestination,
          entryIds: result.entryIds, ranks: missing.ranks,
          imageMode: images?.mode, pictogramKeys: images?.keys,
        });
      } catch (error) {
        // Refus avant tout téléchargement (enregistrement en cours) : l'avis revient avec sa cause.
        logger.error(`${source}-retry:error`, error);
        if (isCurrent()) setImportNotice({ ...notice, stopDetail: error?.presentationRef ?? { userMessage: error } });
        return;
      }
      if (!isCurrent()) return;
      if (next.importedPaths.length) latest.current.onRevealImportedMedia?.(next.importedPaths);
      // La case a déjà été appliquée : la relance acquitte ses succès, sans recréer un suivi retiré entre-temps.
      finishBatch(source, missing.episodes, list, images,
        request && { ...request, enabled: false, enabledTouched: false }, next, missing.ranks);
    }

    const notice = partialImportBatchNotice(source, result, { start, isCurrent }, Boolean(ranks));
    if (notice) setImportNotice(notice);
    if (!ranks || result.imported) subscriptions?.applyRequest?.(request, result.importedEpisodeIds);
  }

  // Funnels média d'accueil (podcast et YouTube) : flux jumeaux — crée la
  // session éphémère, pré-remplit titre + vignette depuis la source (flux RSS ou
  // liste yt-dlp), puis importe les épisodes/vidéos en histoires avant
  // l'atterrissage éditeur. Vocabulaire par source dans MEDIA_FUNNEL_COPY.
  // Options communes aux quatre entrées : `onProgress`, `subscriptionRequest` (demande de suivi) et
  // `images` (`{ mode, keys }`, mode confirmé et pictogrammes par identifiant d'épisode).
  async function landMediaFunnel(source, items, list, { onProgress = null, subscriptionRequest, images = null } = {}) {
    const request = subscriptionRequest && subscriptions
      ? await subscriptions.prepareRequest(subscriptionRequest) : subscriptionRequest;
    const copy = MEDIA_FUNNEL_COPY[source];
    await runFunnelLanding('pack', async (workspaceDir) => {
      // La session et le projet sont installés, mais App peut ne pas avoir
      // encore rendu le nouveau dossier dans sa ref média distincte. Capturer
      // la destination acquise par la session, jamais celle du rendu précédent.
      workspaceDirRef.current = workspaceDir;
      const mediaRequest = importSession.captureImport();
      try {
        const singleVideo = source === 'youtube' && items.length === 1 && items[0].selectedChapters?.length;
        const coverSource = singleVideo ? items[0] : list;
        const listTitle = normalizeImportedTitle(coverSource?.title);
        onProgress?.({ name: listTitle || copy.defaultTitle, index: 0, total: items.length, get phase() { return t('import:media.session.progress'); } });
        let listCover = null;
        if (items.length > 0 && coverSource?.imageUrl) {
          try {
            const tmpImage = await invoke('download_podcast_media', {
              url: coverSource.imageUrl,
              fileName: `${listTitle || copy.coverFilePrefix}-couverture`,
            });
            listCover = await copyGeneratedMediaToProject(tmpImage, mediaRequest.copies);
          } catch (coverError) {
            logger.warn(`${copy.logPrefix}:cover-error title='${listTitle || copy.defaultTitle}' error=${coverError}`);
          }
        }
        if (!mediaRequest.isCurrent()) throw importPresentationError('import:media.import.projectChanged', {}, { code: 'IMPORT_PROJECT_CHANGED' });
        if (listTitle || listCover) {
          store.setProject((project) => ({
            ...project,
            ...(listTitle ? { projectName: listTitle, rootName: listTitle } : {}),
            ...(listCover ? { rootImage: listCover, thumbnailImage: listCover } : {}),
            packMetadata: {
              ...(project.packMetadata ?? {}),
              ...(listTitle ? { title: listTitle } : {}),
            },
          }), { action: historyAction(HISTORY_TYPE.MEDIA_LIST_IMPORT) });
        }
        store.setSelectedId('root');
        const result = await handleImportMediaEpisodes(items, list, {
          source,
          targetMenuId: null,
          fromHome: true,
          // Le funnel d'accueil fabrique une session de pack : son point
          // d'arrivée est l'arbre, quel que soit l'éditeur ouvert avant lui.
          // Dit ici plutôt que déduit, pour ne dépendre d'aucun ordre entre
          // l'installation de la session et cet import.
          landing: MEDIA_LANDING_TREE,
          onProgress,
          imageMode: images?.mode, pictogramKeys: images?.keys,
        });
        if (!mediaRequest.isCurrent()) throw importPresentationError('import:media.import.projectChanged', {}, { code: 'IMPORT_PROJECT_CHANGED' });
        finishBatch(source, items, list, images, withStorySettings(request, images), result);
        logger.info(`${copy.logPrefix}:landed count=${result.imported}`);
      } finally { mediaRequest.release(); }
    // eslint-disable-next-line i18next/no-literal-string -- Identifiant technique du journal.
    }, { errorLog: `${copy.logPrefix}:import-error` });
  }

  async function handlePodcastFunnelImport(episodes, feed, options) {
    await landMediaFunnel('podcast', podcastImportOrder(episodes, feed), feed, options);
  }

  // Dans l'éditeur, podcast et YouTube partagent la même arrivée : histoires
  // côté Libre, audio et jaquettes sélectionnés dans Médias côté graphe.
  async function importIntoEditor(source, items, list, { onProgress = null, subscriptionRequest, images = null, targetMenuId } = {}) {
    const projectEpoch = store.workEpochRef.current;
    const landing = mediaToolLanding(authoringWorkspaceMode(store.project));
    const toStories = landing !== MEDIA_LANDING_LIBRARY && store.project.projectType !== 'simple';
    const request = subscriptionRequest && subscriptions
      ? await subscriptions.prepareRequest(subscriptionRequest) : subscriptionRequest;
    if (projectEpoch !== store.workEpochRef.current) throw importPresentationError('import:media.follow.projectChanged', {}, { code: 'IMPORT_PROJECT_CHANGED' });
    const result = await handleImportMediaEpisodes(items, list, {
      source,
      landing,
      ...(toStories && targetMenuId !== undefined ? { targetMenuId } : {}),
      onProgress,
      imageMode: images?.mode, pictogramKeys: images?.keys,
    });
    const liveStore = liveStoreRef.current;
    const sourceTitle = normalizeImportedTitle(list?.title);
    if (result.imported > 0 && sourceTitle
      && projectEpoch === liveStore.workEpochRef.current
      && !liveStore.savePath && isFallbackProjectName((liveStore.readProject?.() ?? liveStore.project).projectName)) {
      // Le premier import réussi fournit un nom local de secours, dans les
      // deux éditeurs. Les titres d'auteur et les noms de fichiers choisis
      // restent indépendants ; un import tardif ne nomme pas un autre projet.
      liveStore.setProject((project) => isFallbackProjectName(project.projectName)
        ? { ...project, projectName: sourceTitle }
        : project, { action: historyAction(HISTORY_TYPE.PROJECT_RENAME, { name: sourceTitle }) });
    }
    if (result.importedPaths.length > 0 && projectEpoch === store.workEpochRef.current) {
      onRevealImportedMedia?.(result.importedPaths);
    }
    if (projectEpoch === liveStore.workEpochRef.current) {
      const confirmed = toStories ? withStorySettings(request, images, targetMenuId) : request;
      finishBatch(source, items, list, images, confirmed, result);
    }
    logger.info(`${source}-editor:imported count=${result.imported}`);
    return result;
  }

  async function handlePodcastEditorImport(episodes, feed, options) {
    try {
      return await importIntoEditor('podcast', podcastImportOrder(episodes, feed), feed, options);
    } catch (error) {
      showErrorDialog({
        get title() { return t('import:podcast.import.title'); },
        message: error?.presentationRef ?? { userMessage: error },
        technicalDetail: presentUserMessage(error).technicalDetail,
        variant: 'error',
      });
      return null;
    }
  }

  async function handleYoutubeFunnelImport(videos, list, options) {
    await landMediaFunnel('youtube', videos, list, options);
  }

  // YouTube depuis l'éditeur réutilise le parcours podcast. Le funnel affiche
  // une erreur dédiée si toutes les vidéos échouent.
  async function handleYoutubeEditorImport(videos, list, options) {
    return importIntoEditor('youtube', videos, list, options);
  }

  function requireContent(session, filled) {
    // Les fichiers refusés ont déjà été signalés.
    if (session.isCurrent() && !filled) throw new EmptyDropError();
  }

  async function addToLibrary(audio, images) {
    if (!audio.length && !images.length) return [];
    return importDropIntoMediaLibrary({
      audio, images,
      captureImport: importSession.captureImport,
      maybeCopyToProject,
      copyGeneratedMediaToProject,
      extractAudioEmbeddedImage,
      addPathsToMediaLibrary,
      setImporting,
      getImportDisplayName,
      // Boîte d'erreur : l'avis reste libre pour les fichiers laissés de côté.
      setImportNotice: showErrorDialog,
    });
  }

  async function fillMenus({ items, images, name }, session) {
    if (name) {
      const project = store.readProject();
      store.syncProjectWithoutHistory({ ...project, projectName: name, rootName: name, packMetadata: { ...project.packMetadata, title: name } });
    }
    store.markPristine();
    try {
      for (let index = 0; index < items.length;) {
        if (items[index].nodes) {
          await importSession.importFolderNodes(items[index].nodes);
          index += 1;
          continue;
        }
        const next = items.findIndex((item, i) => i > index && item.nodes);
        const batch = items.slice(index, next < 0 ? items.length : next);
        await dispatchFiles(null, batch.map(item => item.path), null, {
          folders: batch.filter(item => item.packFolder).map(item => item.path),
        });
        index += batch.length;
      }
    } finally {
      setImporting(null);
    }
    if (!session.isCurrent()) return [];
    const added = await addToLibrary([], images);
    requireContent(session, added.length || hasContent(store.readProject().rootEntries));
    return added;
  }

  // Comme un choix fait dans l'éditeur : le son nomme l'histoire, l'image devient la sienne.
  async function fillSimple({ sounds: [sound], images: [picture] }) {
    store.markPristine();
    const request = importSession.captureImport();
    setImporting({ name: getImportDisplayName(sound), index: 1, total: 1, get phase() { return t('import:audio.import.progress'); } });
    try {
      const audio = await maybeCopyToProject(sound, request.copies);
      const image = picture
        ? await maybeCopyToProject(picture, request.copies)
        : await extractAudioEmbeddedImage(audio, request.copies);
      if (!request.isCurrent()) return;
      const name = nameFromPath(sound);
      store.setProject(project => ({
        ...project, projectName: name, packMetadata: { ...project.packMetadata, title: name },
        ...(image ? createRootMediaUpdate(project, 'rootImage', image) : {}),
      }), { action: historyAction(HISTORY_TYPE.STORY_AUDIO) });
      store.addStory(null, audio);
    } finally {
      request.release();
      setImporting(null);
    }
  }

  // Rend `true` si le projet neuf a reçu quelque chose ; sinon sa session est abandonnée.
  async function landHomeDrop(editor, read) {
    let inLibrary = [];
    const fill = async (workspaceDir, session) => {
      workspaceDirRef.current = workspaceDir;
      if (editor === 'simple') return fillSimple(read);
      if (editor === 'pack') {
        inLibrary = await fillMenus(read, session);
        return;
      }
      inLibrary = await addToLibrary(read.sounds, read.images);
      requireContent(session, inLibrary.length);
    };
    try {
      if (editor === 'advanced') await homeDrop.startAdvanced({ title: read.name, afterInstall: fill });
      else await runFunnelLanding(editor, fill);
    } catch (error) {
      if (error instanceof EmptyDropError) return false;
      throw error;
    }
    if (inLibrary.length) setHomeReveal(inLibrary);
    return true;
  }

  function showInMediaPanel(paths) {
    if (paths?.length) onMediaPanelImport?.(paths);
  }

  const homeFiles = useOsFileDrop({
    projectIndex,
    homeDrop: homeDrop && {
      ...homeDrop,
      showErrorDialog,
      isTooDeep: nodes => importSession.isFolderTooDeep(nodes, store.readProject()),
      land: landHomeDrop,
    },
    dispatchFiles,
    captureImport: importSession.captureImport,
    maybeCopyToProject,
    copyGeneratedMediaToProject,
    extractAudioEmbeddedImage,
    addPathsToMediaLibrary,
    onMediaPanelDrop: showInMediaPanel,
    setImporting,
    setActiveDropZone,
    getImportDisplayName,
    setImportNotice,
  });

  return {
    ...importSession,
    // Gestes du panneau Médias ; l'atelier audio garde les imports nus, sans effet sur ce panneau.
    handleImportMediaToPanel: async () => showInMediaPanel(await importSession.handleImportMediaLibrary()),
    handleImportMediaFolderToPanel: async () => showInMediaPanel(await importSession.handleImportMediaLibraryFolder()),
    homeFiles,
    importing,
    unpacking,
    handlePodcastFunnelImport,
    handlePodcastEditorImport,
    handleYoutubeFunnelImport,
    handleYoutubeEditorImport,
  };
}
