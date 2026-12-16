import { useCallback, useMemo } from 'react';
import { useProjectScopedState } from './useProjectScopedState.js';

// Images conservées dans le cache faute de dossier de destination : un seul avertissement non
// bloquant par lot, quel que soit le nombre d'images (la carte déjà ouverte n'est pas répétée).
// Il appartient à la session du projet où le lot est parti (projectEpoch) et disparaît à sa fermeture.
export function useImageCacheNotice(workEpochRef) {
  const [shown, setShown] = useProjectScopedState(workEpochRef);
  const onFallback = useCallback(projectEpoch => setShown(true, projectEpoch), [setShown]);
  const onClose = useCallback(() => setShown(null), [setShown]);
  return useMemo(() => ({ onFallback, notice: { visible: Boolean(shown), onClose } }), [onFallback, onClose, shown]);
}
