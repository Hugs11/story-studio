import { isDeepStrictEqual } from 'node:util';

// Trace menus du 06/12/2026 : monter 10:32:22.183/184/186 -> erreur .203 ;
// ecouter 10:32:57.585/585/586 -> erreur .592. Deux appels, une annulation
// entre eux, mêmes arguments métier, jetons distincts. L'erreur porte le jeton
// de sa requête ; la latence de lecture du corps n'entre pas dans le verdict.
export function replayedSourceCancellation(event, { events, ipc }) {
  if (!['audio_workshop_inspect_source', 'audio_workshop_check_source'].includes(event.cmd)) return false;
  try { if (JSON.parse(event.text).code !== 'FILES_TASK_ABANDONED') return false; }
  catch { return false; }
  if (!event.requestId) return false;
  const journal = ipc.filter(call => call.step === event.step);
  const calls = journal.filter(call => call.cmd === event.cmd && call.body?.requestId === event.requestId);
  if (calls.length !== 1) return false;
  const first = calls[0];
  const { requestId: firstId, ...args } = first.body;
  const retry = journal.slice(journal.indexOf(first) + 1).find(call => call.cmd === event.cmd);
  if (!retry) return false;
  if (!first.body?.requestId || !retry.body?.requestId || first.body.requestId === retry.body.requestId) return false;
  const retryId = retry.body.requestId;
  const { requestId: _id, ...retryArgs } = retry.body;
  if (!isDeepStrictEqual(args, retryArgs)) return false;
  if (journal.filter(call => call.cmd === event.cmd && call.body?.requestId === retryId).length !== 1) return false;
  const cancel = journal.find(call => call.cmd === 'audio_source_cancel' && call.body?.requestId === firstId);
  if (!cancel || journal.indexOf(cancel) <= journal.indexOf(first) || journal.indexOf(cancel) >= journal.indexOf(retry)) return false;
  if (first.at > cancel.at || cancel.at > retry.at || retry.at > Date.parse(event.at)) return false;
  if (journal.some(call => call.cmd === 'audio_source_cancel' && call.body?.requestId === retryId)) return false;
  return events.filter(other => other.kind === 'ipc.error' && other.cmd === event.cmd && other.step === event.step
    && [firstId, retryId].includes(other.requestId)).length === 1;
}

export const SOURCE_CANCELLATION_ALLOW = [{
  match: replayedSourceCancellation,
  reason: 'Nettoyage StrictMode ignoré par l’interface : le jeton de la requête en erreur est explicitement annulé, puis la même inspection/vérification est relancée avec les mêmes arguments métier et un nouveau jeton non annulé, sans borne de temps (menus du 06/12/2026, monter 10:32:22.183–203Z et ecouter 10:32:57.585–592Z).',
}];

