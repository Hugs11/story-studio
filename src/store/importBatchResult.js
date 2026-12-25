import { youtubeBlockedNoticeRef } from '../utils/youtubeErrors.js';

export const IMPORT_BATCH_OUTCOME = {
  IMPORTED: 'imported',
  FAILED: 'failed',
  NOT_ATTEMPTED: 'notAttempted',
};

export function summarizeImportBatch(items) {
  const result = { total: items.length, imported: 0, failed: 0, notAttempted: 0, items };
  for (const { outcome } of items) result[outcome] += 1;
  return result;
}

// Les rangs restent ceux de la sélection initiale, même après plusieurs essais.
export function missingImportItems(episodes, items, ranks) {
  const missing = { episodes: [], ranks: [] };
  items.forEach(({ outcome }, index) => {
    if (outcome === IMPORT_BATCH_OUTCOME.IMPORTED) return;
    missing.episodes.push(episodes[index]);
    missing.ranks.push(ranks?.[index] ?? index);
  });
  return missing;
}

export function retryPlacement({ entryById, parentMenuById }, ids, rank, originalMenuId, fixedDestination = false) {
  const hasMenu = entryById.get(originalMenuId)?.type === 'menu';
  // Une voisine déplacée ne doit pas détourner un choix explicite encore disponible.
  const keepTarget = fixedDestination && (originalMenuId === null || hasMenu);
  for (const step of [-1, 1]) {
    for (let i = rank + step; i >= 0 && i < ids.length; i += step) {
      const id = ids[i];
      if (entryById.has(id) && (!keepTarget || parentMenuById.get(id) === originalMenuId)) {
        return { menuId: parentMenuById.get(id), anchor: { id, position: step < 0 ? 'after' : 'before' } };
      }
    }
  }
  return { menuId: hasMenu ? originalMenuId : null };
}

// Champs privés : deux avis identiques le restent, et rien du lot n'est lisible depuis la notification.
class RetryAction {
  #start; #isCurrent;

  constructor({ start, isCurrent }) {
    this.label = { key: 'import:media.batch.retry' };
    this.#start = start;
    this.#isCurrent = isCurrent;
  }

  isCurrent() { return this.#isCurrent(); }

  run() { return this.#start(); }
}

// Les deux points d'entrée gardent les mêmes références, traduites au rendu.
export function partialImportBatchNotice(source, result, retry = null, isRetry = false) {
  // Pictogrammes demandés mais remplacés par l'image d'origine : l'audio est importé, l'auteur est prévenu.
  const { pictogramFallbacks = 0 } = result;
  if ((!result.imported && !isRetry) || (!result.failed && !result.notAttempted && !pictogramFallbacks)) return null;
  const { imported, total, failed, notAttempted, items } = result;
  const params = { count: imported, total };
  const blockedNotice = source === 'youtube' && youtubeBlockedNoticeRef(result);
  return {
    severity: 'warning',
    // Seul emplacement déjà rempli (projet simplifié) : réessayer ne pourrait rien poser.
    ...(retry && !result.stopReason && failed + notAttempted > 0 && { action: new RetryAction(retry) }),
    title: source === 'youtube'
      ? { key: 'import:youtube.batch.imported', params }
      : { key: 'import:podcast.batch.imported', params },
    counts: [
      failed > 0 && { key: 'import:media.batch.failed', params: { count: failed } },
      notAttempted > 0 && { key: 'import:media.batch.notAttempted', params: { count: notAttempted } },
      pictogramFallbacks > 0 && { key: 'import:images.batch.fallback', params: { count: pictogramFallbacks } },
    ].filter(Boolean),
    stopDetail: blockedNotice ? blockedNotice.params.notice : result.stopReason?.presentationRef ?? null,
    items,
  };
}
