// Publications de l'atelier en attente de confirmation. Valider ne sauvegarde pas le projet : le montage
// est publié et affecté au champ, puis la publication attend ici. Au prochain enregistrement réussi du projet
// (manuel ou « Enregistrer sous » ; pas l'automatique) dont le contenu écrit désigne la sortie, `confirm_assigned` ferme son journal.
// Un enregistrement parti avant l'affectation ne la désigne pas : il ne confirme rien. Ce qui n'est jamais
// confirmé (application fermée, projet quitté) est tranché par `audio_workshop_recover` à l'ouverture.
// Sans React : l'appel au moteur est injecté.
import { walkProjectMediaReferences } from '../../store/projectModel/index.js';
import { basename, pathKey } from '../../utils/fileUtils.js';

const CONFIRM_COMMAND = 'audio_workshop_confirm_assigned';

/** @type {{ publicationId: string, output: string, project: string }[]} */
let waiting = [];

/** Met une publication en attente (sans identifiant, il n'y a rien à confirmer). */
export function holdPublication({ publicationId, output, project }) {
  if (!publicationId || !output) return;
  waiting.push({ publicationId, output, project });
}

export function waitingPublications() {
  return waiting.map((entry) => ({ ...entry }));
}

export function resetWaitingPublications() {
  waiting = [];
}

/**
 * La sortie est-elle désignée par le projet écrit ? Recette (clé), référence média du projet ou médiathèque,
 * au chemin près ; une recette dont le chemin a été rangé ailleurs à l'enregistrement garde son nom de fichier.
 * @param {{ output: string }} entry
 * @param {{ project?: object|null, audioRecipes?: object|null, mediaLibraryPaths?: string[] }} saved
 */
export function savedProjectReferences(entry, saved) {
  const wanted = pathKey(entry.output);
  const recipePaths = saved?.audioRecipes && typeof saved.audioRecipes === 'object' ? Object.keys(saved.audioRecipes) : [];
  if (recipePaths.some((path) => pathKey(path) === wanted)) return true;
  if ((saved?.mediaLibraryPaths ?? []).some((path) => pathKey(path) === wanted)) return true;
  if (saved?.project) {
    try {
      for (const reference of walkProjectMediaReferences(saved.project)) {
        if (pathKey(reference.path) === wanted) return true;
      }
    } catch { /* projet illisible : seule la recette compte */ }
  }
  const name = basename(entry.output);
  return recipePaths.some((path) => basename(path) === name);
}

/**
 * À appeler après chaque enregistrement réussi. Confirme les publications que le projet écrit désigne ; les
 * autres restent en attente. Une confirmation refusée par le moteur est journalisée (la reprise tranchera).
 * `project` limite la confirmation à une session, notamment celle de l'agrégateur sans sauvegarde de projet.
 * @returns {Promise<{ confirmed: string[], failed: { publicationId: string, error: any }[] }>}
 */
export async function confirmSavedPublications({ invoke, saved, project, onFailure = () => {} }) {
  const ready = waiting.filter((entry) => (project === undefined || entry.project === project)
    && savedProjectReferences(entry, saved));
  if (ready.length === 0) return { confirmed: [], failed: [] };
  waiting = waiting.filter((entry) => !ready.includes(entry));
  const confirmed = [];
  const failed = [];
  for (const entry of ready) {
    try {
      await invoke(CONFIRM_COMMAND, { publicationId: entry.publicationId });
      confirmed.push(entry.publicationId);
    } catch (error) {
      failed.push({ publicationId: entry.publicationId, error });
      onFailure(entry, error);
    }
  }
  return { confirmed, failed };
}
