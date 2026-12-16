import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { splitAt, seekMontage } from './workshop.mjs';
import { splitGestures } from '../../src/components/AudioWorkshop/workshopGestures.js';
import { RULER_HEIGHT } from '../../src/components/AudioWorkshop/workshopTimeline.js';

test('B1 : seeks + pré-écoute à 88200 sans mutation si C reste sélectionné ; splitAt sélectionne A', async () => {
  const rate = 44100;
  const recipe = { timelineRate: rate, length: 7 * rate, tracks: [{ id: 'track', blocks: [
    { id: 'A', at: 0, in: 0, out: 4 * rate },
    { id: 'B', at: 4 * rate, in: rate, out: 3 * rate },
    { id: 'C', at: 6 * rate, in: rate / 2, out: 1.5 * rate },
  ] }] };
  let selected = 'C'; // AudioWorkshop.pose : after = editing.select([placed]).
  let time = 0;
  let respond;
  const ipc = [];
  const listeners = new Map();
  const node = selector => ({
    locator: child => node(child), getByRole: () => node('button'),
    click: async () => {},
    getAttribute: async name => name === 'data-active' ? 'true' : String(time),
    innerText: async () => '1 piste · 0:07',
    isVisible: async () => true, isDisabled: async () => false,
    waitFor: async () => {}, count: async () => selector === '.aw-wave-note' ? 0 : 1,
    boundingBox: async () => ({ x: 0, y: 0, width: 700, height: 200 }),
    evaluate: async fn => String(fn).includes('scrollWidth')
      ? { scrollWidth: 1400, scrollLeft: 0 } : 'grab',
    evaluateAll: async () => [{ top: RULER_HEIGHT, height: 56, compact: false }],
  });
  const page = {
    locator: node, waitForTimeout: delay,
    on(name, fn) { listeners.set(name, fn); },
    off(name) { listeners.delete(name); },
    mouse: {
      move: async () => {},
      click: async () => { selected = 'A'; },
    },
    keyboard: { press: async key => {
      if (key === 'Home') time = 0;
      if (key === 'ArrowRight') {
        time = Math.round((time + 0.05) * rate) / rate;
        ipc.push({ cmd: 'audio_output_seek', frame: Math.round(time * rate) });
        ipc.push({ cmd: 'audio_output_play_range', from: Math.round(time * rate), to: Math.round(time * rate) + 2646, returnTo: 'start' });
      }
      if (key !== 's') return;
      const gestures = splitGestures({ recipe, selection: new Set([selected]), laneIndex: 0, cursor: Math.round(time * rate) });
      for (const gesture of gestures) {
        ipc.push({ cmd: 'audio_workshop_apply_gesture', gesture });
        respond?.({
          url: () => 'http://ipc.localhost/audio_workshop_apply_gesture',
          request: () => ({ postDataJSON: () => ({ recipe, gesture }) }),
          ok: () => true,
          json: async () => ({ recipe: { ...recipe, splitAt: gesture.at } }),
        });
      }
    } },
    waitForResponse: predicate => new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('aucune mutation')), 3000);
      respond = response => { if (predicate(response)) { clearTimeout(timer); resolve(response); } };
    }),
  };
  await seekMontage(page, 2);
  await page.keyboard.press('s');
  assert.deepEqual(ipc.at(-1), { cmd: 'audio_output_play_range', from: 88200, to: 90846, returnTo: 'start' });
  assert.equal(ipc.filter(item => item.cmd === 'audio_workshop_apply_gesture').length, 0);
  await splitAt(page, 2);
  assert.equal(selected, 'A');
  assert.deepEqual(ipc.at(-1), { cmd: 'audio_workshop_apply_gesture', gesture: { kind: 'splitAt', track: 'track', at: 88200 } });
});
