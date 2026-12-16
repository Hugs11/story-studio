import test from 'node:test';
import assert from 'node:assert/strict';

import { createNativeTransport, WARM_THROTTLE_MS } from '../src/audio/nativeTransport.js';
import { createNativeAudioPlayer } from '../src/audio/nativeAudioPlayer.js';
import { createPlaybackArbiter } from '../src/audio/playbackArbiter.js';
import { createSourceTransport } from '../src/components/AudioWorkshop/useSourceTransport.js';

// Moteur simulé : `invoke` / `listen` enregistrent les appels ; chaque réponse peut être retenue
// (`hold`) puis libérée, pour reproduire les courses du contrat.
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
      if (reply instanceof Error) throw reply.payload;
      if (typeof reply === 'function') return reply(args);
      if (reply !== undefined) return reply;
      revision += 1;
      if (name === 'audio_output_claim') return { loadId: args.loadId, revision, applied: true };
      if (name === 'audio_output_open_file') {
        return { superseded: false, durationFrames: 441_000, durationExact: false, revision };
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
      durationExact: false,
      timelineRate: 44_100,
      deviceRate: 48_000,
      anchor: null,
      nowNs: 0,
      error: null,
      ...extra,
    },
  };
}

function makePlayer(harness, { arbiter = createPlaybackArbiter(), path = '/a.wav' } = {}) {
  const frames = [];
  const player = createNativeAudioPlayer(path, {
    transport: harness.transport,
    arbiter,
    now: harness.now,
    raf: (callback) => { frames.push(callback); return frames.length; },
    caf: () => {},
  });
  const log = [];
  for (const type of ['play', 'pause', 'ended', 'error', 'loadedmetadata', 'durationchange', 'loadstart']) {
    player.addEventListener(type, (event) => log.push(type === 'error' ? ['error', event.error] : type));
  }
  return { player, log, frames };
}

const settle = () => new Promise((resolve) => setImmediate(resolve));

test('C14 : 20 flèches à 25 ms, réponse play_range périmée après la cible et marques I/O immédiates', async () => {
  const harness = createHarness();
  const { player, frames, log } = makePlayer(harness);
  const published = [];
  const source = createSourceTransport({
    path: '/a.wav', durationSeconds: 3, createPlayer: () => player,
    onChange: state => published.push(state.time),
  });
  await player.play();
  await player.pause();
  const releaseFirst = harness.hold('audio_output_play_range');
  let releaseLast;
  const lastReply = new Promise(resolve => { releaseLast = resolve; });
  let ranges = 0;
  harness.reply('audio_output_play_range', async () => {
    ranges += 1;
    if (ranges === 1) return { applied: true, revision: 140 };
    await lastReply;
    return { applied: true, revision: 300 };
  });
  source.nudge(0.05);
  await settle(); // La première pré-écoute est partie, sa réponse reste dans la file IPC.
  for (let i = 1; i < 20; i++) {
    harness.advance(25);
    source.nudge(0.05);
    await settle();
    assert.equal(player.currentTime, (i + 1) / 20);
  }
  const afterLastKey = published.length;
  // AudioWorkshop.jsx : I/O lisent directement zone.transport.time.
  const markIn = source.getState().time;
  const markOut = source.getState().time;
  assert.equal(Math.round(markIn * 44_100), 44_100);
  assert.equal(Math.round(markOut * 44_100), 44_100);
  const playEvents = log.filter(event => event === 'play').length;
  harness.emit(stateEvent('token-1', 140, 'playing', { positionFrames: 17_640 }));
  releaseFirst();
  await settle();
  harness.emit(stateEvent('token-1', 141, 'paused', { positionFrames: 18_963 }));
  harness.advance(100);
  assert.equal(player.currentTime, 1);
  assert.equal(Math.round(source.getState().time * 44_100), 44_100);
  assert.equal(log.filter(event => event === 'play').length, playEvents);
  // Seules la pré-écoute déjà partie et la dernière sont envoyées ; toutes les flèches comptent.
  assert.deepEqual(harness.calls.filter(call => call.name === 'play_range').map(call => call.args.fromFrame), [2205, 44100]);
  releaseLast();
  await settle();
  frames.at(-1)();
  assert.equal(player.currentTime, 1);
  assert.equal(source.getState().playing, true);
  harness.advance(25);
  frames.at(-1)();
  assert.equal(Math.round(source.getState().time * 44_100), 44_100); // I/O pendant la pré-écoute finale.
  harness.emit(stateEvent('token-1', 301, 'paused', { positionFrames: 44_100 }));
  assert.equal(Math.round(source.getState().time * 44_100), 44_100);
  assert.equal(source.getState().playing, false);
  assert.ok(published.slice(afterLastKey).every(time => time >= 1), published.slice(afterLastKey).join(', '));
  source.destroy();
});

