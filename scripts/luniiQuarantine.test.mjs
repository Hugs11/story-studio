import test from 'node:test';
import assert from 'node:assert/strict';
import { createLuniiGestures } from '../src/store/catalogue/luniiGestures.js';
import { createLuniiDeviceApi } from '../src/store/catalogue/luniiDeviceApi.js';
import { createLuniiDevices, luniiWriteRefusal } from '../src/store/catalogue/luniiDevices.js';
import { createTestI18n } from './i18nTestSetup.mjs';

const device = { id: 'd', name: 'Salon', state: 'ready', stories: [], quarantines: { count: 2, totalBytes: 12000000 } };
const t = createTestI18n().getFixedT('fr');

test('quarantine messages preserve French accents and use a release-specific refusal', () => {
  assert.equal(t('catalogue:lunii.quarantine.unchanged'), 'Aucune copie supprimée. Les copies encore présentes sont conservées par précaution.');
  for (const language of ['fr', 'en', 'it']) {
    const message = createTestI18n().getFixedT(language)('rust:STORYTELLER_RELEASE_UNAVAILABLE');
    assert.doesNotMatch(message, /mise à jour|update|aggiornamento|\w\?\w/i);
    assert.ok(message.includes('Lunii'));
  }
});

test('quarantine release uses the common confirmation and cancellation writes nothing', async () => {
  for (const accept of [false, true]) {
    const confirmations = [], calls = [];
    const gestures = createLuniiGestures({ store: { mutate: async (...args) => calls.push(args) } }, t,
      async (...args) => { confirmations.push(args); return accept; }, () => {});
    await gestures.releaseQuarantines(device);
    assert.equal(confirmations.length, 1);
    assert.match(confirmations[0][1], /Salon/);
    assert.match(confirmations[0][1], /conservées/);
    assert.deepEqual(calls, accept ? [['d', 'releaseQuarantines']] : []);
  }
});

test('quarantine release refuses active sends and replacement recovery before confirmation', async () => {
  for (const blocked of [{ ...device, busy: true, queueActive: true }, { ...device, replacementPending: true }]) {
    let confirmed = false;
    const gestures = createLuniiGestures({}, t, async () => { confirmed = true; }, () => {});
    await gestures.releaseQuarantines(blocked);
    assert.equal(confirmed, false);
    assert.ok(luniiWriteRefusal(blocked, 'releaseQuarantines'));
  }
});

test('quarantine API exposes only the opaque device id', async () => {
  const calls = [];
  const api = createLuniiDeviceApi({ invoke: async (...args) => { calls.push(args); return { outcomes: [] }; } });
  await api.releaseQuarantines('d');
  assert.deepEqual(calls, [['lunii_device_release_quarantines', { deviceId: 'd' }]]);
});

test('quarantine outcome refreshes the panel and reports deletions and retained copies', async () => {
  const detail = { ...device, orphans: [], banner: [] };
  const api = { inspect: async () => detail, releaseQuarantines: async () => ({ device: detail, outcomes: [{ status: 'quarantinesReleased', deleted: 1, retained: 2 }] }) };
  const store = createLuniiDevices(api, { read() {}, write() {} });
  store.reconcile([{ id: 'd', state: 'detected' }]);
  await store.inspect('d');
  await store.mutate('d', 'releaseQuarantines');
  assert.equal(store.getSnapshot().error, null);
  assert.deepEqual(store.getSnapshot().notice, { key: 'catalogue:lunii.quarantine.resultRetained', params: { count: 1, retained: 2 } });
  assert.deepEqual(store.getSnapshot().luniiDevices[0].quarantines, detail.quarantines);
});

test('quarantine outcome without deletions reports retained copies without a zero', async () => {
  const detail = { ...device, orphans: [], banner: [] };
  const api = { inspect: async () => detail, releaseQuarantines: async () => ({ device: detail, outcomes: [{ status: 'quarantinesReleased', deleted: 0, retained: 2 }] }) };
  const store = createLuniiDevices(api, { read() {}, write() {} });
  store.reconcile([{ id: 'd', state: 'detected' }]);
  await store.inspect('d');
  await store.mutate('d', 'releaseQuarantines');
  assert.deepEqual(store.getSnapshot().notice, { key: 'catalogue:lunii.quarantine.unchanged', params: {} });
  for (const language of ['fr', 'en', 'it']) {
    assert.ok(!createTestI18n().getFixedT(language)('catalogue:lunii.quarantine.unchanged').includes('0'));
  }
});

test('quarantine result pluralizes deletions and omits retained zero in all public languages', () => {
  const engine = createTestI18n();
  for (const language of ['fr', 'en', 'it']) {
    const translate = engine.getFixedT(language);
    const one = translate('catalogue:lunii.quarantine.result', { count: 1 });
    const several = translate('catalogue:lunii.quarantine.result', { count: 2 });
    assert.ok(one.includes('1'));
    assert.ok(several.includes('2'));
    assert.notEqual(one.replace('1', ''), several.replace('2', ''));
    assert.ok(!one.includes('0'));
  }
});
