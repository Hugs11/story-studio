import { useCommonTranslation } from '../../i18n/commonPresentation.js';
import { CircleX } from '../icons/LucideLocal.jsx';

// Marque durable d'une file dont un travail a échoué : visible même panneau fermé.
export function QueueErrorMark() {
  const { t } = useCommonTranslation();
  return <span className="bottom-status-pill is-error" role="img" aria-label={t('common:workspace.queue.error.label')}>
    <CircleX size={12} aria-hidden="true" />
  </span>;
}
