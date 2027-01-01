import { GESTURE_APPLIED } from './authoringSession.js';

// One inspector per window. A click can start the gesture on blur before
// the save or leave command runs, even if the inspector has since unmounted.
let draft = null;
let inFlight = null;

export function stageNodeName(send) {
  draft = send;
  return () => {
    if (draft === send) draft = null;
  };
}

async function applyName(send) {
  try {
    const outcome = await send();
    if (outcome.status !== GESTURE_APPLIED) return false;
    if (draft === send) draft = null;
    return true;
  } catch {
    return false;
  }
}

export function commitNodeName() {
  if (inFlight) return inFlight;
  if (!draft) return null;
  inFlight = applyName(draft).finally(() => { inFlight = null; });
  return inFlight;
}
