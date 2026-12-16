import { pathKey } from '../utils/fileUtils.js';

// Médias restés à leur emplacement d'origine faute de copie dans le projet : une seule carte pour le lot, une
// ligne par fichier. Un même fichier n'est compté qu'une fois.
export function appendCopyFailure(failures, failure) {
  const list = failures ?? [];
  if (!failure?.path || list.some(item => pathKey(item.path) === pathKey(failure.path))) return list;
  return [...list, { path: failure.path, reason: failure.reason ?? null }];
}
