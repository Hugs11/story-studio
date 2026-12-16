import { useEffect, useState } from 'react';
import { useCatalogueTranslation } from '../../i18n/useCatalogueTranslation.js';
import { NotificationToast } from '../common/NotificationToast.jsx';
import { presentCatalogueError } from '../../store/catalogue/catalogueApi.js';

export function EditorReplacementNotice({ lunii }) {
  const { t } = useCatalogueTranslation();
  const [closed, setClosed] = useState([]);
  const [failure, setFailure] = useState(null);
  const pending = lunii.luniiDevices.filter(d => d.replacementPending || d.state === 'replacementPending');
  const pendingIds = JSON.stringify(pending.map(d => d.id));
  useEffect(() => { setClosed(ids => ids.filter(id => JSON.parse(pendingIds).includes(id))); }, [pendingIds]);
  const device = pending.find(d => !closed.includes(d.id));
  async function resume() {
    setFailure(null);
    const result = await lunii.store.mutate(device.id, 'resumeReplacement');
    if (!result) setFailure(lunii.store.getSnapshot().error);
  }
  return <>
    <NotificationToast visible={Boolean(device)} severity="warning"
      title={t('catalogue:lunii.replacement.pending')}
      detail={<>{device?.name || t('catalogue:lunii.name')}{device?.busy && <p>{presentCatalogueError({ code: 'STORYTELLER_DEVICE_BUSY', params: {} }).message}</p>}</>}
      actionLabel={t('catalogue:lunii.replacement.resume')} actionDisabled={device?.busy}
      onAction={resume} onClose={() => setClosed(ids => [...ids, device.id])} />
    <NotificationToast visible={Boolean(failure)} severity="warning" title={failure ? presentCatalogueError(failure).message : null} onClose={() => setFailure(null)} />
  </>;
}
