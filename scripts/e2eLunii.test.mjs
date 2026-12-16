import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync, mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { prepareLunii, LUNII_STORY_IDS } from '../e2e/lib/lunii.mjs';

function fixture(t) {
  const base = resolve('scratch/e2e-lunii-tests');
  mkdirSync(base, { recursive: true });
  const run = mkdtempSync(join(base, 'run-'));
  t.after(() => rmSync(run, { recursive: true, force: true }));
  return run;
}

test('fixture forwards the optional mount delay to the E2E adapter', t => {
  const { env } = prepareLunii(fixture(t), [{ state: 'detected', mountDelayMs: 2000 }]);
  assert.equal(JSON.parse(env.SS_E2E_LUNII)[0].mountDelayMs, 2000);
});

test('fixture creates the Rust layout, names, stories and additive launch environment', t => {
  const run = fixture(t);
  const { roots, env } = prepareLunii(run, [{ name: '../Salon', stories: 1 }, { name: 'Chambre', state: 'detected' }], { KEEP: 'yes' });
  assert.equal(env.KEEP, 'yes');
  assert.deepEqual(JSON.parse(env.SS_E2E_LUNII), roots.map((root, index) => ({ root, detected: index === 1 })));
  roots.forEach((root, index) => {
    assert.equal(readFileSync(join(root, '.md')).length, 112);
    assert.equal(readFileSync(join(root, '.md')).readUInt16LE(), 6);
    const ids = LUNII_STORY_IDS.slice(0, index + 1);
    assert.deepEqual(readFileSync(join(root, '.pi')), Buffer.from(ids.join('').replaceAll('-', ''), 'hex'));
    assert.equal(readFileSync(join(root, '.pi.hidden')).length, 0);
    assert.equal(readdirSync(join(root, '.content')).length, index + 1);
    for (const id of ids) {
      const story = join(root, '.content', id.slice(-8).toUpperCase());
      const ni = readFileSync(join(story, 'ni'));
      assert.equal(ni.length, 556);
      assert.equal(ni.readUInt32LE(4), 512);
      assert.equal(ni[24], 1);
      assert.equal(readFileSync(join(story, 'sf/000/00000000'), 'utf8'), 'fake media');
    }
  });
  assert.equal(JSON.parse(readFileSync(join(roots[0], '.storystudio/device.json'))).state.name, '../Salon');
  assert.deepEqual(readdirSync(run).sort(), ['lunii-1', 'lunii-2']);
});

test('check state uses a genuinely truncated playlist and stale roots cannot be overwritten', t => {
  const run = fixture(t);
  const { roots } = prepareLunii(run, [{ state: 'check' }]);
  assert.equal(readFileSync(join(roots[0], '.pi')).length, 31);
  assert.throws(() => prepareLunii(run), { code: 'EEXIST' });
});

test('unsupported fixture options fail before device creation', t => {
  const run = fixture(t);
  assert.throws(() => prepareLunii(run, [{ stories: 3 }]));
  assert.deepEqual(readdirSync(run), []);
});
