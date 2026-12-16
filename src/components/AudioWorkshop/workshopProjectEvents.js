// Liaison de l'atelier avec la vie du projet : enregistrement réussi (confirme les validations en attente) et
// ouverture (reprise des publications interrompues). Aucun des deux ne doit jamais faire échouer l'enregistrement
// ni l'ouverture : les erreurs sont journalisées.
import { invoke } from '@tauri-apps/api/core';
import { logger } from '../../utils/logger';
import { confirmSavedPublications } from './pendingPublications.js';
import { recoverWorkshopPublications } from './workshopRecover.js';

/** Après un enregistrement réussi : `result` = résultat de `saveProject` (projet, recettes, médiathèque écrits). */
export async function onWorkshopProjectSaved(result) {
  try {
    await confirmSavedPublications({
      invoke,
      saved: { project: result?.project ?? null, audioRecipes: result?.audioRecipes ?? null, mediaLibraryPaths: result?.mediaLibraryPaths ?? [] },
      onFailure: (entry, error) => logger.warn('workshop:confirm-failed', { publicationId: entry.publicationId, error: String(error?.code ?? error) }),
    });
  } catch (error) {
    logger.warn('workshop:confirm-error', { error: String(error?.code ?? error) });
  }
}

/** À l'ouverture d'un projet enregistré (`loaded` = résultat de la lecture). Rend sans attendre l'issue. */
export function onWorkshopProjectOpened(loaded) {
  void recoverWorkshopPublications({
    invoke,
    loaded,
    onError: (error) => logger.warn('workshop:recover-failed', { error: String(error?.code ?? error) }),
  }).then((reports) => {
    const acted = reports.filter((report) => report?.state && report.state !== 'nothingPublished');
    if (acted.length > 0) logger.info(`workshop:recover states=${acted.map((report) => report.state).join(',')}`);
  });
}
