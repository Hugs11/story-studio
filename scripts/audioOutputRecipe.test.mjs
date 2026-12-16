import test from 'node:test';
import assert from 'node:assert/strict';

import { createNativeTransport } from '../src/audio/nativeTransport.js';
import { createNativeAudioPlayer } from '../src/audio/nativeAudioPlayer.js';
import { createPlaybackArbiter } from '../src/audio/playbackArbiter.js';

// Écoute d'une recette sur le transport natif : source `{ recipe, sources }`, `updateRecipe`,
// `shuttle`, `playRange`. Moteur simulé comme dans `nativeAudioPlayer.test.mjs` (les attentes de ce
// fichier-là ne changent pas) : les appels sont enregistrés, chaque réponse peut être retenue.
function createHarness() {
  const calls = [];
  const held = new Map();
  const replies = new Map();
  let handler = null;
  let tokens = 0;
  let revision = 100;
  let clock = 0;
  const harness = {
    calls,
    now: () => clock,
    advance: (ms) => { clock += ms; },
    names: () => calls.map((call) => call.name),
    hold(name) {
      let release;
      const gate = new Promise((resolve) => { release = resolve; });
      held.set(name, gate);
      return () => { held.delete(name); release(); };
    },
    reply(name, value) { replies.set(name, value); },
    emit(event) { handler?.({ payload: event }); },
    async invoke(name, args) {
      calls.push({ name: name.replace('audio_output_', ''), args });
      const gate = held.get(name);
      if (gate) await gate;
      const reply = replies.get(name);
      if (typeof reply === 'function') return reply(args);
      if (reply !== undefined) return reply;
      revision += 1;
      if (name === 'audio_output_claim') return { loadId: args.loadId, revision, applied: true };
      if (name === 'audio_output_open_file' || name === 'audio_output_open_recipe') {
        return { superseded: false, durationFrames: 441_000, durationExact: name.endsWith('recipe'), revision };
      }
      return { applied: true, revision };
    },
    async listen(name, callback) {
      calls.push({ name: `listen:${name}`, args: null });
      handler = callback;
      return () => {};
    },
    makeToken: () => `token-${++tokens}`,
  };
  harness.transport = createNativeTransport({
    invoke: harness.invoke, listen: harness.listen, makeToken: harness.makeToken,
  });
  return harness;
}

function stateEvent(loadId, revision, status, extra = {}) {
  return {
    loadId,
    revision,
    state: {
      status,
      positionFrames: 0,
      durationFrames: 441_000,
      durationExact: true,
      timelineRate: 44_100,
      deviceRate: 48_000,
      anchor: null,
      nowNs: 0,
      error: null,
      shuttle: null,
      ...extra,
    },
  };
}

const recipeA = { version: 1, length: 441_000, sources: [{ id: 's1' }], tracks: [] };
const recipeB = { version: 1, length: 220_500, sources: [{ id: 's1' }], tracks: [] };
const sources = { s1: '/m/a.wav' };

function makePlayer(harness, { arbiter = createPlaybackArbiter(), source = { recipe: recipeA, sources } } = {}) {
  const player = createNativeAudioPlayer(source, {
    transport: harness.transport,
    arbiter,
    now: harness.now,
    raf: () => 1,
    caf: () => {},
  });
  const log = [];
  for (const type of ['play', 'pause', 'ended', 'error', 'shuttlechange']) {
    player.addEventListener(type, (event) => log.push(type === 'error' ? ['error', event.error] : type));
  }
  return { player, log };
}

const settle = () => new Promise((resolve) => setImmediate(resolve));

test('source recette : open_recipe avec la recette et les sources, jamais open_file', async () => {
  const harness = createHarness();
  const { player } = makePlayer(harness);
  await player.play();
  assert.deepEqual(harness.names(), ['listen:audio-output-state', 'claim', 'open_recipe', 'play']);
  assert.deepEqual(harness.calls[2].args, { loadId: 'token-1', recipe: recipeA, sources });
  assert.equal(player.durationExact, true);
  player.destroy();
});

test('updateRecipe avant toute ouverture : rien n’est envoyé, l’ouverture suivante prend la dernière recette', async () => {
  const harness = createHarness();
  const { player } = makePlayer(harness);
  await player.updateRecipe(recipeB, { s1: '/m/b.wav' });
  assert.deepEqual(harness.calls, []);
  await player.play();
  assert.deepEqual(harness.calls[2].args, { loadId: 'token-1', recipe: recipeB, sources: { s1: '/m/b.wav' } });
  player.destroy();
});

