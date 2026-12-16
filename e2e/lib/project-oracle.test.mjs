import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync, unlinkSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { fieldAudio, readMbah, recipeOf, sameProject, storyAudios, recipeProducts, libraryPaths, isUnder } from './project-oracle.mjs';

const here = dirname(fileURLToPath(import.meta.url));
function fixture(t) {
  // Tous les fichiers temporaires restent dans le worktree.
  const artifacts = resolve(here, '../artifacts');
  mkdirSync(artifacts, { recursive: true });
  const dir = mkdtempSync(join(artifacts, 'project-oracle-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return { dir, mbah: join(dir, 'Été.mbah') };
}

function montage() {
  return {
    version: 1, timelineRate: 44100, renderProfile: 'v1', length: 264600,
    sources: [
      { id: 'A', path: './A.wav', identity: { sha256: 'a', quickKey: { size: 20, modifiedMs: 100, createdMs: 50, edgesSha256: 'b' } } },
      { id: 'B', path: './B.wav' },
    ],
    tracks: [
      { id: 'voix', gainDb: -1, followTime: true, blocks: [
        { id: 'a', sourceId: 'A', in: 0, out: 88200, at: 0, gainDb: 0, fadeIn: 4410, fadeOut: 0, crossfadeIn: 0 },
        { id: 'b', sourceId: 'B', in: 22050, out: 154350, at: 88200, gainDb: -6, fadeIn: 0, fadeOut: 8820, crossfadeIn: 4410 },
      ] },
      { id: 'fond', gainDb: -12, followTime: false, blocks: [
        { id: 'c', sourceId: 'A', in: 44100, out: 88200, at: 220500, gainDb: -3 },
      ] },
    ],
  };
}

test('H4 : toutes les histoires, champ récit seul, produits et médiathèque résolus', t => {
  const { dir, mbah } = fixture(t);
  const absolute = join(dir, 'absolu.flac');
  const project = {
    rootEntries: [{ type: 'menu', audio: './menu.wav', children: [
      { type: 'story', id: 'a', name: 'Même nom', audio: './A.wav', selectionAudio: './selection.wav' },
      { type: 'menu', children: [
        { type: 'story', id: 'b', name: 'Même nom', audio: absolute },
        { type: 'story', id: 'c', name: 'Muette', audio: null },
      ] },
    ] }],
    audioRecipes: { './produit.flac': {}, [absolute]: {}, '../autre.flac': {} },
    mediaLibraryPaths: ['./A.wav', absolute, '../autre.flac', 'legacy.wav'],
  };
  assert.deepEqual(storyAudios(project, mbah), [
    { id: 'a', name: 'Même nom', path: join(dir, 'A.wav') },
    { id: 'b', name: 'Même nom', path: absolute },
    { id: 'c', name: 'Muette', path: null },
  ]);
  assert.deepEqual(recipeProducts(project, mbah), [join(dir, 'produit.flac'), absolute, resolve(dir, '../autre.flac')]);
  assert.deepEqual(libraryPaths(project, mbah), [join(dir, 'A.wav'), absolute, resolve(dir, '../autre.flac'), 'legacy.wav']);
  for (const oracle of [storyAudios, recipeProducts, libraryPaths]) assert.deepEqual(oracle({}, mbah), []);
});

test('H4 : isUnder respecte la frontière et la casse de pathKey', () => {
  assert.equal(isUnder('C:\\a\\bc', 'C:\\a\\b'), false);
  assert.equal(isUnder('C:\\a\\b\\son.flac', 'C:\\a\\b'), true);
  assert.equal(isUnder('C:/A/B/son.flac', 'c:\\a\\b\\'), true);
  assert.equal(isUnder('//Serveur/Partage/son.flac', '//serveur/partage'), true);
  assert.equal(isUnder('/a/B/son.flac', '/a/b'), false);
  assert.equal(isUnder('/a/b/son.flac', '/a/b/'), true);
  assert.equal(isUnder('/a/b', '/a/b'), false);
});

test('menus : histoire imbriquée, chemin ./, son vide et noms absents/ambigus', t => {
  const { dir, mbah } = fixture(t);
  const story = { type: 'story', name: 'Émile', audio: './A.wav' };
  const project = { rootEntries: [{ type: 'menu', name: 'Émile', children: [
    { type: 'menu', children: [story, { type: 'story', name: 'Muette', audio: null }] },
  ] }] };
  assert.equal(fieldAudio(project, mbah, { story: 'Émile' }), join(dir, 'A.wav'));
  assert.equal(fieldAudio(project, mbah, { story: 'Muette' }), null);
  assert.throws(() => fieldAudio(project, mbah, { story: 'Absente' }), { name: 'ProjectTargetNotFoundError' });
  project.rootEntries.push({ ...story });
  assert.throws(() => fieldAudio(project, mbah, { story: 'Émile' }), { name: 'ProjectTargetAmbiguousError' });
});

test('graphe : vue obligatoire, nom et assetRef vers mediaBindings', t => {
  const { dir, mbah } = fixture(t);
  const project = { authoring: { payload: '{ opaque }', mediaBindings: [{ assetRef: 'son', path: './A.wav' }] } };
  const stage = { name: { presence: 'value', value: 'Écran' }, audio: { assetRef: 'son' } };
  const view = { stages: [stage, { name: { presence: 'value', value: 'Muet' }, audio: {} }] };
  assert.equal(fieldAudio(project, mbah, { stage: 'Écran' }, { view }), join(dir, 'A.wav'));
  assert.equal(fieldAudio(project, mbah, { stage: 'Muet' }, { view }), null);
  assert.throws(() => fieldAudio(project, mbah, { stage: 'Écran' }), { name: 'ProjectGraphViewRequiredError' });
  assert.throws(() => fieldAudio(project, mbah, { stage: 'Absent' }, { view }), { name: 'ProjectTargetNotFoundError' });
  view.stages.push(stage);
  assert.throws(() => fieldAudio(project, mbah, { stage: 'Écran' }, { view }), { name: 'ProjectTargetAmbiguousError' });
  view.stages.pop();
  project.authoring.mediaBindings = [];
  assert.throws(() => fieldAudio(project, mbah, { stage: 'Écran' }, { view }), { name: 'ProjectMediaBindingNotFoundError' });
});

test('recipeOf : clés relative/absolue, trois blocs, unités, source supprimée', t => {
  const { dir, mbah } = fixture(t);
  const recipe = montage();
  recipe.sources[1].path = join(dir, 'B.wav');
  writeFileSync(join(dir, 'A.wav'), 'A');
  writeFileSync(join(dir, 'B.wav'), 'B');
  const product = join(dir, 'montage.flac');
  const project = { audioRecipes: { './montage.flac': recipe } };
  assert.equal(recipeOf(project, mbah, product).sources[1].exists, true);
  unlinkSync(join(dir, 'B.wav'));
  const result = recipeOf(project, mbah, product);
  assert.equal(result.recipe, recipe);
  assert.equal(result.tracks, recipe.tracks);
  assert.deepEqual(result.sources, [
    { id: 'A', path: join(dir, 'A.wav'), exists: true },
    { id: 'B', path: join(dir, 'B.wav'), exists: false },
  ]);
  assert.equal(result.blocks.length, 3);
  assert.deepEqual(result.blocks[1], {
    track: 'voix', sourceId: 'B', sourcePath: join(dir, 'B.wav'),
    in: { frames: 22050, seconds: 0.5 }, out: { frames: 154350, seconds: 3.5 },
    at: { frames: 88200, seconds: 2 }, gainDb: -6,
    fadeIn: { frames: 0, seconds: 0 }, fadeOut: { frames: 8820, seconds: 0.2 },
    crossfadeIn: { frames: 4410, seconds: 0.1 },
  });
  assert.equal(result.blocks[2].track, 'fond');
  assert.equal(result.blocks[2].at.seconds, 5);
  assert.equal(result.blocks[2].fadeIn, undefined);
  assert.equal(recipeOf(project, mbah, './absent.flac'), null);
  assert.deepEqual(recipeOf({ audioRecipes: { [product]: recipe } }, mbah, './montage.flac'), result);
  assert.equal(resolve(result.sources[0].path), result.sources[0].path);
});

test('readMbah/sameProject : retraits exacts, tri récursif et contre-épreuve gainDb', t => {
  const { dir, mbah } = fixture(t);
  const project = { z: { b: 2, a: 1 }, audioRecipes: { './montage.flac': montage() }, createdMs: 42, updatedAt: 99 };
  const other = join(dir, 'autre.mbah');
  writeFileSync(mbah, JSON.stringify(project));
  const before = readMbah(mbah);
  const quickKey = project.audioRecipes['./montage.flac'].sources[0].identity.quickKey;
  quickKey.modifiedMs = 200;
  quickKey.createdMs = 80;
  writeFileSync(other, JSON.stringify(project));
  const after = readMbah(other);
  assert.deepEqual(sameProject(before, after), { same: true, differences: [] });
  assert.deepEqual(Object.keys(after), ['audioRecipes', 'createdMs', 'updatedAt', 'z']);
  assert.deepEqual(Object.keys(after.z), ['a', 'b']);
  assert.deepEqual(after.audioRecipes['./montage.flac'].sources[0].identity.quickKey, { edgesSha256: 'b', size: 20 });
  assert.equal(after.createdMs, 42);
  assert.equal(after.updatedAt, 99);
  project.audioRecipes['./montage.flac'].tracks[0].blocks[1].gainDb = -5;
  writeFileSync(other, JSON.stringify(project));
  assert.deepEqual(sameProject(before, readMbah(other)), {
    same: false, differences: ['$["audioRecipes"]["./montage.flac"]["tracks"][0]["blocks"][1]["gainDb"]'],
  });
});

test('sameProject : payload graphe opaque, tableaux et clés ajoutées restent significatifs', t => {
  const { dir, mbah } = fixture(t);
  const other = join(dir, 'autre.mbah');
  writeFileSync(mbah, JSON.stringify({ authoring: { payload: '{"a":1,"b":2}' } }));
  writeFileSync(other, JSON.stringify({ authoring: { payload: '{"b":2,"a":1}' } }));
  assert.deepEqual(sameProject(readMbah(mbah), readMbah(other)), {
    same: false, differences: ['$["authoring"]["payload"]'],
  });
  assert.equal(sameProject({ a: [1, 2] }, { a: [2, 1] }).same, false);
  assert.deepEqual(sameProject({}, { added: null }).differences, ['$["added"]']);
});
