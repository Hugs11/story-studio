import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { createDiskHarness } from './tauriDiskHarness.mjs';

const { consolidateProject, loadProjectFromPath, saveProject, saveProjectAs } = await import('../src/store/projectIO.js');
const { encodeProjectFile } = await import('../src/store/projectModel.js');
const { relinkAudioRecipes } = await import('../src/store/missingMediaRelink.js');
const { setOpaqueRecipeLossReporter, resetOpaqueRecipeContentForTests } = await import('../src/store/projectModel/opaqueRecipeBytes.js');

// Toute perte d'octets opaques fait échouer le test qui l'a provoquée.
const failOnLoss = (path) => { throw new Error(`octets opaques perdus : ${path}`); };
setOpaqueRecipeLossReporter(failOnLoss);

const baseline = JSON.parse(await fs.readFile(new URL('./fixtures/audio-recipes-base-164a83dd.json', import.meta.url), 'utf8'));

// Graphies que JSON.parse puis JSON.stringify ne rendent pas : CRLF, entier hors
// plage sûre, dépassement flottant, échappement Unicode.
const FUTURE = '{"version":9,\r\n"big":9007199254740993,"huge":1e400,"letter":"\\u0061","sp":  1.0}';
const SCALAR = '1e400';
const ARRAY = '[1e400,  "\\u00e9"]';
const STRING = '"caf\\u00e9"';

function projectText(rawTable) {
  const base = JSON.stringify(baseline.free.project);
  return `${base.slice(0, -1)},"audioRecipes":${rawTable}}`;
}

async function open(disk, rawTable, name = 'projet.mbah') {
  const path = await disk.writeFile(name, projectText(rawTable));
  const loaded = await loadProjectFromPath(path);
  loaded.activateOpaqueRecipeCache();
  return { path, loaded };
}

const tableOf = (entries) => `{${entries.map(([key, raw]) => `${JSON.stringify(key)}:${raw}`).join(',')}}`;

test('la dernière occurrence null gagne même si la première vaut 1e400', async () => {
  const disk = await createDiskHarness();
  try {
    const { path, loaded } = await open(disk, tableOf([['./x.flac', '1e400'], ['./x.flac', 'null']]));
    await saveProject(loaded.data, path, null, { audioRecipes: structuredClone(loaded.audioRecipes) });
    assert.match(await disk.readFile(path), /"\.\/x\.flac": null\n/);
  } finally {
    await disk.dispose();
  }
});

test('après retrait d’un produit, son homonyme dans un autre dossier garde ses octets', async () => {
  const disk = await createDiskHarness();
  try {
    const { path, loaded } = await open(disk, tableOf([['./d1/x.flac', '1e400'], ['./d2/x.flac', 'null']]));
    const audioRecipes = structuredClone(loaded.audioRecipes);
    delete audioRecipes[Object.keys(audioRecipes).find((key) => key.endsWith('/d1/x.flac'))];
    await saveProject(loaded.data, path, null, { audioRecipes });
    assert.match(await disk.readFile(path), /"\.\/d2\/x\.flac": null\n/);
  } finally {
    await disk.dispose();
  }
});

test('une recette future garde ses octets après clone, aller-retour JSON et spread', async () => {
  const disk = await createDiskHarness();
  try {
    const { path, loaded } = await open(disk, tableOf([['./futur.flac', FUTURE]]));
    const transforms = {
      identité: (table) => table,
      structuredClone: (table) => structuredClone(table),
      'aller-retour JSON': (table) => JSON.parse(JSON.stringify(table)),
      spread: (table) => Object.fromEntries(Object.entries(table).map(([key, recipe]) => [key, { ...recipe }])),
    };
    for (const [name, transform] of Object.entries(transforms)) {
      await saveProject(loaded.data, path, null, { audioRecipes: transform(loaded.audioRecipes) });
      const text = await disk.readFile(path);
      assert.ok(text.includes(FUTURE), name);
    }
  } finally {
    await disk.dispose();
  }
});