test('un lecteur ouvert par chemin passe à la recette : update_recipe sur la même prise, sans réouverture', async () => {
  const harness = createHarness();
  const { player } = makePlayer(harness, { source: '/a.wav' });
  await player.play();
  await player.updateRecipe(recipeA, sources);
  assert.deepEqual(harness.names(), ['listen:audio-output-state', 'claim', 'open_file', 'play', 'update_recipe']);
  assert.deepEqual(harness.calls[4].args, { loadId: 'token-1', recipe: recipeA, sources });
  player.destroy();
});

test('updateRecipe pendant l’ouverture n’est pas perdu : il part derrière, dans l’ordre', async () => {
  const harness = createHarness();
  const { player } = makePlayer(harness);
  const release = harness.hold('audio_output_open_recipe');
  const playing = player.play();
  await settle();
  const updating = player.updateRecipe(recipeB, sources);
  release();
  await Promise.all([playing, updating]);
  assert.deepEqual(harness.names(), ['listen:audio-output-state', 'claim', 'open_recipe', 'play', 'update_recipe']);
  assert.equal(harness.calls[4].args.loadId, 'token-1');
  assert.deepEqual(harness.calls[4].args.recipe, recipeB);
  player.destroy();
});

test('updateRecipe : applied:false est un silence, pas une erreur ni une pause', async () => {
  const harness = createHarness();
  const { player, log } = makePlayer(harness);
  await player.play();
  harness.reply('audio_output_update_recipe', { applied: false, revision: 300 });
  await player.updateRecipe(recipeB, sources);
  assert.equal(player.paused, false);
  assert.deepEqual(log.filter((entry) => Array.isArray(entry)), []);
  player.destroy();
});

test('updateRecipe refusé (source modifiée) : erreur montrée une fois, la lecture de l’ancienne recette continue', async () => {
  const harness = createHarness();
  const { player, log } = makePlayer(harness);
  await player.play();
  const refusal = { code: 'AUDIO_OUTPUT_SOURCE_CHANGED', params: { path: '/m/a.wav' } };
  harness.reply('audio_output_update_recipe', () => { throw refusal; });
  await player.updateRecipe(recipeB, sources);
  assert.deepEqual(log.filter((entry) => Array.isArray(entry)), [['error', refusal]]);
  assert.equal(player.paused, false);
  player.destroy();
});

test('updateRecipe refusé : la recette refusée n\'est pas retenue pour une réouverture', async () => {
  const harness = createHarness();
  const { player } = makePlayer(harness, { source: '/a.wav' });
  await player.play();
  harness.reply('audio_output_update_recipe', () => { throw { code: 'AUDIO_OUTPUT_SOURCE_CHANGED', params: {} }; });
  await player.updateRecipe(recipeB, sources);
  assert.equal(player._recipeSource, null);
  assert.equal(player.path, '/a.wav');
  player.destroy();
});

test('le nouvel état après une mise à jour change la durée sans rechargement', async () => {
  const harness = createHarness();
  const { player } = makePlayer(harness);
  await player.play();
  const durations = [];
  player.addEventListener('durationchange', () => durations.push(player.duration));
  await player.updateRecipe(recipeB, sources);
  harness.emit(stateEvent('token-1', 400, 'playing', { durationFrames: 220_500 }));
  assert.deepEqual(durations, [5]);
  assert.equal(player.loading, false);
  player.destroy();
});

test('navette : jeton né au geste, arbitre avant le son, shuttleState et événement', async () => {
  const harness = createHarness();
  const arbiter = createPlaybackArbiter();
  const other = { transportKind: 'webaudio', paused: 0, pause() { this.paused += 1; } };
  arbiter.noteStarted(other);
  const { player, log } = makePlayer(harness, { arbiter });
  const shuttling = player.shuttle('reverse', 2);
  assert.equal(player._token, 'token-1');
  await shuttling;
  assert.equal(other.paused, 1);
  assert.deepEqual(harness.names(), ['listen:audio-output-state', 'claim', 'open_recipe', 'shuttle']);
  assert.deepEqual(harness.calls[3].args, { loadId: 'token-1', direction: 'reverse', rate: 2 });
  assert.deepEqual(player.shuttleState, { direction: 'reverse', rate: 2 });
  assert.equal(player.paused, false);
  assert.ok(log.includes('shuttlechange'));
  player.destroy();
});

