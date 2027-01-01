import { createWorkSnapshot } from './projectHelpers.js';
import { pathKey } from '../utils/fileUtils.js';
import { audioRecipeProductPaths, dropAudioRecipes, hasOpaqueAudioRecipes } from './audioRecipes.js';
import { relocateHistoryMedia } from './relocateHistoryMedia.js';
import { relinkProjectMedia, relinkAudioRecipes, relinkMediaLibraryPaths, relinkMediaTags } from './missingMediaRelink.js';

function renamedRecipes(recipes, replacements) {
  const displaced = new Set();
  for (const path of audioRecipeProductPaths(recipes)) {
    const next = replacements.get(pathKey(path));
    if (next && pathKey(next) !== pathKey(path)) displaced.add(pathKey(next));
  }
  return relinkAudioRecipes(dropAudioRecipes(recipes, displaced), replacements);
}

export function renamedSnapshot(snapshot, path, nextPath) {
  const { project, mediaLibraryPaths, mediaTags, audioRecipes } = JSON.parse(snapshot);
  const replacements = new Map([[pathKey(path), nextPath]]);
  return createWorkSnapshot(
    relinkProjectMedia(project, replacements),
    relinkMediaLibraryPaths(mediaLibraryPaths, replacements),
    relinkMediaTags(mediaTags, replacements),
    renamedRecipes(audioRecipes, replacements),
  );
}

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
  const nextRecipes = renamedRecipes(store.readAudioRecipes(), replacements);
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
