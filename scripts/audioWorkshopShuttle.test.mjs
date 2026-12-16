import test from 'node:test';
import assert from 'node:assert/strict';
import {
  NUDGE_SECONDS, PRELISTEN_SECONDS, SHUTTLE_RATES, nextShuttleGesture, nudgePlan, shuttleIndicator,
} from '../src/components/AudioWorkshop/workshopShuttle.js';
import { createSourceTransport } from '../src/components/AudioWorkshop/useSourceTransport.js';

// Table de transitions écrite depuis la 0.9.13 (`git show 5948eb8f:src/components/AudioEditorModal/useShuttlePlayback.js`),
// jamais depuis le code testé :
// - `bumpShuttle` l. 174-196 : L (direction > 0) sans navette et sans lecture -> lecture ordinaire (pas d'état) ;
//   `sameDirection = active && !active.scrub && active.direction === direction` ;
//   `currentRate = sameDirection ? active.rate : (direction > 0 && waveIsPlaying ? 1 : 0)` ;
//   `nextRate = SHUTTLE_RATES[min(3, index(currentRate) + 1)] ?? SHUTTLE_RATES[0]` -> rate 0 (absent) donne 1.
// - `audioEditorConstants.js` : `NUDGE_STEP = 0.05`, `SCRUB_DURATION = 0.06`, `SHUTTLE_RATES = [1, 2, 4, 8]`.
// - `AudioEditorModal.jsx` `shuttleStop` : arrêt et pause.
const F = (rate) => ({ action: 'shuttle', direction: 'forward', rate });
const R = (rate) => ({ action: 'shuttle', direction: 'reverse', rate });
const idle = { playing: false, shuttle: null };
const plain = { playing: true, shuttle: null };
const fwd = (rate) => ({ playing: true, shuttle: { direction: 'forward', rate } });
const rev = (rate) => ({ playing: true, shuttle: { direction: 'reverse', rate } });

test('cycle J/K/L : transitions de bumpShuttle (0.9.13)', () => {
  assert.deepEqual(SHUTTLE_RATES, [1, 2, 4, 8]);
  // L
  assert.deepEqual(nextShuttleGesture(idle, 'forward'), F(1));
  assert.deepEqual(nextShuttleGesture(plain, 'forward'), F(2));
  assert.deepEqual(nextShuttleGesture(fwd(1), 'forward'), F(2));
  assert.deepEqual(nextShuttleGesture(fwd(2), 'forward'), F(4));
  assert.deepEqual(nextShuttleGesture(fwd(4), 'forward'), F(8));
  assert.deepEqual(nextShuttleGesture(fwd(8), 'forward'), F(8));
  assert.deepEqual(nextShuttleGesture(rev(4), 'forward'), F(1));
  // J
  assert.deepEqual(nextShuttleGesture(idle, 'reverse'), R(1));
  assert.deepEqual(nextShuttleGesture(plain, 'reverse'), R(1));
  assert.deepEqual(nextShuttleGesture(fwd(4), 'reverse'), R(1));
  assert.deepEqual(nextShuttleGesture(rev(1), 'reverse'), R(2));
  assert.deepEqual(nextShuttleGesture(rev(2), 'reverse'), R(4));
  assert.deepEqual(nextShuttleGesture(rev(4), 'reverse'), R(8));
  assert.deepEqual(nextShuttleGesture(rev(8), 'reverse'), R(8));
  // K
  assert.deepEqual(nextShuttleGesture(rev(8), 'stop'), { action: 'pause' });
  assert.deepEqual(nextShuttleGesture(idle, 'stop'), { action: 'pause' });
});

test('indicateur : tout sauf l\'avant ×1', () => {
  assert.equal(shuttleIndicator(null), null);
  assert.equal(shuttleIndicator({ direction: 'forward', rate: 1 }), null);
  assert.deepEqual(shuttleIndicator({ direction: 'forward', rate: 2 }), { direction: 'forward', rate: 2 });
  assert.deepEqual(shuttleIndicator({ direction: 'reverse', rate: 1 }), { direction: 'reverse', rate: 1 });
});

