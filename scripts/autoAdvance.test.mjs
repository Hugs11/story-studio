import test from 'node:test';
import assert from 'node:assert/strict';
import { autoAdvanceMode, simulatorStageKey } from '../src/tabs/EmulatorTab/autoAdvance.js';

test('autoAdvanceMode : chaque garde et les deux modes actifs', () => {
  const stage = { audio: {}, controlSettings: { autoplay: true }, okTransition: {} };
  const mode = (changes) => autoAdvanceMode({ stage, autoPlaybackEnabled: true, silent: false, ...changes });
  assert.equal(mode({ stage: null }), 'none');
  assert.equal(mode({ stage: { ...stage, controlSettings: undefined } }), 'none');
  assert.equal(mode({ stage: { ...stage, controlSettings: { autoplay: false } } }), 'none');
  assert.equal(mode({ autoPlaybackEnabled: false }), 'none');
  assert.equal(mode({ stage: { ...stage, okTransition: null } }), 'none');
  assert.equal(mode({ stage: { ...stage, audio: null } }), 'silent');
  assert.equal(mode({ silent: true }), 'silent');
  assert.equal(mode({}), 'audio');
});

test('simulatorStageKey : écran et contexte, index zéro conservé', () => {
  assert.equal(simulatorStageKey('a', null), 'a||');
  assert.equal(simulatorStageKey('b', { actionNodeId: 'choices', optionIdx: 0 }), 'b|choices|0');
  assert.equal(simulatorStageKey('b', {}), 'b||');
});
