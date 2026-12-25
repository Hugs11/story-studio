import test from 'node:test';
import assert from 'node:assert/strict';
import { importDropIntoMediaLibrary } from '../src/hooks/mediaLibraryImport.js';

function harness({ copy = async path => `copied:${path}`, current = true } = {}) {
  const notices = [];
  const added = [];
  const importing = [];
  const failures = [];
  let released = 0;
  const options = {
    captureImport: () => ({ copies: null, isCurrent: () => current, release: () => { released += 1; } }),
    maybeCopyToProject: copy,
    extractAudioEmbeddedImage: async () => null,
    addPathsToMediaLibrary: paths => added.push(...paths),
    setImporting: state => importing.push(state),
    getImportDisplayName: path => path,
    setImportNotice: notice => notices.push(notice),
    onFailure: error => failures.push(error),
  };
  return { options, notices, added, importing, failures, released: () => released };
}

test('N5b : un dépôt sans média pris en charge dans la médiathèque est refusé par un avertissement', async () => {
  const h = harness();
  await importDropIntoMediaLibrary({ ...h.options });
  assert.equal(h.notices.length, 1);
  assert.equal(h.notices[0].severity, 'warning');
  assert.equal(h.notices[0].title, 'Aucun média pris en charge dans le dépôt');
  assert.deepEqual(h.added, []);
  assert.deepEqual(h.importing, [], 'aucune progression pour un dépôt refusé');

  // Une photo HEIC : le même refus dit quoi faire.
  assert.equal(h.notices[0].message, null);
  const heic = harness();
  await importDropIntoMediaLibrary({ ...heic.options, unsupportedMessage: { key: 'media:drop.image.heic' } });
  assert.equal(heic.notices[0].title, 'Aucun média pris en charge dans le dépôt');
  assert.deepEqual(heic.notices[0].message, { key: 'media:drop.image.heic' });

  // Un dossier seul garde son avertissement propre, sans le second.
  const folder = harness();
  await importDropIntoMediaLibrary({ ...folder.options, folders: ['C:/Histoires'] });
  assert.equal(folder.notices.length, 1);
  assert.equal(folder.notices[0].title, 'Import dossier');

  // Un dépôt avec des médias n'émet aucun refus.
  const ok = harness();
  await importDropIntoMediaLibrary({ ...ok.options, audio: ['C:/a.mp3'], images: ['C:/b.png'] });
  assert.deepEqual(ok.notices, []);
  assert.deepEqual(ok.added, ['copied:C:/a.mp3', 'copied:C:/b.png']);
  assert.equal(ok.released(), 1);
});

test('N5b : un échec d’import après un dépôt suit le canal d’« Importer des fichiers »', async () => {
  const cause = { code: 'FILES_COPY_FAILED', params: {} };
  const h = harness({ copy: async path => { if (path === 'C:/b.mp3') throw cause; return `copied:${path}`; } });
  await importDropIntoMediaLibrary({ ...h.options, audio: ['C:/a.mp3', 'C:/b.mp3'] });
  assert.equal(h.failures.length, 1, 'l’échec est journalisé, plus avalé');
  assert.deepEqual(h.added, ['copied:C:/a.mp3'], 'les médias déjà copiés sont ajoutés');
  assert.equal(h.notices.length, 1);
  assert.equal(h.notices[0].kind, 'operation');
  assert.equal(h.notices[0].severity, 'error');
  assert.equal(h.notices[0].title, 'Import de fichiers interrompu');
  assert.ok(h.notices[0].message, 'la cause est nommée');
  assert.equal(h.importing.at(-1), null, 'la progression se ferme');
  assert.equal(h.released(), 1);

  // Projet changé pendant l'import : rien n'est publié dans le nouveau projet.
  const stale = harness({ current: false, copy: async () => { throw cause; } });
  await importDropIntoMediaLibrary({ ...stale.options, audio: ['C:/a.mp3'] });
  assert.equal(stale.failures.length, 1);
  assert.deepEqual(stale.notices, []);
  assert.deepEqual(stale.added, []);
});
