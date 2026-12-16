import test from 'node:test';
import assert from 'node:assert/strict';
import { installAudioContextUnlock } from '../src/bench/audioPlayer.js';

function fakeTarget() {
  const listeners = new Map();
  return {
    listeners,
    addEventListener(type, fn) { listeners.set(type, fn); },
    removeEventListener(type, fn) { if (listeners.get(type) === fn) listeners.delete(type); },
    fire(type) { listeners.get(type)?.(); },
  };
}

function fakeContext(state) {
  const context = { state, resumes: 0, resume() { context.resumes += 1; return Promise.resolve(); } };
  return context;
}

test('un appui ou une touche réveille un contexte audio en pause', () => {
  const target = fakeTarget();
  const context = fakeContext('suspended');
  installAudioContextUnlock(target, () => context);
  target.fire('pointerdown');
  target.fire('keydown');
  assert.equal(context.resumes, 2);
});

test('un contexte déjà actif n’est pas relancé', () => {
  const target = fakeTarget();
  const context = fakeContext('running');
  installAudioContextUnlock(target, () => context);
  target.fire('pointerdown');
  assert.equal(context.resumes, 0);
});

test('WebAudio indisponible : le geste ne lève pas d’erreur', () => {
  const target = fakeTarget();
  installAudioContextUnlock(target, () => { throw new Error('pas de WebAudio'); });
  assert.doesNotThrow(() => target.fire('pointerdown'));
});

test('le détachement retire les écouteurs', () => {
  const target = fakeTarget();
  const detach = installAudioContextUnlock(target, () => fakeContext('suspended'));
  assert.equal(target.listeners.size, 2);
  detach();
  assert.equal(target.listeners.size, 0);
});

test('sans cible d’événements, rien n’est installé', () => {
  assert.doesNotThrow(() => installAudioContextUnlock(null)());
});
