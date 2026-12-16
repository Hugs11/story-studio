// Motif de refus d'un geste (`AUDIO_WORKSHOP_GESTURE_REFUSED`, `params.reason`, liste fermée côté Rust :
// `fn gesture_reason`) -> clé de catalogue. Table littérale : aucune clé construite à l'exécution.
const REFUSAL_KEYS = Object.freeze({
  invalidRecipe: 'workshop:refusal.invalidRecipe',
  unknownTrack: 'workshop:refusal.unknownTrack',
  unknownBlock: 'workshop:refusal.unknownBlock',
  noBlockAtCursor: 'workshop:refusal.noBlockAtCursor',
  emptySelection: 'workshop:refusal.emptySelection',
  invalidRange: 'workshop:refusal.invalidRange',
  frameOverflow: 'workshop:refusal.frameOverflow',
  trackLimit: 'workshop:refusal.trackLimit',
  lastTrack: 'workshop:refusal.lastTrack',
  fadeOnCrossfade: 'workshop:refusal.fadeOnCrossfade',
  noGap: 'workshop:refusal.noGap',
  noAdjacentBlock: 'workshop:refusal.noAdjacentBlock',
  noMarker: 'workshop:refusal.noMarker',
  sourceConflict: 'workshop:refusal.sourceConflict',
});

export const WORKSHOP_REFUSAL_GENERIC_KEY = 'workshop:refusal.generic';
export const WORKSHOP_GESTURE_REFUSED_CODE = 'AUDIO_WORKSHOP_GESTURE_REFUSED';
export const WORKSHOP_REFUSAL_REASONS = Object.freeze(Object.keys(REFUSAL_KEYS));

export function workshopRefusal(reason) {
  return typeof reason === 'string' && Object.hasOwn(REFUSAL_KEYS, reason)
    ? REFUSAL_KEYS[reason]
    : WORKSHOP_REFUSAL_GENERIC_KEY;
}