// E2E b1-atelier-champ (graphe:monter) : flèches rapprochées, aucun état du moteur appliqué
// (file toujours occupée) : `_status` reste 'stopped' alors que la prise est ouverte. Début était alors
// gardé en local (`_pendingFrames`, aucun seek) et l'état du dernier saut envoyé, appliqué quand la file
// se vide, ramenait la tête à l'ancienne position.
test('Début pendant des pré-écoutes, état moteur jamais appliqué : le saut part et un état antérieur ne le défait pas', async () => {
  const harness = createHarness();
  const { player } = makePlayer(harness);
  const source = createSourceTransport({ path: '/a.wav', durationSeconds: 3, createPlayer: () => player });
  const releaseRange = harness.hold('audio_output_play_range');
  source.nudge(0.05);
  await settle();
  source.nudge(0.05); // pause + seek 0,1 + pré-écoute derrière la première, encore sans réponse
  const releaseSeek = harness.hold('audio_output_seek');
  let seeks = 0;
  harness.reply('audio_output_seek', () => ({ applied: true, revision: 200 + seeks++ }));
  releaseRange();
  await settle();
  assert.equal(harness.calls.filter((call) => call.name === 'seek').length, 1); // seek 0,1 en vol
  source.seek(0); // Début
  assert.equal(source.getState().time, 0);
  // État du saut à 0,1 (révision de sa réponse) reçu pendant que la file est occupée.
  harness.emit(stateEvent('token-1', 200, 'paused', { positionFrames: 4410 }));
  releaseSeek();
  await settle();
  await settle();
  assert.equal(player.currentTime, 0);
  assert.equal(source.getState().time, 0);
  assert.deepEqual(harness.calls.filter((call) => call.name === 'seek').map((call) => call.args.frame), [4410, 0]);
  source.nudge(0.05);
  assert.equal(source.getState().time, 0.05);
  source.destroy();
});

test('C14 : flèche isolée, pré-écoute de 60 ms puis retour au point', async () => {
  const harness = createHarness();
  const { player } = makePlayer(harness);
  const source = createSourceTransport({ path: '/a.wav', durationSeconds: 3, createPlayer: () => player });
  source.nudge(0.05);
  await settle();
  assert.deepEqual(harness.calls.find(call => call.name === 'play_range').args, {
    loadId: 'token-1', fromFrame: 2205, toFrame: 4851, returnTo: 'start',
  });
  assert.equal(source.getState().playing, true);
  assert.equal(player.currentTime, 0.05);
  harness.emit(stateEvent('token-1', 200, 'paused', { positionFrames: 2205 }));
  assert.equal(source.getState().time, 0.05);
  assert.equal(source.getState().playing, false);
  source.destroy();
});

test('C14 : une navette remplacée ne publie ni sa vitesse ni sa position au retour IPC', async () => {
  const harness = createHarness();
  const { player } = makePlayer(harness);
  const release = harness.hold('audio_output_shuttle');
  const first = player.shuttle('forward', 1);
  await settle();
  player.pause();
  player.currentTime = 2;
  const last = player.shuttle('reverse', 4);
  release();
  await first;
  assert.equal(player.currentTime, 2);
  assert.equal(player.shuttleState, null);
  await last;
  assert.deepEqual(player.shuttleState, { direction: 'reverse', rate: 4 });
  assert.equal(player.currentTime, 2);
  await player.destroy();
});

