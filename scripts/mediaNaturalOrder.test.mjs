import test from 'node:test';
import assert from 'node:assert/strict';
import { collectMediaLibrary } from '../src/store/mediaLibrary.js';

test('media names use natural order independent of insertion order', () => {
  const names = ['0', '00', '1', '02', '2', '10', 'A2', 'a2', 'a10', 'Cœur', 'Cygne', 'É2', 'é2', 'é10',
    'é' + '9'.repeat(80), 'é1' + '0'.repeat(80),
    'Eau', 'E\u0301cole 2', 'École 2', 'École 10', 'Éle\u0301phant', 'Fable', 'Œuf', 'Ours', 'Zèbre'].map(name => name + '.mp3');
  for (const extraPaths of [names, names.toReversed()]) {
    assert.deepEqual(collectMediaLibrary({ project: { rootEntries: [] }, extraPaths }).map(item => item.name), names);
  }
});
