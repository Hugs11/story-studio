import { pathKey } from '../utils/fileUtils.js';
import { hasOpaqueAudioRecipes } from './audioRecipes.js';
import { relocateHistoryMedia } from './relocateHistoryMedia.js';
import { relinkProjectMedia, relinkAudioRecipes, relinkMediaLibraryPaths, relinkMediaTags } from './missingMediaRelink.js';

export function canRenameMedia(item) {
  return !!item?.exists && /^(?:[A-Za-z]:[\\/]|\/|\\\\)/.test(item.path ?? '');
}

// No publication until both releasing the audio and the disk operation succeeded.
// null means the project changed before publication: the caller must not announce success.
export async function renameMedia({ path, name, validateName = () => {}, releaseAudio, renameDisk, store, readLibrary, publishLibrary, relocateJobs = () => {} }) {
  const epoch = store.workEpochRef.current;
  if (hasOpaqueAudioRecipes(store.readAudioRecipes?.())) {
    throw { key: 'media:rename.opaqueRecipe' };
  }
  await validateName(path, name);
  await releaseAudio();
  const nextPath = await renameDisk(path, name);
  if (store.workEpochRef.current !== epoch) return null;
  if (nextPath === path) return nextPath;
  const replacements = new Map([[pathKey(path), nextPath]]);
  const nextProject = relinkProjectMedia(store.readProject(), replacements);
  const nextRecipes = relinkAudioRecipes(store.readAudioRecipes(), replacements);
  const nextTags = relinkMediaTags(store.readMediaTags(), replacements);
  const nextLibrary = relinkMediaLibraryPaths(readLibrary(), replacements);
  relocateHistoryMedia(store, [...replacements]);
  store.syncProjectWithoutHistory(nextProject, { markModified: true });
  store.setAudioRecipes(nextRecipes);
  store.setMediaTags(nextTags);
  publishLibrary(nextLibrary);
  relocateJobs(replacements);
  return nextPath;
}
