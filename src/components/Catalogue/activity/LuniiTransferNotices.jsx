import { useEffect, useState } from 'react';
import { luniiSessionStore } from '../../../hooks/useLuniiDevices.js';
import { useLuniiGestures } from '../../../hooks/useLuniiGestures.js';
import { useCatalogueTranslation } from '../../../i18n/useCatalogueTranslation.js';
import { refusalPresentation } from '../../../store/catalogue/luniiSend.js';
import { bytesCell } from '../../../store/catalogue/detailsRow.js';
import { canEject } from '../../../store/catalogue/luniiGestures.js';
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
 * A successful send also offers to eject: the Activity journal closes on a success.
 */
export function LuniiTransferNotices({ api = luniiDeviceApi }) {
  const { t, cell } = useCatalogueTranslation();
  const [notices, setNotices] = useState([]);
  const gestures = useLuniiGestures({ store: luniiSessionStore(api) });
  useEffect(() => subscribeLuniiQueue(api, (previous, current) => {
    const elsewhere = !luniiSessionStore(api)?.isCatalogueActive?.();
    const deviceOf = run => Object.keys(current).find(id => current[id].some(entry => entry.run === run));
    const successes = luniiTransferCompletions(previous, current).filter(outcome => outcome.success)
      .map(outcome => ({ ...outcome, ejectFrom: outcome.sent > 0 ? deviceOf(outcome.run) : null }));
    const failures = elsewhere ? luniiTransferFailures(previous, current).map(failure => ({ ...failure, failed: true })) : [];
    // One eject offer per Lunii: a later send replaces the previous one, even when it fails.
    const outdated = new Set([...successes.map(notice => notice.ejectFrom), ...failures.map(notice => notice.deviceId)].filter(Boolean));
    if (successes.length || failures.length) setNotices(list => [...list.filter(notice => !outdated.has(notice.ejectFrom)), ...successes, ...failures]);
  }), [api]);
  // The eject offer waits for the user, who often walks away during a copy; it goes once the Lunii is gone.
  const waiting = notices.some(notice => notice.ejectFrom);
  useEffect(() => {
    const store = waiting ? luniiSessionStore(api) : null;
    return store?.subscribe(() => {
      const gone = id => id && ['ejected', 'disconnected', undefined].includes(store.getSnapshot().luniiDevices.find(device => device.id === id)?.state);
      setNotices(list => (list.some(notice => gone(notice.ejectFrom)) ? list.filter(notice => !gone(notice.ejectFrom)) : list));
    });
  }, [api, waiting]);
  const close = run => setNotices(list => list.filter(notice => notice.run !== run));
  const deviceState = id => luniiSessionStore(api)?.getSnapshot().luniiDevices.find(device => device.id === id);
  async function eject({ run, ejectFrom }) {
    const store = luniiSessionStore(api);
    const previous = store.getSnapshot().error;
    close(run);
    await gestures.eject(deviceState(ejectFrom));
    const { error } = store.getSnapshot();
    if (deviceState(ejectFrom)?.state === 'ejected') setNotices(list => [...list, { run, ejected: true }]);
    else if (error && error !== previous) setNotices(list => [...list, { run, ejectError: error }]);
  }
  function showReport({ run, deviceId }) {
    const store = luniiSessionStore(api);
    store?.selectDevice(deviceId);
    store?.collapse(false);
    close(run);
    requestLuniiReport(run);
  }

  return notices.map(notice => {
    const { run, deviceName } = notice;
    if (notice.ejected) return <NotificationToast key={run} severity="success" visible title={t('catalogue:lunii.ejectedTitle')} onClose={() => close(run)} />;
    if (notice.ejectError) {
      const error = presentCatalogueError(notice.ejectError);
      return <NotificationToast key={run} severity="warning" visible title={error.message} detail={error.technicalDetail} longDetail onClose={() => close(run)} />;
    }
    const name = deviceName || t('catalogue:lunii.name');
    if (notice.failed) {
      const title = !notice.title || notice.count > 1 ? t('catalogue:lunii.transferNotice.failed', { name })
        : notice.kind === 'repatriate' ? t('catalogue:lunii.transferNotice.repatriateFailed', { title: notice.title, name })
          : notice.replacement ? t('catalogue:lunii.replacement.failedNotice', { title: notice.title, name })
            : t('catalogue:lunii.transferNotice.sendFailed', { title: notice.title, name });
      const reason = notice.replacement && notice.reason?.code === 'STORYTELLER_DEVICE_CHANGED' ? { message: t('catalogue:lunii.replacement.changed') } : notice.reason ? presentCatalogueError(notice.reason) : null;
      const { key, bytes } = refusalPresentation(notice.reason?.userMessage ?? notice.reason, { replacement: notice.replacement });
      let detail = reason?.message;
      if (key === 'catalogue:lunii.replacement.noSpace' || key === 'catalogue:lunii.replacement.noSpaceUnknown') {
        detail = bytes == null ? t('catalogue:lunii.replacement.noSpaceUnknown') : t('catalogue:lunii.replacement.noSpace', { size: cell(bytesCell(bytes)) });
      } else if (key === 'catalogue:lunii.sendRefused.noSpace' || key === 'catalogue:lunii.sendRefused.noSpaceUnknown') {
        detail = bytes == null ? t('catalogue:lunii.sendRefused.noSpaceUnknown') : t('catalogue:lunii.sendRefused.noSpace', { size: cell(bytesCell(bytes)) });
      }
      return <NotificationToast key={run} severity={notice.deviceFault ? 'error' : 'warning'} visible
        title={title} detail={detail} actionLabel={t('catalogue:lunii.transferNotice.report')}
        onAction={() => showReport(notice)} onClose={() => close(run)} />;
    }
    const { sent, repatriated, updated = 0 } = notice;
    const updatedTitle = updated > 0 && t('catalogue:lunii.replacement.updatedNotice', { count: updated, name });
    const sentTitle = sent > updated && t('catalogue:lunii.transferNotice.sent', { count: sent - updated, name });
    const repatriatedTitle = repatriated > 0 && t('catalogue:lunii.transferNotice.repatriated', { count: repatriated, name });
    const others = updatedTitle ? [sentTitle, repatriatedTitle] : [sentTitle && repatriatedTitle];
    const ejectable = notice.ejectFrom && canEject(deviceState(notice.ejectFrom));
    const details = [...others, ejectable && t('catalogue:lunii.sendBilan.ejectHint')].filter(Boolean);
    return <NotificationToast key={run} severity="success" visible
      title={updatedTitle || sentTitle || repatriatedTitle}
      detail={details.length > 1 ? <>{details.map(line => <p key={line}>{line}</p>)}</> : details[0]}
      {...(ejectable ? { autoCloseMs: null, actionLabel: t('catalogue:lunii.sendBilan.eject'), onAction: () => eject(notice) } : {})}
      onClose={() => close(run)}
    />;
  });
}
