import test from 'node:test';
import assert from 'node:assert/strict';
import { luniiTransferCompletions, verifiedTransferCount } from '../src/store/catalogue/luniiTransferOutcome.js';

const story = (exemplarId, props) => ({ exemplarId, step: 'done', ...props });
const receipt = (...stories) => ({ status: 'success', result: { stories } });
const sent = receipt(story('a'));
const context = { entries: [{ exemplarId: 'a' }], startPosition: 1 };
const entry = (state, transferCount, kind = 'send') => ({ run: 'run', deviceName: 'Salon', state, kind, transferCount });
const completed = (before, after) => luniiTransferCompletions({ d: before }, { d: after });

test('a verified single transfer produces one success and never replays', () => {
  const count = verifiedTransferCount('send', sent, context);
  assert.equal(count, 1);
  const done = [entry('done', count)];
  assert.deepEqual(completed([entry('running')], done), [
    { run: 'run', success: true, deviceName: 'Salon', sent: 1, repatriated: 0 },
  ]);
  assert.deepEqual(completed([], done), []);
  assert.deepEqual(completed(done, done.map(item => ({ ...item, reported: true }))), []);
});

test('three queued sends yield one success for three stories after the last operation', () => {
  const first = [entry('running'), entry('queued'), entry('queued')];
  const second = [entry('done', 1), entry('running'), entry('queued')];
  const third = [entry('done', 1), entry('done', 1), entry('running')];
  assert.deepEqual(completed(first, second), []);
  assert.deepEqual(completed(second, third), []);
  assert.deepEqual(completed(third, [entry('done', 1), entry('done', 1), entry('done', 1)]), [
    { run: 'run', success: true, deviceName: 'Salon', sent: 3, repatriated: 0 },
  ]);
  assert.equal(verifiedTransferCount('send', receipt(story('a'), story('b'), story('c')), {
    ...context, entries: ['a', 'b', 'c'].map(exemplarId => ({ exemplarId })),
  }), 3);
});

test('interruption, complete failure and cancellation of waiting work suppress success for a run', () => {
  const failed = { run: 'run', success: false, deviceName: 'Salon', sent: 0, repatriated: 0 };
  assert.deepEqual(completed([entry('done', 1), entry('running'), entry('queued')], [
    entry('done', 1), entry('failed'), entry('notStarted'),
  ]), [failed]);
  assert.deepEqual(completed([entry('running')], [entry('failed')]), [failed]);
  assert.deepEqual(completed([entry('running'), entry('queued')], [entry('done', 1), entry('cancelled')]), [failed]);
  assert.deepEqual(completed([entry('running')], [entry('done', 0)]), [failed]);
});

test('local refusals, missing progress evidence and verification warnings suppress success', () => {
  assert.equal(verifiedTransferCount('send', sent, { ...context, refused: [{}] }), 0);
  assert.equal(verifiedTransferCount('send', null, context), 0);
  assert.equal(verifiedTransferCount('send', receipt(), context), 0);
  assert.equal(verifiedTransferCount('send', receipt(story('a', { reason: { code: 'WRITE_WARNING' } })), context), 0);
  assert.equal(verifiedTransferCount('send', { ...sent, status: 'partial' }, context), 0);
  assert.equal(verifiedTransferCount('send', { ...sent, status: 'cancelled' }, context), 0);
});

test('repatriation uses the indexed fiche as evidence and shares a single outcome with sends', () => {
  const snapshot = { status: 'success', outcomes: { indexedNew: 1 }, result: { catalogueFicheId: 'f' } };
  const count = verifiedTransferCount('repatriate', snapshot);
  assert.equal(count, 1);
  assert.equal(verifiedTransferCount('repatriate', { ...snapshot, result: {} }), 0);
  assert.deepEqual(completed([entry('done', 2), entry('running', undefined, 'repatriate')], [
    entry('done', 2), entry('done', count, 'repatriate'),
  ]), [{ run: 'run', success: true, deviceName: 'Salon', sent: 2, repatriated: 1 }]);
});
