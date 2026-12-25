import test from 'node:test';
import assert from 'node:assert/strict';
import { TIMELINE_RATE } from '../src/audio/positionClock.js';
import { readAudioRecipe } from '../src/store/audioRecipes.js';
import {
  emptyWorkshopRecipe, framesToSeconds, resolveSourceRange, secondsToFrames,
  WORKSHOP_EXTRACT_BLOCK_ID, WORKSHOP_TRACK_ID,
} from '../src/components/AudioWorkshop/workshopRecipe.js';
import { workshopProjectKey } from '../src/components/AudioWorkshop/workshopProject.js';
import { createExtractor, extractOutputStem, sourceStem } from '../src/components/AudioWorkshop/workshopExtract.js';
import { createSourceTransport } from '../src/components/AudioWorkshop/useSourceTransport.js';
import { columnExtent, scrollForAnchor, timeAtPixel, zoomAfterWheel, ZOOM_MAX, ZOOM_MIN } from '../src/components/AudioWorkshop/waveformMath.js';

const SOURCE_PATH = 'C:/work/sons/histoire.mp3';
const LENGTH = 8 * TIMELINE_RATE; // 8 s

const SHA = 'a'.repeat(64);
// Source valide pour le validateur JS (forme rendue par `audio_workshop_inspect_source`).
const SOURCE = {
  id: 'source-1',
  path: SOURCE_PATH,
  stream: 0,
  nativeRate: TIMELINE_RATE,
  channels: 2,
  nativeLength: LENGTH,
  length: LENGTH,
  identity: { sha256: SHA, quickKey: { size: 1234, modifiedMs: null, createdMs: null, edgesSha256: SHA } },
  decode: { ffmpeg: { version: 'test', sha256: SHA }, decoder: 'mp3', profile: 'v1', positionMarkers: [null, null, null, null] },
};

// Moteur simulé : `place` rend la recette avec un bloc et la longueur de la plage ; `publish` écrit un nom
// unique (suffixe de collision comme Rust) dans « fichiers-importes ».
function createHarness({ publish, inspect, env = {} } = {}) {
  const calls = [];
  const taken = new Set();
  const media = [];
  const recipes = new Map();
  const tags = [];
  let counter = 0;
  const invoke = async (name, args) => {
    calls.push({ name, args });
    if (name === 'audio_workshop_apply_gesture') {
      const { gesture, recipe } = args;
      assert.equal(gesture.kind, 'place');
      return { recipe: {
        ...recipe,
        length: gesture.sourceOut - gesture.sourceIn,
        sources: [gesture.source],
        tracks: [{ ...recipe.tracks[0], blocks: [{ id: gesture.id, sourceId: gesture.source.id, in: gesture.sourceIn, out: gesture.sourceOut, at: 0 }] }],
      } };
    }
    if (name === 'audio_workshop_publish') {
      if (publish) return publish(args, calls);
      let candidate = `${args.workspaceDir}/fichiers-importes/${args.outputStem}.flac`;
      for (let index = 2; taken.has(candidate); index += 1) candidate = `${args.workspaceDir}/fichiers-importes/${args.outputStem}_${index}.flac`;
      taken.add(candidate);
      return { publicationId: null, output: candidate, sha256: 'x', frames: args.recipe.length };
    }
    throw new Error(`commande inattendue ${name}`);
  };
  let inspections = 0;
  const environment = {
    workspaceDir: 'C:/work',
    savePath: 'C:\\work\\projet.mbah',
    mediaStorage: null,
    sourceTags: ['conte'],
    onMediaCreated: (path) => media.push(path),
    onAddMediaTag: (path, tag) => tags.push([path, tag]),
    addAudioRecipe: (path, recipe) => recipes.set(path, recipe),
    tagLabel: () => 'découpe',
    fallbackName: () => 'extrait',
    ...env,
  };
  const states = [];
  const extractor = createExtractor({
    sourcePath: SOURCE_PATH,
    invoke,
    inspectSource: inspect ?? (async (id, path, stream) => { inspections += 1; assert.equal(stream, 0); return { ...SOURCE, id, path }; }),
    // Contexte de sortie simulé : mêmes arguments que `withProjectMediaOutput` (workspaceDir + destination).
    runWithOutput: async (context, run) => run({ arguments: async () => ({ workspaceDir: context.root, projectDestination: null }) }),
    getEnv: () => environment,
    newRequestId: () => `request-${(counter += 1)}`,
    onChange: (state) => states.push(state),
  });
  return { extractor, calls, media, recipes, tags, states, inspections: () => inspections, environment, taken };
}