test('open_entry ZIP et consultation : même jeton, métadonnées et erreurs que open_file', async () => {
  for (const entry of [{ zip: '/pack.zip', asset: 'voix.mp3' }, { consultation: 'c-opaque', media: 'm-opaque' }]) {
    const harness = createHarness();
    harness.reply('audio_output_open_entry', { revision: 102, durationFrames: 441_000, durationExact: false });
    const { player, log } = makePlayer(harness, { path: { entry } });
    await player.play();
    assert.deepEqual(harness.names(), ['listen:audio-output-state', 'claim', 'open_entry', 'play']);
    assert.deepEqual(harness.calls[2].args, { loadId: 'token-1', ...entry });
    assert.equal(player.duration, 10);
    assert.ok(log.includes('loadedmetadata'));
    await player.destroy();

    const refused = createHarness();
    const error = new Error();
    error.payload = { code: 'AUDIO_OUTPUT_OPEN_FAILED', params: { detail: 'fixture' } };
    refused.reply('audio_output_open_entry', error);
    const failed = makePlayer(refused, { path: { entry } });
    await failed.player.play();
    assert.deepEqual(failed.log.filter(Array.isArray), [['error', error.payload]]);
    assert.equal(refused.names().includes('play'), false);
    await failed.player.destroy();
  }
});

test('rafale pendant open_entry : les nœuds quittés ne jouent plus et leur ended reste ignoré', async () => {
  const harness = createHarness();
  const arbiter = createPlaybackArbiter();
  const players = [];
  for (let i = 0; i < 4; i++) {
    const release = harness.hold('audio_output_open_entry');
    const node = makePlayer(harness, { arbiter, path: { entry: { zip: '/pack.zip', asset: `node-${i}.mp3` } } });
    players.push(node);
    const playing = node.player.play();
    await settle();
    assert.ok(harness.names().includes('open_entry'));
    if (i < 3) await node.player.destroy();
    release();
    await playing;
  }
  assert.deepEqual(harness.calls.filter(call => call.name === 'play').map(call => call.args.loadId), ['token-4']);
  assert.equal(arbiter.activeCount(), 1);
  for (let i = 1; i <= 3; i++) harness.emit(stateEvent(`token-${i}`, 500 + i, 'ended'));
  assert.ok(players.every(node => !node.log.includes('ended')));
  harness.emit(stateEvent('token-4', 510, 'ended'));
  assert.equal(players[3].log.filter(event => event === 'ended').length, 1);
  await players[3].player.destroy();
});

test('geste : abonnement avant le premier claim, puis claim, open_file, play avec un seul jeton', async () => {
  const harness = createHarness();
  const { player, log } = makePlayer(harness);
  const playing = player.play();
  // Le jeton est noté avant tout await : un second appel ne peut pas en prendre un autre.
  assert.equal(player._token, 'token-1');
  await playing;
  assert.deepEqual(harness.names(), ['listen:audio-output-state', 'claim', 'open_file', 'play']);
  assert.ok(harness.calls.slice(1).every((call) => call.args.loadId === 'token-1'));
  assert.equal(harness.calls[2].args.path, '/a.wav');
  assert.equal(harness.calls[3].args.fromFrame, undefined);
  assert.equal(player.paused, false);
  assert.deepEqual(log.filter((entry) => entry !== 'durationchange'), ['loadstart', 'loadedmetadata', 'play']);
  assert.equal(player.duration, 10);
  player.destroy();
});

test('événement d’un ancien loadId ignoré, jeton étranger ignoré', async () => {
  const harness = createHarness();
  const { player, log } = makePlayer(harness);
  await player.play();
  harness.emit(stateEvent('token-0', 500, 'paused'));
  harness.emit(stateEvent('autre', 501, 'ended'));
  assert.equal(player.paused, false);
  assert.equal(player.ended, false);
  assert.deepEqual(log.filter((entry) => ['pause', 'ended'].includes(entry)), []);
  player.destroy();
});

