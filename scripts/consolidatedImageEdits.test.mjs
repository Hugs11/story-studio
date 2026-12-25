// Un projet consolidé garde ses recadrages : la photo d'origine et les réglages
// suivent l'image terminée, et se retrouvent après le déplacement du dossier.
//
// Le vrai `projectIO` travaille sur un disque temporaire ; seuls les dialogues et
// le transport IPC sont doublés.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { createDiskHarness } from './tauriDiskHarness.mjs';

const io = await import('../src/store/projectIO.js');
const { imageEditMetadataPath, readImageEditMetadata, readReopenableImageEdit, writeImageEditMetadata } = await import('../src/store/imageEditMetadata.js');
const { normalizeProjectData } = await import('../src/store/projectModel.js');
const { KEYS } = await import('../src/store/persistentSettings.js');

const TRANSFORM = { scale: 1.4, x: 12, y: -8, rotation: 90 };
const FILTERS = { brightness: 1.2, contrast: 0.9 };
const posix = (path) => path.replace(/\\/g, '/');

async function setup(t) {
  const disk = await createDiskHarness();
  t.after(() => disk.dispose());
  disk.settings.setItem(KEYS.WORKSPACE_DIR, disk.workspace);
  const progress = [];
  return {
    disk,
    progress,
    async editedImage(name, source) {
      const path = await disk.writeFile(`source/images/${name}`, `rendu ${name}`);
      await writeImageEditMetadata(path, { sourcePath: source, transform: TRANSFORM, filters: FILTERS }, { strict: true });
      return path;
    },
    consolidate: (project, destination = disk.dir('portable')) => io.consolidateProject(
      project, disk.dir('source/Renard.mbah'), destination, (step) => progress.push(step.params),
    ),
    // Autre emplacement, et plus rien à l'ancien : ni le dossier, ni les photos.
    async move() {
      await fs.rename(disk.dir('portable'), disk.dir('ailleurs'));
      await fs.rm(disk.dir('source'), { recursive: true, force: true });
      await fs.rm(disk.dir('photos'), { recursive: true, force: true });
    },
    async moveAndOpen(result) {
      await this.move();
      return io.loadProjectFromPath(disk.dir('ailleurs', posix(result.path).split('/').pop()));
    },
  };
}

const packWith = (...images) => normalizeProjectData({
  projectName: 'Renard',
  projectType: 'pack',
  rootEntries: images.map((itemImage, index) => ({ id: `s${index}`, type: 'story', name: `Histoire ${index}`, itemImage })),
});
const imagesOf = (project) => project.rootEntries.map((entry) => entry.itemImage);

async function treeOf(dir) {
  const entries = await fs.readdir(dir, { recursive: true, withFileTypes: true });
  const files = entries.filter((entry) => entry.isFile()).map((entry) => `${entry.parentPath}/${entry.name}`).sort();
  return Promise.all(files.map(async (path) => [path, await fs.readFile(path, 'utf8')]));
}

async function assertReopens(disk, image, photo) {
  const metadata = await readImageEditMetadata(image);
  assert.ok(metadata, `réglages retrouvés pour ${image}`);
  assert.equal(await disk.readFile(metadata.sourcePath), photo);
  assert.ok(posix(metadata.sourcePath).startsWith(disk.dir('ailleurs')), metadata.sourcePath);
  assert.deepEqual(metadata.transform, TRANSFORM);
  assert.deepEqual(metadata.filters, FILTERS);
}

test('la photo d’origine et les réglages suivent la copie, même déplacée ; le projet de départ reste intact', async (t) => {
  const { disk, editedImage, consolidate, ...bench } = await setup(t);
  const photo = await disk.writeFile('photos/vacances.jpg', 'photo entière');
  const project = packWith(await editedImage('couverture.png', photo));
  const before = { project: structuredClone(project), source: await treeOf(disk.dir('source')), photos: await treeOf(disk.dir('photos')) };

  const result = await consolidate(project);
  assert.deepEqual(result.errors, []);
  assert.equal(result.copiedCount, 2, 'l’image et sa photo');
  assert.deepEqual(project, before.project);
  assert.deepEqual(await treeOf(disk.dir('source')), before.source);
  assert.deepEqual(await treeOf(disk.dir('photos')), before.photos);

  // Contrat des versions plus anciennes : un `sourcePath` absolu et existant.
  const sidecar = JSON.parse(await disk.readFile(imageEditMetadataPath(imagesOf(result.project)[0])));
  assert.equal(sidecar.version, 1);
  assert.equal(await disk.readFile(sidecar.sourcePath), 'photo entière');

  const moved = await bench.moveAndOpen(result);
  await assertReopens(disk, imagesOf(moved.data)[0], 'photo entière');
});

