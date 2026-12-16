import { useTranslation } from 'react-i18next';
import { NotificationToast } from './common/NotificationToast.jsx';
import { useLuniiCloseWaiting } from '../hooks/useLuniiCloseGuard.js';

/** Visible tant que la fermeture attend la fin d'une opération Lunii. */
export function LuniiCloseNotice() {
  const { t } = useTranslation('common');
  const { waiting, failed, cancel, dismiss } = useLuniiCloseWaiting();
  if (failed && !waiting) {
    return <NotificationToast severity="error" autoCloseMs={null} visible title={t('common:app.luniiClose.closeFailed')}
      onClose={dismiss} />;
  }
  return <NotificationToast autoCloseMs={null} visible={waiting}
    title={t('common:app.luniiClose.notice')}
    actionLabel={t('common:app.luniiClose.keepOpen')}
    closeLabel={t('common:app.luniiClose.keepOpen')}
    onAction={cancel} onClose={cancel} />;
}
