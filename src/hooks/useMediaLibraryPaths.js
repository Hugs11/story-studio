import { useCallback, useEffect, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { pathKey } from '../utils/fileUtils';
import { enqueueEphemeralSnapshotWrite } from '../store/ephemeralSnapshotSeed.js';
import { renameMedia, renamedSnapshot } from '../store/renameMedia.js';
import { playbackArbiter } from '../audio/playbackArbiter.js';
import { getNativeTransport } from '../audio/nativeTransport.js';
import { walkProjectMediaReferences } from '../store/projectModel/index.js';
import { audioRecipePaths, hasOpaqueAudioRecipes } from '../store/audioRecipes.js';
import {
  collectMediaLibrary,
  executeMediaDeletion,
  mergeMediaLibraryPaths,
  reconcileMediaLibraryPaths,
} from '../store/mediaLibrary';

export function useMediaLibraryPaths({
  store,
  sdStore,
  xttsStore,
  workspaceDirRef,
  mediaCatalogChangedRef = null,
  savedSnapshotRef,
  autoSavePathRef,
  autoSaveSnapshotRef,
  isSavingRef,
  acquireRenameSlot,
  readRecovery,
}) {
  const [mediaLibraryPaths, setMediaLibraryPaths] = useState([]);
  const mediaLibraryPathsRef = useRef([]);
  mediaLibraryPathsRef.current = mediaLibraryPaths;

  const addPathsToMediaLibrary = useCallback((paths) => {
    const previous = mediaLibraryPathsRef.current;
    const merged = mergeMediaLibraryPaths(previous, paths);
    if (merged.length === previous.length) return;
    mediaLibraryPathsRef.current = merged;
    setMediaLibraryPaths(merged);
    mediaCatalogChangedRef?.current?.();
  }, [mediaCatalogChangedRef]);

  // Invariant du catalogue : tout média vu dans le projet reste connu après la
  // disparition de sa dernière référence. Les suppressions structurelles n'ont
  // donc aucun traitement média particulier à dupliquer dans chaque éditeur.
  useEffect(() => {
    const previous = mediaLibraryPathsRef.current;
    const reconciled = reconcileMediaLibraryPaths(store.project, previous);
    if (reconciled.length === previous.length) return;
    mediaLibraryPathsRef.current = reconciled;
    setMediaLibraryPaths(reconciled);
  }, [store.project]);

  const handleMediaCreated = useCallback((path, job = null) => {
    if (!path || (job?.projectEpoch != null && job.projectEpoch !== store.workEpochRef.current)) return;
    addPathsToMediaLibrary([path]);
  }, [addPathsToMediaLibrary, store.workEpochRef]);

  const handleDeleteMedia = useCallback(async (item, { deleteFromDisk = false } = {}) => {
    if (!item?.path) return { removed: false, diskDeleted: false, diskError: null };
    const key = pathKey(item.path);
    const recipes = store.readAudioRecipes?.();
    const recipePaths = audioRecipePaths(recipes);
    // Un retrait du catalogue n'efface aucun fichier : seule la suppression disque
    // est refusée, quand une recette que ce build ne sait pas lire peut dépendre du fichier.
    if (deleteFromDisk && hasOpaqueAudioRecipes(recipes)) {
      // Visible : la médiathèque annonce que ce média est retenu par un montage.
      return { removed: false, blocked: true, diskDeleted: false, diskError: null };
    }
    const project = store.readProject?.() ?? store.project;
    const liveLibrary = collectMediaLibrary({
      project,
      sdJobs: sdStore.jobs,
      xttsJobs: xttsStore.jobs,
      extraPaths: mediaLibraryPathsRef.current,
      audioRecipes: recipes,
    });
    const liveItem = liveLibrary.find((media) => pathKey(media.path) === key) ?? item;
    const preservePaths = liveLibrary
      .map((media) => media.path)
      .concat(recipePaths)
      .filter((path) => pathKey(path) !== key);

    return executeMediaDeletion({
      item: liveItem,
      deleteFromDisk,
      deleteDisk: () => invoke('delete_workspace_media_file', {
        path: item.path,
        project: project.storage ?? null,
        workspaceDir: workspaceDirRef.current || '',
        preservePaths,
      }),
      commitRemoval: () => {
        const nextPaths = mediaLibraryPathsRef.current.filter((path) => pathKey(path) !== key);
        mediaLibraryPathsRef.current = nextPaths;
        setMediaLibraryPaths(nextPaths);
        for (const job of xttsStore.jobs) {
          if (pathKey(job?.resultPath) === key) xttsStore.removeJob(job.id);
        }
        for (const job of sdStore.jobs) {
          if (!(job?.resultPaths ?? []).some((path) => pathKey(path) === key)) continue;
          const nextPaths = job.resultPaths.filter((path) => pathKey(path) !== key);
          if (nextPaths.length === 0) sdStore.removeJob(job.id);
          else sdStore.updateJob(job.id, { resultPaths: nextPaths });
        }
        store.deleteMediaTagsForPath(item.path);
      },
    });
  }, [sdStore, store, workspaceDirRef, xttsStore]);

  const handleRenameMedia = async (path, name) => {
    const recovery = readRecovery();
    if (isSavingRef.current || (recovery && recovery.state.inFlight)) throw { key: 'media:rename.busy' };
    const epoch = store.workEpochRef.current;
    const release = await acquireRenameSlot();
    if (!release) throw { key: 'media:rename.busy' };
    const run = async () => {
      if (store.workEpochRef.current !== epoch) return null;
      const projectFile = store.savePath || store.backupPath;
      const ephemeral = !projectFile && recovery && recovery.state.seeded;
      const file = projectFile || (ephemeral ? recovery.path : autoSavePathRef.current);
      const ref = projectFile ? savedSnapshotRef : autoSaveSnapshotRef;
      const snapshot = ephemeral ? recovery.state.savedSnapshot : ref.current;
      const next = await rename(path, name, file, epoch);
      if (next && snapshot && next !== path) {
        const updated = renamedSnapshot(snapshot, path, next);
        if (ephemeral) recovery.state.savedSnapshot = updated;
        else ref.current = updated;
        if (store.backupPath) {
          // A separate recovery file still contains the old name until the next autosave.
          autoSaveSnapshotRef.current = autoSavePathRef.current ? null : updated;
        }
      }
      return next;
    };
    try {
      if (recovery) {
        return await enqueueEphemeralSnapshotWrite(recovery.state, run);
      }
      return await run();
    } finally {
      release();
    }
  };

  const rename = (path, name, file, epoch) => renameMedia({
    path, name, store,
    validateName: (path, name) => invoke('validate_media_rename_name', { path, name }),
    releaseAudio: async () => {
      await playbackArbiter.stopAll();
      await getNativeTransport().releaseAll();
    },
    renameDisk: async (path, name) => {
      const move = (publication, related = []) => {
        if (store.workEpochRef.current !== epoch) throw { key: 'media:rename.projectUnavailable' };
        return invoke('rename_media_file', { path, name, publication, relatedPaths: [
          ...related,
          ...mediaLibraryPathsRef.current,
          ...[...walkProjectMediaReferences(store.readProject())].map((ref) => ref.path),
          ...audioRecipePaths(store.readAudioRecipes()),
        ] });
      };
      if (!file) return move();
      const { renameProjectMediaFile } = await import('../store/projectIO.js');
      return renameProjectMediaFile(file, path, name, move);
    },
    readLibrary: () => mediaLibraryPathsRef.current,
    publishLibrary: (paths) => {
      mediaLibraryPathsRef.current = paths;
      setMediaLibraryPaths(paths);
      mediaCatalogChangedRef?.current?.();
    },
    relocateJobs: (replacements) => {
      const remap = (path) => replacements.get(pathKey(path)) ?? path;
      for (const job of sdStore.jobs) {
        if (job.resultPaths?.some((path) => replacements.has(pathKey(path)))) {
          sdStore.updateJob(job.id, { resultPaths: job.resultPaths.map(remap) });
        }
      }
      for (const job of xttsStore.jobs) {
        if (job.resultPath && replacements.has(pathKey(job.resultPath))) {
          xttsStore.updateJob(job.id, { resultPath: remap(job.resultPath) });
        }
      }
    },
  });

  return {
    mediaLibraryPaths,
    mediaLibraryPathsRef,
    setMediaLibraryPaths,
    addPathsToMediaLibrary,
    handleMediaCreated,
    handleDeleteMedia,
    handleRenameMedia,
  };
}