test('deux images de la même photo : une seule copie, nombres et progression justes', async (t) => {
  const { disk, progress, editedImage, consolidate, ...bench } = await setup(t);
  const photo = await disk.writeFile('photos/vacances.jpg', 'photo entière');
  const result = await consolidate(packWith(await editedImage('un.png', photo), await editedImage('deux.png', photo)));
  assert.deepEqual(result.errors, []);
  assert.equal(result.copiedCount, 3);
  assert.deepEqual(progress.at(-1), { done: 3, total: 3 });
  assert.equal((await fs.readdir(disk.dir('portable/assets/images'))).filter((name) => name.endsWith('.jpg')).length, 1);
  const moved = await bench.moveAndOpen(result);
  for (const image of imagesOf(moved.data)) await assertReopens(disk, image, 'photo entière');
});

test('une photo d’origine que le projet utilise aussi n’est ni recopiée ni recomptée', async (t) => {
  const { disk, editedImage, consolidate, ...bench } = await setup(t);
  const photo = await disk.writeFile('photos/vacances.jpg', 'photo entière');
  const result = await consolidate(packWith(await editedImage('un.png', photo), photo));
  assert.deepEqual(result.errors, []);
  assert.equal(result.copiedCount, 2);
  const moved = await bench.moveAndOpen(result);
  await assertReopens(disk, imagesOf(moved.data)[0], 'photo entière');
});

test('photo d’origine absente : l’éditeur repart de l’image terminée, la consolidation n’alerte pas', async (t) => {
  const { disk, editedImage, consolidate } = await setup(t);
  const absent = disk.dir('photos/perdue.jpg');
  const edited = await editedImage('un.png', absent);
  assert.equal(await readReopenableImageEdit(edited), null, 'sans photo d’origine');
  const present = await disk.writeFile('photos/la.jpg', 'photo entière');
  assert.equal((await readReopenableImageEdit(await editedImage('trois.png', present))).sourcePath, present);
  const result = await consolidate(packWith(edited, await editedImage('deux.png', absent)));
  assert.equal(result.copiedCount, 2);
  assert.deepEqual(result.errors, []);
  for (const image of imagesOf(result.project)) {
    assert.match(await disk.readFile(image), /^rendu /);
    assert.equal(await readImageEditMetadata(image), null, 'l’éditeur repart de l’image terminée');
  }
});

test('réglages illisibles : la consolidation réussit avec l’image terminée', async (t) => {
  const { disk, consolidate } = await setup(t);
  for (const [index, contents] of ['{"version":1,', 'null', '{"version":1,"sourcePath":42}', '{"version":9,"sourcePath":"/a.jpg"}'].entries()) {
    const image = await disk.writeFile(`source/images/${index}.png`, 'rendu');
    await disk.writeFile(`source/images/.story-studio-image-edits/${index}.png.edit.json`, contents);
    const result = await consolidate(packWith(image));
    assert.deepEqual(result.errors, [], contents);
    assert.equal(result.copiedCount, 1);
    assert.equal(await disk.exists(imageEditMetadataPath(imagesOf(result.project)[0])), false);
  }
});

test('écriture des réglages en échec : l’image reste, l’erreur est au compte rendu', async (t) => {
  const { disk, editedImage, consolidate } = await setup(t);
  const photo = await disk.writeFile('photos/vacances.jpg', 'photo entière');
  const project = packWith(await editedImage('un.png', photo));
  disk.injectFailure({ cmd: 'plugin:fs|write_file', match: 'portable' });
  const result = await consolidate(project);
  const image = imagesOf(result.project)[0];
  assert.equal(await disk.readFile(image), 'rendu un.png');
  assert.deepEqual(result.errors.map(({ path }) => path), [imageEditMetadataPath(image)]);
});

test('réglages d’une version antérieure : chemin absolu lu tel quel, sans prendre un homonyme voisin', async (t) => {
  const { disk } = await setup(t);
  const image = await disk.writeFile('source/images/un.png', 'rendu');
  await disk.writeFile('source/images/vacances.jpg', 'autre photo du même nom');
  for (const sourcePath of [await disk.writeFile('photos/vacances.jpg', 'photo entière'), disk.dir('photos/perdue/vacances.jpg')]) {
    const written = { version: 1, sourcePath, transform: TRANSFORM, filters: FILTERS };
    await disk.writeFile('source/images/.story-studio-image-edits/un.png.edit.json', JSON.stringify(written));
    assert.deepEqual(await readImageEditMetadata(image), written);
  }
});