test('entrées scalaires et tableaux : mêmes octets après enregistrement, « Enregistrer sous » et consolidation', async () => {
  const disk = await createDiskHarness();
  try {
    const raws = [['./a.flac', SCALAR], ['./b.flac', ARRAY], ['./c.flac', STRING]];
    const { path, loaded } = await open(disk, tableOf(raws));
    await saveProject(loaded.data, path, null, { audioRecipes: structuredClone(loaded.audioRecipes) });
    const copy = disk.dir('copie.mbah');
    await saveProjectAs(loaded.data, path, null, {}, { chosenPath: copy, audioRecipes: structuredClone(loaded.audioRecipes) });
    const consolidated = await consolidateProject(loaded.data, path, disk.dir('consolide'), null, structuredClone(loaded.audioRecipes));
    for (const written of [path, copy, consolidated.path]) {
      const text = await disk.readFile(written);
      for (const [, raw] of raws) assert.ok(text.includes(raw), `${written} : ${raw}`);
    }
  } finally {
    await disk.dispose();
  }
});

test('table non objet : mêmes octets après enregistrement, « Enregistrer sous » et consolidation', async () => {
  const disk = await createDiskHarness();
  try {
    for (const raw of ['[{"version":9,"n":1e400}]', '[1e400,  2]', STRING]) {
      const { path, loaded } = await open(disk, raw);
      await saveProject(loaded.data, path, null, { audioRecipes: structuredClone(loaded.audioRecipes) });
      const copy = disk.dir('copie.mbah');
      await saveProjectAs(loaded.data, path, null, {}, { chosenPath: copy, audioRecipes: structuredClone(loaded.audioRecipes) });
      const consolidated = await consolidateProject(loaded.data, path, disk.dir('consolide'), null, structuredClone(loaded.audioRecipes));
      for (const written of [path, copy, consolidated.path]) {
        assert.ok((await disk.readFile(written)).includes(`"audioRecipes": ${raw}`), `${written} : ${raw}`);
      }
    }
  } finally {
    await disk.dispose();
  }
});

test('deux entrées de même valeur et de graphies différentes gardent chacune la leur', async () => {
  const disk = await createDiskHarness();
  try {
    for (const entries of [
      [['./a.flac', '1.0'], ['./b.flac', '1']],
      [['./a.flac', '{"version":9,"n":1.0}'], ['./b.flac', '{"version":9,"n":1}']],
    ]) {
      const { path, loaded } = await open(disk, tableOf(entries));
      const cloned = structuredClone(loaded.audioRecipes);
      const reversed = Object.fromEntries(Object.entries(cloned).reverse());
      for (const table of [cloned, reversed]) {
        await saveProject(loaded.data, path, null, { audioRecipes: table });
        const text = await disk.readFile(path);
        for (const [key, raw] of entries) {
          assert.ok(text.includes(`${JSON.stringify(key)}: ${raw}`), `${key} : ${raw}`);
        }
      }
    }
  } finally {
    await disk.dispose();
  }
});

test('ouverture, instantané, récupération, enregistrement et reliaison du produit gardent les octets', async () => {
  const disk = await createDiskHarness();
  try {
    const raws = [['./futur.flac', FUTURE], ['./scalaire.flac', SCALAR], ['./liste.flac', ARRAY]];
    const { path, loaded } = await open(disk, tableOf(raws));
    const snapshot = disk.dir('sessions/instantane.mbah');
    await fs.mkdir(disk.dir('sessions'), { recursive: true });
    await saveProject(loaded.data, snapshot, null, { audioRecipes: loaded.audioRecipes });
    const recovered = await loadProjectFromPath(snapshot);
    recovered.activateOpaqueRecipeCache();
    await saveProject(recovered.data, path, null, { audioRecipes: recovered.audioRecipes });
    const relinked = relinkAudioRecipes(recovered.audioRecipes, Object.fromEntries(
      Object.keys(recovered.audioRecipes).map((key) => [key, key.replace(/\.flac$/, '-reliee.flac')]),
    ));
    await saveProject(recovered.data, path, null, { audioRecipes: relinked });
    const text = await disk.readFile(path);
    for (const [, raw] of raws) assert.ok(text.includes(raw), raw);
    assert.ok(text.includes('futur-reliee.flac'));
  } finally {
    await disk.dispose();
  }
});

