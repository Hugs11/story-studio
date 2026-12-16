import { sendReport } from './luniiSend.js';

const pending = entry => entry.state === 'queued' || entry.state === 'running';
const transfer = entry => entry.kind === 'send' || entry.kind === 'repatriate';

export function verifiedTransferCount(kind, snapshot, context) {
  if ((snapshot?.status !== 'success' && !(snapshot?.status === 'cancelled' && snapshot.result?.stories?.some(item => item.step === 'updated'))) || snapshot.error) return 0;
  if (kind === 'repatriate') return snapshot.outcomes?.indexedNew === 1 && snapshot.result?.catalogueFicheId ? 1 : 0;
  if (kind !== 'send' || !context || context.local) return 0;
  const report = sendReport(context, snapshot);
  if (report.refused.length || report.failed.length || report.interrupted || report.notStarted.length
      || report.warning || report.deviceFault || report.done.length !== context.entries.length) return 0;
  return report.done.length;
}

// Runs of transfers that ended between two queue snapshots.
function* endedRuns(previous, current) {
  for (const [deviceId, entries] of Object.entries(current)) {
    if (previous[deviceId] === entries) continue;
    const activeRuns = new Set((previous[deviceId] ?? []).filter(pending).map(entry => entry.run));
    for (const run of activeRuns) {
      const list = entries.filter(entry => entry.run === run);
      const transfers = list.filter(transfer);
      if (!transfers.length || list.some(pending)) continue;
      yield { deviceId, run, list, transfers };
    }
  }
}

const CANCELLED = ['STORYTELLER_SEND_CANCELLED', 'GENERATION_CANCELLED'];
const reasonCode = reason => (reason?.userMessage ?? reason)?.code ?? null;

/**
 * Runs whose transfers failed or were refused (cancellations are the user's own gesture:
 * nothing to announce). `reason` is the first failure, `title` what the user sent.
 */
export function luniiTransferFailures(previous, current) {
  const failures = [];
  for (const { deviceId, run, transfers } of endedRuns(previous, current)) {
    const failed = transfers.filter(entry => entry.state === 'failed' && !CANCELLED.includes(reasonCode(entry.reason)));
    if (!failed.length) continue;
    failures.push({
      deviceId, run, count: failed.length,
      ...(failed[0].failureReplacement ? { replacement: true } : {}),
      kind: failed[0].kind, title: failed[0].title || null, reason: failed[0].reason ?? null,
      deviceFault: failed.some(entry => entry.reason?.deviceFault === true),
      deviceName: failed[0].deviceName || transfers.find(entry => entry.deviceName)?.deviceName || null,
    });
  }
  return failures;
}

export function luniiTransferCompletions(previous, current) {
  const completed = [];
  for (const { run, list, transfers } of endedRuns(previous, current)) {
    const success = list.every(entry => entry.state === 'done' && !entry.reason)
      && transfers.every(entry => entry.transferCount > 0);
    const count = kind => transfers.filter(entry => entry.kind === kind).reduce((total, entry) => total + entry.transferCount, 0);
    completed.push({
      run, success,
      deviceName: transfers.at(-1).deviceName || transfers.find(entry => entry.deviceName)?.deviceName || null,
      ...(success && transfers.some(entry => entry.updatedCount > 0) ? { updated: transfers.reduce((n, entry) => n + (entry.updatedCount ?? 0), 0) } : {}),
      sent: success ? count('send') : 0,
      repatriated: success ? count('repatriate') : 0,
    });
  }
  return completed;
}