test('un dossier consolidé sous Windows, Linux ou macOS retrouve la photo sur cette machine', async (t) => {
  const { disk } = await setup(t);
  const image = await disk.writeFile('portable/assets/images/un.png', 'rendu');
  const photo = await disk.writeFile('portable/assets/images/vacances.jpg', 'photo entière');
  for (const sourcePath of ['Z:\\Partage\\assets\\images\\vacances.jpg', '\\\\nas\\lea\\images\\vacances.jpg', '/home/lea/images/vacances.jpg', '/Volumes/CLE/images/vacances.jpg']) {
    await disk.writeFile('portable/assets/images/.story-studio-image-edits/un.png.edit.json',
      JSON.stringify({ version: 1, sourcePath, transform: TRANSFORM, filters: FILTERS, sourceBeside: true }));
    assert.equal((await readImageEditMetadata(image)).sourcePath, photo, sourcePath);
    assert.equal(posix((await readImageEditMetadata(image.replace(/^([A-Z]:.*)$/, (path) => path.replace(/\//g, '\\')))).sourcePath), photo);
  }
});

test('projet du graphe : la liaison éditée garde sa photo d’origine après déplacement', async (t) => {
  const { disk, editedImage, consolidate, ...bench } = await setup(t);
  const photo = await disk.writeFile('photos/vacances.jpg', 'photo entière');
  const image = await editedImage('ecran.png', photo);
  const result = await consolidate({
    schemaVersion: 4, authoringMode: 'advanced', projectType: 'advanced', projectName: 'Renard', rootEntries: [],
    authoring: {
      payload: '{"payloadVersion":1,"document":{"title":"Renard","stageNodes":[],"actionNodes":[]},"context":{}}',
      editorState: { version: 1, viewport: { x: 0, y: 0, zoom: 1 } },
      mediaBindings: [{ assetRef: 'a.png', path: image, status: 'resolved' }],
    },
  });
  assert.deepEqual(result.errors, []);
  assert.equal(result.copiedCount, 2);
  await bench.move();
  // Le fichier du graphe ne se rouvre qu'avec le validateur Rust : on suit la liaison écrite.
  const written = JSON.parse(await disk.readFile(disk.dir('ailleurs', posix(result.path).split('/').pop())));
  assert.match(written.authoring.mediaBindings[0].path, /^\.\/assets\/images\//);
  await assertReopens(disk, disk.dir('ailleurs', written.authoring.mediaBindings[0].path), 'photo entière');
});

test('déplacé puis consolidé de nouveau, ou enregistré dans un autre emplacement, le projet garde ses recadrages', async (t) => {
  const { disk, editedImage, consolidate, ...bench } = await setup(t);
  const photo = await disk.writeFile('photos/vacances.jpg', 'photo entière');
  const moved = await bench.moveAndOpen(await consolidate(packWith(await editedImage('un.png', photo))));

  const again = await consolidate(moved.data, disk.dir('ailleurs/encore'));
  assert.deepEqual(again.errors, []);
  await assertReopens(disk, imagesOf(again.project)[0], 'photo entière');

  // Copie native (`copy_project_media`) : sa doublure abandonne, comme Rust, des
  // réglages dont le `sourcePath` n'existe plus.
  const copy = await io.copyMediaToWorkspace(imagesOf(moved.data)[0], disk.workspace, 'fichiers-importes', {
    root: disk.workspace, storage: moved.data.storage, ephemeral: false,
  });
  assert.ok(posix(copy).startsWith(disk.workspace), copy);
  const metadata = await readImageEditMetadata(copy);
  assert.ok(metadata, 'réglages gardés par la copie native');
  assert.ok(posix(metadata.sourcePath).startsWith(disk.workspace), metadata.sourcePath);
  assert.equal(await disk.readFile(metadata.sourcePath), 'photo entière');
  assert.deepEqual(metadata.transform, TRANSFORM);
});

test('import : une copie en échec ne laisse ni image, ni photo, ni réglages', async (t) => {
  const { disk, editedImage } = await setup(t);
  const photo = await disk.writeFile('photos/vacances.jpg', 'photo entière');
  const image = await editedImage('un.png', photo);
  disk.injectFailure({ cmd: 'plugin:fs|write_file', match: 'workspace' });
  await assert.rejects(io.copyMediaToWorkspace(image, disk.workspace));
  assert.deepEqual(await treeOf(disk.workspace), []);

  const artifactCopies = [];
  const copy = await io.copyMediaToWorkspace(image, disk.workspace, undefined, '', { artifactCopies });
  assert.deepEqual(artifactCopies.map(({ from }) => from), [photo]);
  await io.discardMediaCopies([{ from: image, to: copy }, ...artifactCopies]);
  assert.deepEqual(await treeOf(disk.workspace), [], 'un geste annulé retire tout');
});
