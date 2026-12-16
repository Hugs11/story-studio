// Un usage d'arbre porte un `entryId`, un usage de graphe un `nodePath`. Les
// entrées « Voir l'utilisation dans le projet » (fiche et menu contextuel) vont
// toutes deux au premier usage localisable ; sans gestionnaire pour sa nature,
// l'entrée n'est pas proposée.
export function resolveUsageTarget(item, { onSelectNode, onRevealGraphNode }) {
  if (item?.kind !== 'audio') return null;
  const usage = (item.usages ?? []).find((u) => u.entryId || u.nodePath) ?? null;
  if (usage?.entryId && onSelectNode) {
    return { label: usage.label, go: () => onSelectNode(usage.entryId) };
  }
  if (usage?.nodePath && onRevealGraphNode) {
    return { label: usage.label, go: () => onRevealGraphNode(usage.nodePath) };
  }
  return null;
}

// La sélection monte parfois l'éditeur après ce tour de boucle (rendu différé).
// Attendre son champ évite de focaliser celui de la sélection précédente.
export function revealUsageField(usage, { onSelectNode, onRevealGraphNode }) {
  const observer = new MutationObserver(focus);
  const timeout = setTimeout(() => observer.disconnect(), 2000);
  function focus() {
    const element = [...document.querySelectorAll('[data-media-field]')]
      .find(element => element.dataset.mediaField === usage.field
        && (!usage.entryId || element.dataset.mediaEntry === usage.entryId)
        && (!usage.mediaScope || element.dataset.mediaScope === usage.mediaScope)
        && (!usage.stepId || element.dataset.mediaStep === usage.stepId));
    if (!element) return;
    element.scrollIntoView({ block: 'center' });
    element.tabIndex = -1;
    element.focus();
    observer.disconnect();
    clearTimeout(timeout);
  }
  if (usage.nodePath) onRevealGraphNode?.(usage.nodePath);
  else onSelectNode?.(usage.entryId || 'root');
  requestAnimationFrame(() => { observer.observe(document.body, { childList: true, subtree: true }); focus(); });
}
