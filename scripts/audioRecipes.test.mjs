import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { createDiskHarness } from './tauriDiskHarness.mjs';

const { consolidateProject, loadProjectFromPath, saveProject, saveProjectAs } = await import('../src/store/projectIO.js');
const { collectMissingMedia, matchingRecipeCandidates, readRelinkFingerprints, relinkAudioRecipes, verifyRecipeRelinks } = await import('../src/store/missingMediaRelink.js');
const { audioRecipePaths, dropAudioRecipes, hasOpaqueAudioRecipes, mapAudioRecipePaths, readAudioRecipe, recipeProtectedSources } = await import('../src/store/audioRecipes.js');
const { createWorkSnapshot, hasUnsavedWork } = await import('../src/store/projectHelpers.js');
const { applySessionMediaTriage, collectSessionOnlyMedia } = await import('../src/store/sessionMediaTriage.js');
const { pathKey } = await import('../src/utils/fileUtils.js');
const { setOpaqueRecipeLossReporter } = await import('../src/store/projectModel/opaqueRecipeBytes.js');

// Une perte d'octets opaques fait échouer le test qui l'a provoquée.
setOpaqueRecipeLossReporter((path) => { throw new Error(`octets opaques perdus : ${path}`); });

const payload = '{"payloadVersion":1,"document":{"stageNodes":[],"actionNodes":[]},"context":{}}';
const future = { version: 99, sources: [{ path: './opaque.flac' }], extra: [null, { enabled: true }] };
const malformed = { version: 1, sources: { path: './ne-pas-resoudre.flac' } };

// Octets enregistrés par saveProject et saveProjectAs de git archive 164a83dd.
const baseline = JSON.parse(await fs.readFile(new URL('./fixtures/audio-recipes-base-164a83dd.json', import.meta.url), 'utf8'));
const contract = JSON.parse(await fs.readFile(new URL('./fixtures/audio-recipe-v1.json', import.meta.url), 'utf8'));
// Recette v1 complète (forme du contrat), seule la source change.
const recipe = (path) => ({ ...structuredClone(contract), backups: [], sources: [{ ...structuredClone(contract.sources[0]), path }] });

test('les cas v1 invalides communs à Rust et JS restent opaques', async () => {
  const cases = JSON.parse(await fs.readFile(new URL('./fixtures/audio-recipe-invalid.json', import.meta.url), 'utf8'));
  for (const [name, invalid] of Object.entries(cases)) {
    assert.equal(readAudioRecipe(invalid), null, name);
    assert.equal(hasOpaqueAudioRecipes({ 'produit.flac': invalid }), true, name);
  }
});

test('le tri générique protège aussi le produit non affecté d’un montage', () => {
  const product = '/session/extrait.flac';
  const unrelated = '/session/variante.flac';
  assert.deepEqual(collectSessionOnlyMedia({
    project: {}, audioRecipes: { [product]: contract }, mediaLibraryPaths: [product, unrelated], sessionDir: '/session',
  }).map(({ path }) => path), [unrelated]);
});

test('l’ouverture garde la source absente même si un homonyme est dans le workspace', async () => {
  const disk = await createDiskHarness();
  try {
    const { KEYS } = await import('../src/store/persistentSettings.js');
    disk.settings.setItem(KEYS.WORKSPACE_DIR, disk.workspace);
    const recipe = structuredClone(contract);
    recipe.sources[0].path = './fichiers-importes/voix.wav';
    const projectPath = await disk.writeFile('ancien/projet.mbah', JSON.stringify({
      ...baseline.free.project, rootAudio: './produit.flac', audioRecipes: { './produit.flac': recipe },
    }));
    await disk.writeFile('workspace/fichiers-importes/voix.wav', 'xyz');
    const { data, audioRecipes } = await loadProjectFromPath(projectPath);
    const missing = disk.dir('ancien/fichiers-importes/voix.wav');
    assert.equal(pathKey(Object.values(audioRecipes)[0].sources[0].path), pathKey(missing));
    assert.equal(collectMissingMedia(data, { [Object.values(audioRecipes)[0].sources[0].path]: false }, null, audioRecipes)[0].fingerprints.length, 1);
  } finally {
    await disk.dispose();
  }
});