test('pré-écoute : pas de 50 ms, 60 ms, bornes du son (nudgeWithScrub, 0.9.13)', () => {
  assert.equal(NUDGE_SECONDS, 0.05);
  assert.equal(PRELISTEN_SECONDS, 0.06);
  const mid = nudgePlan(5, 0.05, 8);
  assert.equal(mid.point, 5.05);
  assert.equal(mid.from, 5.05);
  assert.ok(Math.abs(mid.to - 5.11) < 1e-9);
  assert.deepEqual(nudgePlan(0.02, -0.05, 8), { point: 0, from: 0, to: 0.06 });
  // Fin du son : 60 ms bornées au reste ; plus rien à jouer sur la dernière trame.
  const tail = nudgePlan(7.97, 0.05, 8);
  assert.equal(tail.point, 8);
  assert.equal(tail.from, null);
  const near = nudgePlan(7.95, 0.03, 8);
  assert.equal(near.to, 8);
  assert.ok(Math.abs(near.from - 7.98) < 1e-9);
});

// -- Transport : faux lecteur -------------------------------------------------------------------

function fakeNativePlayer({ duration = 10 } = {}) {
  const player = new EventTarget();
  let time = 0;
  const calls = [];
  Object.assign(player, {
    duration,
    error: null,
    shuttleState: null,
    calls,
    play() { calls.push(['play']); player.dispatchEvent(new Event('play')); return Promise.resolve(); },
    pause() { calls.push(['pause']); player.shuttleState = null; player.dispatchEvent(new Event('pause')); },
    destroy() { calls.push(['destroy']); },
    updateRecipe(recipe, sources) { calls.push(['updateRecipe', recipe, sources]); return Promise.resolve(); },
    shuttle(direction, rate) {
      calls.push(['shuttle', direction, rate]);
      player.shuttleState = { direction, rate };
      player.dispatchEvent(new Event('shuttlechange'));
      player.dispatchEvent(new Event('play'));
      return Promise.resolve();
    },
    playRange(from, to, options) { calls.push(['playRange', from, to, options]); player.dispatchEvent(new Event('play')); return Promise.resolve(); },
    tick(value) { time = value; player.dispatchEvent(new Event('timeupdate')); },
  });
  Object.defineProperty(player, 'currentTime', {
    get: () => time,
    set: (value) => { time = value; calls.push(['seek', value]); player.dispatchEvent(new Event('timeupdate')); },
  });
  return player;
}

function transportOver(player, extra = {}) {
  return createSourceTransport({ path: 'C:/s.mp3', durationSeconds: 10, createPlayer: () => player, warmOutput: () => {}, ...extra });
}
const names = (player) => player.calls.map((call) => call[0]);
const EXACT = { recipe: { length: 441000 }, sources: { 'source-1': 'C:/s.mp3' } };

test('transport : la source entendue est d\'abord directe, puis exacte (updateRecipe une fois)', () => {
  const player = fakeNativePlayer();
  const transport = transportOver(player);
  assert.equal(transport.getState().listen, 'direct');
  transport.useExactSource(EXACT);
  assert.equal(transport.getState().listen, 'exact');
  transport.useExactSource(EXACT);
  assert.deepEqual(player.calls.filter((call) => call[0] === 'updateRecipe'), [['updateRecipe', EXACT.recipe, EXACT.sources]]);
  transport.destroy();
  transport.useExactSource({ recipe: { length: 1 }, sources: {} });
  assert.equal(player.calls.filter((call) => call[0] === 'updateRecipe').length, 1);
});

test('transport : un lecteur sans recette (WebAudio, faux de test) reste direct', () => {
  const player = fakeNativePlayer();
  delete player.updateRecipe;
  const transport = transportOver(player);
  transport.useExactSource(EXACT);
  assert.equal(transport.getState().listen, 'direct');
});

