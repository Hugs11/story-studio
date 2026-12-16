/** Révision légère d'un fichier (taille et date de modification), sans lire son contenu. */
export function revisionOf(snapshot) {
  if (!snapshot || snapshot.exists === null) return null;
  return `${snapshot.exists ? '1' : '0'}:${snapshot.size ?? ''}:${snapshot.mtimeMs ?? ''}`;
}
