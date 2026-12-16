import test from 'node:test';
import assert from 'node:assert/strict';
import { belongsToCurrentProject } from '../src/store/projectScopedState.js';
import { createOpenFailureChannel, runOpenOrNotify } from '../src/store/openFailureNotice.js';

test('N5b : un avis de lot est rattaché à l’époque de départ du lot, pas à celle de son arrivée', () => {
  const epoch = { current: 7 };
  const startKey = epoch.current; // capturée au départ du lot (mediaStorage.projectEpoch)
  assert.equal(belongsToCurrentProject(startKey, epoch.current), true);
  epoch.current += 1; // le projet B s'ouvre avant l'arrivée de l'avis
  assert.equal(belongsToCurrentProject(startKey, epoch.current), false, 'l’image en cache ou la copie échouée de A n’apparaît pas dans B');
  assert.equal(belongsToCurrentProject(undefined, epoch.current), true, 'sans époque de départ connue, l’avis suit le projet courant');
});

test('N5b : l’échec d’ouverture appartient à la session où il a été montré et ne survit pas au changement de projet', async () => {
  const channel = createOpenFailureChannel();
  await runOpenOrNotify(async () => { throw new Error('absent'); }, 'D:/a.mp3', { kind: 'reveal', channel });
  assert.equal(channel.seenIn(1)?.path, 'D:/a.mp3', 'montré dans le projet 1');
  assert.equal(channel.seenIn(1)?.path, 'D:/a.mp3', 'stable d’un rendu à l’autre');
  assert.equal(channel.seenIn(2), null, 'projet 2 : la carte disparaît');
  assert.equal(channel.seenIn(1)?.path, 'D:/a.mp3', 'le rattachement ne passe pas au projet 2');

  await runOpenOrNotify(async () => { throw new Error('absent'); }, 'D:/b.mp3', { kind: 'open', channel });
  assert.equal(channel.seenIn(2)?.path, 'D:/b.mp3', 'un nouvel échec dans le projet 2 s’affiche');
  channel.dismiss();
  assert.equal(channel.seenIn(2), null);
});