// `data.rootAudio` suit la résolution de la base : une référence ordinaire à un
// dossier géré se replie sur l'homonyme du workspace quand le fichier du projet
// manque. Une source de recette ne s'y replie jamais, même si c'est le même fichier.
for (const [label, withRecipe] of [['sans recette', false], ['avec la même source dans une recette', true]]) {
  test(`une référence ordinaire se replie sur l’homonyme du workspace, ${label}`, async () => {
    const disk = await createDiskHarness();
    try {
      const { KEYS } = await import('../src/store/persistentSettings.js');
      disk.settings.setItem(KEYS.WORKSPACE_DIR, disk.workspace);
      const reference = './fichiers-importes/voix.wav';
      const recipe = structuredClone(contract);
      recipe.sources[0].path = reference;
      const projectPath = await disk.writeFile('ancien/projet.mbah', JSON.stringify({
        ...baseline.free.project,
        rootAudio: reference,
        ...(withRecipe ? { audioRecipes: { './produit.flac': recipe } } : {}),
      }));
      await disk.writeFile('workspace/fichiers-importes/voix.wav', 'xyz');
      const { data, audioRecipes } = await loadProjectFromPath(projectPath);
      assert.equal(pathKey(data.rootAudio), pathKey(disk.dir('workspace/fichiers-importes/voix.wav')));
      if (!withRecipe) return;
      const source = Object.values(audioRecipes)[0].sources[0].path;
      assert.equal(pathKey(source), pathKey(disk.dir('ancien/fichiers-importes/voix.wav')));
      assert.equal(collectMissingMedia(data, { [source]: false }, null, audioRecipes).length, 1);
    } finally {
      await disk.dispose();
    }
  });
}

test('le miroir JS connaît les mêmes champs de recette v1 que Rust', () => {
  assert.equal(readAudioRecipe(contract), contract);
  assert.deepEqual(audioRecipePaths({ './produit.flac': contract }), [
    './produit.flac', './voix.wav', './voix.original.wav',
  ]);
  const futureSource = structuredClone(contract);
  futureSource.sources[0].decode.ffmpeg.future = true;
  assert.equal(readAudioRecipe(futureSource), null);
  assert.deepEqual(audioRecipePaths({ './produit.flac': futureSource }), ['./produit.flac']);
});