test('L / J / K : navette sur le lecteur, indicateur, arrêt par K et par Espace', () => {
  const player = fakeNativePlayer();
  const transport = transportOver(player);
  transport.useExactSource(EXACT);
  transport.shuttleKey('forward');
  assert.deepEqual(player.calls.at(-1), ['shuttle', 'forward', 1]);
  assert.equal(transport.getState().shuttle?.rate, 1);
  transport.shuttleKey('forward');
  assert.deepEqual(player.calls.at(-1), ['shuttle', 'forward', 2]);
  transport.shuttleKey('reverse');
  assert.deepEqual(player.calls.at(-1), ['shuttle', 'reverse', 1]);
  transport.shuttleKey('reverse');
  assert.deepEqual(player.calls.at(-1), ['shuttle', 'reverse', 2]);
  assert.deepEqual(transport.getState().shuttle, { direction: 'reverse', rate: 2 });
  transport.shuttleKey('stop');
  assert.equal(player.calls.at(-1)[0], 'pause');
  assert.equal(transport.getState().shuttle, null);
  assert.equal(transport.getState().playing, false);
  transport.shuttleKey('reverse');
  assert.equal(transport.getState().playing, true);
  transport.playPause();
  assert.equal(player.calls.at(-1)[0], 'pause');
  assert.equal(transport.getState().shuttle, null);
});

test('J avant la source exacte : sans effet, indicateur de préparation, levé à la bascule', () => {
  const player = fakeNativePlayer();
  const transport = transportOver(player);
  transport.shuttleKey('reverse');
  assert.equal(player.calls.length, 0);
  assert.equal(transport.getState().reversePreparing, true);
  // L marche sur la copie directe et efface l'attente.
  transport.shuttleKey('forward');
  assert.deepEqual(player.calls.at(-1), ['shuttle', 'forward', 1]);
  assert.equal(transport.getState().reversePreparing, false);
  transport.shuttleKey('reverse');
  assert.equal(transport.getState().reversePreparing, true);
  transport.useExactSource(EXACT);
  assert.equal(transport.getState().reversePreparing, false);
  transport.shuttleKey('reverse');
  assert.deepEqual(player.calls.at(-1), ['shuttle', 'reverse', 1]);
});

test('flèche : pause, saut, puis pré-écoute de 60 ms qui revient au point (jamais une lecture)', () => {
  const player = fakeNativePlayer();
  const transport = transportOver(player);
  transport.useExactSource(EXACT);
  player.tick(5);
  transport.nudge(0.05);
  const [pause, seek, range] = player.calls.slice(-3);
  assert.equal(pause[0], 'pause');
  assert.deepEqual(seek, ['seek', 5.05]);
  assert.equal(range[0], 'playRange');
  assert.equal(range[1], 5.05);
  assert.ok(Math.abs(range[2] - 5.11) < 1e-9);
  assert.deepEqual(range[3], { returnTo: 'start' });
  assert.equal(transport.getState().time, 5.05);
  transport.nudge(-0.05);
  assert.ok(Math.abs(player.calls.filter((call) => call[0] === 'seek').at(-1)[1] - 5.0) < 1e-9);
});

test('pré-écoute remplacée : son callback ne termine pas la pré-écoute suivante', async () => {
  const player = fakeNativePlayer();
  const replies = [];
  player.paused = true;
  player.playRange = () => new Promise(resolve => replies.push(resolve));
  const transport = transportOver(player);
  transport.nudge(0.05);
  transport.nudge(0.05);
  replies[0]();
  await Promise.resolve();
  // La troisième flèche part du dernier point demandé, même si l'horloge a avancé entre-temps.
  player.tick(0.12);
  transport.nudge(0.05);
  assert.equal(Math.round(transport.getState().time * 44_100), 6615); // 0,15 s
  for (const resolve of replies) resolve();
  transport.destroy();
});

