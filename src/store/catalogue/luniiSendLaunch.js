// The single launch of a send to a Lunii, shared by the Catalogue and the editors:
// the same queue entry (`enqueueSend`), the same command (`api.send`, i.e.
// `lunii_device_send`), the same contexts for the bilan and the same settling.
// Nothing here renders; the Catalogue adds its operation tracker when it is mounted,
// the editors follow the send by the queue alone.
import { cardTitle } from './entryModel.js';
import { dropIndex, selectionKey, sendContext, sendEntryItems } from './luniiSend.js';

// Like operation trackers, send metadata belongs to the API session, not the screen.
// Completed contexts are kept only for their bilan, until it is dismissed.
const sessions = new WeakMap();

/** Contexts of the sends of one API session (key: the catalogue operations session, else the device API). */
export function luniiSendSession(key) {
  if (!sessions.has(key)) sessions.set(key, { contexts: [], finished: new Set(), settling: new Map(), listeners: new Set() });
  return sessions.get(key);
}
export function notifyLuniiSendSession(session) { for (const listener of session.listeners) listener(); }
export function updateSendContexts(session, update) {
  session.contexts = update(session.contexts);
  notifyLuniiSendSession(session);
}
export function finishSend(session, operationId) {
  session.finished = new Set(session.finished).add(operationId);
  notifyLuniiSendSession(session);
}

/**
 * Queues one send on `deviceId`. `entries` are `{ selection, card }`: a catalogue copy
 * (`{ exemplarId, expectedRevision }`) or an editor's open project (`{ openProject }`).
 * `selectionAt(entry)` gives the selection sent when the entry runs (the Catalogue puts the
 * revision current at that time). `operations()` is the Catalogue's tracker, or null.
 * `index` null appends; otherwise it is an insertion index in the device order.
 * `addContext`/`finish` let a mounted screen render at once (default: the session alone).
 * Returns the queue entry `{ id, finished }`, or null when the device refuses any send.
 */
export function launchLuniiSend({ store, api, session, operations = () => null, deviceId, device, cards, entries, skipped = [], official = [], damaged = [], refused = [], index = null, selectionAt = entry => entry.selection,
  addContext = context => updateSendContexts(session, list => [...list, context]), finish = operationId => finishSend(session, operationId) }) {
  const at = index == null ? device.stories.length : index;
  const rowKey = index == null ? null : device.stories[at]?.key ?? null;
  const requestId = crypto.randomUUID();
  let context;
  return store.enqueueSend(deviceId, { keys: entries.map(e => selectionKey(e.selection)), items: sendEntryItems(entries), title: cards.map(c => cardTitle(c) ?? '').join(', '), dropIndex: at, rowKey }, async (currentDevice = device, queueEntryId) => {
    const startIndex = rowKey == null ? currentDevice.stories.length
      : currentDevice.stories.some(story => story.key === rowKey) ? dropIndex(currentDevice, rowKey)
        : Math.min(at, currentDevice.stories.length);
    try {
      if (!entries.length) {
        context = { ...sendContext({ operationId: `local:${requestId}`, device: currentDevice, startIndex, cards, entries, skipped, official, damaged, refused }), local: true, queueOwned: true };
        addContext(context);
        return { context };
      }
      operations()?.retain?.(requestId);
      const receipt = await api.send({ deviceId, selection: entries.map(selectionAt), position: index == null ? null : startIndex, requestId });
      context = { ...sendContext({ operationId: receipt.operationId, device: currentDevice, startIndex, cards, entries, skipped, official, damaged, refused }), requestId, queueOwned: true, queueEntryId };
      addContext(context);
      const tracker = operations();
      if (tracker) {
        try { await tracker.open(receipt.operationId); }
        catch (error) { store.reportError(error); }
      }
      return { receipt, context };
    } catch (error) {
      operations()?.release?.(requestId);
      throw error;
    }
  }, () => {
    if (context) finish(context.operationId);
    operations()?.release?.(requestId);
  }, operationId => operations()?.state.items[operationId]);
}