test('Enregistrer sous garde les sources en place, consolider les emporte, et la valeur future reste identique à l’octet près', async () => {
  const disk = await createDiskHarness();
  try {
    const rawFuture = '{\r\n "version" : 9, "sample": 9007199254740993, "niveau": 1e400, "\\u0061": "café \\" ]"\r\n}';
    const rawProject = {
      ...baseline.free.project,
      rootAudio: './produit.flac',
      audioRecipes: { './produit.flac': contract },
    };
    const prefix = JSON.stringify(rawProject).slice(0, -2);
    const path = await disk.writeFile('ancien/original.mbah', `${prefix},"./futur.flac":${rawFuture}}}`);
    await disk.writeFile('ancien/produit.flac', 'produit');
    await disk.writeFile('ancien/voix.wav', 'abc');
    await disk.writeFile('ancien/voix.original.wav', 'sauvegarde');
    await disk.writeFile('ancien/futur.flac', 'futur');
    const { data, audioRecipes } = await loadProjectFromPath(path);
    assert.equal(hasOpaqueAudioRecipes(audioRecipes), true);
    await saveProject(data, path, null, { audioRecipes });
    assert.ok((await fs.readFile(path)).includes(Buffer.from(rawFuture)));
    assert.deepEqual(collectSessionOnlyMedia({
      project: data, audioRecipes, mediaLibraryPaths: [disk.dir('ancien/inventaire-incomplet.wav')], sessionDir: disk.dir('ancien'),
    }), []);
    await disk.mkdirp('copie');
    const copy = disk.dir('copie/projet.mbah');
    await saveProjectAs(data, path, null, {}, { chosenPath: copy, audioRecipes });
    // La copie ne duplique aucune source (c'est le geste du hook, selon leur origine) :
    // elle les désigne toujours à leur place, sans dossier d'assets créé à côté.
    assert.ok((await fs.readFile(copy)).includes(Buffer.from(rawFuture)));
    assert.deepEqual((await fs.readdir(disk.dir('copie'))).sort(), ['projet.mbah']);
    const copied = await loadProjectFromPath(copy);
    assert.equal(pathKey(copied.data.rootAudio), pathKey(disk.dir('ancien/produit.flac')));
    assert.equal(pathKey(Object.values(copied.audioRecipes).find((recipe) => recipe.sources)?.sources[0].path), pathKey(disk.dir('ancien/voix.wav')));
    const consolidated = await consolidateProject(data, path, disk.dir('consolide'), null, audioRecipes);
    assert.equal(consolidated.copiedCount, 4);
    assert.deepEqual(consolidated.errors, []);
    await fs.rename(disk.dir('ancien'), disk.dir('debranche'));
    for (const target of [consolidated.path]) {
      assert.ok((await fs.readFile(target)).includes(Buffer.from(rawFuture)));
      const reopened = await loadProjectFromPath(target);
      const product = reopened.data.rootAudio;
      assert.equal(await fs.readFile(product, 'utf8'), 'produit');
      const entry = Object.entries(reopened.audioRecipes).find(([path]) => pathKey(path) === pathKey(product));
      assert.ok(entry, `recette manquante pour ${product} parmi ${Object.keys(reopened.audioRecipes).join(', ')}`);
      const [, reopenedRecipe] = entry;
      assert.equal(await fs.readFile(reopenedRecipe.sources[0].path, 'utf8'), 'abc');
      assert.equal(await fs.readFile(reopenedRecipe.backups[0], 'utf8'), 'sauvegarde');
      const futureProduct = Object.keys(reopened.audioRecipes).find((key) => key.endsWith('/futur.flac'));
      assert.equal(await fs.readFile(futureProduct, 'utf8'), 'futur');
    }
  } finally {
    await disk.dispose();
  }
});

test('une source renommée est proposée par son empreinte et le choix est revérifié à la confirmation', async () => {
  const disk = await createDiskHarness({ commands: {
    async audio_workshop_relink_fingerprints({ paths, sizes }) {
      const result = {};
      for (const path of paths) {
        const bytes = await fs.readFile(path);
        if (sizes.includes(bytes.length)) result[path] = createHash('sha256').update(bytes).digest('hex');
      }
      return result;
    },
  } });
  try {
    const previous = await disk.writeFile('ancien/voix.wav', 'abc');
    const match = disk.dir('nouveau/renommee.wav');
    await disk.mkdirp('nouveau');
    await fs.rename(previous, match);
    const wrong = await disk.writeFile('nouveau/voix.wav', 'xyz');
    const product = disk.dir('ancien/produit.flac');
    const recipes = { [product]: mapAudioRecipePaths({ [product]: contract }, (path) => path === './voix.wav' ? previous : path)[product] };
    const [missing] = collectMissingMedia({}, { [previous]: false }, null, recipes);
    const fingerprints = await readRelinkFingerprints([wrong, match], missing.fingerprints);
    assert.deepEqual(matchingRecipeCandidates(missing.fingerprints, fingerprints), [match]);
    assert.equal(recipes[product].sources[0].path, previous);
    const verified = await verifyRecipeRelinks(recipes, { [previous]: match });
    assert.equal(relinkAudioRecipes(recipes, verified)[product].sources[0].path, match);
    await fs.writeFile(match, 'xyz');
    assert.equal((await verifyRecipeRelinks(recipes, { [previous]: match })).size, 0);
  } finally {
    await disk.dispose();
  }
});

