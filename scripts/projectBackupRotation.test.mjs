import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { createDiskHarness } from './tauriDiskHarness.mjs';
import { validAudioRecipe } from './fixtures/validAudioRecipe.mjs';

const { saveProject, loadProjectFromPath } = await import('../src/store/projectIO.js');
const { normalizeProjectData } = await import('../src/store/projectModel.js');
const { KEYS } = await import('../src/store/persistentSettings.js');
const { normalizeWindowsPath } = await import('../src/utils/fileUtils.js');
const { selectStaleAutosaveBackups } = await import('../src/store/autosaveDecision.js');

for (const [label, firstName, secondName] of [
  ['same_basename', 'A/Contes.mbah', 'B/Contes.mbah'],
  ['dotted_basename', 'A/Contes.v2.mbah', 'B/Contes.mbah'],
]) {
  test(`${label}_projects_keep_independent_backup_rotations`, async () => {
    const disk = await createDiskHarness();
    try {
      disk.settings.setItem(KEYS.WORKSPACE_DIR, disk.workspace);
      const backupDir = `${disk.workspace}/sauvegardes/versions-securite`;
      const createProject = (name) => normalizeProjectData({ projectType: 'pack', projectName: name,
        rootEntries: [{ id: 'story', type: 'story', name }] });
      const firstPath = disk.dir(firstName);
      const secondPath = disk.dir(secondName);
      await disk.mkdirp('A'); await disk.mkdirp('B');
      // La limite de cinq est la valeur par défaut. A possède une seule version.
      await saveProject(createProject('A0'), firstPath);
      await saveProject(createProject('A1'), firstPath, null, { backupLimit: 5 });
      const [firstBackup] = await fs.readdir(backupDir);
      const originalBytes = await fs.readFile(`${backupDir}/${firstBackup}`, 'utf8');
      await saveProject(createProject('B0'), secondPath);
      const expected = [originalBytes];
      for (let version = 1; version <= 5; version += 1) {
        expected.push(await fs.readFile(secondPath, 'utf8'));
        // Des instants distincts évitent la collision de noms à la milliseconde.
        await new Promise(resolve => setTimeout(resolve, 12));
        await saveProject(createProject(`B${version}`), secondPath, null, { backupLimit: 5 });
      }
      assert.equal(await disk.exists(firstPath), true, 'le projet A reste intact');
      const backups = await fs.readdir(backupDir);
      const contents = await Promise.all(backups.map(name => fs.readFile(`${backupDir}/${name}`, 'utf8')));
      for (const bytes of expected) {
        assert.ok(contents.includes(bytes),
          `version perdue : ${JSON.parse(bytes).rootEntries[0].name} (${backups.join(', ')})`);
      }
    } finally { await disk.dispose(); }
  });
}

test('rotation matches the exact timestamp suffix, including dotted and regex-like project names', () => {
  const stamp = '2026-01-01T10-00-00-000Z';
  const names = [
    `Contes.${stamp}.mbah`,
    `Contes.v2.${stamp}.mbah`,
    'Contes.notes.mbah',
    'Contes.2026-01-01.mbah',
    `Contes[2].${stamp}.mbah`,
  ];
  const entries = names.map(name => ({ isFile: true, name }));
  assert.deepEqual(selectStaleAutosaveBackups(entries, 'Contes', 0), [names[0]]);
  assert.deepEqual(selectStaleAutosaveBackups(entries, 'Contes.v2', 0), [names[1]]);
  assert.deepEqual(selectStaleAutosaveBackups(entries, 'Contes[2]', 0), [names[4]]);
});

