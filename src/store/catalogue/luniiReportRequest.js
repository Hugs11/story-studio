// « Voir le bilan » of a Lunii transfer announced outside the Catalogue: the notice asks,
// the app shell opens the Catalogue, where the Activity journal shows the queue report.
const listeners = new Set();
const subscribers = new Set();
let pending = null;
export const pendingLuniiReport = () => pending;
export const subscribeLuniiReport = listener => { subscribers.add(listener); return () => subscribers.delete(listener); };
export function requestLuniiReport(run) { pending = run; for (const subscriber of subscribers) subscriber(); for (const listener of listeners) listener(); }
export function clearLuniiReport(run) { if (pending === run) { pending = null; for (const subscriber of subscribers) subscriber(); } }
export function onLuniiReportRequest(listener) { listeners.add(listener); return () => listeners.delete(listener); }
