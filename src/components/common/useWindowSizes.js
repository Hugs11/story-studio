import { useCallback, useEffect, useRef, useState } from 'react';

export function dragSize(event, cursor, onMove, onEnd) {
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
export function useSizeDrag(start) {
  const stopRef = useRef(null);
  useEffect(() => () => stopRef.current?.(), []);
  return useCallback((...args) => {
    stopRef.current?.();
    stopRef.current = start(...args);
  }, [start]);
}

function viewportSize() {
  return { width: globalThis.window?.innerWidth ?? 1280, height: globalThis.window?.innerHeight ?? 800 };
}

export function windowLayout({ width, height }, viewport, minWidth, minHeight) {
  const fit = (value, min, max) => value == null ? undefined : Math.min(max - 16, Math.max(min, Math.round(value)));
  return { width: fit(width, minWidth, viewport.width), height: fit(height, minHeight, viewport.height) };
}

export function useWindowSizes(readSizes, save, getLayout) {
  const drag = useSizeDrag(dragSize);
  const [viewport, setViewport] = useState(viewportSize);
  useEffect(() => {
    const resize = () => setViewport(viewportSize());
    window.addEventListener('resize', resize);
    return () => window.removeEventListener('resize', resize);
  }, []);
  const [sizes, setSizes] = useState(readSizes);
  // Mémoire écrite au relâchement d'un geste (`saveSizes`), pas à chaque mouvement ni à l'ouverture : la demande
  // passe par un rendu pour écrire les tailles du dernier mouvement.
  const [saveRequest, setSaveRequest] = useState(0);
  const savedRequest = useRef(0);
  useEffect(() => {
    if (saveRequest === savedRequest.current) return;
    savedRequest.current = saveRequest;
    save(sizes);
  }, [saveRequest, sizes, save]);
  const saveSizes = useCallback(() => setSaveRequest((request) => request + 1), []);
  // Le bornage d'affichage ne modifie jamais les préférences, même si on tire une autre poignée.
  const layout = getLayout(sizes, viewport);
  function change(values) {
    setSizes(current => {
      const next = getLayout({ ...current, ...values }, viewportSize());
      const updated = { ...current };
      for (const key of Object.keys(values)) updated[key] = next[key];
      return updated;
    });
  }
  function resizeWindow(event, edge) {
    // La modale reste centrée : les deux bords se déplacent symétriquement.
    const start = layout.height == null || layout.width == null
      ? event.currentTarget.parentNode.getBoundingClientRect()
      : layout;
    drag(event, edge + '-resize', (dx, dy) => {
      const values = {};
      if (edge.includes('e')) values.width = start.width + 2 * dx;
      if (edge.includes('w')) values.width = start.width - 2 * dx;
      if (edge.includes('s')) values.height = start.height + 2 * dy;
      if (edge.includes('n')) values.height = start.height - 2 * dy;
      change(values);
    }, saveSizes);
  }
  return { sizes, setSizes, layout, resizeWindow, saveSizes, drag, change };
}
