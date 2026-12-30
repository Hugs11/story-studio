// Raccourcis de l'atelier : commandes de la portée `audioWorkshop` (transport, marques, gestes du montage).
// Chaque commande est une action de `actions`, selon la zone active.
import { useEffect, useRef } from 'react';
import { MODAL_SURFACE_SELECTOR } from '../../utils/modalSurfaces.js';
import { findShortcutAction, getCurrentShortcuts } from '../../store/keyboardShortcuts.js';

const TYPING_TAGS = new Set(['INPUT', 'TEXTAREA', 'SELECT']);
// Une case ou un curseur ne saisit pas de texte : les flèches restent au transport (comme la maquette).
const NON_TEXT_INPUTS = new Set(['checkbox', 'range', 'radio', 'button']);

function isTyping(target) {
  if (target?.tagName === 'INPUT' && NON_TEXT_INPUTS.has(target.type)) return false;
  return TYPING_TAGS.has(target?.tagName) || !!target?.isContentEditable;
}

// The workshop and its parent funnel are modal surfaces too.
function hasOverlayAboveWorkshop() {
  const workshop = document.querySelector('.aw-ov');
  return [...document.querySelectorAll(MODAL_SURFACE_SELECTOR)].some(overlay => !overlay.contains(workshop));
}

/**
 * @param {{ suspended?: boolean, actions: Record<string, () => void> }} options
 *   actions : playPause, markIn, markOut, clearIn, clearOut, goToIn, goToOut, goStart, goEnd,
 *   nudgeBack, nudgeForward, nudgeBackFar, nudgeForwardFar, shuttleBack, shuttleStop, shuttleForward, zoomIn, zoomOut, close,
 *   placeEnd, placeInsert, placeOverwrite, split, deleteBlock, cutBlock, copyBlock, pasteBlock, marker, markerPrev, markerNext,
 *   zoomRange, undo, redo
 */
export function useWorkshopShortcuts({ suspended = false, actions }) {
  const actionsRef = useRef(actions);
  actionsRef.current = actions;
  useEffect(() => {
    if (suspended) return undefined;
    function handleKeyDown(event) {
      // Les imports de la médiathèque ouvrent un portail au-dessus de l'atelier, qui reste monté.
      if (event.defaultPrevented || hasOverlayAboveWorkshop()) return;
      if (isTyping(event.target)) return;
      // Échap : audioClose est en lecture seule (hors findShortcutAction) ; l'atelier le traite ici. Un geste ou un menu
      // l'ont déjà pris (écouteurs en capture) ; sinon la sélection, puis la fermeture (actions.close).
      if (event.key === 'Escape' && !event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey) {
        event.preventDefault();
        actionsRef.current.close?.();
        return;
      }
      const actionId = findShortcutAction(event, getCurrentShortcuts(), 'audioWorkshop');
      if (!actionId) return;
      const run = actionsRef.current;
      const handlers = {
        audioPlayPause: run.playPause,
        audioMarkIn: run.markIn,
        audioMarkOut: run.markOut,
        audioClearIn: run.clearIn,
        audioClearOut: run.clearOut,
        audioPreviewIn: run.goToIn,
        audioPreviewOut: run.goToOut,
        audioGoStart: run.goStart,
        audioGoEnd: run.goEnd,
        audioNudgeBack: run.nudgeBack,
        audioNudgeFwd: run.nudgeForward,
        audioNudgeBackFar: run.nudgeBackFar,
        audioNudgeFwdFar: run.nudgeForwardFar,
        audioPlaceEnd: run.placeEnd,
        audioPlaceInsert: run.placeInsert,
        audioPlaceOverwrite: run.placeOverwrite,
        audioSplit: run.split,
        audioDeleteBlock: run.deleteBlock,
        audioCopyBlock: run.copyBlock,
        audioCutSelection: run.cutBlock,
        audioPasteBlock: run.pasteBlock,
        audioMarker: run.marker,
        audioMarkerPrev: run.markerPrev,
        audioMarkerNext: run.markerNext,
        audioZoomRange: run.zoomRange,
        audioUndo: run.undo,
        audioRedo: run.redo,
        audioShuttleBack: run.shuttleBack,
        audioShuttleStop: run.shuttleStop,
        audioShuttleFwd: run.shuttleForward,
        audioZoomIn: run.zoomIn,
        audioZoomOut: run.zoomOut,
      };
      const handler = handlers[actionId];
      if (!handler) return;
      // Espace commande la lecture, jamais l'activation du bouton qui a le focus.
      event.preventDefault();
      handler();
    }
    function handleKeyUp(event) {
      if (event.defaultPrevented || hasOverlayAboveWorkshop()) return;
      if (event.key === ' ' && !isTyping(event.target)) event.preventDefault();
    }
    window.addEventListener('keydown', handleKeyDown);
    window.addEventListener('keyup', handleKeyUp);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
      window.removeEventListener('keyup', handleKeyUp);
    };
  }, [suspended]);
}
