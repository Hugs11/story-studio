import { useCommonTranslation } from '../../i18n/commonPresentation.js';
import { presentUserMessage } from '../../i18n/userMessage.js';
import { NotificationToast } from '../common/NotificationToast.jsx';

export function SaveFailureNotice({ failure, projectName, onSaveAs, onClose }) {
  const { t, language } = useCommonTranslation();
  const consequence = failure && t('common:saveFailure.notice.detail', { name: projectName || t('common:project.new.fallback') });
  // The card keeps a cause written for the user; a raw diagnostic (paths, OS error) stays out of it.
  const cause = failure ? presentUserMessage(failure.reason, { t, language }) : null;
  const clearCause = cause && !cause.fallback && cause.message && cause.message !== cause.technicalDetail ? cause.message : '';
  return (
    <NotificationToast
      severity="error"
      visible={Boolean(failure)}
      title={t('common:saveFailure.notice.title')}
      detail={failure && (clearCause ? <>{consequence}<br />{clearCause}</> : consequence)}
      actionLabel={t('common:saveFailure.notice.saveAs')}
      onAction={onSaveAs}
      onClose={onClose}
    />
  );
}