for (const mode of ['free', 'advanced']) {
  test(`les fichiers sans recette restent identiques à la base en mode ${mode}`, async () => {
    const disk = await createDiskHarness();
    try {
      const { project, saved, copied } = baseline[mode];
      const path = disk.dir('reference.mbah');
      const copy = disk.dir('copie.mbah');
      await saveProject(project, path, null, { audioRecipes: {} });
      await saveProjectAs(project, path, null, {}, { chosenPath: copy, audioRecipes: {} });
      assert.deepEqual(await fs.readFile(path), Buffer.from(saved));
      assert.deepEqual(await fs.readFile(copy), Buffer.from(copied));
    } finally {
      await disk.dispose();
    }
  });

  test(`aller-retour des recettes de mode ${mode}`, async () => {
    const harness = await createDiskHarness({ commands: {
      validate_advanced_payload: ({ payload: value }) => {
        assert.equal(value, payload);
        return { officialProvenance: 'unknown' };
      },
    } });
    try {
      const rawRecipes = {
        './produit.flac': recipe('./source.flac'),
        './futur.flac': future,
        './illisible.flac': malformed,
        './brut.flac': 'valeur brute',
        './nul.flac': null,
      };
      const project = {
        schemaVersion: 4, authoringMode: mode, rootEntries: [],
        ...(mode === 'free' ? { projectType: 'pack' } : {
          projectType: 'advanced', authoring: { payload, mediaBindings: [] },
        }),
      };
      const path = await harness.writeFile('projet/recettes.mbah', JSON.stringify({ ...project, audioRecipes: rawRecipes }));
      const loaded = await loadProjectFromPath(path);
      loaded.activateOpaqueRecipeCache();
      assert.equal(Object.hasOwn(loaded.data, 'audioRecipes'), false);
      const expected = {
        [harness.dir('projet/produit.flac')]: recipe(harness.dir('projet/source.flac')),
        [harness.dir('projet/futur.flac')]: future,
        [harness.dir('projet/illisible.flac')]: malformed,
        [harness.dir('projet/brut.flac')]: 'valeur brute',
        [harness.dir('projet/nul.flac')]: null,
      };
      assert.deepEqual(loaded.audioRecipes, expected);
      await saveProject(loaded.data, path, null, { audioRecipes: loaded.audioRecipes });
      assert.deepEqual(JSON.parse(await fs.readFile(path, 'utf8')).audioRecipes, rawRecipes);
      assert.deepEqual((await loadProjectFromPath(path)).audioRecipes, expected);

      const empty = createWorkSnapshot(loaded.data);
      assert.equal(hasUnsavedWork({ project: loaded.data, savedSnapshot: empty, audioRecipes: expected }), true);
      const savedSnapshot = createWorkSnapshot(loaded.data, [], {}, expected);
      assert.equal(hasUnsavedWork({ project: loaded.data, savedSnapshot, audioRecipes: expected }), false);
      assert.equal(hasUnsavedWork({
        project: loaded.data, savedSnapshot, audioRecipes: { ...expected, [harness.dir('projet/futur.flac')]: true },
      }), true);
    } finally {
      await harness.dispose();
    }
  });
}

