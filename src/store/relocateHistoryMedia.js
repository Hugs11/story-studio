import { relocateStorageProject } from './projectStorageSave.js';
import { mapProjectMediaPaths } from './projectMediaPaths.js';
import { walkProjectMediaReferences } from './projectModel/index.js';
import { pathKey } from '../utils/fileUtils.js';

// Shared by save relocation and disk rename: historical edits follow disk paths.
export function relocateHistoryMedia(store, replacementEntries, storage = null, moves = []) {
  const replacements = new Map(replacementEntries.filter(([from, to]) => from && to));
  if (replacements.size === 0 && !storage) return;
  store.relocateHistory((original) => {
    const project = storage ? relocateStorageProject(original, moves, storage) : original;
    const moved = [...walkProjectMediaReferences(project)]
      .some((ref) => replacements.has(pathKey(ref.path)));
    return moved
      ? mapProjectMediaPaths(project, (path) => replacements.get(pathKey(path)) ?? path)
      : project;
  });
}
