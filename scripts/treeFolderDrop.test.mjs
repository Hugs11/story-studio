import test from 'node:test';
import assert from 'node:assert/strict';
import { folderImport } from './folderImportHarness.mjs';

const commands = {
  convert_folder_pack_to_named_zip: ({ folderPath }) => {
    if (folderPath === 'pack') return '/cache/pack.zip';
    throw { code: 'IMPORT_EXTRACTED_LUNII_PACK_MISSING' };
  },
  cleanup_session_workspace: () => {},
  load_pack_zip: () => JSON.stringify({ title: 'Pack' }),
  scan_import_folder: ({ folderPath }) => ({ type: 'folder', name: folderPath,
    children: folderPath === 'empty' ? [] : [{ type: 'audio', path: 'chapter.mp3', name: 'chapter.mp3' }] }),
};

test('only ordinary folders follow the target of a mixed drop', async t => {
  const ctx = await folderImport(t, commands);
  const target = ctx.store.addMenu(null);
  await ctx.session.dispatchFiles(null, ['book', 'sound.mp3', 'pack', 'single.zip'], null, {
    folders: ['book', 'pack'], folderMenuId: target,
  });
  const [menu, sound, pack, archive] = ctx.store.readProject().rootEntries;
  assert.deepEqual(menu.children.map(item => item.type), ['menu']);
  assert.equal(menu.children[0].children[0].audio, 'chapter.mp3');
  assert.equal(sound.audio, 'sound.mp3');
  assert.equal(pack.name, 'Pack');
  assert.equal(archive.zipPath, 'single.zip');
  assert.equal(ctx.disk.countCalls('scan_import_folder'), 1);
  assert.equal(ctx.errors.length, 0);
});

test('empty folders give a notice without adding a menu', async t => {
  const ctx = await folderImport(t, commands);
  await ctx.session.dispatchFiles(null, ['empty'], null, { folders: ['empty'] });
  assert.equal(ctx.store.readProject().rootEntries.length, 0);
  assert.equal(ctx.notices.at(-1)?.severity, 'warning');
});

test('simple projects never expand dropped folders', async t => {
  const ctx = await folderImport(t, commands, 'simple');
  const before = structuredClone(ctx.store.readProject());
  await ctx.session.dispatchFiles(null, ['book'], null, { folders: ['book'] });
  assert.deepEqual(ctx.store.readProject(), before);
  assert.equal(ctx.disk.countCalls('scan_import_folder'), 0);
  assert.equal(ctx.errors.length, 1);
});

test('a pack conversion failure never exposes internal tracks', async t => {
  const ctx = await folderImport(t, {
    ...commands,
    convert_folder_pack_to_named_zip: () => { throw new Error('Copy failed'); },
  });
  await ctx.session.dispatchFiles(null, ['pack', 'sound.mp3'], null, { folders: ['pack'] });
  assert.equal(ctx.disk.countCalls('scan_import_folder'), 0);
  assert.equal(ctx.errors.length, 1);
  assert.deepEqual(ctx.store.readProject().rootEntries.map(item => item.audio), ['sound.mp3']);
});

test('a folder scan cannot continue in a replacement project', async t => {
  const ctx = await folderImport(t, {
    ...commands,
    scan_import_folder: args => {
      ctx.store.loadProject({ projectType: 'pack', projectName: 'Next', rootEntries: [] });
      return commands.scan_import_folder(args);
    },
  });
  await ctx.session.dispatchFiles(null, ['book', 'sound.mp3'], null, { folders: ['book'] });
  assert.equal(ctx.store.readProject().projectName, 'Next');
  assert.deepEqual(ctx.store.readProject().rootEntries, []);
});

test('a pack without a title is named after its file', async t => {
  const ctx = await folderImport(t, {
    ...commands,
    load_pack_zip: ({ zipPath }) => JSON.stringify({ title: zipPath.startsWith('old') ? 'MISSING_PACK_TITLE' : 'MISSING NAME' }),
  });
  await ctx.session.dispatchFiles(null, ['old wolf.zip', 'red fox.zip'], null, { folders: [] });
  assert.deepEqual(ctx.store.readProject().rootEntries.map(item => item.name), ['old wolf', 'red fox']);
  assert.equal(ctx.errors.length, 0);
});
