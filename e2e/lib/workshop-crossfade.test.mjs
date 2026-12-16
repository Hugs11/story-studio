import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { crossfadeSelected } from './workshop.mjs';

function pageFor(frames) {
  const listeners = new Map();
  const before = { tracks: [{ blocks: [{ crossfadeIn: 0 }] }] };
  const after = { tracks: [{ blocks: [{ crossfadeIn: frames }] }] };
  const response = (kind, body) => ({
    url: () => 'http://ipc.localhost/audio_workshop_apply_gesture',
    request: () => ({ postDataJSON: () => ({ recipe: before, gesture: { kind } }) }),
    json: async () => body, ok: () => true,
  });
  const node = selector => ({
    locator: child => node(child), getByRole: () => node('button'),
    getAttribute: async () => 'true', waitFor: async () => {},
    count: async () => selector === '.aw-wave-note' ? 0 : 1,
    isVisible: async () => true, isDisabled: async () => false,
    click: async () => {
      if (selector !== 'button') return;
      const emit = body => { for (const listener of listeners.get('response') ?? []) listener(body); };
      emit(response('crossfadeMax', { frames }));
      // UI : aucun setCrossfade après la réponse frames=0.
      if (frames) emit(response('crossfade', { recipe: after }));
    },
  });
  return {
    locator: node,
    waitForTimeout: delay,
    on(name, fn) { if (!listeners.has(name)) listeners.set(name, new Set()); listeners.get(name).add(fn); },
    off(name, fn) { listeners.get(name)?.delete(fn); },
  };
}

test('crossfadeSelected : crossfadeMax=0 sans mutation donne le refus explicite', async () => {
  await assert.rejects(crossfadeSelected(pageFor(0)), /aucune marge source \(crossfadeMax=0\)/);
});

test('crossfadeSelected : observe aussi la mutation suivant crossfadeMax', async () => {
  await crossfadeSelected(pageFor(44100));
});
