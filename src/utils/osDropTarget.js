// Wry 0.54.4 forwards AppKit's draggingLocation in points even though Tauri
// wraps it in PhysicalPosition. Scaling it again on Retina shifts the target.
export function osDropPoint(position, scaleFactor) {
  if (!position) return null;
  const nav = globalThis.window?.navigator;
  const scale = /^Mac/i.test(nav?.platform) ? 1 : (scaleFactor || 1);
  return { x: position.x / scale, y: position.y / scale };
}

// L'aperçu d'un média est une carte flottante sans voile : ce qu'elle ne couvre pas reste accessible.
const MODAL = '[aria-modal="true"]:not(.media-popover), [role="alertdialog"]';

/** Élément contenu dans une fenêtre modale. */
export const inModal = element => !!element.closest?.(MODAL);

/** Élément sous un dépôt natif, ou `null` quand une fenêtre modale ouverte le recouvre. */
export function dropElementAt({ x, y }) {
  const [el] = document.elementsFromPoint?.(x, y) ?? [document.elementFromPoint(x, y)];
  if (!el || (document.querySelector(MODAL) && !el.closest(MODAL)?.contains?.(el))) return null;
  return el;
}
