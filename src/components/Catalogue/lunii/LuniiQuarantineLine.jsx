import { useCatalogueTranslation } from '../../../i18n/useCatalogueTranslation.js';
import { Button } from '../../common/Button.jsx';
import { Tooltip } from '../../common/Tooltip.jsx';
import { writeReason } from './LuniiStoryMenu.jsx';

export function LuniiQuarantineLine({ device, gestures }) {
  const { t } = useCatalogueTranslation();
  if (!device.quarantines?.count) return null;
  const releasable = device.quarantines.releasable?.count > 0;
  const reason = writeReason(device, t, 'releaseQuarantines');
  const bytes = device.quarantines.totalBytes;
  return <div className="lunii-quarantine-line" role="status">
    <p>{bytes == null ? t('catalogue:lunii.quarantine.unknownSize') : t('catalogue:lunii.quarantine.space', { size: Math.ceil(bytes / 1000000) })}</p>
    {releasable && <Tooltip text={reason} disabled={!reason} wrap><Button size="sm" variant="secondary" disabled={!!reason} onClick={() => gestures?.releaseQuarantines(device)}>{t('catalogue:lunii.quarantine.action')}</Button></Tooltip>}
  </div>;
}
