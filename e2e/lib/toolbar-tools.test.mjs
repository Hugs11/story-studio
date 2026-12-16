import assert from 'node:assert/strict';
import test from 'node:test';
import { clickMediaTool } from './c5-helpers.mjs';
import { launchSimulatorFromToolbar } from './simulator.mjs';

for (const [name, launch] of [
  ['simulateur', page => launchSimulatorFromToolbar(page, { timeout: 1000 })],
  ['outil média', page => clickMediaTool(page, 'record', { timeout: 1000 })],
]) {
  for (const route of ['direct', 'overflow', 'absent']) {
    test(`${name} : barre absente puis ${route}`, async t => {
      let now = 0;
      let opened = false;
      const clicks = [];
      t.mock.method(Date, 'now', () => now);
      const page = {
        waitForTimeout: async ms => { now += ms; },
        locator: selector => {
          assert.match(selector, /:visible/);
          const type = selector.includes('overflow-menu') ? 'entry' : selector.includes('overflow-trigger') ? 'overflow' : 'direct';
          const locator = {
            first: () => locator,
            count: async () => Number(now >= 500 && type === route),
            click: async ({ timeout }) => {
              assert.ok(timeout > 0 && timeout <= 500);
              if (type === 'entry') assert.equal(opened, true);
              if (type === 'overflow') opened = true;
              clicks.push(type);
            },
          };
          return locator;
        },
      };
      if (route === 'absent') {
        await assert.rejects(launch(page), /introuvable après 1000 ms/);
        assert.equal(now, 1000);
        assert.deepEqual(clicks, []);
      } else {
        await launch(page);
        assert.equal(now, 500);
        assert.deepEqual(clicks, route === 'direct' ? ['direct'] : ['overflow', 'entry']);
      }
    });
  }
}
