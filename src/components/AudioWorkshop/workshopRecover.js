// Reprise des publications de l'atelier à l'ouverture d'un projet : `audio_workshop_recover` tranche, d'après le
// projet enregistré, ce qu'une validation interrompue (application fermée avant l'enregistrement) a laissé :
// sortie retirée si rien ne la désigne, journal clos si le projet l'a gardée. Les publications de la session en
// cours (en attente de leur enregistrement) sont laissées en place par le moteur.
// Sans React : l'appel au moteur est injecté.
import { walkProjectMediaReferences } from '../../store/projectModel/index.js';
import { dirname, pathKey } from '../../utils/fileUtils.js';
import { workshopProjectKey } from './workshopProject.js';

const RECOVER_COMMAND = 'audio_workshop_recover';
const ABSOLUTE = /^(?:[a-zA-Z]:[\\/]|[\\/])/;

function isAbsolutePath(path) {
  return typeof path === 'string' && ABSOLUTE.test(path);
}

function uniqueByKey(paths) {
  const seen = new Map();
  for (const path of paths) if (isAbsolutePath(path) && !seen.has(pathKey(path))) seen.set(pathKey(path), path);
  return [...seen.values()];
}

/**
 * Arguments de `audio_workshop_recover` pour un projet relu.
 * `assigned` : toute référence enregistrée (champs, clés de recettes, médiathèque) ; `dependedOn` : matière des
 * recettes ; `mediaDirs` : dossiers où ces fichiers vivent (là où l'atelier écrit ses sorties).
 * @param {{ path: string, data?: object, audioRecipes?: object|null, mediaLibraryPaths?: string[] }} loaded résultat de la lecture
 */
export function recoveryArguments(loaded) {
  const recipes = loaded?.audioRecipes && typeof loaded.audioRecipes === 'object' ? loaded.audioRecipes : {};
  const fields = [];
  try { for (const reference of walkProjectMediaReferences(loaded?.data)) fields.push(reference.path); } catch { /* projet illisible */ }
  const dependedOn = [];
  for (const recipe of Object.values(recipes)) {
    for (const source of recipe?.sources ?? []) dependedOn.push(source?.path);
  }
  const assigned = uniqueByKey([...fields, ...Object.keys(recipes), ...(loaded?.mediaLibraryPaths ?? [])]);
  return {
    project: workshopProjectKey({ savePath: loaded?.path }),
    mediaDirs: uniqueByKey(assigned.map((path) => dirname(path))),
    assigned,
    dependedOn: uniqueByKey(dependedOn),
  };
}

/**
 * À appeler à l'ouverture d'un projet enregistré. Ne lève jamais : la reprise ne doit pas empêcher l'ouverture.
 * @returns {Promise<object[]>} rapports du moteur (`[]` si la reprise n'a pas pu s'exécuter)
 */
export async function recoverWorkshopPublications({ invoke, loaded, onError = () => {} }) {
  if (!loaded?.path) return [];
  try {
    const reports = await invoke(RECOVER_COMMAND, recoveryArguments(loaded));
    return Array.isArray(reports) ? reports : [];
  } catch (error) {
    onError(error);
    return [];
  }
}
