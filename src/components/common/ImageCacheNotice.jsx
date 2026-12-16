import { useTranslation } from 'react-i18next';
import { NotificationToast } from './NotificationToast.jsx';

export function ImageCacheNotice({ visible, onClose }) {
  const { t } = useTranslation('common');
  return <NotificationToast visible={visible} severity="warning"
    title={t('common:app.imageCache.title')} detail={t('common:app.imageCache.message')} onClose={onClose} />;
}
