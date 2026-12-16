// Micro et voix de synthèse lancés depuis le panneau Médias de l'atelier : la prise ou la
// voix devient un fichier de la médiathèque, sélectionné dans le panneau, et s'ouvre dans la source. La voix est
// générée par la file IA (non bloquante) : l'atelier reconnaît la sienne par un identifiant porté par la cible.
import { translateMedia } from '../../i18n/mediaPresentation.js';
import { sourceStem } from './workshopExtract.js';

/** Cible d'une voix demandée par l'atelier : la médiathèque du travail ouvert, marquée par `id`. */
export function workshopVoiceTarget(projectEpoch, id) {
  return { kind: 'mediaLibrary', projectEpoch, workshopVoiceId: id };
}

/**
 * Voix demandées par l'atelier et terminées : `opened` (dans l'ordre de la file) a un fichier à ouvrir dans la source ;
 * `pending` garde les demandes encore en cours. Une voix en échec quitte l'attente (la file IA montre l'erreur).
 * Une voix finie pour une autre époque de travail que `currentEpoch` (le projet a changé, l'atelier est resté ouvert)
 * quitte l'attente sans s'ouvrir : elle reste dans la médiathèque de son projet.
 * @param {Array<{ status: string, resultPath?: string|null, target?: { workshopVoiceId?: string, projectEpoch?: number } }>} jobs
 * @param {string[]} pending
 * @param {number} [currentEpoch] époque du travail ouvert maintenant ; absente, aucun contrôle
 */
export function settleWorkshopVoices(jobs, pending, currentEpoch) {
  if (!pending.length) return { opened: [], pending };
  const waiting = new Set(pending);
  const opened = [];
  for (const job of jobs ?? []) {
    const id = job?.target?.workshopVoiceId;
    if (!id || !waiting.has(id)) continue;
    if (job.status === 'done' && job.resultPath) {
      if (currentEpoch === undefined || job.target.projectEpoch === currentEpoch) opened.push(job.resultPath);
      waiting.delete(id);
    } else if (job.status === 'error') {
      waiting.delete(id);
    }
  }
  // Rien de réglé : la même liste (l'état de l'atelier ne change pas).
  return { opened, pending: waiting.size === pending.length ? pending : pending.filter((id) => waiting.has(id)) };
}

/** Son de la médiathèque tel que la source l'ouvre. */
export function sourceItemOf(path) {
  const name = String(path).split(/[\\/]/).pop() || String(path);
  return { path, name, kind: 'audio', exists: true };
}

/** Notification de l'arrivée d'un son dans les Médias : `kind` = 'record' (prise du micro) ou 'voice'. */
export function arrivalNotice(kind, path, t = translateMedia) {
  const name = sourceStem(sourceItemOf(path).name);
  return kind === 'voice' ? t('workshop:media.voice.arrived', { name }) : t('workshop:media.record.arrived', { name });
}
