// Transport de la ligne de temps : le montage s'écoute par sa recette (chaque geste la remplace), pas par un
// fichier. `basePath` n'est que le son joué en direct le temps que la copie exacte de la recette soit prête
// (depuis un champ : le son du champ, identique au montage à l'ouverture). Un par zone, indépendant de celui
// de la source (`useSourceTransport`).
import { useMemo } from 'react';
import { useSourceTransport } from './useSourceTransport.js';

/** @param {{ basePath: string|null, recipe: object|null, sources: Record<string,string>, failed?: boolean }} options */
export function useMontageTransport({ basePath, recipe, sources, failed = false }) {
  const exactSource = useMemo(() => (recipe ? { recipe, sources } : null), [recipe, sources]);
  return useSourceTransport({ path: basePath, durationSeconds: null, exactSource, exactFailed: failed, recipeOwner: true });
}
