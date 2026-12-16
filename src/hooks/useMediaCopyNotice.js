import { useCallback, useMemo, useState } from 'react';
import { appendCopyFailure } from '../store/mediaCopyFailures.js';
import { belongsToCurrentProject, readProjectScoped, scopeToProject } from '../store/projectScopedState.js';

// Échecs de copie des médias dans le projet (import, réglage « Copier les fichiers importés »). Ils appartiennent à
// la session du projet où le lot est parti (`projectEpoch`, capturée au départ) : un échec du projet A arrivé après
// l'ouverture de B est ignoré, et la carte disparaît à la fermeture du projet.
export function useMediaCopyNotice(workEpochRef) {
  const [entry, setEntry] = useState(null);
  const state = readProjectScoped(entry, workEpochRef?.current);
  const update = useCallback((change, startKey) => {
    if (!belongsToCurrentProject(startKey, workEpochRef?.current)) return;
    setEntry(previous => {
      const key = workEpochRef?.current;
      return scopeToProject(change(readProjectScoped(previous, key) ?? { failures: [], transfer: null }), key);
    });
  }, [workEpochRef]);
  const reportCopyFailure = useCallback((path, reason, projectEpoch) => update(current => ({
    ...current, failures: appendCopyFailure(current.failures, { path, reason }),
  }), projectEpoch), [update]);
  const reportTransferFailure = useCallback((reason, projectEpoch) => update(current => ({ ...current, transfer: { reason } }), projectEpoch), [update]);
  const closeCopyFailures = useCallback(() => update(current => ({ ...current, failures: [] })), [update]);
  const closeTransferFailure = useCallback(() => update(current => ({ ...current, transfer: null })), [update]);
  const notice = useMemo(() => ({
    failures: state?.failures ?? [], transfer: state?.transfer ?? null, closeCopyFailures, closeTransferFailure,
  }), [state, closeCopyFailures, closeTransferFailure]);
  return { reportCopyFailure, reportTransferFailure, notice };
}