const names = (calls) => calls.map((call) => call.name);

test('secondes -> trames à TIMELINE_RATE, bornées à la source', () => {
  assert.equal(secondsToFrames(1, LENGTH), TIMELINE_RATE);
  assert.equal(secondsToFrames(0.5, LENGTH), TIMELINE_RATE / 2);
  assert.equal(secondsToFrames(-3, LENGTH), 0);
  assert.equal(secondsToFrames(99, LENGTH), LENGTH);
  assert.equal(secondsToFrames(1 / TIMELINE_RATE, LENGTH), 1);
  assert.equal(framesToSeconds(TIMELINE_RATE * 3), 3);
});

test('sans marques la plage est le son entier ; une marque seule laisse l\'autre au bord du son', () => {
  assert.deepEqual(resolveSourceRange({ markIn: null, markOut: null, length: LENGTH }), { ok: true, inFrame: 0, outFrame: LENGTH, frames: LENGTH, whole: true });
  const fromFour = resolveSourceRange({ markIn: 4, markOut: null, length: LENGTH });
  assert.equal(fromFour.inFrame, 4 * TIMELINE_RATE);
  assert.equal(fromFour.outFrame, LENGTH);
  assert.equal(fromFour.whole, false);
  const toSix = resolveSourceRange({ markIn: null, markOut: 6, length: LENGTH });
  assert.equal(toSix.inFrame, 0);
  assert.equal(toSix.outFrame, 6 * TIMELINE_RATE);
});

test('une sortie qui n\'est pas après l\'entrée est refusée', () => {
  assert.equal(resolveSourceRange({ markIn: 5, markOut: 5, length: LENGTH }).ok, false);
  assert.equal(resolveSourceRange({ markIn: 6, markOut: 4, length: LENGTH }).ok, false);
  assert.equal(resolveSourceRange({ markIn: null, markOut: 0, length: LENGTH }).ok, false);
  assert.equal(resolveSourceRange({ markIn: 8, markOut: null, length: LENGTH }).ok, false);
  assert.equal(resolveSourceRange({ markIn: null, markOut: null, length: 0 }).ok, false);
});

test('la recette vide est acceptée par le validateur JS existant', () => {
  const recipe = emptyWorkshopRecipe();
  assert.equal(readAudioRecipe(recipe), recipe);
  assert.equal(recipe.tracks.length, 1);
  assert.equal(recipe.tracks[0].id, WORKSHOP_TRACK_ID);
  assert.equal(recipe.length, 0);
});

test('workshopProjectKey : le .mbah s\'il existe, sinon le dossier de session, séparateurs stables', () => {
  assert.equal(workshopProjectKey({ savePath: 'C:\\w\\Projet.mbah', workspaceDir: 'C:\\w' }), 'C:/w/Projet.mbah');
  assert.equal(workshopProjectKey({ savePath: null, workspaceDir: '/home/user/Session' }), '/home/user/Session');
  assert.equal(workshopProjectKey({}), '');
});

test('noms : extension tapée retirée, repli traduit si vide, nom de source sans extension', () => {
  assert.equal(extractOutputStem('titre.flac', 'extrait'), 'titre');
  assert.equal(extractOutputStem('  titre.MP3  ', 'extrait'), 'titre');
  assert.equal(extractOutputStem('   ', 'extrait'), 'extrait');
  assert.equal(extractOutputStem('.wav', 'extrait'), 'extrait');
  assert.equal(extractOutputStem('Mon.histoire', 'extrait'), 'Mon.histoire');
  assert.equal(sourceStem('histoire.mp3'), 'histoire');
  assert.equal(sourceStem('histoire'), 'histoire');
});

test('l\'analyse de la source part une seule fois, même si prepare() est rappelé', async () => {
  const harness = createHarness();
  await Promise.all([harness.extractor.prepare(), harness.extractor.prepare()]);
  await harness.extractor.prepare();
  await harness.extractor.create({ markIn: 1, markOut: 3, name: 'a' });
  await harness.extractor.create({ markIn: 1, markOut: 3, name: 'b' });
  assert.equal(harness.inspections(), 1);
});

