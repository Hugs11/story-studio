import assert from 'node:assert/strict';
import test from 'node:test';
import { buildSimulatorSelectionSync } from '../src/workspace/selectionSync.js';

test('simple playback leaves the current editor untouched', () => {
  for (const id of ['root', 'story', 'end-node']) {
    assert.equal(buildSimulatorSelectionSync(id, 1, 'simple'), null);
  }
});

test('menu playback selects and reveals the playing story', () => {
  assert.deepEqual(buildSimulatorSelectionSync('story', 1, 'pack'), {
    selectedIds: new Set(['story']),
    revealRequest: { id: 'story', requestId: 1 },
  });
});
