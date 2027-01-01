import { relocateSharedEntries } from '../hooks/useSharedClipboard.js';
import { relocateGraphClipboard } from './advancedAuthoring/graphClipboard.js';
import { audioClipboard, imageClipboard } from './fieldClipboard.js';
import { remapStoragePath } from './projectStorageSave.js';
import { mapProjectMediaPaths } from './projectMediaPaths.js';
import { walkProjectMediaReferences } from './projectModel/index.js';
import { pathKey } from '../utils/fileUtils.js';

// Shared by save relocation and disk rename: historical edits follow disk paths.
export function relocateHistoryMedia(store, replacementEntries, storage = null, moves = []) {
  const replacements = new Map(replacementEntries.filter(([from, to]) => from && to));
  if (replacements.size === 0 && !storage) return;
  const remap = (path) => {
    const moved = remapStoragePath(path, moves);
    return replacements.get(pathKey(moved)) ?? moved;
  };
  const relocate = (project) => {
    for (const { path } of walkProjectMediaReferences(project, { includeRelativeZipCovers: true })) {
      if (remap(path) !== path) return mapProjectMediaPaths(project, remap);
    }
    return project;
  };
  relocateSharedEntries(relocate);

  for (const clipboard of [audioClipboard, imageClipboard]) {
    const entry = clipboard.getEntry();
    if (entry?.paths.some((path) => remap(path) !== path)) clipboard.set(entry.paths.map(remap), entry);
  }

  relocateGraphClipboard(remap);

  store.relocateHistory((original) => {
    const project = relocate(original);
    return storage ? { ...project, storage } : project;
  });
}
