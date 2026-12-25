/** Tab et Maj+Tab restent dans la fenêtre qui porte ce `onKeyDown` (à rendre focalisable : `tabIndex={-1}`). */
export function cycleFocus(event) {
  if (event.key !== 'Tab') return;
  const panel = event.currentTarget;
  const controls = panel.querySelectorAll('input:enabled, button:enabled, summary');
  const first = controls[0];
  const last = controls[controls.length - 1];
  if (!first) event.preventDefault();
  else if (event.shiftKey && (event.target === panel || event.target === first)) {
    event.preventDefault();
    last.focus();
  } else if (!event.shiftKey && event.target === last) {
    event.preventDefault();
    first.focus();
  }
}