test('un extrait : place puis publish extract, recette enregistrée sous le fichier produit', async () => {
  const harness = createHarness();
  await harness.extractor.prepare();
  const result = await harness.extractor.create({ markIn: 4.5, markOut: 6.5, name: 'titre.flac' });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.deepEqual(names(harness.calls), ['audio_workshop_apply_gesture', 'audio_workshop_publish']);
  const place = harness.calls[0].args;
  assert.deepEqual(place.recipe, emptyWorkshopRecipe());
  assert.deepEqual(place.gesture, {
    kind: 'place',
    track: WORKSHOP_TRACK_ID,
    id: WORKSHOP_EXTRACT_BLOCK_ID,
    source: { ...SOURCE },
    sourceIn: Math.round(4.5 * TIMELINE_RATE),
    sourceOut: Math.round(6.5 * TIMELINE_RATE),
    placement: { kind: 'append' },
  });
  const publish = harness.calls[1].args;
  assert.equal(publish.kind, 'extract');
  assert.equal(publish.outputStem, 'titre');
  assert.equal(publish.requestId, 'request-1');
  assert.deepEqual(publish.sources, { 'source-1': SOURCE_PATH });
  assert.equal(publish.project, 'C:/work/projet.mbah');
  assert.equal(publish.workspaceDir, 'C:/work');
  assert.equal(publish.projectDestination, null);
  assert.equal(publish.recipe.length, 2 * TIMELINE_RATE);
  // Réussite : médiathèque, étiquettes de la source + « découpe », recette sous le chemin rendu.
  assert.deepEqual(harness.media, ['C:/work/fichiers-importes/titre.flac']);
  assert.deepEqual(harness.tags, [['C:/work/fichiers-importes/titre.flac', 'conte'], ['C:/work/fichiers-importes/titre.flac', 'découpe']]);
  const stored = harness.recipes.get('C:/work/fichiers-importes/titre.flac');
  assert.equal(stored.length, 2 * TIMELINE_RATE);
  assert.equal(readAudioRecipe(stored), stored);
  assert.equal(result.name, 'titre.flac');
  assert.equal(result.duration, 2);
});

test('sans marques : le son entier ; nom vide : repli traduit', async () => {
  const harness = createHarness();
  await harness.extractor.prepare();
  const result = await harness.extractor.create({ markIn: null, markOut: null, name: '  ' });
  assert.equal(result.ok, true);
  const { gesture } = harness.calls[0].args;
  assert.equal(gesture.sourceIn, 0);
  assert.equal(gesture.sourceOut, LENGTH);
  assert.equal(harness.calls[1].args.outputStem, 'extrait');
  assert.equal(harness.recipes.get(result.path).length, LENGTH);
});

test('sortie <= entrée : refus sans aucun appel IPC', async () => {
  const harness = createHarness();
  await harness.extractor.prepare();
  const result = await harness.extractor.create({ markIn: 5, markOut: 3, name: 'x' });
  assert.equal(result.ok, false);
  assert.deepEqual(result.error, { key: 'workshop:range.invalid' });
  assert.deepEqual(harness.calls, []);
  assert.equal(harness.recipes.size, 0);
});

test('pas d\'emplacement de travail : refus explicite, aucun appel IPC', async () => {
  const harness = createHarness({ env: { workspaceDir: '' } });
  await harness.extractor.prepare();
  const result = await harness.extractor.create({ markIn: 1, markOut: 2, name: 'x' });
  assert.deepEqual(result.error, { key: 'workshop:error.workspace.missing' });
  assert.deepEqual(harness.calls, []);
});

test('source pas encore analysée : refus ; analyse échouée : son erreur est rendue, icône inutilisable', async () => {
  let release;
  const slow = new Promise((resolve) => { release = resolve; });
  const pending = createHarness({ inspect: async () => { await slow; return SOURCE; } });
  const preparing = pending.extractor.prepare();
  assert.equal(pending.extractor.getState().sourceStatus, 'pending');
  const early = await pending.extractor.create({ markIn: 1, markOut: 2, name: 'x' });
  assert.deepEqual(early.error, { key: 'workshop:error.preparing' });
  release();
  await preparing;
  assert.equal(pending.extractor.getState().sourceStatus, 'ready');

  const failure = { code: 'AUDIO_WORKSHOP_CHECK_FAILED' };
  const failed = createHarness({ inspect: async () => { throw failure; } });
  await failed.extractor.prepare();
  assert.equal(failed.extractor.getState().sourceStatus, 'failed');
  const result = await failed.extractor.create({ markIn: 1, markOut: 2, name: 'x' });
  assert.equal(result.error, failure);
  assert.deepEqual(failed.calls, []);
});

