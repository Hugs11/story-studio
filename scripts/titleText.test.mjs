import test from 'node:test';
import assert from 'node:assert/strict';
import { titleText } from '../src/store/titleText.js';
import { missingTitleMedia } from '../src/store/storyTitleStage.js';
import { applyGeneratedAudioToTarget } from '../src/store/generatedAudioTarget.js';

test('numéros de piste et soulignés sans toucher aux titres numériques', () => {
  for (const prefix of ['01 - ', '01 ', '3)', '1. ', '02_', '123 — ']) {
    assert.equal(titleText(prefix + 'Le__petit_chaperon'), 'Le petit chaperon');
  }
  assert.equal(titleText('01 3 petits cochons'), '3 petits cochons');
  for (const name of ['3 petits cochons', '1984', '20 000 lieues', '01', '3.14']) assert.equal(titleText(name), name);
});

test('titre manquant : silence voulu, écran transparent, continuation importée et archive n’en ont pas besoin', () => {
  for (const [node, audio, image] of [
    [{ type: 'menu', autoBlackImage: true }, true, false],
    [{ type: 'menu', importedContinuation: true }, false, true],
    [{ type: 'story', silentTitleStage: true }, false, true],
    [{ type: 'story', itemImage: 'cassé', itemAudio: ' ' }, true, false],
    [{ type: 'zip' }, false, false],
  ]) assert.deepEqual(missingTitleMedia(node), { audio, image });
});

test('une voix tardive respecte les champs remplis et les titres devenus silencieux', () => {
  const story = (id, fields) => ({ type: 'story', id, name: id, audio: id + '.mp3', ...fields });
  const pack = { projectType: 'pack', rootEntries: [story('s0'), story('s1'), story('s2')] };
  const later = { ...pack, rootAudio: 'manuel', rootEntries: [
    story('s0', { silentTitleStage: true }), story('s1', { itemAudio: 'manuel' }),
  ] };
  const targets = [{ kind: 'root', field: 'rootAudio' },
    ...pack.rootEntries.map(({ id }) => ({ kind: 'story', entryId: id, field: 'itemAudio' }))];
  function arrive(project) {
    const written = [];
    for (const target of targets) {
      applyGeneratedAudioToTarget({ target: { ...target, onlyMissing: true }, path: 'voix', store: {
        readProject: () => project, updateRootMedia: () => written.push('root'), updateItem: id => written.push(id),
      } });
    }
    return written;
  }
  assert.deepEqual(arrive(pack), ['root', 's0', 's1', 's2']);
  assert.deepEqual(arrive(later), []);
});
