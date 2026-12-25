import assert from 'node:assert/strict';
import { join } from 'node:path';
import test from 'node:test';
import { PLATFORM_MANIFEST } from '../../scripts/prepare-platform-tools.mjs';
import { mediaTool } from './media-tools.mjs';

const repoDir = join('depot');
const tools = join(repoDir, 'src-tauri', 'tools');
const only = (...paths) => path => paths.includes(path);

test('mediaTool : outils suivis sous Windows, préparés par plateforme ailleurs', () => {
  const windows = { platform: 'win32', arch: 'x64', repoDir, env: {} };
  for (const name of ['ffmpeg', '7z']) {
    const tracked = join(tools, `${name}.exe`);
    assert.equal(mediaTool(name, { ...windows, exists: only(tracked) }), tracked);
  }
  // Les noms viennent du script de préparation : un renommage là-bas doit se voir ici.
  for (const [platform, arch] of [['linux', 'x64'], ['darwin', 'arm64']]) {
    const { platformName, sevenZip } = PLATFORM_MANIFEST[`${platform}-${arch}`];
    for (const [name, file] of [['ffmpeg', 'ffmpeg'], ['7z', sevenZip.member]]) {
      const prepared = join(tools, platformName, file);
      assert.equal(mediaTool(name, { platform, arch, repoDir, env: {}, exists: only(prepared) }), prepared);
    }
  }
});

test('mediaTool : le dépôt prime sur l’environnement, puis le nom nu pour le PATH', () => {
  const host = { platform: 'linux', arch: 'x64', repoDir };
  const env = { STORY_STUDIO_FFMPEG_PATH: '/opt/ffmpeg', STORY_STUDIO_7Z_PATH: '/opt/7z' };
  const prepared = join(tools, 'linux-x86_64', '7zz');
  assert.equal(mediaTool('7z', { ...host, env, exists: only(prepared) }), prepared);
  assert.equal(mediaTool('7z', { ...host, env, exists: () => false }), '/opt/7z');
  assert.equal(mediaTool('ffmpeg', { ...host, env, exists: () => false }), '/opt/ffmpeg');
  assert.equal(mediaTool('7z', { ...host, env: {}, exists: () => false }), '7z');
});