test('échec : rien d\'enregistré, les réussites précédentes sont gardées', async () => {
  const refused = { code: 'AUDIO_WORKSHOP_PUBLISH_FAILED' };
  let attempt = 0;
  const harness = createHarness({
    publish: (args) => {
      attempt += 1;
      if (attempt === 2) throw refused;
      return { publicationId: null, output: `C:/work/fichiers-importes/${args.outputStem}.flac`, sha256: 'x', frames: args.recipe.length };
    },
  });
  await harness.extractor.prepare();
  const first = await harness.extractor.create({ markIn: 1, markOut: 2, name: 'un' });
  const second = await harness.extractor.create({ markIn: 3, markOut: 4, name: 'deux' });
  const third = await harness.extractor.create({ markIn: 5, markOut: 6, name: 'trois' });
  assert.equal(first.ok, true);
  assert.equal(second.ok, false);
  assert.equal(second.error, refused);
  assert.equal(second.name, 'deux');
  assert.equal(third.ok, true);
  assert.deepEqual([...harness.recipes.keys()], ['C:/work/fichiers-importes/un.flac', 'C:/work/fichiers-importes/trois.flac']);
  assert.deepEqual(harness.media, ['C:/work/fichiers-importes/un.flac', 'C:/work/fichiers-importes/trois.flac']);
  assert.deepEqual(harness.extractor.getCreated().map((entry) => entry.name), ['un.flac', 'trois.flac']);
});

test('refus de geste : l\'enveloppe de Rust est rendue telle quelle (le texte vient de workshopRefusal)', async () => {
  const refusal = { code: 'AUDIO_WORKSHOP_GESTURE_REFUSED', params: { reason: 'invalidRange' } };
  const harness = createHarness();
  const base = harness.extractor;
  await base.prepare();
  const refusing = createExtractor({
    sourcePath: SOURCE_PATH,
    invoke: async () => { throw refusal; },
    inspectSource: async () => SOURCE,
    runWithOutput: async () => { throw new Error('publish ne doit pas partir'); },
    getEnv: () => harness.environment,
    newRequestId: () => 'r',
  });
  await refusing.prepare();
  const result = await refusing.create({ markIn: 1, markOut: 2, name: 'x' });
  assert.equal(result.ok, false);
  assert.equal(result.error, refusal);
});

test('une publication à la fois : la seconde demande est refusée sans effet', async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const harness = createHarness({
    publish: async (args) => { await gate; return { publicationId: null, output: `C:/work/fichiers-importes/${args.outputStem}.flac`, sha256: 'x', frames: 1 }; },
  });
  await harness.extractor.prepare();
  const first = harness.extractor.create({ markIn: 1, markOut: 2, name: 'un' });
  assert.equal(harness.extractor.getState().busy, true);
  const second = await harness.extractor.create({ markIn: 3, markOut: 4, name: 'deux' });
  assert.deepEqual(second, { ok: false, busy: true });
  release();
  assert.equal((await first).ok, true);
  assert.equal(harness.extractor.getState().busy, false);
  assert.equal(harness.calls.filter((call) => call.name === 'audio_workshop_publish').length, 1);
});

// Décision produit : un extrait demandé n'est jamais perdu. Fermer est retenu pendant l'écriture ;
// aucune annulation n'est envoyée au moteur, la publication va au bout.
function gatedHarness(outcome) {
  let release;
  let fail;
  const gate = new Promise((resolve, reject) => { release = resolve; fail = reject; });
  const harness = createHarness({
    publish: async (args) => {
      await gate;
      if (outcome === 'ok') return { publicationId: null, output: `C:/work/fichiers-importes/${args.outputStem}.flac`, sha256: 'x', frames: 1 };
      throw outcome;
    },
  });
  return { harness, release: () => release(), fail: (error) => fail(error) };
}
const tick = () => new Promise((resolve) => setImmediate(resolve));

