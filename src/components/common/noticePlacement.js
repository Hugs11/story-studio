import { MODAL_SELECTOR } from './modalPresence.js';

// Le même contrat de fenêtre sert aux minuteurs et au placement de la pile.
// Les fenêtres anciennes sans footer sémantique réservent leur dernière rangée de boutons.
export function placeNoticeStack(stack, doc = document) {
  const surfaces = Array.from(doc.querySelectorAll(MODAL_SELECTOR)).filter(node => !stack.contains(node));
  const native = surfaces.filter(node => node.matches('dialog[open]')).at(-1);
  const host = native || doc.body;
  if (stack.parentNode !== host) host.appendChild(stack);
  const viewportHeight = doc.documentElement.clientHeight;
  let bottom = 16;
  for (const surface of surfaces) {
    const buttons = Array.from(surface.querySelectorAll('button')).filter(node => !stack.contains(node));
    const footers = Array.from(surface.querySelectorAll('footer, [class*="footer"], .dialog-actions'));
    const rects = (footers.length ? footers : buttons).map(node => node.getBoundingClientRect())
      .filter(rect => rect.width > 0 && rect.height > 0 && rect.top >= 0 && rect.top <= viewportHeight)
      .filter(rect => footers.length || rect.top >= surface.getBoundingClientRect().top + surface.getBoundingClientRect().height / 2);
    if (rects.length) {
      const top = footers.length ? Math.min(...rects.map(rect => rect.top)) : Math.max(...rects.map(rect => rect.top));
      bottom = Math.max(bottom, viewportHeight - top + 12);
    }
  }
  // Une fenêtre trop haute ne doit pas réduire les avis à une bande illisible.
  if (viewportHeight - bottom - 20 < 160) bottom = 16;
  stack.style.bottom = `${bottom}px`;
  stack.style.maxHeight = `max(0px, calc(100dvh - ${bottom + 20}px))`;
  return surfaces;
}

export function observeNoticePlacement(stack) {
  let observed = [];
  const resize = new ResizeObserver(() => placeNoticeStack(stack));
  function update() {
    const surfaces = placeNoticeStack(stack);
    const next = [...new Set(surfaces.flatMap(surface => [surface,
      ...surface.querySelectorAll('footer, [class*="footer"], .dialog-actions, button'),
    ]))].filter(node => !stack.contains(node));
    if (next.length === observed.length && next.every((node, index) => node === observed[index])) return;
    resize.disconnect();
    observed = next;
    for (const node of observed) resize.observe(node);
  }
  const mutation = new MutationObserver(update);
  mutation.observe(document.body, { childList: true, subtree: true, attributes: true,
    attributeFilter: ['class', 'open', 'aria-modal', 'data-modal-surface'] });
  window.addEventListener('resize', update);
  document.addEventListener('scroll', update, true);
  update();
  return () => {
    mutation.disconnect();
    resize.disconnect();
    window.removeEventListener('resize', update);
    document.removeEventListener('scroll', update, true);
    if (stack.parentNode !== document.body) document.body.appendChild(stack);
  };
}
