import { useEffect, useState } from 'react';
import { luniiSessionStore } from '../../../hooks/useLuniiDevices.js';
import { useCatalogueTranslation } from '../../../i18n/useCatalogueTranslation.js';
import { refusalPresentation } from '../../../store/catalogue/luniiSend.js';
import { bytesCell } from '../../../store/catalogue/detailsRow.js';
import { presentCatalogueError } from '../../../store/catalogue/catalogueApi.js';
import { luniiDeviceApi } from '../../../store/catalogue/luniiDeviceApi.js';
import { subscribeLuniiQueue } from '../../../store/catalogue/luniiQueue.js';
import { requestLuniiReport } from '../../../store/catalogue/luniiReportRequest.js';
import { luniiTransferCompletions, luniiTransferFailures } from '../../../store/catalogue/luniiTransferOutcome.js';
import { NotificationToast } from '../../common/NotificationToast.jsx';

/**
 * Lunii transfers that end while their result is elsewhere: a success is announced (rule 6);
 * a failure is announced only outside the Catalogue, whose Activity journal opens on it
 * (no second message), with « Voir le bilan », which opens that journal.
 */
export function LuniiTransferNotices({ api = luniiDeviceApi }) {
  const { t, cell } = useCatalogueTranslation();
  const [notices, setNotices] = useState([]);
  useEffect(() => subscribeLuniiQueue(api, (previous, current) => {
    const successes = luniiTransferCompletions(previous, current).filter(outcome => outcome.success);
    const elsewhere = !luniiSessionStore(api)?.isCatalogueActive?.();
    const failures = elsewhere ? luniiTransferFailures(previous, current).map(failure => ({ ...failure, failed: true })) : [];
    if (successes.length || failures.length) setNotices(list => [...list, ...successes, ...failures]);
  }), [api]);
  const close = run => setNotices(list => list.filter(notice => notice.run !== run));
  function showReport({ run, deviceId }) {
    const store = luniiSessionStore(api);
    store?.selectDevice(deviceId);
    store?.collapse(false);
    close(run);
    requestLuniiReport(run);
  }

  return notices.map(notice => {
    const { run, deviceName } = notice;
    const name = deviceName || t('catalogue:lunii.name');
    if (notice.failed) {
      const title = !notice.title || notice.count > 1 ? t('catalogue:lunii.transferNotice.failed', { name })
        : notice.kind === 'repatriate' ? t('catalogue:lunii.transferNotice.repatriateFailed', { title: notice.title, name })
          : notice.replacement ? t('catalogue:lunii.replacement.failedNotice', { title: notice.title, name })
            : t('catalogue:lunii.transferNotice.sendFailed', { title: notice.title, name });
      const reason = notice.replacement && notice.reason?.code === 'STORYTELLER_DEVICE_CHANGED' ? { message: t('catalogue:lunii.replacement.changed') } : notice.reason ? presentCatalogueError(notice.reason) : null;
      const presentation = refusalPresentation(notice.reason, { replacement: notice.replacement });
      const detail = presentation.key === 'catalogue:lunii.replacement.noSpace' ? t('catalogue:lunii.replacement.noSpace', { size: cell(bytesCell(presentation.bytes)) }) : presentation.key === 'catalogue:lunii.replacement.noSpaceUnknown' ? t('catalogue:lunii.replacement.noSpaceUnknown') : reason?.message;
      return <NotificationToast key={run} severity={notice.deviceFault ? 'error' : 'warning'} visible
        title={title} detail={detail} actionLabel={t('catalogue:lunii.transferNotice.report')}
        onAction={() => showReport(notice)} onClose={() => close(run)} />;
    }
    const { sent, repatriated, updated = 0 } = notice;
    const updatedTitle = updated > 0 && t('catalogue:lunii.replacement.updatedNotice', { count: updated, name });
    const sentTitle = sent > updated && t('catalogue:lunii.transferNotice.sent', { count: sent - updated, name });
    const repatriatedTitle = repatriated > 0 && t('catalogue:lunii.transferNotice.repatriated', { count: repatriated, name });
    return <NotificationToast key={run} severity="success" visible
      title={updatedTitle || sentTitle || repatriatedTitle} detail={updatedTitle ? <>{sentTitle && <p>{sentTitle}</p>}{repatriatedTitle && <p>{repatriatedTitle}</p>}</> : sentTitle && repatriatedTitle}
      onClose={() => close(run)}
    />;
  });
}
