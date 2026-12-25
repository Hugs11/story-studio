import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { buildProfile, zipBytes } from '../../scripts/advanced-export-fixtures.mjs';
import { bundledToolCandidates, mediaTool } from './media-tools.mjs';
import { packVerdict } from './pack-verdict.mjs';

const here = dirname(fileURLToPath(import.meta.url));
function fixture(t) {
  const artifacts = resolve(here, '../artifacts');
  mkdirSync(artifacts, { recursive: true });
  const dir = mkdtempSync(join(artifacts, 'pack-verdict-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const profile = buildProfile('export-mvp');
  const zip = join(dir, 'export-mvp.zip');
  writeFileSync(zip, profile.zip);
  return { dir, zip, profile };
}

test('packVerdict : vraie archive, vrai 7z du dépôt, chaque écran et son partagé', async t => {
  const { dir, zip, profile } = fixture(t);
  // Suivi par Git sous Windows ; ailleurs, préparé dans le dossier de la plateforme.
  const bundled = bundledToolCandidates('7z').find(path => existsSync(path));
  assert.ok(bundled, '7-Zip du dépôt absent : lancer node scripts/prepare-platform-tools.mjs');
  assert.equal(mediaTool('7z'), bundled);
  const page = {};
  const out = join(dir, 'verdict');
  const readbackResult = { ok: true, validation: { valid: true } };
  const luniiqtResult = { ok: true, stage_count: profile.story.stageNodes.length };
  const calls = [];
  const result = await packVerdict(page, zip, out, {
    readback: async (...args) => { calls.push(['readback', ...args]); return readbackResult; },
    luniiqt: (...args) => { calls.push(['luniiqt', ...args]); return luniiqtResult; },
  });
  assert.equal(result.ok, true);
  assert.equal(result.readback, readbackResult);
  assert.equal(result.luniiqt, luniiqtResult);
  assert.deepEqual(calls, [['readback', page, zip, join(out, 'readback')], ['luniiqt', zip]]);
  assert.deepEqual(Object.keys(result.stories).sort(), profile.story.stageNodes.map(stage => stage.name).sort());
  for (const stage of profile.story.stageNodes) {
    assert.equal(result.stories[stage.name], join(out, 'extracted', 'assets', stage.audio));
    assert.equal(existsSync(result.stories[stage.name]), true, stage.name);
  }
  const shared = profile.story.stageNodes.filter(stage => stage.audio === 'partagee.wav');
  assert.equal(shared.length, 2);
  assert.equal(result.stories[shared[0].name], result.stories[shared[1].name]);
});

for (const failed of ['readback', 'luniiqt']) {
  test(`packVerdict : ${failed}.ok faux interdit un verdict positif`, async t => {
    const { dir, zip } = fixture(t);
    const result = await packVerdict({}, zip, join(dir, 'verdict'), {
      readback: async () => ({ ok: failed !== 'readback' }),
      luniiqt: () => ({ ok: failed !== 'luniiqt' }),
    });
    assert.equal(result.ok, false);
    assert.equal(result[failed].ok, false);
    assert.ok(Object.values(result.stories).every(path => existsSync(path)));
  });
}

test('packVerdict : un nom dupliqué est une erreur nommée, même avec audio partagé', async t => {
  const { dir, zip, profile } = fixture(t);
  profile.story.stageNodes[2].name = profile.story.stageNodes[1].name;
  writeFileSync(zip, zipBytes([
    ['story.json', JSON.stringify(profile.story)],
    ...profile.assets.map(([name, bytes]) => [`assets/${name}`, bytes]),
  ]));
  await assert.rejects(packVerdict({}, zip, join(dir, 'verdict'), {
    readback: () => ({ ok: true }), luniiqt: () => ({ ok: true }),
  }), { name: 'PackStoryNameAmbiguousError' });
});
