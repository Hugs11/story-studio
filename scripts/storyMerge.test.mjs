import test from 'node:test';
import assert from 'node:assert/strict';
import { TIMELINE_RATE } from '../src/audio/positionClock.js';
import { pathKey } from '../src/utils/fileUtils.js';
import { readAudioRecipe } from '../src/store/audioRecipes.js';
import { replaceStoriesWithAssembledStory } from '../src/store/projectModel/audioTransformations.js';
import { readFileSync } from 'node:fs';
import { mergeStories, mergedStoryName } from '../src/store/storyMerge.js';

const SHA = 'a'.repeat(64);
const LENGTHS = { 'A.mp3': 3 * TIMELINE_RATE, 'B.mp3': 5 * TIMELINE_RATE, 'C.mp3': 2 * TIMELINE_RATE };

function inspected(id, path) {
  return {
    id,
    path,
    stream: 0,
    nativeRate: TIMELINE_RATE,
    channels: 2,
    nativeLength: LENGTHS[path],
    length: LENGTHS[path],
    identity: { sha256: SHA, quickKey: { size: 10, modifiedMs: null, createdMs: null, edgesSha256: SHA } },
    decode: { ffmpeg: { version: 'test', sha256: SHA }, decoder: 'mp3', profile: 'v1', positionMarkers: [null, null, null, null] },
  };
}

function story(id, name, audio, fields = {}) {
  return {
    id,
    type: 'story',
    name,
    audio,
    itemAudio: `${id}-title.mp3`,
    itemImage: `${id}.png`,
    controlSettings: { autoplay: true, wheel: false, pause: true, ok: false, home: true },
    afterPlaybackSequence: [],
    ...fields,
  };
}

function menu(id, children) {
  return { id, type: 'menu', name: id, children };
}

function project(rootEntries) {
  return { projectType: 'pack', rootEntries, globalOptions: { autoNext: false, nightMode: false }, nightModeAudio: null };
}

function threeParts() {
  return project([menu('m', [
    story('s1', '1. Hayate et la fée Lilipuce, Pt.1', 'A.mp3'),
    story('s2', '2. Hayate et la fée Lilipuce, Pt.2', 'B.mp3'),
    story('s3', '3. Hayate et la fée Lilipuce, Pt.3', 'C.mp3', {
      controlSettings: { autoplay: false, wheel: true, pause: false, ok: true, home: false },
      returnAfterPlay: 'root',
    }),
  ])]);
}

// Moteur simulé : `place` ajoute à la suite de la piste, `publish` écrit un nom unique.
function harness({ replace, publishFails = false, workspaceDir = 'C:/work', sameProject = () => true, live = null } = {}) {
  const calls = [];
  const recipes = new Map();
  const media = [];
  const replacements = [];
  let current = null;
  const invoke = async (name, args) => {
    calls.push({ name, args });
    if (name === 'audio_workshop_apply_gesture') {
      const { gesture, recipe } = args;
      assert.equal(gesture.kind, 'place');
      assert.deepEqual(gesture.placement, { kind: 'append' });
      const track = recipe.tracks.find((entry) => entry.id === gesture.track);
      const at = recipe.length;
      const length = gesture.sourceOut - gesture.sourceIn;
      const known = recipe.sources.some((source) => source.id === gesture.source.id);
      return { recipe: {
        ...recipe,
        length: at + length,
        sources: known ? recipe.sources : [...recipe.sources, gesture.source],
        tracks: recipe.tracks.map((entry) => (entry === track ? {
          ...entry,
          blocks: [...entry.blocks, { id: gesture.id, sourceId: gesture.source.id, in: gesture.sourceIn, out: gesture.sourceOut, at }],
        } : entry)),
      } };
    }
    if (name === 'audio_workshop_publish') {
      if (publishFails) throw { code: 'AUDIO_WORKSHOP_PUBLISH_FAILED' };
      return { publicationId: null, output: `${args.workspaceDir}/fichiers-importes/${args.outputStem}.flac`, sha256: 'x', frames: args.recipe.length };
    }
    throw new Error(`commande inattendue ${name}`);
  };
  const run = (value, ids = ['s1', 's2', 's3']) => {
    current = value;
    return mergeStories({
      project: value,
      readProject: live ? () => live() : undefined,
      entryIds: ids,
      invoke,
      inspectSource: async (id, path) => inspected(id, path),
      runWithOutput: async (context, work) => work({ arguments: async () => ({ workspaceDir: context.root, projectDestination: null }) }),
      getEnv: () => ({
        workspaceDir,
        isSameProject: sameProject,
        savePath: 'C:\\work\\p.mbah',
        mediaStorage: null,
        projectEpoch: 7,
        onMediaCreated: (path, options) => media.push([path, options]),
        addAudioRecipe: (path, recipe) => recipes.set(path, recipe),
      }),
      newRequestId: () => 'request-1',
      replaceStories: replace ?? ((options) => {
        const outcome = replaceStoriesWithAssembledStory(current, options);
        replacements.push({ options, outcome });
        return outcome;
      }),
    });
  };
  return { run, calls, recipes, media, replacements };
}