test('révision déjà vue ignorée, plus ancienne ignorée', async () => {
  const harness = createHarness();
  const { player, log } = makePlayer(harness);
  await player.play();
  harness.emit(stateEvent('token-1', 200, 'playing'));
  harness.emit(stateEvent('token-1', 201, 'paused', { positionFrames: 44_100 }));
  assert.equal(player.paused, true);
  harness.emit(stateEvent('token-1', 201, 'playing'));
  harness.emit(stateEvent('token-1', 150, 'playing'));
  assert.equal(player.paused, true);
  assert.equal(log.filter((entry) => entry === 'play').length, 1);
  assert.equal(log.filter((entry) => entry === 'pause').length, 1);
  assert.equal(player.currentTime, 1);
  player.destroy();
});

test('ended unique, position à la fin ; rejouer repart du début', async () => {
  const harness = createHarness();
  const { player, log } = makePlayer(harness);
  await player.play();
  harness.emit(stateEvent('token-1', 200, 'playing'));
  harness.emit(stateEvent('token-1', 201, 'ended', { positionFrames: 441_000, durationExact: true }));
  harness.emit(stateEvent('token-1', 202, 'ended', { positionFrames: 441_000, durationExact: true }));
  assert.equal(log.filter((entry) => entry === 'ended').length, 1);
  assert.equal(player.ended, true);
  assert.equal(player.paused, true);
  assert.equal(player.currentTime, 10);
  await player.play();
  const last = harness.calls.at(-1);
  assert.equal(last.name, 'play');
  assert.equal(last.args.fromFrame, 0);
  assert.equal(player.ended, false);
  player.destroy();
});

test('Interrupted : pause, position gardée, reprise par play sans nouvelle prise', async () => {
  const harness = createHarness();
  const { player, log } = makePlayer(harness);
  await player.play();
  harness.emit(stateEvent('token-1', 200, 'playing'));
  harness.emit(stateEvent('token-1', 201, 'interrupted', { positionFrames: 88_200 }));
  assert.equal(player.paused, true);
  assert.equal(player.currentTime, 2);
  assert.equal(log.filter((entry) => entry === 'pause').length, 1);
  assert.equal(log.filter((entry) => Array.isArray(entry)).length, 0);
  const before = harness.calls.length;
  await player.play();
  assert.deepEqual(harness.names().slice(before), ['play']);
  assert.equal(harness.calls.at(-1).args.fromFrame, undefined);
  assert.equal(player.paused, false);
  player.destroy();
});

test('éviction : retour au repos à la position donnée, jeton abandonné, reprise par une nouvelle prise', async () => {
  const harness = createHarness();
  const { player, log } = makePlayer(harness);
  await player.play();
  harness.emit(stateEvent('token-1', 200, 'playing'));
  harness.emit({ ...stateEvent('autre-champ', 300, 'playing'), evicted: { loadId: 'token-1', positionFrames: 66_150 } });
  assert.equal(player.paused, true);
  assert.equal(player.currentTime, 1.5);
  assert.equal(log.filter((entry) => entry === 'pause').length, 1);
  assert.equal(player._token, null);
  // Plus aucun événement de l'ancien jeton ne compte, et pause() n'envoie rien.
  harness.emit(stateEvent('token-1', 301, 'playing'));
  assert.equal(player.paused, true);
  const before = harness.calls.length;
  await player.pause();
  assert.equal(harness.calls.length, before);
  await player.play();
  assert.deepEqual(harness.names().slice(before), ['claim', 'open_file', 'play']);
  assert.equal(harness.calls[before].args.loadId, 'token-2');
  assert.equal(harness.calls.at(-1).args.fromFrame, 66_150);
  player.destroy();
});

test('claim d’un autre champ : l’évincé ne reçoit pas l’éviction d’un jeton qui n’est pas le sien', async () => {
  const harness = createHarness();
  const { player } = makePlayer(harness);
  await player.play();
  harness.emit({ ...stateEvent('autre', 300, 'playing'), evicted: { loadId: 'ancien', positionFrames: 10 } });
  assert.equal(player.paused, false);
  player.destroy();
});

