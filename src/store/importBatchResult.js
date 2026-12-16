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

// Les deux points d'entrée gardent les mêmes références, traduites au rendu.
export function partialImportBatchNotice(source, result) {
  if (!result.imported || (!result.failed && !result.notAttempted)) return null;
  const { imported, total, failed, notAttempted, items } = result;
  const params = { count: imported, total };
  const blockedNotice = source === 'youtube' && youtubeBlockedNoticeRef(result);
  return {
    severity: 'warning',
    title: source === 'youtube'
      ? { key: 'import:youtube.batch.imported', params }
      : { key: 'import:podcast.batch.imported', params },
    counts: [
      failed > 0 && { key: 'import:media.batch.failed', params: { count: failed } },
      notAttempted > 0 && { key: 'import:media.batch.notAttempted', params: { count: notAttempted } },
    ].filter(Boolean),
    stopDetail: blockedNotice ? blockedNotice.params.notice : result.stopReason?.presentationRef ?? null,
    items,
  };
}
