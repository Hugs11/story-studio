import { useCatalogueTranslation } from '../../i18n/useCatalogueTranslation.js';
import { NotificationToast } from '../common/NotificationToast.jsx';

export function UndoNotice({ state, notice, busy, onUndo, onClose }) {
  const { t } = useCatalogueTranslation();
  if (state.status !== 'ready' || !notice || notice.token !== state.token) return null;
  return <NotificationToast
    title={notice.count == null ? t('catalogue:undo.notice.applied') : t('catalogue:undo.notice.appliedCount', { count: notice.count })}
    severity="success" visible autoCloseMs={10000} resetKey={notice.token}
    actionLabel={t('catalogue:undo.notice.action')} actionDisabled={busy} onAction={onUndo} onClose={onClose}
  />;
}
