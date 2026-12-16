import { NotificationToast } from './NotificationToast.jsx';
import { HISTORY_NOTICE_DURATION_MS } from '../../store/historyNotice.js';
import { translateHistoryStep } from '../../store/historyActions.js';
import { useCommonTranslation } from '../../i18n/commonPresentation.js';

// Ce que Annuler / Rétablir vient de défaire. Région `role="status"` polie de
// NotificationToast : le texte annoncé change sans prendre le focus.
export function HistoryToast({ notice, onClose }) {
  // Abonne le composant au changement de langue : la phrase est résolue au rendu.
  useCommonTranslation();
  return <NotificationToast visible={Boolean(notice)}
    title={notice ? translateHistoryStep(notice.action, notice.direction) : null}
    autoCloseMs={HISTORY_NOTICE_DURATION_MS} resetKey={notice?.sequence} onClose={onClose} />;
}
