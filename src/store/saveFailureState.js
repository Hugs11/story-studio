export const initialSaveFailureState = {
  saveFailure: null,
  lastSavedAt: null,
  announcement: null,
};

export function shouldAnnounce(previous, next) {
  return !previous.saveFailure && next.announcement !== null;
}

export function saveFailureReducer(state, event) {
  if (event.type === 'reset') return initialSaveFailureState;
  if (event.type === 'saved') {
    // Une copie de reprise ne répare pas une écriture refusée vers le fichier projet.
    if (event.recovery && state.saveFailure && !state.failureIsRecovery) return state;
    return { ...initialSaveFailureState, lastSavedAt: event.at };
  }
  if (event.type === 'dismiss') return { ...state, announcement: null };
  if (event.type !== 'failed') return state;
  if (event.recovery && state.saveFailure && !state.failureIsRecovery) return state;

  const saveFailure = {
    firstAt: state.saveFailure?.firstAt ?? event.at,
    lastAt: event.at,
    reason: event.reason,
    path: event.path,
  };
  return {
    ...state,
    saveFailure,
    failureIsRecovery: Boolean(event.recovery),
    announcement: !state.saveFailure && event.kind === 'auto' ? saveFailure : state.announcement,
  };
}
