import { useEffect, useRef, useState } from 'react';
import { beforeFicheAbandon } from '../store/catalogue/metadataDraft.js';
import { domId } from '../store/catalogue/viewModes.js';

/** Added cards and explicit navigation from a Lunii share the same reveal and selection. */
export function useCatalogueLanding(landing, { cardsById, order, view, selection, openFiche, abandonGuard }) {
  const landed = useRef(null);
  const [fromLunii, setFromLunii] = useState(null);
  useEffect(() => {
    if (!fromLunii && (!landing || landed.current === landing)) return;
    const ids = (fromLunii ?? landing).ids.filter(id => cardsById.has(id));
    if (fromLunii && !ids.length) setFromLunii(null);
    if (!ids.length) return;
    if (view.filtered && ids.some(id => !order.includes(id))) {
      view.setQuery('');
      view.dispatch({ type: 'reset' });
      return; // Runs again with the complete order.
    }
    function reveal() {
      if (fromLunii && !view.fichePanelVisible) view.toggleFichePanel();
      selection.restore({ ids, anchor: ids[0] }, ids[0]);
      openFiche(ids[0]);
      // The panel narrows the grid: scroll once its columns are settled.
      requestAnimationFrame(() => requestAnimationFrame(() => {
        const card = document.getElementById(domId('catalogue-item', ids[0]));
        card?.scrollIntoView({ block: 'nearest' });
        if (fromLunii) (document.getElementById('catalogue-fiche-open-large') ?? card)?.focus();
      }));
    }
    if (fromLunii) {
      setFromLunii(null);
      reveal();
    } else {
      landed.current = landing;
      void beforeFicheAbandon(abandonGuard, reveal);
    }
  }, [landing, fromLunii, cardsById, order]);

  // Ask before clearing filters, once even if the order needs a second render.
  return id => cardsById.has(id)
    ? () => beforeFicheAbandon(abandonGuard, () => setFromLunii({ ids: [id] }))
    : undefined;
}
