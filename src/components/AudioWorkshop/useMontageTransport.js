// Transport de la ligne de temps : le montage s'écoute par sa recette (chaque geste la remplace), pas par un
// fichier. Le chemin direct n'est que le son joué le temps que la copie exacte de la recette soit prête : depuis
// un champ, le son du champ (identique au montage à l'ouverture) ; pour un montage vide, le premier son posé,
// gardé tant que le montage a un son. Un changement de chemin recrée le lecteur (lecture arrêtée, aiguille à 0) :
// supprimer le premier son ne doit pas le changer. Un par zone, indépendant de celui de la source
// (`useSourceTransport`).
import { useMemo, useState } from 'react';
import { useSourceTransport } from './useSourceTransport.js';

/** @param {{ fieldFile: string|null, recipe: object|null, sources: Record<string,string>, failed?: boolean }} options */
export function useMontageTransport({ fieldFile, recipe, sources, failed = false }) {
  const firstSource = recipe?.sources?.[0]?.path ?? null;
  const [heldSource, setHeldSource] = useState(firstSource);
  const directSource = firstSource === null ? null : (heldSource ?? firstSource);
  if (directSource !== heldSource) setHeldSource(directSource);
  const exactSource = useMemo(() => (recipe ? { recipe, sources } : null), [recipe, sources]);
  return useSourceTransport({
    path: fieldFile ?? directSource, durationSeconds: null, exactSource, exactFailed: failed, recipeOwner: true,
  });
}