test('shared rotation keeps ambiguous legacy backups readable and prunes only its own oldest version', async () => {
  const disk = await createDiskHarness();
  try {
    disk.settings.setItem(KEYS.WORKSPACE_DIR, disk.workspace);
    const backupDir = `${disk.workspace}/sauvegardes/versions-securite`;
    const project = name => normalizeProjectData({ projectType: 'pack', projectName: name,
      rootEntries: [{ id: 'story', type: 'story', name }] });
    const path = `${await disk.mkdirp('A')}/Contes.mbah`;
    await saveProject(project('legacy'), path);
    await fs.mkdir(backupDir, { recursive: true });
    const legacyPath = `${backupDir}/Contes.2026-01-01T10-00-00-000Z.mbah`;
    await fs.copyFile(path, legacyPath);
    const legacyBytes = await fs.readFile(legacyPath, 'utf8');
    // An identical legacy backup must neither suppress the first identified
    // backup nor be counted in its rotation.
    await saveProject(project('v1'), path, null, { backupLimit: 2 });
    const identified = (await fs.readdir(backupDir)).find(name => name.includes('--'));
    assert.ok(identified);
    assert.equal((await loadProjectFromPath(`${backupDir}/${identified}`)).data.rootEntries[0].name, 'legacy');
    for (const name of ['v2', 'v3']) {
      await new Promise(resolve => setTimeout(resolve, 12));
      await saveProject(project(name), path, null, { backupLimit: 2 });
    }
    const backups = await fs.readdir(backupDir);
    assert.equal(backups.length, 3, 'two identified backups plus the untouched legacy version');
    assert.ok(!backups.includes(identified), 'oldest identified version removed');
    assert.equal(await fs.readFile(legacyPath, 'utf8'), legacyBytes);
    assert.equal((await loadProjectFromPath(legacyPath)).data.rootEntries[0].name, 'legacy');
    const contents = await Promise.all(backups.filter(name => name.includes('--'))
      .map(async name => (await loadProjectFromPath(`${backupDir}/${name}`)).data.rootEntries[0].name));
    assert.deepEqual(contents.sort(), ['v1', 'v2']);
  } finally { await disk.dispose(); }
});

// A project saved at the top of the workspace writes `./fichiers-importes/…`. Its sounds resolve
// from any folder through the workspace, but the sources of an audio edit never do.
async function editedProjectBackup(t, { sourceMissing = false } = {}) {
  const disk = await createDiskHarness();
  t.after(() => disk.dispose());
  disk.settings.setItem(KEYS.WORKSPACE_DIR, disk.workspace);
  const top = sourceMissing ? 'projet' : 'workspace';
  const sound = await disk.writeFile(`${top}/fichiers-importes/conte.wav`, 'conte');
  const source = await disk.writeFile(`${top}/fichiers-importes/voix.wav`, 'voix');
  const project = normalizeProjectData({ projectType: 'pack', projectName: 'Conte', rootAudio: sound });
  const options = { audioRecipes: { [sound]: validAudioRecipe([source]) }, mediaLibraryPaths: [source], backupLimit: 2 };
  const path = disk.dir(top, 'Conte.mbah');
  await saveProject(project, path, null, options);
  if (sourceMissing) {
    await fs.rm(source);
    await disk.writeFile('workspace/fichiers-importes/voix.wav', 'another voice');
  }
  await saveProject({ ...project, projectName: 'Conte 2' }, path, null, options);
  const dir = `${disk.workspace}/sauvegardes/versions-securite`;
  const [name] = await fs.readdir(dir);
  return { disk, sound, source, backup: `${dir}/${name}` };
}

const normalizePath = (path) => path.replaceAll('\\', '/');
const editSource = (opened) => Object.values(opened.audioRecipes)[0].sources[0].path;

test('an audio edit reopens from a safety copy, wherever the copy is put', async (t) => {
  const { disk, sound, source, backup } = await editedProjectBackup(t);
  await disk.mkdirp('ailleurs');
  for (const path of [backup, `${disk.workspace}/Copie.mbah`, `${disk.workspace}/sauvegardes/Copie.mbah`, disk.dir('ailleurs', 'Copie.mbah')]) {
    if (path !== backup) await fs.copyFile(backup, path);
    const opened = await loadProjectFromPath(path);
    assert.equal(normalizeWindowsPath(editSource(opened)), normalizeWindowsPath(source), path);
    assert.equal(normalizeWindowsPath(opened.data.rootAudio), normalizeWindowsPath(sound), path);
  }
});

