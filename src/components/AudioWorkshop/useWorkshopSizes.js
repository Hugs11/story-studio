// Tailles réglables de l'atelier : état, mémorisation (`workshopSizes.js`) et geste commun des poignées verticales
// (forme d'onde de la source, bord bas d'une piste). Aucun geste du moteur : rien n'entre dans l'historique.
import { useCallback, useEffect, useRef, useState } from 'react';
import { boundSourceHeight, readWorkshopSizes, saveWorkshopSizes, withTrackHeight, workshopLayout } from './workshopSizes.js';

/**
 * Tire une hauteur au pointeur (bouton principal seul) : `onHeight(départ + déplacement vertical)` à chaque mouvement,
 * curseur `ns-resize` sur toute la fenêtre, puis `onEnd()` une fois, au relâchement ou à l'annulation.
 * Renvoie un arrêt sans `onEnd`, pour le démontage de la surface.
 */
export function dragHeight(event, startHeight, onHeight, onEnd) {
  return dragSize(event, 'ns-resize', (_, dy) => onHeight(startHeight + dy), onEnd);
}

function dragSize(event, cursor, onMove, onEnd) {
  if (event.button !== 0) return;
  event.preventDefault();
  event.stopPropagation();
  const startX = event.clientX;
  const startY = event.clientY;
  const body = document.body;
  const previous = body.style.cursor;
  body.style.cursor = cursor;
  let active = true;
  const move = (moveEvent) => onMove(moveEvent.clientX - startX, moveEvent.clientY - startY);
  const stop = () => {
    if (!active) return;
    active = false;
    body.style.cursor = previous;
    window.removeEventListener('pointermove', move);
    window.removeEventListener('pointerup', up);
    window.removeEventListener('pointercancel', up);
  };
  const up = () => {
    stop();
    onEnd?.();
  };
  window.addEventListener('pointermove', move);
  window.addEventListener('pointerup', up);
  window.addEventListener('pointercancel', up);
  return stop;
}

/** Arrête aussi la poignée si sa surface disparaît avant le relâchement. */
function useSizeDrag(start) {
  const stopRef = useRef(null);
  useEffect(() => () => stopRef.current?.(), []);
  return useCallback((...args) => {
    stopRef.current?.();
    stopRef.current = start(...args);
  }, [start]);
}

export function useHeightDrag() {
  return useSizeDrag(dragHeight);
}

function viewportSize() {
  return { width: globalThis.window?.innerWidth ?? 1280, height: globalThis.window?.innerHeight ?? 800 };
}

export function useWorkshopSizes() {
  const drag = useSizeDrag(dragSize);
  const [viewport, setViewport] = useState(viewportSize);
  useEffect(() => {
    const resize = () => setViewport(viewportSize());
    window.addEventListener('resize', resize);
    return () => window.removeEventListener('resize', resize);
  }, []);
  const [sizes, setSizes] = useState(readWorkshopSizes);
  // Défilement vertical des pistes quand la place manque (non retenu : il dépend de la fenêtre).
  const [trackScroll, setTrackScroll] = useState(0);
  // Mémoire écrite au relâchement d'un geste (`saveSizes`), pas à chaque mouvement ni à l'ouverture : la demande
  // passe par un rendu pour écrire les tailles du dernier mouvement.
  const [saveRequest, setSaveRequest] = useState(0);
  const savedRequest = useRef(0);
  useEffect(() => {
    if (saveRequest === savedRequest.current) return;
    savedRequest.current = saveRequest;
    saveWorkshopSizes(sizes);
  }, [saveRequest, sizes]);
  const saveSizes = useCallback(() => setSaveRequest((request) => request + 1), []);
  const setSourceHeight = useCallback((height) => {
    setSizes((current) => ({ ...current, source: boundSourceHeight(height) }));
  }, []);
  const setTrackHeight = useCallback((index, height) => {
    setSizes((current) => ({ ...current, tracks: withTrackHeight(current.tracks, index, height) }));
  }, []);
  // Le bornage d'affichage ne modifie jamais les préférences, même si on tire une autre poignée.
  const layout = workshopLayout(sizes, viewport);
  function change(values) {
    setSizes(current => {
      const next = workshopLayout({ ...current, ...values }, viewportSize());
      const updated = { ...current };
      for (const key of Object.keys(values)) updated[key] = next[key];
      return updated;
    });
  }
  function resizeWindow(event, edge) {
    // La modale reste centrée : les deux bords se déplacent symétriquement.
    drag(event, edge + '-resize', (dx, dy) => {
      const values = {};
      if (edge.includes('e')) values.width = layout.width + 2 * dx;
      if (edge.includes('w')) values.width = layout.width - 2 * dx;
      if (edge.includes('s')) values.height = layout.height + 2 * dy;
      if (edge.includes('n')) values.height = layout.height - 2 * dy;
      change(values);
    }, saveSizes);
  }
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