test('navette en cours : un nouveau geste change la vitesse sur la même prise', async () => {
  const harness = createHarness();
  const { player } = makePlayer(harness);
  await player.shuttle('forward', 1);
  await player.shuttle('forward', 4);
  const sent = harness.calls.filter((call) => call.name === 'shuttle');
  assert.deepEqual(sent.map((call) => [call.args.direction, call.args.rate]), [['forward', 1], ['forward', 4]]);
  assert.ok(sent.every((call) => call.args.loadId === 'token-1' && call.args.fromFrame === undefined));
  assert.deepEqual(player.shuttleState, { direction: 'forward', rate: 4 });
  player.destroy();
});

test('navette : la position de départ posée par currentTime part en fromFrame', async () => {
  const harness = createHarness();
  const { player } = makePlayer(harness);
  player.currentTime = 6;
  await player.shuttle('reverse', 1);
  assert.equal(harness.calls.find((call) => call.name === 'shuttle').args.fromFrame, 264_600);
  player.destroy();
});

test('navette : l’événement du moteur porte le sens ; un état sans navette l’efface', async () => {
  const harness = createHarness();
  const { player } = makePlayer(harness);
  await player.shuttle('forward', 2);
  harness.emit(stateEvent('token-1', 500, 'playing', { shuttle: { direction: 'forward', rate: 8 } }));
  assert.deepEqual(player.shuttleState, { direction: 'forward', rate: 8 });
  harness.emit(stateEvent('token-1', 501, 'paused', { positionFrames: 0, shuttle: null }));
  assert.equal(player.shuttleState, null);
  assert.equal(player.paused, true);
  assert.equal(player.currentTime, 0);
  player.destroy();
});

test('navette arrière arrivée à 0 : pause à 0, jamais ended', async () => {
  const harness = createHarness();
  const { player, log } = makePlayer(harness);
  await player.shuttle('reverse', 1);
  harness.emit(stateEvent('token-1', 500, 'paused', { positionFrames: 0 }));
  assert.equal(player.paused, true);
  assert.equal(player.ended, false);
  assert.equal(log.includes('ended'), false);
  assert.equal(player.currentTime, 0);
  player.destroy();
});

test('éviction pendant une navette : repos à positionFrames, plus de navette', async () => {
  const harness = createHarness();
  const { player } = makePlayer(harness);
  await player.shuttle('reverse', 2);
  harness.emit({ ...stateEvent('token-1', 500, 'stopped'), evicted: { loadId: 'token-1', positionFrames: 88_200 } });
  assert.equal(player.paused, true);
  assert.equal(player.shuttleState, null);
  assert.equal(player.currentTime, 2);
  player.destroy();
});

test('navette refusée (applied:false) : retour au repos sans erreur', async () => {
  const harness = createHarness();
  const { player, log } = makePlayer(harness);
  harness.reply('audio_output_shuttle', { applied: false, revision: 300 });
  await player.shuttle('forward', 2);
  assert.equal(player.paused, true);
  assert.equal(player.shuttleState, null);
  assert.deepEqual(log.filter((entry) => Array.isArray(entry)), []);
  player.destroy();
});

test('navette : un rejet est montré une fois par l’événement error', async () => {
  const harness = createHarness();
  const { player, log } = makePlayer(harness);
  const failure = { code: 'AUDIO_OUTPUT_OPEN_FAILED' };
  harness.reply('audio_output_shuttle', () => { throw failure; });
  await player.shuttle('forward', 2);
  assert.deepEqual(log.filter((entry) => Array.isArray(entry)), [['error', failure]]);
  assert.equal(player.paused, true);
  player.destroy();
});

test('pause pendant une navette : pause envoyée, navette effacée', async () => {
  const harness = createHarness();
  const { player } = makePlayer(harness);
  await player.shuttle('forward', 2);
  await player.pause();
  assert.equal(harness.calls.at(-1).name, 'pause');
  assert.equal(player.shuttleState, null);
  player.destroy();
});

test('playRange : bornes en trames, retour demandé, puis pause à la fin de la plage', async () => {
  const harness = createHarness();
  const arbiter = createPlaybackArbiter();
  const other = { transportKind: 'webaudio', paused: 0, pause() { this.paused += 1; } };
  arbiter.noteStarted(other);
  const { player, log } = makePlayer(harness, { arbiter });
  await player.playRange(1, 1.06, { returnTo: 'start' });
  assert.equal(other.paused, 1);
  assert.deepEqual(harness.calls.at(-1), {
    name: 'play_range',
    args: { loadId: 'token-1', fromFrame: 44_100, toFrame: 46_746, returnTo: 'start' },
  });
  assert.equal(player.paused, false);
  harness.emit(stateEvent('token-1', 500, 'paused', { positionFrames: 44_100 }));
  assert.equal(player.paused, true);
  assert.equal(player.currentTime, 1);
  assert.equal(log.filter((entry) => entry === 'ended').length, 0);
  player.destroy();
});

