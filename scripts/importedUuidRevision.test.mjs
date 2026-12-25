import test from 'node:test';
import assert from 'node:assert/strict';

import { askImportedUuidRevision } from '../src/hooks/importedUuidRevision.js';

const ORIGINAL = '0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d';

function dialog(answer) {
  const calls = [];
  const show = async (options) => {
    calls.push(options);
    return answer;
  };
  return { show, calls };
}

test('keeping the original UUID leaves the draft untouched', async () => {
  const { show, calls } = dialog('keep');
  const draft = { title: 'Example', uuid: ORIGINAL, originalUuid: ORIGINAL };
  assert.equal(await askImportedUuidRevision(draft, show), draft);
  assert.equal(calls.length, 1);
});

test('renewing draws a fresh UUID', async () => {
  const { show } = dialog('renew');
  const next = await askImportedUuidRevision({ uuid: ORIGINAL, originalUuid: ORIGINAL }, show);
  assert.notEqual(next.uuid, ORIGINAL);
  assert.match(next.uuid, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
});

test('no question when the UUID is not the original one, or has no origin', async () => {
  const { show, calls } = dialog('renew');
  const changed = { uuid: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', originalUuid: ORIGINAL };
  const unknown = { uuid: ORIGINAL, originalUuid: '' };
  assert.equal(await askImportedUuidRevision(changed, show), changed);
  assert.equal(await askImportedUuidRevision(unknown, show), unknown);
  assert.equal(calls.length, 0);
});

test('le nom libre conserve la question garder ou renouveler à la génération après import', async () => {
  for (const answer of ['keep', 'renew']) {
    const { show, calls } = dialog(answer);
    const draft = { namingMode: 'legacy', legacyExportName: 'Mon export', uuid: ORIGINAL, originalUuid: ORIGINAL };
    const next = await askImportedUuidRevision(draft, show);
    assert.equal(calls.length, 1);
    assert.equal(next.namingMode, 'legacy');
    assert.equal(next.legacyExportName, 'Mon export');
    assert.equal(next.uuid === ORIGINAL, answer === 'keep');
  }
});

test('un pack fait avec Story Studio propose d’abord de remplacer l’ancien, les autres de garder les deux', async () => {
  for (const own of [true, false]) {
    const { show, calls } = dialog('keep');
    await askImportedUuidRevision({ uuid: ORIGINAL, originalUuid: ORIGINAL }, show, null, own);
    const { actions, cancelValue } = calls[0];
    assert.deepEqual(actions.map(a => a.value), own ? ['renew', 'keep'] : ['keep', 'renew']);
    assert.deepEqual(actions.filter(a => a.kind === 'primary' && a.autoFocus).map(a => a.value), [own ? 'keep' : 'renew']);
    assert.equal(cancelValue, 'keep');
  }
});
