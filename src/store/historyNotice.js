// Une rafale remplace le contenu de la même carte. La séquence relance son minuteur,
// même si deux gestes successifs annoncent exactement le même texte.
export const HISTORY_NOTICE_DURATION_MS = 4000;

export function createHistoryNoticeController({ show, hide }) {
  let sequence = 0;
  return {
    // `step` vaut null quand il n'y avait rien à défaire.
    announce(step) {
      if (!step) return;
      show({ direction: step.direction, action: step.action, sequence: ++sequence });
    },
    close: hide,
  };
}
