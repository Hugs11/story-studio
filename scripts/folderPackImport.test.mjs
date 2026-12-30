import test from 'node:test';
import assert from 'node:assert/strict';
import { folderImport } from './folderImportHarness.mjs';

test('folder picker reports invalid archives and reads the next pack', async t => {
  const ctx = await folderImport(t, {
    scan_import_folder: () => ({ type: 'folder', name: 'Books', children:
      ['photos.zip', 'book.zip'].map(path => ({ type: 'zip', name: path, path })) }),
    load_pack_zip: ({ zipPath }) => {
      if (zipPath === 'photos.zip') throw new Error('Invalid archive');
      return JSON.stringify({ title: 'Moon', stageNodes: [
        { squareOne: true, image: 'moon.png', audio: 'moon.mp3', uuid: 'moon-id' },
      ] });
    },
  });
  ctx.disk.answerOpen('Books');
  await ctx.session.handleImportFolder();
  const [folder] = ctx.store.readProject().rootEntries;
  assert.deepEqual(folder.children.map(item => item.name), ['Moon']);
  const [pack] = folder.children;
  assert.equal(pack.coverImage, 'moon.png');
  assert.equal(pack.coverAudio, 'moon.mp3');
  assert.equal(pack.packUuid, 'moon-id');
  assert.equal(ctx.errors.length, 1);
  assert.match(ctx.errors[0].message, /photos\.zip.*Impossible de lire ce fichier/);
  assert.match(ctx.errors[0].technicalDetail, /photos.zip/);
});

for (const source of ['picker', 'tree', 'home']) {
  test(`${source} reports rejected archives once by name`, async t => {
    const tree = { type: 'folder', name: 'Books', children:
      ['photos.zip', 'notes.zip'].map(path => ({ type: 'zip', name: path, path })) };
    const ctx = await folderImport(t, {
      scan_import_folder: () => tree,
      convert_folder_pack_to_named_zip: () => { throw { code: 'IMPORT_EXTRACTED_LUNII_PACK_MISSING' }; },
      load_pack_zip: () => { throw new Error('Invalid archive'); },
    });
    if (source === 'home') await ctx.session.importFolderNodes([tree]);
    if (source === 'tree') await ctx.session.dispatchFiles(null, ['Books'], null, { folders: ['Books'] });
    if (source === 'picker') {
      ctx.disk.answerOpen('Books');
      await ctx.session.handleImportFolder();
    }
    assert.equal(ctx.errors.length, 1);
    assert.match(ctx.errors[0].message, /photos\.zip/);
    assert.match(ctx.errors[0].message, /notes\.zip/);
  });
}

test('replacing the project discards pending archive errors', async t => {
  const ctx = await folderImport(t, {
    scan_import_folder: () => ({ type: 'folder', name: 'Books', children:
      ['photos.zip', 'notes.zip'].map(path => ({ type: 'zip', name: path, path })) }),
    load_pack_zip: ({ zipPath }) => {
      if (zipPath === 'notes.zip') ctx.store.loadProject({ projectType: 'pack', rootEntries: [] });
      throw new Error('Invalid archive');
    },
  });
  ctx.disk.answerOpen('Books');
  await ctx.session.handleImportFolder();
  assert.equal(ctx.errors.length, 0);
});
