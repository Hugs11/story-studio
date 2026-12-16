import { useEffect, useState } from 'react';
import { FILE_CHANGED_EVENT, FILE_REFRESH_THROTTLE_MS, readPathSnapshot } from '../store/fileMetadataCache';
import { revisionOf } from '../store/fileRevision.js';
import { pathKey, stripWindowsLongPathPrefix } from '../utils/fileUtils';

/**
 * Révision courante du fichier `path`, relue au montage, au retour de focus de la fenêtre
 * (au plus une fois par `FILE_REFRESH_THROTTLE_MS`) et sur `FILE_CHANGED_EVENT`. `null` tant
 * qu'aucun constat n'est établi (ou sans chemin) : elle change quand le fichier est retouché
 * hors de l'application (Audacity, Explorateur, synchro). Pour le transport natif, qui ne charge
 * aucun blob et n'a donc plus l'URL locale comme empreinte.
 */
export function useFileRevision(path) {
  const [state, setState] = useState({ key: null, revision: null });
  const key = path ? pathKey(path) : null;

  useEffect(() => {
    if (!path) return undefined;
    const readable = stripWindowsLongPathPrefix(path.trim());
    let cancelled = false;

    async function read({ allowThrottle = false, force = false } = {}) {
      try {
        const snapshot = await readPathSnapshot(readable, {
          maxAgeMs: allowThrottle ? FILE_REFRESH_THROTTLE_MS : 0,
          force,
        });
        if (cancelled) return;
        const revision = revisionOf(snapshot);
        if (revision === null) return;
        setState((previous) => (previous.key === key && previous.revision === revision ? previous : { key, revision }));
      } catch {
        // Constat impossible : la révision précédente reste valable.
      }
    }

    function handleFocus() {
      void read({ allowThrottle: true });
    }
    function handleChanged(event) {
      if (pathKey(event?.detail?.path ?? '') !== key) return;
      void read({ force: true });
    }

    void read();
    window.addEventListener('focus', handleFocus);
    window.addEventListener(FILE_CHANGED_EVENT, handleChanged);
    return () => {
      cancelled = true;
      window.removeEventListener('focus', handleFocus);
      window.removeEventListener(FILE_CHANGED_EVENT, handleChanged);
    };
  }, [path, key]);

  return state.key === key ? state.revision : null;
}
