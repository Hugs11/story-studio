// Contrat produit de l'avance automatique, partagé par l'effet et le DOM.
export function autoAdvanceMode({ stage, autoPlaybackEnabled, silent }) {
  if (!stage || !stage.controlSettings?.autoplay || !autoPlaybackEnabled || (!stage.okTransition && !stage.exitsPack)) return 'none';
  return !stage.audio || silent ? 'silent' : 'audio';
}

// Une boucle sur le même écran et le même contexte conserve cette clé :
// le harnais signale alors AUTOPLAY_TIMEOUT, jamais un faux vert.
export function simulatorStageKey(stageId, context) {
  return `${stageId}|${context?.actionNodeId ?? ''}|${context?.optionIdx ?? ''}`;
}
