// Issue de l'affectation d'un média à un Écran du graphe, rendue à l'appelant (l'atelier audio s'en sert pour
// savoir si le champ a vraiment changé). Un geste qui n'a pas pu partir (graphe occupé ou verrouillé) n'est
// jamais un succès : `held`.
export function assignSlotMedia({ path, disabled, onAssignMedia, stageUuid, field }) {
  if (!path || !onAssignMedia) return Promise.resolve({ status: 'refused' });
  if (disabled) return Promise.resolve({ status: 'held' });
  return onAssignMedia(stageUuid, field, path);
}
