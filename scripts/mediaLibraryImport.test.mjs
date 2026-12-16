import test from 'node:test';
import assert from 'node:assert/strict';

import { importFilesToMediaLibrary } from '../src/hooks/mediaLibraryImport.js';

test('media library import extracts embedded audio cover as a standalone image', async () => {
  const phases = [];
  const copied = [];
  const persisted = [];

  const paths = await importFilesToMediaLibrary({
    files: ['C:/audio/story.mp3', 'C:/images/cover.jpg'],
    maybeCopyToProject: async (path) => {
      copied.push(path);
      return `copied:${path}`;
    },
    copyGeneratedMediaToProject: async (path) => {
      persisted.push(path);
      return `persisted:${path}`;
    },
    extractAudioEmbeddedImage: async (path) => (
      path === 'copied:C:/audio/story.mp3' ? 'C:/temp/metadata_123.png' : null
    ),
    setImporting: (state) => phases.push(state.phase),
    getImportDisplayName: (path) => path.split('/').pop(),
  });

  assert.deepEqual(copied, ['C:/audio/story.mp3', 'C:/images/cover.jpg']);
  assert.deepEqual(persisted, ['C:/temp/metadata_123.png']);
  assert.deepEqual(paths, [
    'copied:C:/audio/story.mp3',
    'persisted:C:/temp/metadata_123.png',
    'copied:C:/images/cover.jpg',
  ]);
  assert.ok(phases.includes('Extraction de la jaquette…'));
});

test('N5 : un échec en cours de lot garde les médias déjà copiés et la cause d’origine', async () => {
  const cause = { code: 'FILES_COPY_FAILED', params: {} };
  const error = await importFilesToMediaLibrary({
    files: ['C:/a.mp3', 'C:/b.mp3'],
    maybeCopyToProject: async (path) => `copied:${path}`,
    copyGeneratedMediaToProject: async () => { throw cause; },
    extractAudioEmbeddedImage: async (path) => (path === 'copied:C:/a.mp3' ? 'C:/temp/cover.png' : null),
    setImporting: () => {},
  }).then(() => null, (rejected) => rejected);
  assert.ok(error, 'l’échec remonte à l’appelant');
  assert.equal(error.cause, cause);
  assert.deepEqual(error.importedPaths, ['copied:C:/a.mp3']);
});
