// Branche « Fusionner les histoires » (`store/storyMerge.js`) sur le projet : contexte de sortie média,
// recettes, médiathèque, remplacement d'arbre en une étape annulable. Utilisé par l'arbre et le graphe,
// qui partagent un seul verrou (`store/storyMergeLock.js`).
import { useCallback, useRef, useSyncExternalStore } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { useOptionalErrorDialog } from '../components/common/Dialog';
import { presentWorkshopError } from '../components/AudioWorkshop/workshopErrors.js';
import { presentMedia, translateMedia } from '../i18n/mediaPresentation.js';
import { inspectAudioRecipeSource } from '../store/audioRecipes.js';
import { withProjectMediaOutput } from '../store/projectMediaOutput.js';
import { useProjectContext } from '../store/ProjectContext';
import { useProjectActions } from '../store/ProjectActionsContext.js';
import { mergeStories } from '../store/storyMerge.js';
import { acquireStoryMergeLock, getStoryMergeSnapshot, readStoryMergeNotice, subscribeStoryMerge } from '../store/storyMergeLock.js';

const PROJECT_CHANGED = 'project-changed';

/** Texte d'un échec de fusion, dans la langue active. */
export function presentStoryMergeFailure(result) {
  if (result.stage === 'eligibility') return presentMedia(result.refusal.reasonRef) || translateMedia('media:toolResult.replacement.refused');
  if (result.stage === 'workspace') return translateMedia('workshop:merge.error.workspaceMissing');
  if (result.stage === 'sound') return presentWorkshopError(result.error);
  const reason = result.refusal?.code === PROJECT_CHANGED
    ? translateMedia('workshop:merge.error.projectChanged')
    : presentMedia(result.refusal?.reasonRef) || translateMedia('media:toolResult.replacement.refused');
  return translateMedia('workshop:merge.error.replaceRefused', { name: result.name, reason });
}

/** @returns {{ merge: (entryIds: string[]) => Promise<object>, running: boolean }} lance la fusion des histoires sélectionnées. */
export function useStoryMerge({ project }) {
  const { workspaceDir, mediaStorage, savePath, onMediaCreated, addAudioRecipe } = useProjectContext();
  const { onReplaceStoriesWithAssembly, readWorkEpoch, readLiveProject } = useProjectActions() ?? {};
  const showErrorDialog = useOptionalErrorDialog()?.showErrorDialog;
  // Valeurs vivantes : le remplacement se fait après le rendu du son, sur le projet de ce moment-là.
  const latest = useRef(null);
  latest.current = {
    project, workspaceDir, mediaStorage, savePath, onMediaCreated, addAudioRecipe, onReplaceStoriesWithAssembly, readWorkEpoch, readLiveProject,
  };
  const running = readStoryMergeNotice(useSyncExternalStore(subscribeStoryMerge, getStoryMergeSnapshot, getStoryMergeSnapshot)).running;

  const merge = useCallback(async (entryIds) => {
    const lock = acquireStoryMergeLock();
    if (!lock) return { ok: false, busy: true };
    const start = latest.current;
    const epoch = start.readWorkEpoch?.();
    try {
      const result = await mergeStories({
        project: start.readLiveProject?.() ?? start.project,
        entryIds,
        invoke,
        inspectSource: inspectAudioRecipeSource,
        runWithOutput: withProjectMediaOutput,
        newRequestId: () => crypto.randomUUID(),
        readProject: () => latest.current.readLiveProject?.() ?? latest.current.project,
        getEnv: () => ({
          workspaceDir: start.workspaceDir,
          mediaStorage: start.mediaStorage,
          savePath: start.savePath,
          projectEpoch: epoch,
          isSameProject: () => epoch == null || latest.current.readWorkEpoch?.() === epoch,
          onMediaCreated: start.onMediaCreated,
          addAudioRecipe: start.addAudioRecipe,
        }),
        replaceStories: (options) => latest.current.onReplaceStoriesWithAssembly?.(options) ?? { ok: false, code: 'unavailable' },
      });
      if (!result.ok) {
        showErrorDialog?.({
          get title() { return translateMedia('workshop:merge.error.title'); },
          message: presentStoryMergeFailure(result),
        });
      }
      return result;
    } finally {
      lock.release();
    }
  }, [showErrorDialog]);

  return { merge, running };
}
