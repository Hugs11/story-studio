import { NotificationToast } from '../common/NotificationToast.jsx';
import { useMediaTranslation } from '../../i18n/useMediaTranslation.js';

export function MediaToolNotice({ refusal, onClose }) {
  useMediaTranslation();
  return <NotificationToast visible={Boolean(refusal)} severity="warning"
    title={refusal?.title} detail={refusal?.message} onClose={onClose} />;
}
