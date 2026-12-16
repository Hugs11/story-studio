import { NotificationToast } from '../../common/NotificationToast.jsx';
import { useCatalogueTranslation } from '../../../i18n/useCatalogueTranslation.js';

export function LuniiRepairNotice({ notice, onClose }) {
  const { line } = useCatalogueTranslation();
  if (!notice) return null;
  return <NotificationToast key={JSON.stringify(notice)} visible
    severity={notice.params.orphans > 0 || notice.params.retained > 0 ? 'warning' : 'success'}
    title={line(notice)} onClose={onClose} />;
}
