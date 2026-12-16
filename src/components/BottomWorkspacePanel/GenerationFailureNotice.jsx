import { useCommonTranslation } from '../../i18n/commonPresentation.js';
import { NotificationToast } from '../common/NotificationToast.jsx';

// Génération de pack en échec, file non visible : la carte commune, avec « Voir » vers la file.
export function GenerationFailureNotice({ visible, resetKey, onClose, onAction }) {
  const { t } = useCommonTranslation();
  return <NotificationToast visible={visible} severity="error" resetKey={resetKey}
    title={t('common:workspace.renderQueue.failed.title')}
    actionLabel={t('common:workspace.renderQueue.failed.show')} onAction={onAction} onClose={onClose} />;
}
