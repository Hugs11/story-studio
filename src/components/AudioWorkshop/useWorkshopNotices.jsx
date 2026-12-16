import { useLayoutEffect, useMemo, useState } from 'react';
import { subscribeModalPresence } from '../common/modalPresence.js';
import { NotificationToast } from '../common/NotificationToast.jsx';
import { createWorkshopNoticeController, workshopAlert } from './workshopNotices.js';

/**
 * @param {object} options
 * @param {string} options.alertText erreur courante de l'atelier ('' sans erreur)
 * @param {() => void} options.onDismissAlert efface les erreurs de geste quand l'utilisateur ferme la notification
 */
export function useWorkshopNotices({ alertText, alertDetail = '', alertSeverity = 'error', onDismissAlert }) {
  const [covered, setCovered] = useState(true);
  useLayoutEffect(() => subscribeModalPresence(setCovered), []);
  const [notice, setNotice] = useState(null);
  const [dismissed, setDismissed] = useState(null);
  const controller = useMemo(
    () => createWorkshopNoticeController({ show: setNotice, hide: () => setNotice(null) }),
    [],
  );
  // Plus d'erreur : la prochaine, même identique à celle fermée, se montre de nouveau.
  if (!alertText && dismissed !== null) setDismissed(null);
  const shown = workshopAlert(alertText, dismissed);
  const toasts = (
    <>
      <NotificationToast visible={Boolean(notice)} title={notice?.text} severity={notice?.severity}
        autoCloseMs={notice?.autoCloseMs} resetKey={notice?.sequence} onClose={controller.close} />
      <NotificationToast visible={Boolean(shown)} title={shown} detail={alertDetail} longDetail severity={alertSeverity} onClose={() => { setDismissed(shown); onDismissAlert?.(); }} />
    </>
  );
  return { announce: controller.announce, mark: controller.mark, settle: controller.settle, covered, toasts };
}