test('erreur typée : « error » une fois, depuis event.error, jamais state.error', async () => {
  const harness = createHarness();
  const { player, log } = makePlayer(harness);
  await player.play();
  const error = { code: 'AUDIO_OUTPUT_STREAM_FAILED', params: {} };
  harness.emit({ ...stateEvent('token-1', 200, 'interrupted', { error: 'diagnostic technique' }), error });
  assert.deepEqual(log.filter((entry) => Array.isArray(entry)), [['error', error]]);
  assert.equal(player.paused, true);
  // Captures suivantes : le diagnostic reste dans state.error, event.error est absent.
  harness.emit(stateEvent('token-1', 201, 'interrupted', { error: 'diagnostic technique' }));
  harness.emit(stateEvent('token-1', 202, 'paused', { error: 'diagnostic technique' }));
  assert.equal(log.filter((entry) => Array.isArray(entry)).length, 1);
  player.destroy();
});

test('rejet IPC porteur d’un message : « error » une fois, play() ne rejette pas, jeton abandonné', async () => {
  const harness = createHarness();
  const failure = new Error('rejet');
  failure.payload = { code: 'AUDIO_OUTPUT_SOURCE_UNREADABLE', params: { path: '/a.wav' } };
  harness.reply('audio_output_open_file', failure);
  const { player, log } = makePlayer(harness);
  await player.play();
  assert.deepEqual(log.filter((entry) => Array.isArray(entry)), [['error', failure.payload]]);
  assert.equal(player.paused, true);
  assert.equal(player._token, null);
  assert.ok(harness.names().includes('unload'));
  player.destroy();
});

test('applied:false et superseded:true sont des annulations ordinaires, sans erreur', async () => {
  const harness = createHarness();
  harness.reply('audio_output_claim', { loadId: 'token-1', revision: 5, applied: false });
  const arbiter = createPlaybackArbiter();
  const first = makePlayer(harness, { arbiter });
  await first.player.play();
  assert.equal(arbiter.activeCount(), 0);
  assert.deepEqual(harness.names(), ['listen:audio-output-state', 'claim']);
  assert.equal(first.log.filter((entry) => Array.isArray(entry)).length, 0);
  assert.equal(first.player.paused, true);

  const other = createHarness();
  other.reply('audio_output_open_file', { superseded: true, durationFrames: 0, durationExact: false, revision: 3 });
  const arbiter2 = createPlaybackArbiter();
  const second = makePlayer(other, { arbiter: arbiter2 });
  await second.player.play();
  assert.equal(arbiter2.activeCount(), 0);
  assert.deepEqual(other.names(), ['listen:audio-output-state', 'claim', 'open_file']);
  assert.equal(second.log.filter((entry) => Array.isArray(entry)).length, 0);

  const third = createHarness();
  third.reply('audio_output_play', { applied: false, revision: 9 });
  const late = makePlayer(third);
  await late.player.play();
  assert.equal(late.log.filter((entry) => Array.isArray(entry)).length, 0);
  assert.equal(late.player.paused, true);
  for (const { player } of [first, second, late]) player.destroy();
});

test('destroy décharge la prise (unload avec le jeton)', async () => {
  const harness = createHarness();
  const { player } = makePlayer(harness);
  await player.play();
  player.destroy();
  await settle();
  const last = harness.calls.at(-1);
  assert.equal(last.name, 'unload');
  assert.equal(last.args.loadId, 'token-1');
  // Plus aucun événement ni geste après destroy.
  harness.emit(stateEvent('token-1', 900, 'playing'));
  assert.equal(player.paused, true);
  await player.play();
  assert.equal(harness.calls.at(-1).name, 'unload');
});

test('destroy sans prise ne décharge rien', async () => {
  const harness = createHarness();
  const { player } = makePlayer(harness);
  player.destroy();
  await settle();
  assert.deepEqual(harness.names(), []);
});

