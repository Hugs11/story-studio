import { useCallback, useMemo, useState } from 'react';
import { createHistoryNoticeController } from '../store/historyNotice.js';

// Annuler / Rétablir du projet, avec la notification de ce qui a été défait.
// Les deux fonctions rendues remplacent `store.undo` / `store.redo` dans la table
// de commandes : clavier, boutons de barre et menus passent donc tous par elles.
export function useHistoryNotice({ undo, redo }) {
  const [notice, setNotice] = useState(null);
  const controller = useMemo(
    () => createHistoryNoticeController({ show: setNotice, hide: () => setNotice(null) }),
    [],
  );
  const undoWithNotice = useCallback(() => {
    const step = undo();
    controller.announce(step);
    return step;
  }, [undo, controller]);
  const redoWithNotice = useCallback(() => {
    const step = redo();
    controller.announce(step);
    return step;
  }, [redo, controller]);
  return { notice, undo: undoWithNotice, redo: redoWithNotice, close: controller.close };
}