test('fusion de trois histoires : son à la suite, recette rouvrable, identité de la première, navigation de la dernière, un seul remplacement', async () => {
  const h = harness();
  const result = await h.run(threeParts());
  assert.equal(result.ok, true);

  const publish = h.calls.filter((call) => call.name === 'audio_workshop_publish');
  assert.equal(publish.length, 1);
  assert.equal(publish[0].args.kind, 'extract');
  assert.equal(publish[0].args.outputStem, 'Hayate et la fée Lilipuce');
  assert.deepEqual(publish[0].args.sources, { 'source-1': 'A.mp3', 'source-2': 'B.mp3', 'source-3': 'C.mp3' });

  const recipe = publish[0].args.recipe;
  const blocks = recipe.tracks[0].blocks;
  assert.deepEqual(blocks.map((block) => [block.sourceId, block.at, block.out - block.in]), [
    ['source-1', 0, 3 * TIMELINE_RATE],
    ['source-2', 3 * TIMELINE_RATE, 5 * TIMELINE_RATE],
    ['source-3', 8 * TIMELINE_RATE, 2 * TIMELINE_RATE],
  ]);
  assert.equal(recipe.length, 10 * TIMELINE_RATE);
  assert.equal(recipe.tracks.length, 1);

  const path = 'C:/work/fichiers-importes/Hayate et la fée Lilipuce.flac';
  assert.equal(result.path, path);
  assert.deepEqual(h.recipes.get(path), recipe);
  assert.notEqual(readAudioRecipe(h.recipes.get(path)), null);
  assert.deepEqual(h.media, [[path, { projectEpoch: 7 }]]);

  assert.equal(h.replacements.length, 1);
  const merged = h.replacements[0].outcome.project.rootEntries[0].children;
  assert.equal(merged.length, 1);
  assert.equal(merged[0].id, 's1');
  assert.equal(pathKey(merged[0].audio), pathKey(path));
  assert.equal(merged[0].itemAudio, 's1-title.mp3');
  assert.equal(merged[0].name, 'Hayate et la fée Lilipuce');
  assert.deepEqual(merged[0].controlSettings, { autoplay: false, wheel: true, pause: false, ok: true, home: false });
  assert.equal(merged[0].returnAfterPlay, 'root');
  assert.deepEqual(h.replacements[0].outcome.removedIds, ['s2', 's3']);
});

test('un même fichier posé deux fois n\'est analysé qu\'une fois', async () => {
  const value = project([
    story('s1', 'Conte Pt.1', 'A.mp3'),
    story('s2', 'Conte Pt.2', 'A.mp3'),
  ]);
  const h = harness();
  const result = await h.run(value, ['s1', 's2']);
  assert.equal(result.ok, true);
  const publish = h.calls.find((call) => call.name === 'audio_workshop_publish');
  assert.deepEqual(Object.keys(publish.args.sources), ['source-1']);
  assert.equal(publish.args.recipe.sources.length, 1);
  assert.equal(publish.args.recipe.tracks[0].blocks.length, 2);
});

test('non consécutives ou parents différents : refus avant tout son', async () => {
  const separated = project([menu('m', [story('s1', 'a', 'A.mp3'), menu('n', []), story('s2', 'b', 'B.mp3')])]);
  const h1 = harness();
  const r1 = await h1.run(separated, ['s1', 's2']);
  assert.equal(r1.ok, false);
  assert.equal(r1.stage, 'eligibility');
  assert.equal(r1.refusal.code, 'not-consecutive');
  assert.equal(h1.calls.length, 0);
  assert.equal(h1.recipes.size, 0);

  const parents = project([menu('one', [story('s1', 'a', 'A.mp3')]), menu('two', [story('s2', 'b', 'B.mp3')])]);
  const h2 = harness();
  const r2 = await h2.run(parents, ['s1', 's2']);
  assert.equal(r2.stage, 'eligibility');
  assert.equal(r2.refusal.code, 'multiple-parents');
  assert.equal(h2.calls.length, 0);
});

test('remplacement refusé : le son créé et sa recette sont conservés, l\'histoire reste', async () => {
  const refusal = { ok: false, code: 'incoming-navigation' };
  const h = harness({ replace: () => refusal });
  const result = await h.run(threeParts());
  assert.equal(result.ok, false);
  assert.equal(result.stage, 'replace');
  assert.equal(result.path, 'C:/work/fichiers-importes/Hayate et la fée Lilipuce.flac');
  assert.equal(result.refusal, refusal);
  assert.equal(h.recipes.size, 1);
  assert.equal(h.media.length, 1);
});

