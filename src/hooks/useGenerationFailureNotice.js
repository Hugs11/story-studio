import { useCallback, useEffect, useRef, useState } from 'react';
import {
  createGenerationFailureState,
  dismissGenerationFailure,
  trackGenerationFailures,
} from '../store/production/generationFailureNotice.js';

// Carte d'échec de génération de pack quand la file n'est pas visible (`store/production/generationFailureNotice.js`).
// « Voir » ouvre le panneau du bas sur la file.
export function useGenerationFailureNotice({ jobs, queueVisible, openQueue }) {
  const [state, setState] = useState(() => createGenerationFailureState(jobs));
  const openQueueRef = useRef(openQueue);
  openQueueRef.current = openQueue;
  useEffect(() => {
    setState(previous => trackGenerationFailures(previous, { jobs, queueVisible }));
  }, [jobs, queueVisible]);
  const onClose = useCallback(() => setState(dismissGenerationFailure), []);
  const onAction = useCallback(() => {
    setState(dismissGenerationFailure);
    openQueueRef.current?.();
  }, []);
  return { visible: Boolean(state.notice), resetKey: state.notice?.sequence, onClose, onAction };
}
