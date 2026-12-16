import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

import { createPlaybackArbiter } from '../src/audio/playbackArbiter.js';
import { SharedAudioPlayer } from '../src/bench/audioPlayer.js';
import { playbackArbiter } from '../src/audio/playbackArbiter.js';
import { transportFor, TRANSPORT_BY_USAGE } from '../src/audio/transportRouting.js';

function fakePlayer(kind, { pauseDelay = false } = {}) {
  const player = {
    transportKind: kind,
    pauses: 0,
    stoppedAt: null,
    pause() {
      player.pauses += 1;
      if (!pauseDelay) return undefined;
      return new Promise((resolve) => { player.finishPause = () => { player.stoppedAt = 'done'; resolve(); }; });
    },
  };
  return player;
}

test('rien à attendre : beforePlay rend undefined (aucun microtick ajouté)', () => {
  const arbiter = createPlaybackArbiter();
  const web = fakePlayer('webaudio');
  assert.equal(arbiter.beforePlay(web), undefined);
  arbiter.noteStarted(web);
  assert.equal(arbiter.beforePlay(fakePlayer('webaudio')), undefined);
  assert.equal(web.pauses, 0, 'deux lecteurs WebAudio ne se coupent pas (comportement historique)');
});

test('un lecteur WebAudio qui démarre arrête les natifs et attend leur arrêt effectif', async () => {
  const arbiter = createPlaybackArbiter();
  const native = fakePlayer('native', { pauseDelay: true });
  arbiter.noteStarted(native);
  const web = fakePlayer('webaudio');
  let resumed = false;
  const wait = arbiter.beforePlay(web);
  wait.then(() => { resumed = true; });
  await Promise.resolve();
  assert.equal(native.pauses, 1);
  assert.equal(resumed, false);
  native.finishPause();
  await wait;
  assert.equal(resumed, true);
  assert.equal(arbiter.activeCount(), 0);
});

test('un natif qui démarre arrête les lecteurs WebAudio actifs, pas les autres natifs', () => {
  const arbiter = createPlaybackArbiter();
  const web = fakePlayer('webaudio');
  const otherNative = fakePlayer('native');
  arbiter.noteStarted(web);
  arbiter.noteStarted(otherNative);
  const native = fakePlayer('native');
  assert.equal(arbiter.beforePlay(native), undefined);
  assert.equal(web.pauses, 1);
  assert.equal(otherNative.pauses, 0, 'deux natifs se départagent par la prise du moteur');
});

test('un lecteur arrêté n’est plus actif ; un arrêt en échec ne bloque pas le suivant', async () => {
  const arbiter = createPlaybackArbiter();
  const native = fakePlayer('native');
  arbiter.noteStarted(native);
  arbiter.noteStopped(native);
  assert.equal(arbiter.beforePlay(fakePlayer('webaudio')), undefined);
  assert.equal(native.pauses, 0);

  const broken = { transportKind: 'native', pause() { return Promise.reject(new Error('moteur')); } };
  arbiter.noteStarted(broken);
  await arbiter.beforePlay(fakePlayer('webaudio'));
  const throwing = { transportKind: 'native', pause() { throw new Error('sync'); } };
  arbiter.noteStarted(throwing);
  await arbiter.beforePlay(fakePlayer('webaudio'));
});

test('SharedAudioPlayer s’annonce à l’arbitre et en est arrêté', async () => {
  class Backend extends EventTarget {
    constructor() { super(); this.paused = true; this.currentTime = 0; this.duration = 5; this.audioContext = { state: 'running' }; }
    addEventListener(type, listener) { super.addEventListener(type, listener); return () => this.removeEventListener(type, listener); }
    async play() { this.paused = false; this.dispatchEvent(new Event('play')); }
    pause() { if (this.paused) return; this.paused = true; this.dispatchEvent(new Event('pause')); }
    getGainNode() { return { disconnect() {} }; }
    set src(value) { this._src = value; queueMicrotask(() => this.dispatchEvent(new Event('loadedmetadata'))); }
  }
  const backend = new Backend();
  const player = new SharedAudioPlayer('blob:x', { createBackend: () => backend });
  assert.equal(player.transportKind, 'webaudio');
  await player.play();
  assert.equal(playbackArbiter.activeCount(), 1);
  // Un natif démarre : le lecteur WebAudio est mis en pause avant lui.
  const native = fakePlayer('native');
  assert.equal(playbackArbiter.beforePlay(native), undefined);
  assert.equal(backend.paused, true);
  assert.equal(playbackArbiter.activeCount(), 0);
  await player.play();
  assert.equal(playbackArbiter.activeCount(), 1);
  player.destroy();
  assert.equal(playbackArbiter.activeCount(), 0);
});

