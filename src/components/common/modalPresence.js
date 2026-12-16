// Mêmes conventions que `utils/modalSurfaces.js`, plus les dialogues ARIA et natifs.
// L'écran Catalogue porte `data-modal-surface="catalogue"` pour les raccourcis, mais ne couvre
// pas les notifications : il est exclu, sinon ses cartes ne se fermeraient jamais.
export const MODAL_SELECTOR = '[aria-modal="true"], dialog[open], .app-modal-overlay, .modal-overlay, .dialog-overlay, '
  + '[data-modal-surface]:not([data-modal-surface="catalogue"])';
const subscribers = new Set();
let observer = null;

export function hasCoveringModal(doc, { excludeWorkshop = true } = {}) {
  if (!excludeWorkshop) return Boolean(doc.querySelector(MODAL_SELECTOR));
  const stack = doc.getElementById('notification-toast-stack');
  const workshop = doc.querySelector('.audio-workshop');
  return Array.from(doc.querySelectorAll(MODAL_SELECTOR)).some(modal => {
    if (stack && modal.contains(stack)) return false;
    // Le dialogue natif garde la priorité de sa couche système.
    if (modal.matches('dialog[open]')) return true;
    return !(workshop && modal.contains(workshop));
  });
}

export function subscribeModalPresence(callback, options) {
  const doc = document;
  let previous;
  function check() {
    const covering = hasCoveringModal(doc, options);
    if (covering === previous) return;
    previous = covering;
    callback(covering);
  }

  subscribers.add(check);
  if (!observer) {
    observer = new MutationObserver(() => { for (const checkPresence of subscribers) checkPresence(); });
    observer.observe(doc.body, {
      childList: true, subtree: true, attributes: true, attributeFilter: ['open', 'aria-modal', 'class', 'data-modal-surface'],
    });
  }
  check();

  return () => {
    if (subscribers.delete(check) && !subscribers.size) {
      observer.disconnect();
      observer = null;
    }
  };
}
