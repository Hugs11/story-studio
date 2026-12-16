// Invalider avant toute restauration ou ouverture : un échec ne doit jamais
// laisser l'instantané d'une course précédente disponible pour la suivante.
// remove est la suppression gardée du parcours (racine et liens vérifiés).
export async function withFreshSnapshot(destination, remove, work) {
  remove(destination);
  return work();
}
