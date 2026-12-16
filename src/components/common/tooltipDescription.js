const normalise = value => String(value ?? '').replace(/\s+/g, ' ').trim();
const TRIGGER_SELECTOR = 'button, a, input, textarea, [tabindex], [role="button"]';

// Déclencheur décrit par la bulle : le contrôle survolé ou focalisé, s'il est dans l'enveloppe de la bulle ; sinon
// le premier enfant de l'enveloppe. Un ancêtre focalisable (ligne, bouton parent) n'est jamais décrit à sa place.
export function tooltipTrigger(anchor, target, asChild = false) {
  if (asChild) return anchor;
  const hit = target?.closest?.(TRIGGER_SELECTOR);
  return hit && anchor?.contains?.(hit) ? hit : anchor?.firstElementChild ?? anchor;
}

// Le nom appartient au déclencheur réel (bouton, champ ou texte), pas à son wrapper.
export function tooltipTriggerName(trigger) {
  const labelledBy = trigger.getAttribute('aria-labelledby');
  if (labelledBy) {
    const labels = labelledBy.split(/\s+/).map(id => trigger.ownerDocument.getElementById(id)?.textContent).filter(Boolean);
    if (labels.length) return normalise(labels.join(' '));
  }
  return normalise(trigger.getAttribute('aria-label') || trigger.textContent);
}

// Préserve les autres descriptions ; la fermeture retire uniquement la relation ajoutée ici.
export function describeTooltip(trigger, text, id) {
  if (!trigger || tooltipTriggerName(trigger) === normalise(text)) return () => {};
  const previous = (trigger.getAttribute('aria-describedby') ?? '').split(/\s+/).filter(Boolean);
  if (previous.includes(id)) return () => {};
  trigger.setAttribute('aria-describedby', [...previous, id].join(' '));
  return () => {
    const remaining = (trigger.getAttribute('aria-describedby') ?? '').split(/\s+/).filter(value => value && value !== id);
    if (remaining.length) trigger.setAttribute('aria-describedby', remaining.join(' '));
    else trigger.removeAttribute('aria-describedby');
  };
}
