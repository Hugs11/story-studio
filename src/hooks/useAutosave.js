import { useEffect, useRef } from 'react';
import { autoSaveEphemeralProject, autoSaveNewProject, getWorkspaceDir, saveProject } from '../store/projectIO';
import { createWorkSnapshot } from '../store/projectHelpers';
import { normalizeWorkProject } from '../store/projectWorkState';
import { AUTOSAVE_ACTIONS, decideAutosaveAction, isProjectWorthAutosaving } from '../store/autosaveDecision';
import {
  acceptEphemeralSnapshotSeed,
  beginEphemeralSnapshotSeed,
  enqueueEphemeralSnapshotWrite,
  finishEphemeralSnapshotSeed,
} from '../store/ephemeralSnapshotSeed';
import { logger } from '../utils/logger';

export function useAutosave({
  enabled,
  backupLimit,
  projectRef,
  savedSnapshotRef,
  savePathRef,
  workspaceDirRef,
  autoSavePathRef,
  autoSaveSnapshotRef,
  ephemeralSnapshotPathRef,
  ephemeralSnapshotSeedStateRef,
  sessionModeRef,
  workEpochRef,
  isSavingRef,
  acquireRecoverySlot,
  mediaTagsRef,
  readAudioRecipes,
  mediaLibraryPathsRef,
  mediaLibraryCountRef,
  setAutoSavedPath,
  saveWriteReporterRef,
  saveHandlerRef,
}) {
  // Dernier travail traité en place par cette boucle :
  // `{ path, snapshot, savedSnapshot }`.
  const lastExplicitAutosaveRef = useRef(null);
  useEffect(() => {
    if (!enabled) return undefined;
    const interval = setInterval(async () => {
      const project = projectRef.current;
      // Même garde qu'un enregistrement explicite : un projet remplacé ou
      // réinitialisé pendant l'écriture ne reçoit ni le chemin d'autosave ni
      // l'instantané du travail précédent, faute de quoi la prochaine tick
      // écraserait le fichier d'un autre projet avec celui-ci.
      const workEpochAtStart = workEpochRef?.current ?? null;
      const mediaLibraryPaths = mediaLibraryPathsRef.current;
      const mediaTags = mediaTagsRef.current;
      const audioRecipes = readAudioRecipes();
      const current = createWorkSnapshot(project, mediaLibraryPaths, mediaTags, audioRecipes);
      const sessionMode = sessionModeRef?.current ?? 'project';
      const ephemeralSeedState = ephemeralSnapshotSeedStateRef?.current ?? null;
      const ephemeralSessionToken = ephemeralSeedState?.sessionToken ?? null;
      const workspaceDir = workspaceDirRef.current
        || (sessionMode === 'ephemeral' ? '' : await getWorkspaceDir().catch(() => ''))
        || null;
      if (projectRef.current !== project || mediaLibraryPathsRef.current !== mediaLibraryPaths) return;
      const action = decideAutosaveAction({
        isSaving: isSavingRef.current,
        currentSnapshot: current,
        savedSnapshot: savePathRef.current
          ? savedSnapshotRef.current
          : autoSaveSnapshotRef.current,
        isDirty: isProjectWorthAutosaving(project, mediaLibraryPaths, mediaLibraryCountRef.current, audioRecipes)
          || Object.keys(mediaTags ?? {}).length > 0,
        savePath: savePathRef.current,
        workspaceDir,
        autoSavePath: autoSavePathRef.current,
        sessionMode,
        ephemeralSnapshotPath: ephemeralSnapshotPathRef?.current ?? null,
        lastEphemeralSnapshot: ephemeralSeedState?.savedSnapshot ?? null,
        lastExplicitAutosave: lastExplicitAutosaveRef.current,
      });
      const isEphemeralWrite = action.kind === AUTOSAVE_ACTIONS.AUTOSAVE_EPHEMERAL;
      const isCurrentRecovery = () => (workEpochRef?.current ?? null) === workEpochAtStart
        && (isEphemeralWrite
          ? sessionModeRef?.current === 'ephemeral'
            && ephemeralSnapshotPathRef?.current === action.path
            && (!ephemeralSeedState || ephemeralSeedState.sessionToken === ephemeralSessionToken)
          : !savePathRef.current && (sessionModeRef?.current ?? 'project') === sessionMode);
      switch (action.kind) {
        case AUTOSAVE_ACTIONS.SKIP_EMPTY:
        case AUTOSAVE_ACTIONS.SKIP_BUSY:
        case AUTOSAVE_ACTIONS.SKIP_UNCHANGED:
        case AUTOSAVE_ACTIONS.SKIP_NO_TARGET:
          return;
        case AUTOSAVE_ACTIONS.SAVE_EXPLICIT: {
          // Enregistrement en place **silencieux** : ni barre de progression,
          // ni proposition de transfert, ni boîte d'erreur, dernier dossier
          // inchangé. Le gestionnaire journalise lui-même ses échecs et rend
          // `{ status, path }` (`null` s'il n'a rien tenté : créneau occupé,
          // verrou d'auteur, aucun fichier) ; il ne retombe jamais sur
          // « Enregistrer sous ».
          try {
            const outcome = await saveHandlerRef.current?.({ silent: true });
            if (outcome?.path && (workEpochRef?.current ?? null) === workEpochAtStart) {
              lastExplicitAutosaveRef.current = {
                path: outcome.path,
                // Écrit : la signature publiée (catalogue réconcilié compris).
                // Refusé : celle de cette échéance, à ne pas retenter telle quelle.
                snapshot: outcome.status === 'saved' ? outcome.writtenSnapshot : current,
                savedSnapshot: savedSnapshotRef.current,
              };
            }
          } catch (e) {
            logger.error('autosave:explicit-error', e);
          }
          return;
        }
        default:
          break;
      }
      // Project never manually saved — autosave to workspace/sauvegardes/ WITHOUT setting
      // store.savePath, so that recording/generation paths are never derived from the autosave file.
      const release = await acquireRecoverySlot();
      if (!release) return;
      try {
        if (!isCurrentRecovery()) return;
        if (isEphemeralWrite) {
          const writeEphemeral = async () => {
            if (!isCurrentRecovery()) return;
            // Le travail est relu au moment d'écrire, pas à la tick : un
            // instantané immédiat passé devant a peut-être déjà écrit plus
            // récent, et cette écriture ne doit jamais le remplacer par plus
            // ancien.
            const latestProject = projectRef.current;
            const latestPaths = mediaLibraryPathsRef.current;
            const latestTags = mediaTagsRef.current;
            const latestRecipes = readAudioRecipes();
            const latest = createWorkSnapshot(latestProject, latestPaths, latestTags, latestRecipes);
            const write = ephemeralSeedState
              ? beginEphemeralSnapshotSeed(ephemeralSeedState, {
                sessionMode: sessionModeRef?.current,
                path: ephemeralSnapshotPathRef?.current === action.path ? action.path : null,
                snapshot: latest,
              })
              : { path: action.path };
            if (!write) return;
            try {
              const result = await autoSaveEphemeralProject(latestProject, action.workspaceDir, action.path, {
                mediaTags: latestTags,
                audioRecipes: latestRecipes,
                mediaLibraryPaths: latestPaths,
                totalMediaCount: mediaLibraryCountRef.current,
              });
              if (!result?.path || !isCurrentRecovery()) return;
              if (ephemeralSeedState) {
                acceptEphemeralSnapshotSeed(ephemeralSeedState, write, {
                  sessionMode: sessionModeRef?.current,
                  path: ephemeralSnapshotPathRef?.current,
                });
              }
              saveWriteReporterRef?.current?.reportSaved(workEpochAtStart, { recovery: true, flash: false });
            } finally {
              if (ephemeralSeedState) finishEphemeralSnapshotSeed(ephemeralSeedState, write);
            }
          };
          if (ephemeralSeedState) {
            await enqueueEphemeralSnapshotWrite(ephemeralSeedState, async () => {
              if (ephemeralSeedState.sessionToken !== ephemeralSessionToken) return;
              await writeEphemeral();
            });
          } else {
            await writeEphemeral();
          }
        } else if (action.kind === AUTOSAVE_ACTIONS.AUTOSAVE_EXISTING) {
          const result = await saveProject(project, action.path, null, {
            autosave: true,
            backupLimit,
            mediaTags,
            audioRecipes,
            mediaLibraryPaths,
            totalMediaCount: mediaLibraryCountRef.current,
          });
          if (!result?.path || !isCurrentRecovery()) return;
          autoSaveSnapshotRef.current = current;
          setAutoSavedPath(action.path);
        } else {
          const result = await autoSaveNewProject(project, action.workspaceDir, {
            backupLimit,
            mediaTags,
            audioRecipes,
            mediaLibraryPaths,
            totalMediaCount: mediaLibraryCountRef.current,
          });
          if (!result?.path || !isCurrentRecovery()) return;
          autoSavePathRef.current = result.path;
          autoSaveSnapshotRef.current = createWorkSnapshot(
            normalizeWorkProject(result.project),
            result.mediaLibraryPaths ?? mediaLibraryPaths,
            mediaTags,
            audioRecipes,
          );
          setAutoSavedPath(result.path);
        }
        if (!isEphemeralWrite) saveWriteReporterRef?.current?.reportSaved(workEpochAtStart, { recovery: true });
      } catch (e) {
        logger.error('autosave:error', e);
        if (isCurrentRecovery()) {
          saveWriteReporterRef?.current?.reportFailure(workEpochAtStart, 'auto', e, action.path ?? null, { recovery: true });
        }
      } finally {
        release();
      }
    }, 5 * 60 * 1000);
    return () => clearInterval(interval);
  }, [enabled, backupLimit]);
}
