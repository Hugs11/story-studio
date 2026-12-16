// Un avis né dans un projet n'appartient qu'à la session de ce projet : il n'est rendu que pour
// l'époque de travail (`store.workEpochRef`) où il a été posé, sans effet de remise à zéro. Une
// fermeture ou une ouverture de projet change l'époque, et l'avis disparaît avec elle.
export function scopeToProject(value, projectKey) {
  return value == null ? null : { projectKey, value };
}

export function readProjectScoped(entry, projectKey) {
  return entry && entry.projectKey === projectKey ? entry.value : null;
}

// Garde d'un geste asynchrone : vraie tant que la session de départ est toujours ouverte. Un
// résultat du projet A arrivé après l'ouverture de B ne publie rien dans B.
export function projectSessionGuard(epochRef) {
  const epoch = epochRef?.current;
  return () => epochRef?.current === epoch;
}

// Avis d'un lot asynchrone : il appartient au projet où le lot est parti (startKey, capturée au départ), pas à celui
// qui est ouvert quand il arrive. Sans époque de départ connue, l'avis suit le projet courant.
export function belongsToCurrentProject(startKey, currentKey) {
  return startKey === undefined || startKey === currentKey;
}

// Un refus dont le motif est passé (vérification des médias terminée) ne reste pas affiché.
export function refusalWhileReason(refusal, reasonHolds) {
  return refusal?.whileReason && !reasonHolds ? null : refusal ?? null;
}
