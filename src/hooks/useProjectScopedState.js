import { useCallback, useState } from 'react';
import { belongsToCurrentProject, readProjectScoped, scopeToProject } from '../store/projectScopedState.js';

// État d'avis lié à la session du projet (`projectKeyRef` : `store.workEpochRef`). La valeur lue
// vaut null dès que l'époque a changé ; une nouvelle valeur est rattachée à l'époque courante.
// `set(value, startKey)` : un avis né d'un lot parti dans une autre session (`startKey` différente) est ignoré.
//
// Invariant : la lecture compare un ref, sans effet de remise à zéro. L'hôte doit donc se re-rendre au changement
// de projet (vrai pour `AppContent`, que `resetProject`/`loadProject` re-rendent) ; un composant qui ne se re-rend
// pas à ce moment garderait la valeur périmée jusqu'à son rendu suivant.
export function useProjectScopedState(projectKeyRef) {
  const [entry, setEntry] = useState(null);
  const set = useCallback((value, startKey) => {
    const projectKey = projectKeyRef?.current;
    if (!belongsToCurrentProject(startKey, projectKey)) return;
    setEntry(scopeToProject(value, projectKey));
  }, [projectKeyRef]);
  return [readProjectScoped(entry, projectKeyRef?.current), set];
}