test('les tables non objet restent opaques à l’ouverture, au tri et à l’écriture', async () => {
  const disk = await createDiskHarness();
  try {
    const path = disk.dir('reference.mbah');
    const copy = disk.dir('copie.mbah');
    for (const value of ['abc', [recipe('./source.flac')], 42, null]) {
      await fs.writeFile(path, JSON.stringify({ ...baseline.free.project, audioRecipes: value }));
      const rawTable = JSON.stringify(value);
      const { data, audioRecipes, activateOpaqueRecipeCache } = await loadProjectFromPath(path);
      activateOpaqueRecipeCache();
      assert.deepEqual(audioRecipes, value);
      assert.deepEqual(audioRecipePaths(audioRecipes), []);
      assert.deepEqual(collectMissingMedia(data, { 0: false, 1: false, 2: false, './source.flac': false }, null, audioRecipes), []);
      assert.equal(mapAudioRecipePaths(audioRecipes, () => assert.fail('réécriture de chemin')), audioRecipes);
      assert.equal(dropAudioRecipes(audioRecipes, new Set(['0'])), audioRecipes);
      await saveProject(data, path, null, { audioRecipes });
      await saveProjectAs(data, path, null, {}, { chosenPath: copy, audioRecipes });
      for (const written of [path, copy]) {
        assert.deepEqual(JSON.parse(await disk.readFile(written)).audioRecipes, value);
        assert.deepEqual((await loadProjectFromPath(written)).audioRecipes, value);
        // Les octets, pas seulement la valeur parsée.
        assert.ok((await disk.readFile(written)).includes(`"audioRecipes": ${rawTable}`));
      }
    }
  } finally {
    await disk.dispose();
  }
});

test('la consolidation copie les produits et les sources accessibles, et préserve les autres chemins', async () => {
  const disk = await createDiskHarness();
  try {
    const product = await disk.writeFile('ancien/produit.flac', 'produit');
    await disk.writeFile('ancien/source.flac', 'source');
    const futureProduct = await disk.writeFile('ancien/futur.flac', 'futur');
    const missingProduct = disk.dir('ancien/introuvable.flac');
    const destination = disk.dir('consolide');
    // Les recettes passent par l'ouverture d'un fichier : une recette illisible
    // n'existe jamais autrement dans l'application, et ses octets sont retenus là.
    const projectPath = await disk.writeFile('ancien/projet.mbah', JSON.stringify({
      ...baseline.free.project,
      audioRecipes: { './produit.flac': recipe('./source.flac'), './futur.flac': future, './introuvable.flac': null },
    }));
    const opened = await loadProjectFromPath(projectPath);
    opened.activateOpaqueRecipeCache();
    const result = await consolidateProject(baseline.free.project, null, destination, null, opened.audioRecipes);
    assert.deepEqual(Object.keys(opened.audioRecipes), [product, futureProduct, missingProduct]);
    assert.equal(result.copiedCount, 3);
    assert.deepEqual(result.errors.map(({ path }) => path), [missingProduct]);
    assert.deepEqual(JSON.parse(await disk.readFile(result.path)).audioRecipes, {
      './assets/audio/produit.flac': recipe('./assets/audio/source.flac'),
      './assets/audio/futur.flac': future,
      [missingProduct]: null,
    });
    assert.equal(await disk.readFile(disk.dir('consolide/assets/audio/produit.flac')), 'produit');
    assert.equal(await disk.readFile(disk.dir('consolide/assets/audio/source.flac')), 'source');
  } finally {
    await disk.dispose();
  }
});

test('relie une source hors arbre et un produit, et conserve les valeurs opaques en cas de collision', () => {
  const original = {
    '/ancien/produit.flac': recipe('/ancien/source.flac'),
    '/ancien/futur.flac': future,
    '/archive/futur.flac': null,
  };
  const paths = { '/ancien/source.flac': false, '/ancien/produit.flac': false };
  const missing = collectMissingMedia({ rootEntries: [] }, paths, null, original);
  assert.deepEqual(missing.map(({ path }) => path), ['/ancien/produit.flac', '/ancien/source.flac']);
  const result = relinkAudioRecipes(original, {
    '/ancien/source.flac': '/nouveau/source.flac',
    '/ancien/produit.flac': '/nouveau/produit.flac',
    '/ancien/futur.flac': '/archive/futur.flac',
  });
  assert.deepEqual(result, {
    '/nouveau/produit.flac': recipe('/nouveau/source.flac'),
    '/ancien/futur.flac': future,
    '/archive/futur.flac': null,
  });
  assert.equal(original['/ancien/produit.flac'].sources[0].path, '/ancien/source.flac');
});