test('flèche pendant une lecture ou une navette : arrêt d\'abord, puis pré-écoute ; bornée au son', () => {
  const player = fakeNativePlayer();
  const transport = transportOver(player);
  transport.useExactSource(EXACT);
  transport.shuttleKey('reverse');
  player.tick(6);
  const before = player.calls.length;
  transport.nudge(0.05);
  assert.deepEqual(names(player).slice(before), ['pause', 'seek', 'playRange']);
  assert.equal(transport.getState().shuttle, null);
  // La pré-écoute est finie (pause du moteur) : la position réelle reprend la main (A2 : sinon l'origine tient).
  player.dispatchEvent(new Event('pause'));
  player.tick(9.99);
  transport.nudge(0.05);
  assert.deepEqual(player.calls.filter((call) => call[0] === 'seek').at(-1), ['seek', 10]);
  const last = player.calls.length;
  transport.nudge(0.05);
  assert.ok(!names(player).slice(last).includes('playRange'));
  player.tick(0);
  transport.nudge(-0.05);
  assert.deepEqual(player.calls.filter((call) => call[0] === 'seek').at(-1), ['seek', 0]);
});

test('saut pendant une navette ou une plage du moteur : pause d\'abord (le moteur ne reprend pas la lecture)', () => {
  const player = fakeNativePlayer();
  const transport = transportOver(player);
  transport.useExactSource(EXACT);
  transport.shuttleKey('forward');
  const a = player.calls.length;
  transport.seek(2);
  assert.deepEqual(names(player).slice(a), ['pause', 'seek']);
  transport.listenRange(1, 3);
  const b = player.calls.length;
  transport.seek(4);
  assert.deepEqual(names(player).slice(b), ['pause', 'seek']);
  assert.equal(transport.getState().listening, false);
  // Sans navette ni plage, un saut pendant la lecture ne l'arrête pas.
  transport.playPause();
  const c = player.calls.length;
  transport.seek(5);
  assert.deepEqual(names(player).slice(c), ['seek']);
});

test('écouter la plage : playRange du moteur, retour à la sortie, pause d\'abord si une lecture est en cours', () => {
  const player = fakeNativePlayer();
  const transport = transportOver(player);
  transport.playPause();
  const before = player.calls.length;
  transport.listenRange(4.5, 6.5);
  assert.deepEqual(names(player).slice(before), ['pause', 'playRange']);
  assert.deepEqual(player.calls.at(-1), ['playRange', 4.5, 6.5, { returnTo: 'end' }]);
  assert.equal(transport.getState().listening, true);
  player.dispatchEvent(new Event('pause'));
  assert.equal(transport.getState().listening, false);
  transport.listenRange(5, 5);
  assert.equal(player.calls.filter((call) => call[0] === 'playRange').length, 1);
});

test('Début / Fin pendant une navette : la navette s\'arrête avant le saut', () => {
  const player = fakeNativePlayer();
  const transport = transportOver(player);
  transport.useExactSource(EXACT);
  transport.shuttleKey('reverse');
  const before = player.calls.length;
  transport.seek(0);
  assert.deepEqual(names(player).slice(before), ['pause', 'seek']);
  assert.equal(transport.getState().shuttle, null);
});

test('arrière jusqu\'à 0 : pause du moteur, état au repos sans fin ni navette', () => {
  const player = fakeNativePlayer();
  const transport = transportOver(player);
  transport.useExactSource(EXACT);
  transport.shuttleKey('reverse');
  player.tick(0);
  player.shuttleState = null;
  player.dispatchEvent(new Event('shuttlechange'));
  player.dispatchEvent(new Event('pause'));
  const state = transport.getState();
  assert.equal(state.playing, false);
  assert.equal(state.shuttle, null);
  assert.equal(state.time, 0);
});

// -- Cas limites (A1-A3, m1, m2, m7, m8) -----------------------------------------------------------------

// Faux lecteur dont `shuttle` répond en différé (le moteur, à l'ouverture ou sous charge) : la course de
// deux touches rapprochées n'existe pas avec une réponse synchrone.
function deferredShuttlePlayer() {
  const player = fakeNativePlayer();
  const pending = [];
  player.shuttle = (direction, rate) => {
    player.calls.push(['shuttle', direction, rate]);
    return new Promise((resolve) => {
      pending.push(() => {
        player.shuttleState = { direction, rate };
        player.dispatchEvent(new Event('shuttlechange'));
        player.dispatchEvent(new Event('play'));
        resolve();
      });
    });
  };
  player.answer = () => pending.splice(0).forEach((reply) => reply());
  return player;
}

