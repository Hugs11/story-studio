import assert from 'node:assert/strict';
import test from 'node:test';
import { exportWindowEvidence } from './c4-export-window.mjs';

const start = { at: 35_402, cmd: 'export_advanced_pack' };
const end = { at: 35_987, cmd: 'catalogue_record_generation' };

test('C4 : E arrivé 4,7 s après la fin IPC est non concluant, même si le document est inchangé', () => {
  const ipc = [start, end,
    { at: 40_705, cmd: 'apply_advanced_gesture', body: { gesture: { gesture: 'create-stage' } } },
    { at: 40_710, cmd: 'read_advanced_graph_view' }];
  assert.equal(exportWindowEvidence(ipc, { keyStartedAt: 40_700, markerIndex: 3 }).observed, false);
});

test('C4 : E borné par départ export et lecture IPC avant la fin est concluant sans IPC de mutation', () => {
  const ipc = [start, { at: 35_500, cmd: 'read_advanced_graph_view' }, end];
  assert.equal(exportWindowEvidence(ipc, { keyStartedAt: 35_480, markerIndex: 1 }).observed, true);
});

test('C4 : fin audio done reconnue, absence de borne ou geste avant export non concluants', () => {
  const ipc = [start, { at: 35_500, cmd: 'read_advanced_graph_view' },
    { at: 35_987, cmd: 'audio_output_notify', body: { notification: 'done' } }];
  assert.equal(exportWindowEvidence(ipc, { keyStartedAt: 35_480, markerIndex: 1 }).observed, true);
  assert.equal(exportWindowEvidence(ipc.slice(0, 2), { keyStartedAt: 35_480, markerIndex: 1 }).observed, false);
  assert.equal(exportWindowEvidence(ipc, { keyStartedAt: 35_480, markerIndex: -1 }).observed, false);
  assert.equal(exportWindowEvidence(ipc, { keyStartedAt: 35_400, markerIndex: 1 }).observed, false);
});
