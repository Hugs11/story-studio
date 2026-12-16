import { useTranslation } from 'react-i18next';
import { graphTranslationEngine, translateGraph as t } from '../../i18n/graphPresentation.js';
import { presentUserMessage } from '../../i18n/userMessage.js';
import { NotificationToast } from '../common/NotificationToast.jsx';

export function RefusalToast({ refusal, showInspector, onOpenInspector, onClose }) {
  const { i18n } = useTranslation('graph', { i18n: graphTranslationEngine() });
  const error = refusal?.error;
  const hasDetail = error?.references?.length > 0 || Boolean(error?.path);
  return (
    <NotificationToast
      severity="warning"
      visible={!showInspector && Boolean(refusal)}
      title={t('graph:feedback.refusal.toast.title')}
      detail={refusal && presentUserMessage(error, { language: i18n.resolvedLanguage }).message}
      actionLabel={t('graph:feedback.refusal.toast.details')}
      onAction={hasDetail ? onOpenInspector : null}
      onClose={onClose}
    />
  );
}
