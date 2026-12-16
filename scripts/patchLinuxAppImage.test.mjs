import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, writeFile, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  APPIMAGE_RUNTIME,
  APPIMAGE_TOOL,
  assertToolDigest,
  bundledToolDigests,
  deployedPiperLibraryDigests,
  resolveAppImage,
  restoreBundledTools,
  installDirIcon,
  verifyBundledTools,
  XDG_OPEN_WRAPPER,
} from './patch-linux-appimage.mjs';
import { PLATFORM_MANIFEST } from './prepare-platform-tools.mjs';

const FIXTURE_DIGEST = 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad';

test('AppImage tool digests use the Linux pins and the prepared Piper manifest', () => {
  const linux = PLATFORM_MANIFEST['linux-x64'];
  const runtimeFiles = {
    piper: { sha256: 'a'.repeat(64) },
    'libpiper.so': { sha256: 'b'.repeat(64) },
    'libonnxruntime.so.1': { sha256: 'c'.repeat(64) },
    'libonnxruntime_providers_shared.so': { sha256: 'd'.repeat(64) },
  };
  const digests = bundledToolDigests({ runtimeFiles });
  assert.deepEqual(digests, [
    ['ffmpeg', linux.ffmpeg.binarySha256],
    ['7zz', linux.sevenZip.binarySha256],
    ['piper/piper', runtimeFiles.piper.sha256],
    ['piper/libpiper.so', runtimeFiles['libpiper.so'].sha256],
    ['piper/libonnxruntime.so.1', runtimeFiles['libonnxruntime.so.1'].sha256],
    ['piper/libonnxruntime_providers_shared.so', runtimeFiles['libonnxruntime_providers_shared.so'].sha256],
  ]);
  assert.deepEqual(
    deployedPiperLibraryDigests(digests, ['ffmpeg', 'piper', 'libpiper.so', 'libonnxruntime.so.1']),
    [
      ['libpiper.so', runtimeFiles['libpiper.so'].sha256],
      ['libonnxruntime.so.1', runtimeFiles['libonnxruntime.so.1'].sha256],
    ],
  );
  delete runtimeFiles['libonnxruntime_providers_shared.so'];
  assert.throws(
    () => bundledToolDigests({ runtimeFiles }),
    /Missing or invalid SHA-256 for piper\/libonnxruntime_providers_shared\.so/,
  );
});

test('AppImage digest comparison rejects any change to the expected bytes', () => {
  assert.doesNotThrow(() => assertToolDigest(Buffer.from('abc'), FIXTURE_DIGEST, 'tools/7zz'));
  assert.throws(
    () => assertToolDigest(Buffer.from('abd'), FIXTURE_DIGEST, 'tools/7zz'),
    /tools\/7zz SHA-256 mismatch: expected [a-f0-9]{64}, found [a-f0-9]{64}/,
  );
});

test('AppDir tool restoration requires an intact source and preserves executable mode', async (context) => {
  const directory = await mkdtemp(join(tmpdir(), 'story-studio-appimage-tools-'));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const source = join(directory, 'prepared');
  const extracted = join(directory, 'extracted');
  await mkdir(source);
  await mkdir(extracted);
  const original = join(source, '7zz');
  const bundled = join(extracted, '7zz');
  const digests = [['7zz', FIXTURE_DIGEST]];
  await writeFile(original, 'bad source');
  await writeFile(bundled, 'modified during packaging');
  await assert.rejects(restoreBundledTools(source, extracted, digests), /prepared.*SHA-256 mismatch/);
  assert.equal(await readFile(bundled, 'utf8'), 'modified during packaging');
  await writeFile(original, 'abc');
  await chmod(original, 0o755);
  await restoreBundledTools(source, extracted, digests);
  if (process.platform !== 'win32') assert.equal((await stat(bundled)).mode & 0o777, 0o755);
  await verifyBundledTools(extracted, digests);
  await writeFile(bundled, 'modified during repacking');
  await assert.rejects(verifyBundledTools(extracted, digests), /extracted.*SHA-256 mismatch/);
  await rm(bundled);
  await assert.rejects(verifyBundledTools(extracted, digests), { code: 'ENOENT' });
});

test('the AppDir receives the existing Story Studio PNG as a regular .DirIcon', async (context) => {
  const directory = await mkdtemp(join(tmpdir(), 'story-studio-diricon-test-'));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const expected = await readFile(new URL('../src-tauri/icons/128x128@2x.png', import.meta.url));
  await writeFile(join(directory, '.DirIcon'), 'invalid old icon');
  await installDirIcon(directory);
  assert.deepEqual(await readFile(join(directory, '.DirIcon')), expected);
  await installDirIcon(directory);
  assert.deepEqual(await readFile(join(directory, '.DirIcon')), expected);
});

test('AppImage repacking tool is immutable and integrity-pinned', () => {
  for (const artifact of [APPIMAGE_TOOL, APPIMAGE_RUNTIME]) {
    assert.doesNotMatch(artifact.url, /continuous|latest/);
    assert.match(artifact.sha256, /^[a-f0-9]{64}$/);
  }
  assert.equal(APPIMAGE_TOOL.version, '1.9.1');
  assert.match(APPIMAGE_TOOL.url, /\/releases\/download\/1\.9\.1\//);
  assert.equal(APPIMAGE_RUNTIME.version, '20251108');
  assert.match(APPIMAGE_RUNTIME.url, /\/releases\/download\/20251108\//);
});

test('external URL wrapper clears AppImage library and GTK environments', () => {
  for (const variable of [
    'LD_LIBRARY_PATH',
    'GDK_BACKEND',
    'GIO_EXTRA_MODULES',
    'GST_PLUGIN_SYSTEM_PATH',
  ]) {
    assert.match(XDG_OPEN_WRAPPER, new RegExp(`unset [^\\n]*${variable}`));
  }
  assert.match(XDG_OPEN_WRAPPER, /exec "\$candidate" "\$@"/);
  assert.doesNotMatch(XDG_OPEN_WRAPPER, /eval|sh -c/);
});

test('AppImage directory resolution refuses ambiguous bundle outputs', async (context) => {
  const directory = await mkdtemp(join(tmpdir(), 'story-studio-appimage-test-'));
  context.after(async () => {
    const { rm } = await import('node:fs/promises');
    await rm(directory, { recursive: true, force: true });
  });

  await assert.rejects(resolveAppImage(directory), /found 0/);
  await writeFile(join(directory, 'Story Studio.AppImage'), 'fixture');
  assert.equal(
    await resolveAppImage(directory),
    join(directory, 'Story Studio.AppImage'),
  );
  await writeFile(join(directory, 'duplicate.AppImage'), 'fixture');
  await assert.rejects(resolveAppImage(directory), /found 2/);
});
