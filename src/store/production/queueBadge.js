// Marque d'un bouton ou d'un onglet de file : progression en cours, puis erreur durable tant qu'un travail en échec
// reste dans la file (il se retire depuis la file), puis réussite. Une erreur n'est jamais marquée d'une coche.
export function queueBadge({ activeCount = 0, hasErrors = false, hasResults = false } = {}) {
  if (activeCount > 0) return 'active';
  if (hasErrors) return 'error';
  if (hasResults) return 'done';
  return null;
}

export const jobsHaveErrors = jobs => (jobs ?? []).some(job => job.status === 'error');