test('playRange : retour à la fin par défaut absent, applied:false silencieux', async () => {
  const harness = createHarness();
  const { player, log } = makePlayer(harness);
  harness.reply('audio_output_play_range', { applied: false, revision: 300 });
  await player.playRange(2, 3);
  assert.equal(harness.calls.find((call) => call.name === 'play_range').args.returnTo, 'start');
  assert.equal(player.paused, true);
  assert.deepEqual(log.filter((entry) => Array.isArray(entry)), []);
  player.destroy();
});

test('un lecteur détruit n’envoie plus rien', async () => {
  const harness = createHarness();
  const { player } = makePlayer(harness);
  await player.play();
  player.destroy();
  const before = harness.calls.length;
  await player.shuttle('forward', 2);
  await player.playRange(0, 1);
  await player.updateRecipe(recipeB, sources);
  assert.equal(harness.calls.slice(before).filter((call) => ['shuttle', 'play_range', 'update_recipe'].includes(call.name)).length, 0);
});

test('transport : les quatre commandes de production, arguments camelCase', async () => {
  const harness = createHarness();
  await harness.transport.openRecipe('t', recipeA, sources);
  await harness.transport.updateRecipe('t', recipeB, sources);
  await harness.transport.shuttle('t', 'reverse', 4, null);
  await harness.transport.shuttle('t', 'forward', 1, 10);
  await harness.transport.playRange('t', 1, 2, 'end');
  assert.deepEqual(harness.calls.map((call) => [call.name, call.args]), [
    ['open_recipe', { loadId: 't', recipe: recipeA, sources }],
    ['update_recipe', { loadId: 't', recipe: recipeB, sources }],
    ['shuttle', { loadId: 't', direction: 'reverse', rate: 4 }],
    ['shuttle', { loadId: 't', direction: 'forward', rate: 1, fromFrame: 10 }],
    ['play_range', { loadId: 't', fromFrame: 1, toFrame: 2, returnTo: 'end' }],
  ]);
});

test('playRange refusé par le moteur (applied:false) : retour au repos, la prise est gardée', async () => {
  const harness = createHarness();
  const { player } = makePlayer(harness);
  await player.play();
  harness.reply('audio_output_play_range', { applied: false, revision: 400 });
  await player.playRange(2, 3);
  assert.equal(player.paused, true);
  harness.reply('audio_output_play_range', undefined);
  await player.play();
  const names = harness.names();
  assert.equal(names.filter((name) => name === 'claim').length, 1, names.join());
  assert.equal(names.filter((name) => name === 'open_recipe' || name === 'open_file').length, 1, names.join());
  player.destroy();
});

test('shuttle : la vitesse est bornée à 1, 2, 4 ou 8', async () => {
  const harness = createHarness();
  const { player } = makePlayer(harness);
  for (const [asked, sent] of [[1.6, 2], [3.5, 4], [16, 8], [0, 1], ['x', 1], [undefined, 1], [-4, 1], [8, 8]]) {
    await player.shuttle('forward', asked);
    assert.equal(harness.calls.filter((call) => call.name === 'shuttle').at(-1).args.rate, sent, String(asked));
  }
  player.destroy();
});

test('updateRecipe en rafale : seule la dernière recette en attente part derrière celle en vol', async () => {
  const harness = createHarness();
  const { player } = makePlayer(harness);
  await player.play();
  const release = harness.hold('audio_output_update_recipe');
  const recipeC = { ...recipeA, length: 300_000 };
  const recipeD = { ...recipeA, length: 100_000 };
  const first = player.updateRecipe(recipeB, sources);
  await settle();
  const second = player.updateRecipe(recipeC, sources);
  const third = player.updateRecipe(recipeD, sources);
  await settle();
  release();
  await Promise.all([first, second, third]);
  const updates = harness.calls.filter((call) => call.name === 'update_recipe');
  assert.equal(updates.length, 2);
  assert.deepEqual(updates[0].args.recipe, recipeB);
  assert.deepEqual(updates[1].args.recipe, recipeD);
  player.destroy();
});