test('le garde-fou signale une entrée illisible dont les octets sont introuvables', () => {
  resetOpaqueRecipeContentForTests();
  const lost = [];
  setOpaqueRecipeLossReporter((path) => lost.push(path));
  try {
    const project = { ...baseline.free.project };
    encodeProjectFile({ ...project, audioRecipes: { './x.flac': { version: 9, n: 1e400 }, './y.flac': 7 } });
    encodeProjectFile({ ...project, audioRecipes: [1e400] });
    assert.deepEqual(lost, ['./x.flac', './y.flac', 'audioRecipes']);
  } finally {
    setOpaqueRecipeLossReporter(failOnLoss);
  }
  assert.throws(() => encodeProjectFile({ ...baseline.free.project, audioRecipes: { './z.flac': [1] } }), /octets opaques perdus/);
});

test('un projet ouvert pour édition remplace la table de contenu du précédent', async () => {
  const disk = await createDiskHarness();
  try {
    for (const [rawA, rawB, entry] of [['1.0', '1', true], [STRING, '"café"', false]]) {
      const a = await open(disk, entry ? tableOf([['./x.flac', rawA]]) : rawA, 'a.mbah');
      const b = await open(disk, entry ? tableOf([['./x.flac', rawB]]) : rawB, 'b.mbah');
      await saveProject(b.loaded.data, b.path, null, { audioRecipes: structuredClone(b.loaded.audioRecipes) });
      const text = await disk.readFile(b.path);
      assert.ok(text.includes(entry ? `"./x.flac": ${rawB}
` : `"audioRecipes": ${rawB}`), rawB);
      assert.ok(!text.includes(rawA), rawA);
      assert.ok(a.loaded);
    }
  } finally {
    await disk.dispose();
  }
});

test('une lecture de consultation ne touche pas aux octets du projet ouvert', async () => {
  const disk = await createDiskHarness();
  try {
    const a = await disk.writeFile('a.mbah', projectText(tableOf([['./x.flac', '1.0']])));
    const b = await open(disk, tableOf([['./x.flac', '1']]), 'b.mbah');
    await loadProjectFromPath(a);
    await saveProject(b.loaded.data, b.path, null, { audioRecipes: structuredClone(b.loaded.audioRecipes) });
    assert.match(await disk.readFile(b.path), /"\.\/x\.flac": 1\n/);
  } finally {
    await disk.dispose();
  }
});

test('300 entrées primitives gardent leurs octets, sans perte signalée', async () => {
  const disk = await createDiskHarness();
  try {
    const entries = Array.from({ length: 300 }, (_, index) => [`./e${index}.flac`, `${index}.0`]);
    const { path, loaded } = await open(disk, tableOf(entries));
    await saveProject(loaded.data, path, null, { audioRecipes: structuredClone(loaded.audioRecipes) });
    const text = await disk.readFile(path);
    for (const [key, raw] of entries) assert.ok(text.includes(`${JSON.stringify(key)}: ${raw},`) || text.includes(`${JSON.stringify(key)}: ${raw}
`), key);
  } finally {
    await disk.dispose();
  }
});

test('une clé dupliquée ne réinjecte jamais le texte d’une autre valeur', async () => {
  const disk = await createDiskHarness();
  const lost = [];
  setOpaqueRecipeLossReporter((path) => lost.push(path));
  try {
    const { path, loaded } = await open(disk, '{"./d.flac":{"version":9,"a":1},"./d.flac":{"version":9,"a":2}}');
    await saveProject(loaded.data, path, null, { audioRecipes: structuredClone(loaded.audioRecipes) });
    const text = await disk.readFile(path);
    assert.ok(!text.includes('"a":1'));
    assert.ok(text.includes('"a":2'));
    assert.deepEqual(lost, []);
  } finally {
    setOpaqueRecipeLossReporter(failOnLoss);
    await disk.dispose();
  }
});