// L'aperçu micro renomme ou supprime le fichier écouté juste après ; il attend que le moteur l'ait lâché.
test('destroy rend une promesse résolue à la réponse d’unload (décodeur arrêté)', async () => {
  const harness = createHarness();
  const { player } = makePlayer(harness);
  await player.play();
  const releaseUnload = harness.hold('audio_output_unload');
  let released = false;
  const done = player.destroy().then(() => { released = true; });
  await settle();
  assert.equal(harness.calls.at(-1).name, 'unload');
  assert.equal(released, false, 'pas résolue avant la réponse du moteur');
  releaseUnload();
  await done;
  assert.equal(released, true);
  // Sans prise, ou déjà détruit : promesse résolue tout de suite.
  await player.destroy();
  await makePlayer(createHarness()).player.destroy();
});

test('deux gestes rapides : une seule prise en vol, la seconde chaînée derrière', async () => {
  const harness = createHarness();
  const releaseFirst = harness.hold('audio_output_claim');
  const a = makePlayer(harness, { path: '/a.wav' });
  const b = makePlayer(harness, { path: '/b.wav' });
  const playA = a.player.play();
  const playB = b.player.play();
  await settle();
  const claims = () => harness.calls.filter((call) => call.name === 'claim');
  assert.equal(claims().length, 1);
  assert.equal(claims()[0].args.loadId, 'token-1');
  const callsBeforeRelease = harness.calls.length;
  releaseFirst();
  await Promise.all([playA, playB]);
  assert.equal(claims().length, 2);
  assert.equal(claims()[1].args.loadId, 'token-2');
  // Le second claim n'est parti qu'après la libération de la réponse du premier.
  assert.ok(harness.calls.indexOf(claims()[1]) >= callsBeforeRelease);
  a.player.destroy();
  b.player.destroy();
});

test('jeton changé pendant l’attente : rien n’est envoyé', async () => {
  const harness = createHarness();
  const releaseFirst = harness.hold('audio_output_claim');
  const a = makePlayer(harness, { path: '/a.wav' });
  const b = makePlayer(harness, { path: '/b.wav' });
  const playA = a.player.play();
  const playB = b.player.play();
  // B est chaîné derrière A ; B change d'avis avant que son claim parte.
  const stopped = b.player.pause();
  await settle();
  releaseFirst();
  await Promise.all([playA, playB, stopped]);
  const loads = harness.calls.filter((call) => call.args?.loadId === 'token-2');
  assert.deepEqual(loads, []);
  assert.equal(b.player._token, null);
  // Idem quand le champ est détruit pendant l'attente.
  const harness2 = createHarness();
  const gate = harness2.hold('audio_output_claim');
  const c = makePlayer(harness2);
  const d = makePlayer(harness2);
  const playC = c.player.play();
  const playD = d.player.play();
  d.player.destroy();
  await settle();
  gate();
  await Promise.all([playC, playD]);
  assert.equal(harness2.calls.filter((call) => call.args?.loadId === 'token-2').length, 0);
  for (const { player } of [a, b, c, d]) player.destroy();
});

test('pause pendant l’ouverture : le play n’est pas envoyé, la prise reste ouverte, le Play suivant n’envoie que play', async () => {
  const harness = createHarness();
  const release = harness.hold('audio_output_open_file');
  const { player } = makePlayer(harness);
  const playing = player.play();
  await settle();
  const pausing = player.pause();
  release();
  await Promise.all([playing, pausing]);
  assert.equal(harness.names().includes('play'), false);
  assert.equal(harness.names().includes('unload'), false);
  assert.equal(player.paused, true);
  const before = harness.calls.length;
  await player.play();
  assert.deepEqual(harness.names().slice(before), ['play']);
  assert.equal(harness.calls.at(-1).args.loadId, 'token-1');
  player.destroy();
});

test('geste en cours : un événement antérieur à la réponse ne défait pas la pause', async () => {
  const harness = createHarness();
  const { player } = makePlayer(harness);
  await player.play();
  harness.emit(stateEvent('token-1', 200, 'playing'));
  const release = harness.hold('audio_output_pause');
  harness.reply('audio_output_pause', { applied: true, revision: 210 });
  const pausing = player.pause();
  assert.equal(player.paused, true);
  // Position périodique de la lecture, révision antérieure au geste, reçue avant la réponse.
  harness.emit(stateEvent('token-1', 205, 'playing'));
  release();
  await pausing;
  assert.equal(player.paused, true);
  harness.emit(stateEvent('token-1', 210, 'paused', { positionFrames: 22_050 }));
  assert.equal(player.paused, true);
  assert.equal(player.currentTime, 0.5);
  player.destroy();
});

