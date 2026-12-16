import { useCatalogueTranslation } from '../../i18n/useCatalogueTranslation.js';
import { NotificationToast } from '../common/NotificationToast.jsx';

export function FolderAddedNotice({ stamp, onPreferences, onClose }) {
  const { t } = useCatalogueTranslation();
  return <NotificationToast
    title={t('catalogue:sources.addedNotice.title')}
    severity="success" visible={Boolean(stamp)} resetKey={stamp}
    actionLabel={t('catalogue:sources.addedNotice.action')} onAction={onPreferences} onClose={onClose}
  />;
}
