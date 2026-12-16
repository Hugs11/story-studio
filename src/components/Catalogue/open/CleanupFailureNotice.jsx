import { useCatalogueTranslation } from '../../../i18n/useCatalogueTranslation.js';
import { presentCatalogueError } from '../../../store/catalogue/catalogueApi.js';
import { NotificationToast } from '../../common/NotificationToast.jsx';

/** Fichiers temporaires d'une consultation restés sur le disque : nouvel essai au lancement suivant. */
export function CleanupFailureNotice({ failure, onClose }) {
  const { t } = useCatalogueTranslation();
  const message = failure ? presentCatalogueError(failure) : null;
  return <NotificationToast visible={Boolean(failure)} severity="warning" longDetail
    title={t('catalogue:open.cleanup.failed.title')}
    detail={message ? [message.message, message.technicalDetail].filter(Boolean).join('\n\n') : ''}
    onClose={onClose} />;
}
