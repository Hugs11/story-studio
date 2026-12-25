import { FailureCause } from '../common/UserMessage.jsx';
import { NotificationToast } from '../common/NotificationToast.jsx';
import { translateMedia } from '../../i18n/mediaPresentation.js';
import { useMediaTranslation } from '../../i18n/useMediaTranslation.js';
import { presentStoredError } from '../../i18n/userMessage.js';
import { basename } from '../../utils/fileUtils.js';

export function MediaCopyNotice({ failures, transfer, closeCopyFailures, closeTransferFailure }) {
  useMediaTranslation();
  const lines = failures.map(({ path, reason }) => <span key={path}>
    {translateMedia('media:transfer.copyFailed.item', { name: basename(path) })}{' '}
    <FailureCause error={reason} />
    <br />
  </span>);
  return <>
    <NotificationToast visible={failures.length > 0} severity="warning" longDetail
      title={translateMedia('media:transfer.copyFailed.title', { count: failures.length })}
      detail={lines} onClose={closeCopyFailures} />
    <NotificationToast visible={Boolean(transfer)} severity="error" longDetail
      title={translateMedia('media:transfer.projectCopyFailed.title')}
      detail={transfer?.reason ? presentStoredError(transfer.reason) : ''} onClose={closeTransferFailure} />
  </>;
}