test('fermeture pendant une publication : aucun cancel_publish, la fermeture attend et rend le chemin créé', async () => {
  const { harness, release } = gatedHarness('ok');
  await harness.extractor.prepare();
  const running = harness.extractor.create({ markIn: 1, markOut: 2, name: 'tard' });
  await tick();
  assert.equal(harness.extractor.getState().pendingName, 'tard');
  const closing = harness.extractor.requestClose();
  await tick();
  release();
  const outcome = await closing;
  assert.deepEqual(outcome, { closed: true, created: ['C:/work/fichiers-importes/tard.flac'] });
  assert.equal((await running).ok, true);
  assert.ok(harness.recipes.has('C:/work/fichiers-importes/tard.flac'));
  assert.deepEqual(harness.media, ['C:/work/fichiers-importes/tard.flac']);
});

test("publication en échec après la demande de fermeture : l'échec est nommé, la fermeture n'a pas lieu", async () => {
  const error = { code: 'AUDIO_WORKSHOP_PUBLISH_FAILED' };
  const { harness, fail } = gatedHarness(error);
  await harness.extractor.prepare();
  const running = harness.extractor.create({ markIn: 1, markOut: 2, name: 'rate' });
  await tick();
  const closing = harness.extractor.requestClose();
  await tick();
  fail(error);
  const outcome = await closing;
  assert.equal(outcome.closed, false);
  assert.equal(outcome.failure.name, 'rate');
  assert.equal(outcome.failure.error, error);
  const result = await running;
  assert.equal(result.ok, false);
  assert.notEqual(result.cancelled, true);
  assert.equal(harness.recipes.size, 0);
  assert.deepEqual(harness.media, []);
  // L'atelier reste ouvert : un nouvel extrait est possible.
  assert.equal(harness.extractor.getState().busy, false);
  assert.equal(harness.extractor.getState().pendingName, null);
});

test("Fermer pendant une publication longue : onClose n'est appelé qu'après la fin, avec l'extrait compté", async () => {
  const { harness, release } = gatedHarness('ok');
  await harness.extractor.prepare();
  const closed = [];
  void harness.extractor.create({ markIn: null, markOut: null, name: 'long' });
  await tick();
  const closing = harness.extractor.requestClose().then((outcome) => { if (outcome.closed) closed.push(outcome.created); return outcome; });
  await tick();
  await tick();
  assert.deepEqual(closed, []);
  release();
  await closing;
  assert.deepEqual(closed, [['C:/work/fichiers-importes/long.flac']]);
});

test('Fermer sans publication en cours : fermeture immédiate avec les extraits déjà créés', async () => {
  const harness = createHarness();
  await harness.extractor.prepare();
  const a = await harness.extractor.create({ markIn: 1, markOut: 2, name: 'a' });
  assert.deepEqual(await harness.extractor.requestClose(), { closed: true, created: [a.path] });
});

test('plusieurs extraits d\'une séance : même nom -> suffixe, jamais d\'écrasement', async () => {
  const harness = createHarness();
  await harness.extractor.prepare();
  const a = await harness.extractor.create({ markIn: 1, markOut: 2, name: 'titre' });
  const b = await harness.extractor.create({ markIn: null, markOut: null, name: 'titre' });
  const c = await harness.extractor.create({ markIn: null, markOut: null, name: 'titre' });
  assert.equal(new Set([a.path, b.path, c.path]).size, 3);
  assert.equal(harness.recipes.size, 3);
  assert.deepEqual(await harness.extractor.finish(), [a.path, b.path, c.path]);
});

