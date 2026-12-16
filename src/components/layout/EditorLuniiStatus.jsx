import { useState } from 'react';
import { useLuniiDevices } from '../../hooks/useLuniiDevices.js';
import { presentCatalogueError } from '../../store/catalogue/catalogueApi.js';
import { NotificationToast } from '../common/NotificationToast.jsx';
import { LuniiStatusPill } from '../Catalogue/lunii/LuniiStatusPill.jsx';
import { DestinationChip } from './EditorDestinationChip.jsx';

/**
 * The Lunii chip of the editors. With a Lunii that can receive (`destination`), it chooses
 * the destination of the main button; otherwise it is the shared status pill (mount, open).
 */
export function EditorLuniiStatus({ onOpenCatalogue, destination = null, onChooseDestination, onEject, mirror }) {
  const lunii = useLuniiDevices(undefined, { catalogue: false });
  const [failure, setFailure] = useState(null);
  async function mount(id) {
    setFailure(null);
    const result = await lunii.store.inspect(id, true);
    setFailure(result?.error ?? null);
  }
  async function eject(device) {
    setFailure(null);
    const previous = lunii.store.getSnapshot().error;
    await onEject(device);
    const error = lunii.store.getSnapshot().error;
    if (error && error !== previous) setFailure(error);
  }
  // Refused gesture outside the visible Catalogue panel: common warning (rule 4).
  const message = failure ? presentCatalogueError(failure) : null;
  return <>
    {destination
      ? <DestinationChip destination={destination} lunii={lunii} onChoose={onChooseDestination} onEject={eject} mirror={mirror} />
      : <LuniiStatusPill lunii={lunii} onOpenCatalogue={onOpenCatalogue} hideAbsent onMount={mount} editor />}
    <NotificationToast visible={Boolean(failure)} severity="warning" title={message?.message}
      detail={message?.technicalDetail} longDetail resetKey={failure} onClose={() => setFailure(null)} />
  </>;
}