test('protège les sources des produits utilisés ou en médiathèque', () => {
  const recipes = {
    '/utilise.flac': recipe('/voix.flac'),
    '/mediatheque.flac': recipe('/musique.flac'),
    '/absent.flac': recipe('/externe.flac'),
    '/futur.flac': { ...future, sources: [{ path: '/inconnue.flac' }] },
  };
  assert.deepEqual(
    recipeProtectedSources(recipes, new Set(['/utilise.flac', '/mediatheque.flac', '/futur.flac'])),
    new Set(['/voix.flac', '/musique.flac']),
  );
});

test('la signature compare les chemins Windows comme la médiathèque', () => {
  const native = { 'C:\\Projet\\Produit.flac': recipe('C:\\Projet\\Source.flac') };
  const reopened = { 'C:/Projet/Produit.flac': recipe('C:/Projet/Source.flac') };
  assert.equal(createWorkSnapshot(null, [], {}, native), createWorkSnapshot(null, [], {}, reopened));
  assert.equal(native['C:\\Projet\\Produit.flac'].sources[0].path, 'C:\\Projet\\Source.flac');
});

test('le tri retire une recette connue abandonnée et conserve une recette opaque', () => {
  const result = applySessionMediaTriage({
    audioRecipes: {
      '/session/produit.flac': recipe('/session/source.flac'),
      '/session/rejete.flac': recipe('/session/source.flac'),
      '/session/futur.flac': future,
    },
    replacements: new Map([['/session/produit.flac', '/projet/produit.flac']]),
    droppedPaths: ['/session/rejete.flac', '/session/source.flac', '/session/futur.flac'],
  });
  assert.deepEqual(result.audioRecipes, {
    '/projet/produit.flac': recipe('/session/source.flac'),
    '/session/futur.flac': future,
  });
});

test('fondus partiels sur disque, copie et Enregistrer sous', async () => {
  const disk = await createDiskHarness();
  try {
    const source = await disk.writeFile('original/source.wav', 'abc');
    const product = await disk.writeFile('original/extrait.flac', 'xyz');
    const montage = recipe(source);
    const block = montage.tracks[0].blocks[0];
    block.fadeInSkip = 300;
    assert.equal(readAudioRecipe(montage), null);
    Object.assign(block, { fadeIn: 500, fadeOut: 600, fadeOutSkip: 400 });
    assert.equal(readAudioRecipe(montage), montage);
    const path = disk.dir('original/projet.mbah');
    await saveProject({ ...baseline.free.project, rootAudio: product }, path, null, { audioRecipes: { [product]: montage } });
    const { data, audioRecipes } = await loadProjectFromPath(path);
    const copy = disk.dir('original/copie.mbah');
    await saveProjectAs(data, path, null, {}, { chosenPath: copy, audioRecipes });
    const consolidated = await consolidateProject(data, path, disk.dir('consolide'), null, audioRecipes);
    for (const target of [path, copy, consolidated.path]) {
      const opened = await loadProjectFromPath(target);
      assert.deepEqual(readAudioRecipe(Object.values(opened.audioRecipes)[0]).tracks, montage.tracks);
    }
  } finally {
    await disk.dispose();
  }
});

test('rampe plus longue que le bloc et saut explicite, y compris zero', () => {
  for (const field of ['fadeIn', 'fadeOut']) {
    const montage = recipe('./source.wav');
    const block = montage.tracks[0].blocks[0];
    const length = block.out - block.in + 1;
    Object.assign(block, { fadeIn: 0, fadeOut: 0, [field]: length });
    assert.equal(readAudioRecipe(montage), null);
    block[field + 'Skip'] = 0;
    assert.equal(readAudioRecipe(montage), montage);
    block[field + 'Skip'] = length;
    assert.equal(readAudioRecipe(montage), null);
  }
});