test('destination : le contexte de sortie du projet, sinon le dossier de session éphémère', async () => {
  const seen = [];
  const storage = { root: 'C:/work', storage: { workId: 'w', folder: 'Projet' } };
  const harness = createHarness();
  const extractor = createExtractor({
    sourcePath: SOURCE_PATH,
    invoke: async (name, args) => {
      if (name === 'audio_workshop_apply_gesture') return { recipe: { ...args.recipe, length: 1 } };
      return { output: 'C:/work/fichiers-importes/x.flac', publicationId: null, sha256: 'x', frames: 1 };
    },
    inspectSource: async () => SOURCE,
    runWithOutput: async (context, run) => { seen.push(context); return run({ arguments: async () => ({ workspaceDir: 'C:/work', projectDestination: null }) }); },
    getEnv: () => ({ ...harness.environment, mediaStorage: storage }),
    newRequestId: () => 'r',
  });
  await extractor.prepare();
  await extractor.create({ markIn: 1, markOut: 2, name: 'x' });
  assert.equal(seen[0], storage);
  const fallback = createExtractor({
    sourcePath: SOURCE_PATH,
    invoke: async (name, args) => (name === 'audio_workshop_apply_gesture' ? { recipe: { ...args.recipe, length: 1 } } : { output: 'C:/work/fichiers-importes/x.flac' }),
    inspectSource: async () => SOURCE,
    runWithOutput: async (context, run) => { seen.push(context); return run({ arguments: async () => ({ workspaceDir: 'C:/work', projectDestination: null }) }); },
    getEnv: () => harness.environment,
    newRequestId: () => 'r',
  });
  await fallback.prepare();
  await fallback.create({ markIn: 1, markOut: 2, name: 'x' });
  assert.deepEqual(seen[1], { root: 'C:/work', ephemeral: true });
});

// -- Écoute de plage : faux lecteur ------------------------------------------------------------

function fakePlayer() {
  const player = new EventTarget();
  let time = 0;
  Object.assign(player, {
    duration: 10,
    error: null,
    plays: 0,
    pauses: 0,
    destroyed: false,
    jumps: [],
    play() { player.plays += 1; player.dispatchEvent(new Event('play')); return Promise.resolve(); },
    pause() { player.pauses += 1; player.dispatchEvent(new Event('pause')); },
    destroy() { player.destroyed = true; },
    tick(value) { time = value; player.dispatchEvent(new Event('timeupdate')); },
  });
  Object.defineProperty(player, 'currentTime', {
    get: () => time,
    set: (value) => { time = value; player.jumps.push(value); player.dispatchEvent(new Event('timeupdate')); },
  });
  return player;
}

test('écouter la plage : saut à l\'entrée, lecture, pause à la sortie', () => {
  const player = fakePlayer();
  const states = [];
  const transport = createSourceTransport({ path: SOURCE_PATH, durationSeconds: 10, createPlayer: () => player, warmOutput: () => {}, onChange: (state) => states.push(state) });
  transport.listenRange(4.5, 6.5);
  assert.deepEqual(player.jumps, [4.5]);
  assert.equal(player.plays, 1);
  assert.equal(transport.getState().listening, true);
  player.tick(5);
  assert.equal(player.pauses, 0);
  player.tick(6.495);
  assert.equal(player.pauses, 1);
  assert.equal(player.currentTime, 6.5);
  assert.equal(transport.getState().listening, false);
  assert.equal(transport.getState().playing, false);
  assert.equal(transport.getState().time, 6.5);
  // Une lecture ordinaire ensuite ne s'arrête plus à la sortie.
  transport.playPause();
  player.tick(7);
  player.tick(8);
  assert.equal(player.pauses, 1);
  assert.equal(transport.getState().playing, true);
});

test('écouter la plage : un saut ou une pause de l\'utilisateur lève l\'arrêt à la sortie', () => {
  const player = fakePlayer();
  const transport = createSourceTransport({ path: SOURCE_PATH, durationSeconds: 10, createPlayer: () => player, warmOutput: () => {} });
  transport.listenRange(2, 3);
  transport.seek(1);
  assert.equal(transport.getState().listening, false);
  player.tick(3.5);
  assert.equal(player.pauses, 0);
  transport.listenRange(2, 3);
  transport.pause();
  assert.equal(transport.getState().listening, false);
  transport.listenRange(5, 5);
  assert.equal(player.plays, 2);
});

test('transport : l\'erreur du moteur est gardée, destroy relâche le lecteur et fait taire les événements', () => {
  const player = fakePlayer();
  const states = [];
  const transport = createSourceTransport({ path: SOURCE_PATH, durationSeconds: 10, createPlayer: () => player, warmOutput: () => {}, onChange: (state) => states.push(state) });
  const failure = new Event('error');
  failure.error = { code: 'AUDIO_OUTPUT_UNAVAILABLE' };
  player.dispatchEvent(failure);
  assert.deepEqual(transport.getState().error, { code: 'AUDIO_OUTPUT_UNAVAILABLE' });
  transport.destroy();
  assert.equal(player.destroyed, true);
  const count = states.length;
  player.tick(2);
  assert.equal(states.length, count);
  transport.destroy();
});