// Attente changée volontairement : l’atelier audio naît sur le transport natif, sans branche WebAudio.
// Attente changée volontairement : l’écoute rapide de la médiathèque (`library`) passe au natif.
// Attente changée volontairement : l’aperçu d’une prise micro (`recording`) passe au natif.
// Attente étendue : les deux usages d'écoute `queue` et `aggregate` sont natifs.
// Attente étendue : simulation projet, ZIP et catalogue sur `simulator` natif.
test('routage : champ, atelier, écoute rapide, micro, file IA, agrégateur et simulateur natifs, sans repli WebAudio', async () => {
  assert.deepEqual(Object.keys(TRANSPORT_BY_USAGE), ['field', 'workshop', 'library', 'recording', 'queue', 'aggregate', 'simulator']);
  assert.equal(transportFor('field'), 'native');
  assert.equal(transportFor('workshop'), 'native');
  assert.equal(transportFor('library'), 'native');
  assert.equal(transportFor('recording'), 'native');
  assert.equal(transportFor('queue'), 'native');
  assert.equal(transportFor('aggregate'), 'native');
  assert.equal(transportFor('simulator'), 'native');
  assert.equal(transportFor('audio-field'), 'native');
  assert.equal(transportFor(undefined), 'native');
  const source = await readFile(new URL('../src/audio/transportRouting.js', import.meta.url), 'utf8');
  assert.match(source, /TRANSPORT_BY_USAGE = Object\.freeze\(\{\s*\[USAGE_FIELD\]: TRANSPORT_NATIVE, \[USAGE_WORKSHOP\]: TRANSPORT_NATIVE, \[USAGE_LIBRARY\]: TRANSPORT_NATIVE,\s*\[USAGE_RECORDING\]: TRANSPORT_NATIVE,\s*\[USAGE_QUEUE\]: TRANSPORT_NATIVE, \[USAGE_AGGREGATE\]: TRANSPORT_NATIVE,\s*\[USAGE_SIMULATOR\]: TRANSPORT_NATIVE,\s*\}\)/);
});

test('stopAll arrête les lecteurs de tous les transports et attend les arrêts asynchrones', async () => {
  const arbiter = createPlaybackArbiter();
  assert.equal(arbiter.stopAll(), undefined);
  const web = fakePlayer('webaudio');
  const native = fakePlayer('native', { pauseDelay: true });
  const broken = { transportKind: 'native', pause() { return Promise.reject(new Error('moteur')); } };
  for (const player of [web, native, broken]) arbiter.noteStarted(player);
  const stopped = arbiter.stopAll();
  assert.equal(web.pauses, 1);
  assert.equal(native.pauses, 1);
  assert.equal(arbiter.activeCount(), 0);
  let done = false;
  void stopped.then(() => { done = true; });
  await Promise.resolve();
  assert.equal(done, false, 'attend l’arrêt effectif du natif');
  native.finishPause();
  await stopped;
  assert.equal(native.stoppedAt, 'done');
});

function slowBackend(loadDelayMs) {
  class Backend extends EventTarget {
    constructor() { super(); this.paused = true; this.currentTime = 0; this.duration = 5; this.audioContext = { state: 'running' }; this.started = 0; }
    addEventListener(type, listener) { super.addEventListener(type, listener); return () => this.removeEventListener(type, listener); }
    async play() { this.paused = false; this.started += 1; this.dispatchEvent(new Event('play')); }
    pause() { if (this.paused) return; this.paused = true; this.dispatchEvent(new Event('pause')); }
    getGainNode() { return { disconnect() {} }; }
    set src(value) { this._src = value; setTimeout(() => this.dispatchEvent(new Event('loadedmetadata')), loadDelayMs); }
  }
  return new Backend();
}

test('transfert natif -> WebAudio : le natif est arrêté (arrêt effectif attendu) avant que WebAudio sonne', async () => {
  const native = fakePlayer('native', { pauseDelay: true });
  playbackArbiter.noteStarted(native);
  const backend = slowBackend(0);
  const player = new SharedAudioPlayer('blob:a', { createBackend: () => backend });
  const playing = player.play();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(native.pauses, 1, 'le natif a reçu sa pause');
  assert.equal(backend.started, 0, 'WebAudio attend l’arrêt effectif du natif');
  native.finishPause();
  await playing;
  assert.equal(backend.started, 1);
  player.destroy();
});

test('transfert WebAudio -> natif : un WebAudio encore en chargement est arrêté et ne démarre jamais', async () => {
  const backend = slowBackend(40);
  const player = new SharedAudioPlayer('blob:b', { createBackend: () => backend });
  const playing = player.play();
  // Pas encore sonore, mais déjà vu par l'arbitre dès la demande de lecture.
  assert.equal(playbackArbiter.activeCount(), 1);
  const native = fakePlayer('native');
  assert.equal(playbackArbiter.beforePlay(native), undefined);
  await playing;
  assert.equal(backend.started, 0, 'le WebAudio en chargement ne démarre pas par-dessus le natif');
  assert.equal(playbackArbiter.activeCount(), 0);
  player.destroy();
});