test('A3 : deux L avant la réponse du moteur = ×1 puis ×2 ; K, fin et saut effacent la demande', () => {
  const player = deferredShuttlePlayer();
  const transport = transportOver(player);
  transport.useExactSource(EXACT);
  transport.shuttleKey('forward');
  transport.shuttleKey('forward');
  assert.deepEqual(player.calls.filter((call) => call[0] === 'shuttle'), [['shuttle', 'forward', 1], ['shuttle', 'forward', 2]]);
  player.answer();
  transport.shuttleKey('stop');
  transport.shuttleKey('forward');
  assert.deepEqual(player.calls.filter((call) => call[0] === 'shuttle').at(-1), ['shuttle', 'forward', 1]);
  // Un saut efface la demande : le L suivant repart de ×1.
  transport.shuttleKey('forward');
  transport.seek(1);
  transport.shuttleKey('forward');
  assert.deepEqual(player.calls.filter((call) => call[0] === 'shuttle').at(-1), ['shuttle', 'forward', 1]);
  // Fin du son : la demande est effacée.
  transport.shuttleKey('forward');
  player.dispatchEvent(new Event('ended'));
  transport.shuttleKey('forward');
  assert.deepEqual(player.calls.filter((call) => call[0] === 'shuttle').at(-1), ['shuttle', 'forward', 1]);
});

test('A1 : recette refusée pendant la lecture, l\'interface reste en lecture et revient à l\'écoute directe', () => {
  const player = fakeNativePlayer();
  const transport = transportOver(player);
  let paused = true;
  Object.defineProperty(player, 'paused', { get: () => paused });
  player.play = () => { paused = false; player.dispatchEvent(new Event('play')); return Promise.resolve(); };
  transport.playPause();
  player.updateRecipe = () => {
    const event = new Event('error');
    event.error = { code: 'AUDIO_OUTPUT_SOURCE_CHANGED' };
    player.dispatchEvent(event);
    return Promise.resolve();
  };
  transport.useExactSource(EXACT);
  const state = transport.getState();
  assert.equal(state.playing, true);
  assert.equal(state.listen, 'direct');
  assert.equal(state.error.code, 'AUDIO_OUTPUT_SOURCE_CHANGED');
  // Pas de nouvel essai, et J reste sans envoi au moteur (annonce de préparation seulement).
  transport.useExactSource(EXACT);
  transport.shuttleKey('reverse');
  assert.ok(!player.calls.some((call) => call[0] === 'shuttle' && call[1] === 'reverse'));
});

test('A1 : updateRecipe rejeté : repli sur l\'écoute directe sans erreur non gérée', async () => {
  const player = fakeNativePlayer();
  player.updateRecipe = () => Promise.reject(new Error('refus'));
  const transport = transportOver(player);
  transport.useExactSource(EXACT);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(transport.getState().listen, 'direct');
  transport.useExactSource(EXACT);
  assert.equal(transport.getState().listen, 'direct');
});

test('audio-A1 B1 : un refus porte sur une recette, la recette suivante est transmise au lecteur', async () => {
  const player = fakeNativePlayer();
  const RECIPE_A = { recipe: { length: 441000, tag: 'A' }, sources: { 'source-1': 'C:/s.mp3' } };
  const RECIPE_B = { recipe: { length: 882000, tag: 'B' }, sources: { 'source-1': 'C:/s.mp3', 'source-2': 'C:/b.mp3' } };
  const RECIPE_A2 = { recipe: { length: 441000, tag: 'A-6dB' }, sources: { 'source-1': 'C:/s.mp3' } };
  const received = [];
  // Protocole du lecteur natif : un refus est un événement `error`, la promesse se résout, l'ancienne continue.
  player.updateRecipe = (recipe) => {
    received.push(recipe.tag);
    if (recipe.tag === 'B') {
      const event = new Event('error');
      event.error = { code: 'AUDIO_OUTPUT_SOURCE_CHANGED' };
      player.dispatchEvent(event);
    }
    return Promise.resolve();
  };
  const transport = transportOver(player, { path: 'C:/s.mp3' });
  transport.updateRecipe(RECIPE_A);
  await new Promise((resolve) => setImmediate(resolve));
  transport.updateRecipe(RECIPE_B);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(transport.getState().listen, 'direct');
  assert.deepEqual(received, ['A', 'B']);
  transport.updateRecipe(RECIPE_B);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(received, ['A', 'B']);
  transport.updateRecipe(RECIPE_A2);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(received, ['A', 'B', 'A-6dB']);
  assert.equal(transport.getState().listen, 'exact');
});

