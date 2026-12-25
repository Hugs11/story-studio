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
