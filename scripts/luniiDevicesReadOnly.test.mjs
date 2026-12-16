import test from 'node:test';
import assert from 'node:assert/strict';
import { createLuniiDeviceApi } from '../src/store/catalogue/luniiDeviceApi.js';
import { luniiWriteRefusal } from '../src/store/catalogue/luniiDevices.js';

test('only explicit replacement recovery can write while the replacement is pending', () => {
  const pending = { state: 'replacementPending', replacementPending: true };
  assert.equal(luniiWriteRefusal(pending, 'resumeReplacement'), null);
  for (const method of ['repair', 'restore', 'orphan', 'send', 'remove', 'hide', 'nameStory']) assert.equal(luniiWriteRefusal(pending, method), 'STORYTELLER_REPLACEMENT_PENDING');
  assert.equal(luniiWriteRefusal({ ...pending, readOnlyReason: 'volume' }, 'resumeReplacement'), 'STORYTELLER_VOLUME_READ_ONLY');
});

test('facade opts silent inspections into read-only IPC and preserves explicit inspections', async () => {
  const calls = [];
  const api = createLuniiDeviceApi({ invoke: async (command, args) => { calls.push([command, args]); return { id: args.deviceId }; } });
  assert.deepEqual(await api.inspect('d'), { id: 'd' });
  assert.deepEqual(await api.inspect('d', { readOnly: true }), { id: 'd' });
  assert.deepEqual(calls, [['lunii_device_inspect', { deviceId: 'd' }], ['lunii_device_inspect', { deviceId: 'd', readOnly: true }]]);
  await api.inspect('d', { readOnly: false });
  assert.deepEqual(calls[2], ['lunii_device_inspect', { deviceId: 'd', readOnly: false }]);
});

test('silent inspection IPC errors retain their typed user message', async () => {
  const message = { code: 'STORYTELLER_DEVICE_GONE', params: {} };
  const api = createLuniiDeviceApi({ invoke: async () => { throw message; } });
  await assert.rejects(api.inspect('d', { readOnly: true }), error => error.userMessage?.code === message.code || error.code === message.code);
});

test('mount IPC can keep its resulting inspection passive; existing callers still synchronize', async () => {
  const calls = [];
  const api = createLuniiDeviceApi({ invoke: async (command, args) => { calls.push([command, args]); } });
  await api.open('d');
  await api.open('d', { readOnly: true });
  await api.open('d', { readOnly: false });
  assert.deepEqual(calls, [
    ['lunii_device_open', { deviceId: 'd' }],
    ['lunii_device_open', { deviceId: 'd', readOnly: true }],
    ['lunii_device_open', { deviceId: 'd', readOnly: false }],
  ]);
});
