import { readFileSync } from 'node:fs';

const contract = JSON.parse(readFileSync(new URL('./audio-recipe-v1.json', import.meta.url), 'utf8'));

// Recette v1 complète au sens du contrat (champs requis), avec les sources et
// sauvegardes demandées : les tests de chemins n'ont pas à répéter l'identité.
export function validAudioRecipe(sourcePaths = [], backups = []) {
  const { backups: _contractBackups, ...base } = structuredClone(contract);
  return {
    ...base,
    sources: sourcePaths.map((path, index) => ({ ...structuredClone(contract.sources[0]), id: `source-${index}`, path })),
    tracks: [],
    ...(backups.length > 0 ? { backups } : {}),
  };
}
