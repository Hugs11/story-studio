import { NotificationToast } from '../common/NotificationToast.jsx';
import { UserMessage } from '../common/UserMessage.jsx';

export function GenerationNotice({ refusal, onClose }) {
  return <NotificationToast visible={Boolean(refusal)} severity="warning" longDetail
    title={refusal && <UserMessage value={refusal.title} />}
    detail={refusal && <UserMessage value={refusal.message} />} onClose={onClose} />;
}
