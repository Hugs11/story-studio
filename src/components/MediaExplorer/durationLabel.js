export function formatDuration(secs) {
  const s = Math.round(secs);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

/** Durée totale d'un son sur la fiche d'un champ : même arrondi que la médiathèque ; `—:—` tant qu'elle est inconnue. */
export function formatTotalDuration(secs) {
  if (!Number.isFinite(secs) || secs <= 0) return '—:—';
  return formatDuration(secs);
}

// Durée affichée d'un son, tirée de la sonde native ; null tant qu'elle manque.
export function audioDurationLabel(item, meta) {
  if (item?.kind !== 'audio' || !item.exists) return null;
  const secs = meta?.duration_secs;
  return Number.isFinite(secs) ? formatDuration(secs) : null;
}
