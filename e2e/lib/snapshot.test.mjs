import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { withFreshSnapshot } from './snapshot.mjs';
import { runSteps } from './steps.mjs';

for (const fresh of [false, true]) {
  test(`B1 : échec après invalidation, aucun ancien instantané réutilisable (fresh=${fresh})`, async t => {
    mkdirSync(resolve('e2e/artifacts'), { recursive: true });
    const root = mkdtempSync(resolve('e2e/artifacts/b1-snapshot-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    t.mock.method(console, 'log', () => {});
    const destination = join(root, 'instantanes', 'monter');
    mkdirSync(destination, { recursive: true });
    writeFileSync(join(destination, 'ancien.mbah'), 'course antérieure');
    const remove = path => {
      assert.equal(path, destination);
      rmSync(path, { recursive: true, force: true });
    };
    const ctx = { name: 'b1-test', runDir: root, provenance: {}, steps: [],
      check(label, ok) { this.steps.push({ label, ok }); }, finish() {} };
    let restored = false;
    const result = await runSteps(ctx, [
      { name: 'monter', run: () => withFreshSnapshot(destination, remove, () => {
        assert.equal(existsSync(destination), false, 'suppression avant restauration/lancement');
        throw new Error('échec observé avant écriture du nouvel instantané');
      }) },
      { name: 'rouvrir', needs: ['monter'], run: () => { restored = true; } },
    ], { args: fresh ? ['--fresh'] : [], stateFile: join(root, 'etat.json') });
    assert.deepEqual(result.failed, ['monter']);
    assert.equal(restored, false);
    assert.equal(existsSync(destination), false);
  });
}
