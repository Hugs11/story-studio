import test from 'node:test';
import assert from 'node:assert/strict';
import { runner } from './reactHookDriver.mjs';
import { registerHooks } from 'node:module';
registerHooks({ load(url, context, next) {
  return next(url, url.endsWith('.json') ? { ...context, importAttributes: { type: 'json' } } : context);
} });
const { useFloatingSimulator } = await import('../src/hooks/useFloatingSimulator.js');

test('first opening fits above the bottom panel without saving a user position', () => {
  let active = true;
  const host = { left: 20, top: 60, width: 1100, height: 300 };
  const hook = runner(() => useFloatingSimulator(null, { active }));
  hook.render().panelRef.current = {
    parentElement: { getBoundingClientRect: () => host },
    getBoundingClientRect: () => ({ left: 260, top: 128, width: 620, height: 384 }),
  };
  hook.flush();
  const { position, size } = hook.render();
  assert.equal(size?.width, Math.round(276 / 0.62));
  assert.ok(position.y >= 0 && position.y + size.height <= host.height);
  active = false;
  hook.render();
  hook.flush();
  host.height = 600;
  active = true;
  hook.render();
  hook.flush();
  const reopened = hook.render();
  assert.equal(reopened.size?.width ?? 620, 620);
  hook.unmount();
});

test('opening preserves a saved placement that fits', t => {
  const saved = { x: 41, y: 25, width: 400 };
  const previous = globalThis.window;
  globalThis.window = { localStorage: { getItem: () => JSON.stringify(saved) } };
  t.after(() => { if (previous === undefined) delete globalThis.window; else globalThis.window = previous; });
  const hook = runner(() => useFloatingSimulator(null, { active: true, storageKey: 'placement' }));
  hook.render().panelRef.current = {
    parentElement: { getBoundingClientRect: () => ({ width: 900, height: 300 }) },
    getBoundingClientRect: () => saved,
  };
  hook.flush();
  const { position, size } = hook.render();
  assert.deepEqual({ ...position, width: size.width }, saved);
  hook.unmount();
});
