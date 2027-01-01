// Le rangement du graphe : un seul état pour le bouton et pour le clavier.
//
// Il vivait dans le bouton de la colonne. Le raccourci ne pouvait donc ni
// savoir qu'un rangement était déjà en cours. Il vit ici, une fois, et la
// colonne comme le clavier en lisent le même état. Un refus est annoncé par la
// session d'édition, comme celui de tout autre geste.
//
// Un rangement se comporte comme un déplacement à la main : il écrit la
// position d'auteur tout de suite, et `Ctrl+Z` le défait. Un rangement
// calculé ne devient authored que si l'auteur l'applique explicitement ; le clic
// ou la touche sont cet acte.

import { useCallback, useMemo, useRef, useState } from 'react';

import { NO_FOLD, parcoursLayout } from '../../store/advancedGraphView/graphParcoursLayout.js';

export function useGraphArrangement({ index, applyLayout, disabled = false }) {
  const [busy, setBusy] = useState(false);
  // Le verrou est une ref : deux appuis dans le même tour de boucle ne doivent
  // pas lancer deux rangements, et l'état de React ne serait lu qu'au rendu.
  const running = useRef(false);
  // A node with a duplicate identifier cannot be addressed by any gesture. When
  // every node has one, arranging can never do anything.
  const duplicatesOnly = useMemo(() => Boolean(index?.entries.length)
    && index.entries.every((entry) => entry.node.uniqueId === false), [index]);

  const arrange = useCallback(async (fold = NO_FOLD) => {
    if (!index || !applyLayout || disabled || duplicatesOnly || running.current) return false;
    running.current = true;
    setBusy(true);
    try {
      const { positions } = parcoursLayout(index, fold);
      if (positions.size === 0) return false;
      const entries = [...positions].map(([path, position]) => ({ path, ...position }));
      return await applyLayout(entries) === true;
    } finally {
      running.current = false;
      setBusy(false);
    }
  }, [applyLayout, disabled, duplicatesOnly, index]);

  const unavailable = disabled || duplicatesOnly || !index || !applyLayout;
  return useMemo(() => ({
    busy, disabled: unavailable, duplicatesOnly, arrange,
  }), [arrange, busy, duplicatesOnly, unavailable]);
}
