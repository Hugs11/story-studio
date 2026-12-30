// Tailles réglables de l'atelier : état, mémorisation (`workshopSizes.js`) et geste commun des poignées verticales
// (forme d'onde de la source, bord bas d'une piste). Aucun geste du moteur : rien n'entre dans l'historique.
import { useCallback, useState } from 'react';
import { dragSize, useSizeDrag, useWindowSizes } from '../common/useWindowSizes.js';
import { boundSourceHeight, readWorkshopSizes, saveWorkshopSizes, withTrackHeight, workshopLayout } from './workshopSizes.js';

/**
 * Tire une hauteur au pointeur (bouton principal seul) : `onHeight(départ + déplacement vertical)` à chaque mouvement,
 * curseur `ns-resize` sur toute la fenêtre, puis `onEnd()` une fois, au relâchement ou à l'annulation.
 * Renvoie un arrêt sans `onEnd`, pour le démontage de la surface.
 */
export function dragHeight(event, startHeight, onHeight, onEnd) {
  return dragSize(event, 'ns-resize', (_, dy) => onHeight(startHeight + dy), onEnd);
}

export function useHeightDrag() {
  return useSizeDrag(dragHeight);
}

export function useWorkshopSizes() {
  const { sizes, setSizes, layout, resizeWindow, saveSizes, drag, change } =
    useWindowSizes(readWorkshopSizes, saveWorkshopSizes, workshopLayout);
  // Défilement vertical des pistes quand la place manque (non retenu : il dépend de la fenêtre).
  const [trackScroll, setTrackScroll] = useState(0);
  const setSourceHeight = useCallback((height) => {
    setSizes((current) => ({ ...current, source: boundSourceHeight(height) }));
  }, []);
  const setTrackHeight = useCallback((index, height) => {
    setSizes((current) => ({ ...current, tracks: withTrackHeight(current.tracks, index, height) }));
  }, []);
  function resizeMedia(event) {
    drag(event, 'ew-resize', dx => change({ media: layout.media - dx }), saveSizes);
  }
  function mediaKey(event) {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
    event.preventDefault();
    event.stopPropagation();
    change({ media: layout.media + (event.key === 'ArrowLeft' ? 10 : -10) });
    saveSizes();
  }
  return { layout, resizeWindow, resizeMedia, mediaKey, sizes, sourceHeight: sizes.source, setSourceHeight, setTrackHeight, saveSizes, trackScroll, setTrackScroll };
}
