// Canevas zoomable de l'atelier (source et ligne de temps), sans bibliothèque externe. Le canevas ne couvre que
// la fenêtre visible, collé en haut à gauche d'un conteneur défilant dont l'espaceur porte la largeur totale : un
// zoom fort ne crée jamais un canevas géant. Le dessin est confié à `paint(context, view)` (`workshopPaint.js`).
//
// `view = { zoom, anchor }` (zoom 1 = toute l'étendue `duration` dans la largeur). Un clic sans glisser place
// l'aiguille (`onSeek`) ; `onPress` reçoit l'appui (position et seconde) pour un glisser ; Ctrl+molette zoome.
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { scrollForAnchor, timeAtPixel, zoomAfterWheel } from './waveformMath.js';

export function WaveformCanvas({
  duration, view, onViewChange, time = 0, following = false, onSeek, onPress = null, onContextMenu = null, onHover = null, paint, label,
  className = '', repaintKey, cursor = undefined, zoomLocked = false, paintOverlay = null,
}) {
  const scrollerRef = useRef(null);
  const canvasRef = useRef(null);
  // Calque de l'aiguille (`paintOverlay`) : repeint seul à chaque image de lecture ; le fond (`paint`) ne change pas.
  const overlayRef = useRef(null);
  const pointerRef = useRef(null);
  const [viewport, setViewport] = useState({ width: 0, height: 0 });
  const [scrollLeft, setScrollLeft] = useState(0);
  const zoom = view.zoom;
  const totalWidth = Math.max(viewport.width, Math.round(viewport.width * zoom));
  const pixelsPerSecond = duration > 0 ? totalWidth / duration : 0;

  useEffect(() => {
    const scroller = scrollerRef.current;
    if (!scroller || typeof ResizeObserver === 'undefined') return undefined;
    const measure = () => setViewport({ width: scroller.clientWidth, height: scroller.clientHeight });
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(scroller);
    return () => observer.disconnect();
  }, []);

  // Zoom : garder `anchor.time` sous la colonne `anchor.x` (défaut : le milieu de la fenêtre).
  useLayoutEffect(() => {
    const scroller = scrollerRef.current;
    if (!scroller || !view.anchor || !pixelsPerSecond) return;
    const x = view.anchor.x ?? viewport.width / 2;
    scroller.scrollLeft = scrollForAnchor(view.anchor.time, x, pixelsPerSecond, viewport.width, totalWidth);
    setScrollLeft(scroller.scrollLeft);
  }, [view, pixelsPerSecond, viewport.width, totalWidth]);

  // Pendant la lecture, l'aiguille qui sort de la fenêtre ramène la fenêtre sur elle.
  useEffect(() => {
    const scroller = scrollerRef.current;
    if (!following || !scroller || zoom <= 1 || !pixelsPerSecond) return;
    const x = time * pixelsPerSecond - scroller.scrollLeft;
    if (x < 0 || x > viewport.width) {
      scroller.scrollLeft = scrollForAnchor(time, viewport.width * 0.1, pixelsPerSecond, viewport.width, totalWidth);
      setScrollLeft(scroller.scrollLeft);
    }
  }, [following, time, zoom, pixelsPerSecond, viewport.width, totalWidth]);

  // Ctrl+molette : écouteur natif non passif, le défilement de la page ne doit pas partir.
  const wheelRef = useRef(null);
  wheelRef.current = { zoom, pixelsPerSecond, scrollLeft, duration, onViewChange, zoomLocked };
  useEffect(() => {
    const scroller = scrollerRef.current;
    if (!scroller) return undefined;
    function handleWheel(event) {
      if (!event.ctrlKey) return;
      event.preventDefault();
      const state = wheelRef.current;
      // Pendant un rognage ou un déplacement, le zoom est figé.
      if (state.zoomLocked) return;
      const x = event.clientX - scroller.getBoundingClientRect().left;
      const next = zoomAfterWheel(state.zoom, event.deltaY);
      if (next === state.zoom) return;
      state.onViewChange({ zoom: next, anchor: { time: timeAtPixel(x, state.scrollLeft, state.pixelsPerSecond, state.duration), x } });
    }
    scroller.addEventListener('wheel', handleWheel, { passive: false });
    return () => scroller.removeEventListener('wheel', handleWheel);
  }, []);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !viewport.width || !viewport.height || !pixelsPerSecond) return;
    const ratio = window.devicePixelRatio || 1;
    canvas.width = Math.round(viewport.width * ratio);
    canvas.height = Math.round(viewport.height * ratio);
    const context = canvas.getContext('2d');
    if (!context) return;
    context.setTransform(ratio, 0, 0, ratio, 0, 0);
    paint(context, { width: viewport.width, height: viewport.height, scrollLeft, pixelsPerSecond });
  }, [paint, viewport, scrollLeft, pixelsPerSecond, repaintKey]);

  useEffect(() => {
    const canvas = overlayRef.current;
    if (!paintOverlay || !canvas || !viewport.width || !viewport.height || !pixelsPerSecond) return;
    const ratio = window.devicePixelRatio || 1;
    const width = Math.round(viewport.width * ratio);
    const height = Math.round(viewport.height * ratio);
    // Réallouer le canevas l'efface et coûte : seulement quand sa taille change.
    if (canvas.width !== width) canvas.width = width;
    if (canvas.height !== height) canvas.height = height;
    const context = canvas.getContext('2d');
    if (!context) return;
    context.setTransform(ratio, 0, 0, ratio, 0, 0);
    paintOverlay(context, { width: viewport.width, height: viewport.height, scrollLeft, pixelsPerSecond });
  }, [paintOverlay, viewport, scrollLeft, pixelsPerSecond]);

  const locate = useCallback((event) => {
    const scroller = scrollerRef.current;
    const rect = scroller.getBoundingClientRect();
    const x = event.clientX - rect.left;
    return {
      shiftKey: event.shiftKey, x, y: event.clientY - rect.top, time: timeAtPixel(x, scroller.scrollLeft, pixelsPerSecond, duration),
      scrollLeft: scroller.scrollLeft, pixelsPerSecond, left: rect.left, top: rect.top,
    };
  }, [pixelsPerSecond, duration]);

  // Un défilement ou un zoom déplace le son sous un pointeur immobile. Refaire le même repérage qu'à l'appui.
  useEffect(() => {
    if (pointerRef.current && onHover) onHover(locate(pointerRef.current));
  }, [onHover, scrollLeft, locate, viewport]);

  // Garder Maj à jour pour les repérages suivants, même sans nouveau pointermove.
  useEffect(() => {
    const modifiers = (event) => {
      if (event.key === 'Shift' && pointerRef.current) pointerRef.current.shiftKey = event.shiftKey;
    };
    window.addEventListener('keydown', modifiers);
    window.addEventListener('keyup', modifiers);
    return () => {
      window.removeEventListener('keydown', modifiers);
      window.removeEventListener('keyup', modifiers);
    };
  }, []);

  function handlePointerDown(event) {
    if (event.button !== 0 || !duration || !pixelsPerSecond) return;
    const at = locate(event);
    // Un appui devient un glisser au-delà du seuil (`onPress`), sinon un clic qui place l'aiguille.
    if (onPress && onPress(event, { ...at, scroller: scrollerRef.current })) return;
    onSeek?.(at.time);
  }

  return (
    <div
      ref={scrollerRef}
      className={`aw-wave ${className}`}
      role="img"
      aria-label={label}
      onScroll={(event) => setScrollLeft(event.currentTarget.scrollLeft)}
      style={cursor ? { cursor } : undefined}
      onPointerDown={handlePointerDown}
      onPointerMove={onHover ? (event) => {
        pointerRef.current = { clientX: event.clientX, clientY: event.clientY, shiftKey: event.shiftKey };
        if (event.buttons === 0) onHover(locate(event));
      } : undefined}
      onPointerLeave={onHover ? () => { pointerRef.current = null; onHover(null); } : undefined}
      onContextMenu={onContextMenu ? (event) => { event.preventDefault(); onContextMenu(event, locate(event)); } : undefined}
    >
      <div className="aw-wave-spacer" style={{ width: totalWidth }}>
        <canvas ref={canvasRef} className="aw-wave-canvas" style={{ width: viewport.width, height: viewport.height }} />
        {paintOverlay ? (
          <canvas
            ref={overlayRef}
            className="aw-wave-canvas aw-wave-overlay"
            aria-hidden="true"
            style={{ width: viewport.width, height: viewport.height, marginTop: -viewport.height }}
          />
        ) : null}
      </div>
    </div>
  );
}