// -- Forme d'onde : calculs purs ------------------------------------------------------------------

test('forme d\'onde : min/max par colonne, pixels <-> secondes, zoom borné', () => {
  const peaks = { count: 4, windowSeconds: 1, windows: Int16Array.from([-100, 200, -3000, 400, -50, 32767, 0, 0]) };
  assert.deepEqual(columnExtent(peaks, 0, 1), { min: -100 / 32768, max: 200 / 32768 });
  const wide = columnExtent(peaks, 0, 3);
  assert.equal(wide.min, -3000 / 32768);
  assert.equal(wide.max, 32767 / 32768);
  assert.deepEqual(columnExtent(null, 0, 1), { min: 0, max: 0 });
  assert.equal(timeAtPixel(50, 100, 10, 60), 15);
  assert.equal(timeAtPixel(5000, 0, 10, 60), 60);
  assert.equal(scrollForAnchor(30, 100, 20, 400, 6000), 500);
  assert.equal(scrollForAnchor(1, 100, 20, 400, 6000), 0);
  assert.equal(scrollForAnchor(299, 100, 20, 400, 6000), 5600);
  assert.equal(zoomAfterWheel(ZOOM_MAX, -1000), ZOOM_MAX);
  assert.equal(zoomAfterWheel(ZOOM_MIN, 1000), ZOOM_MIN);
  assert.ok(zoomAfterWheel(2, -100) > 2);
});

// -- Écoute de la source exacte ------------------------------------------------------------------

test('écoute exacte : la recette à un bloc du son entier, sources = { id: chemin }, une seule demande au moteur', async () => {
  const { extractor, calls } = createHarness();
  assert.equal(await extractor.listenSource(), null, 'pas de source analysée : rien à écouter');
  await extractor.prepare();
  const listen = await extractor.listenSource();
  const again = await extractor.listenSource();
  assert.equal(again, listen);
  const gestures = calls.filter((call) => call.name === 'audio_workshop_apply_gesture');
  assert.equal(gestures.length, 1);
  const { gesture } = gestures[0].args;
  assert.equal(gesture.kind, 'place');
  assert.equal(gesture.sourceIn, 0);
  assert.equal(gesture.sourceOut, LENGTH);
  assert.deepEqual(gesture.placement, { kind: 'append' });
  assert.equal(listen.recipe.length, LENGTH);
  assert.deepEqual(listen.sources, { 'source-1': SOURCE_PATH });
});

test('écoute exacte : analyse échouée ou refus du moteur -> null, jamais d\'exception', async () => {
  const failed = createHarness({ inspect: async () => { throw new Error('illisible'); } });
  await failed.extractor.prepare();
  assert.equal(await failed.extractor.listenSource(), null);
  assert.equal(failed.calls.length, 0);
});

test('forme d’onde au zoom : une colonne plus étroite qu’une fenêtre interpole entre les fenêtres voisines, sans marches', () => {
  // Deux fenêtres de 10 ms : 0 → crête 1000, 1 → crête 3000 (centres à 5 ms et 15 ms).
  const peaks = { count: 2, windowSeconds: 0.01, windows: Int16Array.from([-1000, 1000, -3000, 3000]) };
  const at = (center) => columnExtent(peaks, center - 0.0005, center + 0.0005).max * 32768;
  // Avant : 1000 pour toute la fenêtre 0, puis 3000 d'un coup (marche). Maintenant : rampe entre les centres.
  assert.ok(Math.abs(at(0.005) - 1000) < 1e-6, 'au centre de la fenêtre 0');
  assert.ok(Math.abs(at(0.0075) - 1500) < 1e-6, 'au quart du chemin');
  assert.ok(Math.abs(at(0.010) - 2000) < 1e-6, 'à la frontière : la moyenne, pas une marche');
  assert.ok(Math.abs(at(0.015) - 3000) < 1e-6, 'au centre de la fenêtre 1');
  assert.ok(Math.abs(at(0.019) - 3000) < 1e-6, 'après le dernier centre : la dernière fenêtre');
  assert.ok(Math.abs(at(0.001) - 1000) < 1e-6, 'avant le premier centre : la première fenêtre');
  assert.ok(Math.abs(columnExtent(peaks, 0.0095, 0.0105).min * 32768 + 2000) < 1e-6, 'le minimum suit de même');
});