test('a safety copy never takes a file of the same name for a missing source of an audio edit', async (t) => {
  const { disk, source, backup } = await editedProjectBackup(t, { sourceMissing: true });
  const atWorkspaceTop = `${disk.workspace}/Copie.mbah`;
  await fs.copyFile(backup, atWorkspaceTop);
  for (const path of [backup, atWorkspaceTop]) {
    const found = editSource(await loadProjectFromPath(path));
    assert.equal(normalizeWindowsPath(found), normalizeWindowsPath(source), 'the address the project had');
    assert.equal(await disk.exists(found), false);
  }
});

test('an audio edit made from the sound of another edit still finds it from a safety copy', async (t) => {
  const disk = await createDiskHarness();
  t.after(() => disk.dispose());
  disk.settings.setItem(KEYS.WORKSPACE_DIR, disk.workspace);
  const voice = await disk.writeFile('projet/fichiers-importes/voix.wav', 'voix');
  const first = await disk.writeFile('projet/fichiers-importes/premier.flac', 'premier');
  const second = await disk.writeFile('projet/fichiers-importes/second.flac', 'second');
  const project = normalizeProjectData({ projectType: 'pack', projectName: 'Conte', rootAudio: second });
  const options = { audioRecipes: { [first]: validAudioRecipe([voice]), [second]: validAudioRecipe([first]) }, backupLimit: 2 };
  const path = disk.dir('projet', 'Conte.mbah');
  await saveProject(project, path, null, options);
  // Unlike a plain source, the sound made by an edit is also found through the workspace.
  await fs.rm(first);
  const moved = await disk.writeFile('workspace/fichiers-importes/premier.flac', 'premier');
  await saveProject({ ...project, projectName: 'Conte 2' }, path, null, options);
  const dir = `${disk.workspace}/sauvegardes/versions-securite`;
  const [name] = await fs.readdir(dir);
  for (const opened of [await loadProjectFromPath(path), await loadProjectFromPath(`${dir}/${name}`)]) {
    const recipe = Object.entries(opened.audioRecipes).find(([product]) => product.endsWith('second.flac'))[1];
    assert.equal(normalizeWindowsPath(recipe.sources[0].path), normalizeWindowsPath(moved));
  }
});

test('a safety copy rewrites the sources of known audio edits and keeps every other byte', async (t) => {
  const disk = await createDiskHarness();
  t.after(() => disk.dispose());
  disk.settings.setItem(KEYS.WORKSPACE_DIR, disk.workspace);
  const source = await disk.writeFile('workspace/fichiers-importes/voix.wav', 'voix');
  for (const name of ['conte', 'futur']) await disk.writeFile(`workspace/fichiers-importes/${name}.flac`, name);
  const relative = './fichiers-importes/voix.wav';
  const project = normalizeProjectData({
    projectType: 'pack', projectName: 'Conte', rootAudio: source,
    rootEntries: [{ id: 'story', type: 'story', name: 'Voix', audio: source }],
  });
  const path = `${disk.workspace}/Conte.mbah`;
  await saveProject(project, path, null, { mediaTags: { [source]: ['Papa'] }, mediaLibraryPaths: [source] });
  // The same sound is played by the pack, tagged, and used by two edits, one from a future version.
  const known = JSON.stringify(validAudioRecipe([relative]));
  const future = `{"version":99,"gain":1.0,"sources":[{"path":"${relative}"}]}`;
  const text = (await fs.readFile(path, 'utf8'))
    .replace(/^\{/, () => `{"audioRecipes":{"./fichiers-importes/conte.flac":${known},"./fichiers-importes/futur.flac":${future}},`);
  await fs.writeFile(path, text);
  await saveProject(project, path, null, { backupLimit: 2 });
  const dir = `${disk.workspace}/sauvegardes/versions-securite`;
  const [name] = await fs.readdir(dir);
  assert.equal(await fs.readFile(`${dir}/${name}`, 'utf8'),
    text.replace(known, () => known.replace(JSON.stringify(relative), () => JSON.stringify(normalizePath(source)))));
});
