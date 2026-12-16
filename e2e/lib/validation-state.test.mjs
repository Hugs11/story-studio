import assert from 'node:assert/strict';
import test from 'node:test';
import { waitValidationSettled } from './actions.mjs';

test('pastille : compteur absent ne prouve pas valide ; seul is-ok le prouve', async t => {
  let now = 0;
  t.mock.method(Date, 'now', () => now);
  for (const [classes, valid] of [['validation-pill is-ok', true], ['validation-pill is-issues', false], ['validation-pill is-info', false]]) {
    const pill = {
      count: async () => 1,
      getAttribute: async () => classes,
      locator: () => ({ innerText: async () => { throw new Error('compteur absent'); } }),
      first() { return this; },
    };
    const page = {
      locator: () => pill,
      getByText: () => ({ count: async () => 0 }),
      waitForTimeout: async ms => { now += ms; },
    };
    const result = await waitValidationSettled(page, { timeout: 3000 });
    assert.deepEqual(result, { settled: true, count: 0, valid });
  }
});
