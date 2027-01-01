import { releaseProjectAccess } from '../store/projectSessionAccess.js';
import { exists } from '@tauri-apps/plugin-fs';
import { getPackAudioEdgeSilenceSettings } from '../config/audioProcessing.js';
import { buildGraphCopy } from '../store/graphCopy.js';
import { announceSavedSubscriptions } from '../store/mediaSubscriptionSource.js';
import { loadProjectFromPath, writeNewProjectFile } from '../store/projectIO.js';
import { logger } from '../utils/logger.js';
import { createGraphCopyFlow } from './graphCopyFlow.js';

/**
 * Passerelle de l'éditeur par menus vers le graphe, par une **copie** : le
 * projet d'origine n'est jamais modifié, la copie « nom - graphe.mbah »
 * s'écrit à côté de lui, puis s'ouvre dans le graphe. Le déroulé vit dans
 * `graphCopyFlow.js` ; ce hook lui fournit le disque, le moteur et les
 * dialogues de l'application.
 */
export function useGraphCopy({
  projectRef,
  savePathRef,
  mediaTagsRef,
  mediaLibraryPathsRef,
  readAudioRecipes,
  handleSave,
  confirmSaveBeforeLeaveCurrent,
  applyLoadedProject,
  onBeforeProjectReplaced,
  showChoiceDialog,
  showErrorDialog,
}) {
  return createGraphCopyFlow({
    currentProject: () => projectRef.current,
    currentSavePath: () => savePathRef.current,
    currentCatalog: () => ({
      mediaTags: mediaTagsRef?.current ?? {},
      mediaLibraryPaths: mediaLibraryPathsRef?.current ?? [],
      audioRecipes: readAudioRecipes?.() ?? {},
    }),
    saveOriginal: handleSave,
    confirmLeaveOriginal: confirmSaveBeforeLeaveCurrent,
    choose: showChoiceDialog,
    showError: (dialog) => {
      logger.error(`graph-copy:error ${dialog.message}`);
      showErrorDialog(dialog);
    },
    fileExists: exists,
    buildCopy: (original) => buildGraphCopy(original, {
      audioEdgeSilence: getPackAudioEdgeSilenceSettings(),
    }),
    writeNewFile: writeNewProjectFile,
    openCopy: async (path, originalPath) => {
      const result = await loadProjectFromPath(path, { editorAccess: true });
      try { await onBeforeProjectReplaced?.(); await applyLoadedProject(result); }
      catch (error) { await releaseProjectAccess(result.accessToken).catch(() => {}); throw error; }
      // As with Save As, the local follows move to the copy, only once it is open.
      announceSavedSubscriptions(path, result.data, originalPath);
      logger.info(`graph-copy:opened path='${path}'`);
    },
  });
}