test('échec du rendu : rien n\'est remplacé ni enregistré', async () => {
  const h = harness({ publishFails: true, replace: () => assert.fail('aucun remplacement') });
  const result = await h.run(threeParts());
  assert.equal(result.ok, false);
  assert.equal(result.stage, 'sound');
  assert.equal(h.recipes.size, 0);
  assert.equal(h.media.length, 0);
});

test('nom déduit des noms d\'histoires', () => {
  const cases = [
    [['1. Hayate et la fée Lilipuce, Pt.1', '2. Hayate et la fée Lilipuce, Pt.2'], 'Hayate et la fée Lilipuce'],
    [['Hayate, Pt.1', 'Hayate, Pt.2', 'Hayate, Pt.3'], 'Hayate'],
    [['01 - Le loup Partie 1', '02 - Le loup Partie 2'], 'Le loup'],
    [['3) La lune (1)', '4) La lune (2)'], 'La lune'],
    [['Le petit chaperon Pt 1', 'Le petit chaperon Pt 2'], 'Le petit chaperon'],
    [['L’Oie d’or Pt 01', 'L’Oie d’or Pt 02', 'L’Oie d’or Pt 03'], 'L’Oie d’or'],
    // repli : pas de nom commun, nom d'aujourd'hui
    [['Alpha', 'Beta'], 'Alpha_assemble'],
    [['Le loup', 'La chèvre'], 'Le loup_assemble'],
    [['Le loup', 'Le renard'], 'Le'],
    [['', ''], 'sans nom'],
    [['Chapitre un', 'Chapitre deux'], 'Chapitre'],
  ];
  for (const [input, expected] of cases) assert.equal(mergedStoryName(input), expected, input.join(' + '));
});

test('une histoire modifiée pendant le rendu : pas de remplacement, son et recette gardés', async () => {
  const value = threeParts();
  // projet vivant au moment du remplacement : l'audio de s2 a été changé pendant le rendu
  const edited = project([menu('m', value.rootEntries[0].children.map((entry) => (entry.id === 's2' ? { ...entry, audio: 'Z.mp3' } : entry)))]);
  const h = harness({ live: () => edited, replace: () => assert.fail('aucun remplacement') });
  const result = await h.run(value);
  assert.equal(result.ok, false);
  assert.equal(result.stage, 'replace');
  assert.equal(result.refusal.code, 'source-changed');
  assert.equal(h.recipes.size, 1);
  assert.equal(h.media.length, 1);
});

test('même projet vivant inchangé : le remplacement a lieu', async () => {
  const value = threeParts();
  const h = harness({ live: () => value });
  assert.equal((await h.run(value)).ok, true);
});

test('un autre projet ouvert pendant le rendu : ni recette ni remplacement, rien dans l’autre projet', async () => {
  const h = harness({ sameProject: () => false, replace: () => assert.fail('aucun remplacement') });
  const result = await h.run(threeParts());
  assert.equal(result.stage, 'replace');
  assert.equal(result.refusal.code, 'project-changed');
  assert.equal(h.recipes.size, 0);
});

test('aucun dossier de travail : refus clair avant tout son', async () => {
  const h = harness({ workspaceDir: null, replace: () => assert.fail('aucun remplacement') });
  const result = await h.run(threeParts());
  assert.equal(result.ok, false);
  assert.equal(result.stage, 'workspace');
  assert.equal(h.calls.length, 0);
});
test('le remplacement du store se calcule sur le projet vivant, pas sur celui du dernier rendu', () => {
  const source = readFileSync(new URL('../src/store/projectStore.js', import.meta.url), 'utf8');
  const start = source.indexOf('const replaceStoriesWithAssembly = useCallback(');
  const body = source.slice(start, source.indexOf('\n  }, [', start));
  assert.ok(body.includes('replaceStoriesWithAssembledStory(projectMutationRef.current, options)'));
  assert.ok(!body.includes('replaceStoriesWithAssembledStory(project,'));
});

test('merge sanitizes only the audio filename', async () => {
  const title = 'Où est-il : "ici/là" ?';
  const h = harness();
  const result = await h.run(project([
    story('s1', title + ' (1)', 'A.mp3'),
    story('s2', title + ' (2)', 'B.mp3'),
  ]), ['s1', 's2']);
  assert.equal(result.ok, true);
  assert.equal(h.replacements[0].options.logicalName, title);
  assert.equal(h.calls.at(-1).args.outputStem, 'Où est-il ici là');
});