test('A2 : flèche maintenue, chaque pas part du point de la pré-écoute précédente', () => {
  const player = fakeNativePlayer();
  const transport = transportOver(player);
  transport.useExactSource(EXACT);
  player.tick(5);
  transport.nudge(0.05);
  player.tick(5.08);
  transport.nudge(-0.05);
  assert.ok(Math.abs(player.calls.filter((call) => call[0] === 'seek').at(-1)[1] - 5.0) < 1e-9);
  player.tick(5.03);
  transport.nudge(0.05);
  assert.ok(Math.abs(player.calls.filter((call) => call[0] === 'seek').at(-1)[1] - 5.05) < 1e-9);
  // Pré-écoute terminée (pause du moteur) : la position réelle reprend la main.
  player.dispatchEvent(new Event('pause'));
  player.tick(7);
  transport.nudge(0.05);
  assert.ok(Math.abs(player.calls.filter((call) => call[0] === 'seek').at(-1)[1] - 7.05) < 1e-9);
  // Un saut efface aussi l'origine.
  transport.nudge(0.05);
  transport.seek(2);
  player.tick(2);
  transport.nudge(0.05);
  assert.ok(Math.abs(player.calls.filter((call) => call[0] === 'seek').at(-1)[1] - 2.05) < 1e-9);
});

test('m1 : plage non jouée (aucun événement pause), listening retombe', async () => {
  const player = fakeNativePlayer();
  player.playRange = () => Promise.resolve();
  Object.defineProperty(player, 'paused', { get: () => true });
  const transport = transportOver(player);
  transport.listenRange(1, 2);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(transport.getState().listening, false);
});

test('m2 : analyse échouée, « Préparation de la lecture arrière… » retiré et J sans effet', () => {
  const player = fakeNativePlayer();
  const transport = transportOver(player);
  transport.shuttleKey('reverse');
  assert.equal(transport.getState().reversePreparing, true);
  transport.exactUnavailable();
  assert.equal(transport.getState().reversePreparing, false);
  transport.shuttleKey('reverse');
  assert.equal(transport.getState().reversePreparing, false);
  assert.ok(!player.calls.some((call) => call[0] === 'shuttle'));
});

test('m7 : arrière jusqu\'à 0, la seule pause du moteur remet l\'état au repos', () => {
  const player = fakeNativePlayer();
  const transport = transportOver(player);
  transport.useExactSource(EXACT);
  transport.shuttleKey('reverse');
  player.tick(0);
  player.dispatchEvent(new Event('pause'));
  const state = transport.getState();
  assert.equal(state.playing, false);
  assert.equal(state.shuttle, null);
  assert.equal(state.time, 0);
});

test('m8 : routage de l\'atelier, une source recette donne un lecteur recette', async () => {
  const { createRoutedAudioPlayer, USAGE_WORKSHOP } = await import('../src/audio/transportRouting.js');
  const stub = { newToken: () => 't', warm() {} };
  const recipe = { version: 1, length: 10, sources: [], tracks: [] };
  const player = createRoutedAudioPlayer(USAGE_WORKSHOP, { recipe, sources: { s1: '/a.wav' } }, { transport: stub });
  assert.equal(typeof player.updateRecipe, 'function');
  assert.equal(player.path, '');
  assert.equal(player._recipeSource.recipe, recipe);
  player.destroy();
});