test('position : ancre interpolée sur l’horloge locale, recalée à chaque événement', async () => {
  const harness = createHarness();
  const { player } = makePlayer(harness);
  await player.play();
  harness.advance(1000);
  const anchor = { positionFrames: 44_100, presentationNs: 5_000_000_000, generationStartFrames: 0, availableUntilFrames: 400_000 };
  harness.emit(stateEvent('token-1', 200, 'playing', { positionFrames: 44_100, anchor, nowNs: 5_000_000_000 }));
  assert.equal(player.currentTime, 1);
  harness.advance(500);
  assert.equal(player.currentTime, 1.5);
  // Recalage : l'événement suivant remplace la correspondance d'horloges.
  harness.emit(stateEvent('token-1', 201, 'playing', {
    positionFrames: 88_200, anchor: { ...anchor, positionFrames: 88_200, presentationNs: 5_600_000_000 }, nowNs: 5_600_000_000,
  }));
  assert.equal(player.currentTime, 2);
  player.destroy();
});

test('durée provisoire : curseur et sauts bornés à la durée connue, puis durée exacte annoncée', async () => {
  const harness = createHarness();
  const { player, log } = makePlayer(harness);
  await player.play();
  harness.emit(stateEvent('token-1', 200, 'paused'));
  player.currentTime = 99;
  assert.equal(player.currentTime, 10);
  await settle();
  const seek = harness.calls.filter((call) => call.name === 'seek').at(-1);
  assert.equal(seek.args.frame, 441_000);
  const before = log.filter((entry) => entry === 'durationchange').length;
  harness.emit(stateEvent('token-1', 201, 'paused', { durationFrames: 220_500, durationExact: true, positionFrames: 220_500 }));
  assert.equal(player.duration, 5);
  assert.equal(player.durationExact, true);
  assert.equal(log.filter((entry) => entry === 'durationchange').length, before + 1);
  player.destroy();
});

test('saut sans prise : position gardée localement et appliquée au premier play', async () => {
  const harness = createHarness();
  const { player } = makePlayer(harness);
  player.currentTime = 3;
  assert.equal(player.currentTime, 3);
  assert.deepEqual(harness.names(), []);
  await player.play();
  assert.equal(harness.calls.at(-1).args.fromFrame, 132_300);
  player.destroy();
});

test('arbitre : lancer un lecteur d’un autre transport attend l’arrêt effectif du natif', async () => {
  const harness = createHarness();
  const arbiter = createPlaybackArbiter();
  const { player } = makePlayer(harness, { arbiter });
  await player.play();
  harness.emit(stateEvent('token-1', 200, 'playing'));
  const release = harness.hold('audio_output_pause');
  const webAudio = { transportKind: 'webaudio', pause() {} };
  let started = false;
  const wait = arbiter.beforePlay(webAudio);
  wait.then(() => { started = true; });
  await settle();
  assert.equal(started, false);
  release();
  await wait;
  assert.equal(started, true);
  assert.equal(player.paused, true);
  assert.ok(harness.names().includes('pause'));
  player.destroy();
});

const evictionOf = (loadId, positionFrames = 0) => (
  { ...stateEvent('autre-champ', 900, 'playing'), evicted: { loadId, positionFrames } });

test('pause mise en file puis jeton évincé : aucune commande pause avec l’ancien jeton', async () => {
  const harness = createHarness();
  const { player } = makePlayer(harness);
  const release = harness.hold('audio_output_play');
  const playing = player.play();
  await settle();
  const pausing = player.pause();
  harness.emit(evictionOf('token-1', 100));
  release();
  await Promise.all([playing, pausing]);
  assert.equal(harness.names().includes('pause'), false);
  player.destroy();
});

