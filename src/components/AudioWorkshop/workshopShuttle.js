// Navette J/K/L et pré-écoute de l'atelier : fonctions pures (aucun lecteur, aucun React).
// Parité 0.9.13 (`useShuttlePlayback.js` @5948eb8f : `bumpShuttle` l. 174-196, `nudgeWithScrub` l. 162-172 ;
// `audioEditorConstants.js` : `NUDGE_STEP`, `SCRUB_DURATION`, `SHUTTLE_RATES`).

// Valeurs de la navette 0.9.13, désormais détenues par l’atelier.
const NUDGE_STEP = 0.05;
const SCRUB_DURATION = 0.06;
const SHUTTLE_RATES = [1, 2, 4, 8];

/** Vitesses de la navette, dans l'ordre du cycle. */
export { SHUTTLE_RATES };

/** Pas d'une flèche, en secondes. */
export const NUDGE_SECONDS = NUDGE_STEP;

/** Durée de la pré-écoute après une flèche, en secondes. */
export const PRELISTEN_SECONDS = SCRUB_DURATION;

const nextRate = (rate) => SHUTTLE_RATES[Math.min(SHUTTLE_RATES.length - 1, SHUTTLE_RATES.indexOf(rate) + 1)];

/**
 * Geste suivant d'une touche de navette.
 * @param {{ playing: boolean, shuttle: { direction: 'forward'|'reverse', rate: number } | null }} state
 *   `playing` : une lecture est en cours ; `shuttle` : navette annoncée par le moteur (null = lecture ordinaire ou arrêt)
 * @param {'forward'|'stop'|'reverse'} key L, K, J
 * @returns {{ action: 'shuttle', direction: 'forward'|'reverse', rate: number } | { action: 'pause' }}
 */
export function nextShuttleGesture({ playing, shuttle }, key) {
  if (key === 'stop') return { action: 'pause' };
  const same = shuttle && shuttle.direction === key;
  if (same) return { action: 'shuttle', direction: key, rate: nextRate(shuttle.rate) };
  // 0.9.13 : L pendant une lecture ordinaire = ×1 -> ×2 ; L arrêté ou après J = avant ×1 ; J = toujours arrière ×1.
  if (key === 'forward' && playing && !shuttle) return { action: 'shuttle', direction: 'forward', rate: 2 };
  return { action: 'shuttle', direction: key, rate: 1 };
}

/** Navette à annoncer : tout sauf l'avant ×1 (lecture ordinaire). */
export function shuttleIndicator(shuttle) {
  if (!shuttle) return null;
  if (shuttle.direction === 'forward' && shuttle.rate === 1) return null;
  return shuttle;
}

/**
 * Pré-écoute d'une flèche : l'aiguille bouge de `delta` (bornée au son), puis 60 ms (bornées au reste) sont
 * jouées depuis ce point ; l'aiguille revient au point. Rien à jouer au bout du son.
 * @returns {{ point: number, from: number, to: number } | { point: number, from: null, to: null }}
 */
export function nudgePlan(time, delta, duration) {
  const limit = duration > 0 ? duration : Infinity;
  const point = Math.min(Math.max(0, (Number(time) || 0) + delta), limit);
  const to = Math.min(point + PRELISTEN_SECONDS, limit);
  if (!(to > point)) return { point, from: null, to: null };
  return { point, from: point, to };
}
