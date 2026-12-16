import assert from 'node:assert/strict';
import test from 'node:test';
import { setMarks } from './workshop.mjs';
import { B1_IPC_ALLOW } from './b1-audio.mjs';
import { checkNoIpcErrors } from './strict-oracles.mjs';

function sourcePage({ wrongMark = false } = {}) {
  let time = 0;
  const marks = [];
  const keys = [];
  const pending = new Error('marque affichée incorrecte');
  const node = (selector, index) => ({
    locator: child => node(child), nth: n => node(selector, n),
    click: async () => {},
    getAttribute: async name => name === 'data-active' ? 'true' : String(time),
    innerText: async () => selector === '.piece'
      ? 'Entrée 0:01,0 → Sortie 0:03,0 (0:02)'
      : `${index === 0 ? 'Entrée' : 'Sortie'} 0:0${marks[index]},0`,
  });
  return {
    keys, pending, locator: node,
    waitForTimeout: async () => { throw pending; },
    keyboard: { press: async key => {
      keys.push(key);
      if (key === 'Home') time = 0;
      else if (key === 'ArrowRight') time = Math.round((time + 0.05) * 44100) / 44100;
      else if (key === 'i' || key === 'o') {
        marks[key === 'i' ? 0 : 1] = wrongMark ? 0 : time;
        // Signal observé : I=1 s, tête relue=0,8 s ; même indépendance pour O.
        time = key === 'i' ? 0.8 : 2.8;
      }
    } },
  };
}

test('setMarks : marques [1 ; 3] malgré la tête à 0,8 après I', async () => {
  const page = sourcePage();
  await setMarks(page, 1, 3);
  assert.equal(page.keys.filter(key => key === 'Home').length, 2);
  assert.equal(page.keys.filter(key => key === 'ArrowRight').length, 80);
});

test('setMarks : une mauvaise marque reste refusée', async () => {
  const page = sourcePage({ wrongMark: true });
  await assert.rejects(setMarks(page, 1, 3), error => error === page.pending);
  assert(!page.keys.includes('o'));
});

test('B1 : une annulation sans journal prouvant la relance reste refusée', () => {
  const observed = {
    at: '2026-12-06T09:37:23.658Z', step: 'monter', kind: 'ipc.error',
    cmd: 'audio_workshop_inspect_source', status: 200,
    text: '{"code":"FILES_TASK_ABANDONED","params":{}}',
  };
  for (const [event, expected] of [
    [observed, false],
    [{ ...observed, cmd: 'audio_workshop_apply_gesture' }, false],
    [{ ...observed, text: '{"code":"AUDIO_INSPECT_FAILED"}' }, false],
    [{ ...observed, text: '{"code":"FILES_TASK_ABANDONED_OTHER"}' }, false],
  ]) {
    assert.equal(checkNoIpcErrors({ check() {} }, { all: () => [event] }, { allow: B1_IPC_ALLOW }), expected);
  }
});