test('saut mis en file puis jeton évincé : aucune commande seek avec l’ancien jeton', async () => {
  const harness = createHarness();
  const { player } = makePlayer(harness);
  const release = harness.hold('audio_output_play');
  const playing = player.play();
  await settle();
  player.currentTime = 3;
  harness.emit(evictionOf('token-1', 100));
  release();
  await playing;
  await settle();
  assert.equal(harness.names().includes('seek'), false);
  player.destroy();
});

test('saut juste après Play, avant l’état playing : le seek part derrière le play', async () => {
  const harness = createHarness();
  const { player } = makePlayer(harness);
  const release = harness.hold('audio_output_play');
  const playing = player.play();
  await settle();
  player.currentTime = 3;
  release();
  await playing;
  await settle();
  const names = harness.names();
  assert.ok(names.indexOf('seek') > names.indexOf('play'));
  const seek = harness.calls.find((call) => call.name === 'seek');
  assert.equal(seek.args.frame, 132_300);
  assert.equal(seek.args.loadId, 'token-1');
  assert.equal(harness.calls.find((call) => call.name === 'play').args.fromFrame, undefined);
  player.destroy();
});

test('événement retenu pendant un geste : daté à sa réception, pas à la libération', async () => {
  const harness = createHarness();
  const { player } = makePlayer(harness);
  await player.play();
  harness.emit(stateEvent('token-1', 200, 'playing'));
  const release = harness.hold('audio_output_seek');
  player.currentTime = 1;
  await settle();
  const anchor = { positionFrames: 44_100, presentationNs: 5_000_000_000, generationStartFrames: 0, availableUntilFrames: 400_000 };
  harness.emit(stateEvent('token-1', 900, 'playing', { positionFrames: 44_100, anchor, nowNs: 5_000_000_000 }));
  harness.advance(200);
  release();
  await settle();
  assert.ok(Math.abs(player.currentTime - 1.2) < 0.001, String(player.currentTime));
  player.destroy();
});

test('warm : préouverture sans prise ni abonnement, au plus une fois par délai, échec silencieux', async () => {
  const harness = createHarness();
  let clock = 0;
  const transport = createNativeTransport({
    invoke: harness.invoke, listen: harness.listen, makeToken: harness.makeToken, now: () => clock,
  });
  await transport.warm();
  await transport.warm();
  assert.deepEqual(harness.names(), ['warm']);
  clock += WARM_THROTTLE_MS - 1;
  await transport.warm();
  assert.deepEqual(harness.names(), ['warm']);
  clock += 1;
  harness.reply('audio_output_warm', Object.assign(new Error('x'), { payload: { code: 'AUDIO_OUTPUT_DEVICE_UNAVAILABLE' } }));
  await assert.doesNotReject(transport.warm());
  assert.deepEqual(harness.names(), ['warm', 'warm']);
});

test('Interrupted pendant un Play en attente d’ouverture : pause, pas d’erreur, reprise par play', async () => {
  const harness = createHarness();
  const { player, log } = makePlayer(harness);
  await player.play();
  harness.emit(stateEvent('token-1', 300, 'loading'));
  assert.ok(!log.includes('error'));
  harness.emit(stateEvent('token-1', 301, 'interrupted', { positionFrames: 44_100 }));
  await settle();
  assert.equal(player.paused, true);
  assert.ok(!log.includes('error'));
});

test('AudioField : le ▶ préouvre la sortie au survol et au focus, transport natif et hors lecture seulement', async () => {
  const { readFile } = await import('node:fs/promises');
  const source = await readFile(new URL('../src/components/editors/AudioField.jsx', import.meta.url), 'utf8');
  const button = source.match(/<button\s+className="play-btn"[\s\S]*?>/)?.[0] ?? '';
  assert.match(button, /onPointerEnter=\{warmOutput\}/);
  assert.match(button, /onFocus=\{warmOutput\}/);
  const warm = source.match(/function warmOutput\(\) \{[\s\S]*?\n  \}/)?.[0] ?? '';
  assert.match(warm, /if \(!isPlaying\)/);
  assert.doesNotMatch(source, /useLocalFile|createAudioPlayer|isTauriRuntime/);
  assert.match(warm, /getNativeTransport\(\)\.warm\(\)/);
});
