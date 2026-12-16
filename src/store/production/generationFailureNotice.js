import { JOB_STATUS } from './renderQueueWork.js';

// Génération de pack en échec alors que la file n'est pas visible (panneau du bas fermé ou ouvert sur un autre
// onglet) : une seule notification `error` avec « Voir », qui s'ajoute à la marque d'erreur durable de la barre du
// bas (`queueBadge`). Rien quand la file est déjà visible, et la carte se ferme dès qu'elle le devient : l'échec
// se lit alors dans la file.
function failedJobIds(jobs) {
  return new Set((jobs ?? []).filter(job => job.status === JOB_STATUS.ERROR).map(job => job.id));
}

// Les échecs déjà présents au montage ne sont pas annoncés : ils ne viennent pas d'arriver.
export function createGenerationFailureState(jobs) {
  return { failed: failedJobIds(jobs), sequence: 0, notice: null };
}

function sameIds(a, b) {
  return a.size === b.size && [...a].every(id => b.has(id));
}

// Chaque ligne de journal d'un travail renouvelle `jobs` : l'état n'est remplacé que si les échecs ou la carte
// changent, sinon l'hôte se rendrait à chaque ligne de progression.
export function trackGenerationFailures(state, { jobs, queueVisible }) {
  const failed = failedJobIds(jobs);
  const arrived = [...failed].some(id => !state.failed.has(id));
  if (arrived && !queueVisible) {
    // Un nouvel échec remplace la carte et relance son annonce.
    const sequence = state.sequence + 1;
    return { failed, sequence, notice: { sequence } };
  }
  const notice = queueVisible ? null : state.notice;
  if (notice === state.notice && sameIds(failed, state.failed)) return state;
  return { failed, sequence: state.sequence, notice };
}

export function dismissGenerationFailure(state) {
  return state.notice ? { ...state, notice: null } : state;
}
