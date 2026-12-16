import test from 'node:test';
import assert from 'node:assert/strict';
import { appendCopyFailure } from '../src/store/mediaCopyFailures.js';
import { createOpenFailureChannel, runOpenOrNotify } from '../src/store/openFailureNotice.js';
import { jobsHaveErrors, queueBadge } from '../src/store/production/queueBadge.js';

test('N5 : copie dans le projet impossible, une ligne par fichier dans une seule carte', () => {
  let failures = appendCopyFailure([], { path: 'C:/sons/a.mp3', reason: { code: 'X' } });
  failures = appendCopyFailure(failures, { path: 'C:/sons/b.mp3', reason: null });
  failures = appendCopyFailure(failures, { path: 'C:/sons/a.mp3', reason: { code: 'Y' } });
  assert.deepEqual(failures.map(item => item.path), ['C:/sons/a.mp3', 'C:/sons/b.mp3'], 'un fichier n’est compté qu’une fois');
  assert.equal(appendCopyFailure(failures, null), failures);
});

test('N5 : « Afficher dans l’explorateur » qui échoue publie le refus et sa cause, sans avaler l’erreur', async () => {
  const channel = createOpenFailureChannel();
  let notified = 0;
  channel.subscribe(() => notified++);
  const cause = { code: 'OPENER_NOT_FOUND' };
  assert.equal(await runOpenOrNotify(async () => { throw cause; }, 'D:/hors-ligne/pluie.mp3', { kind: 'reveal', channel }), false);
  assert.deepEqual({ ...channel.snapshot(), sequence: undefined }, { kind: 'reveal', path: 'D:/hors-ligne/pluie.mp3', error: cause, sequence: undefined });
  const first = channel.snapshot().sequence;
  await runOpenOrNotify(async () => { throw cause; }, 'D:/a.mp3', { kind: 'open', channel });
  assert.ok(channel.snapshot().sequence > first, 'l’échec suivant remplace la carte et relance sa présentation');
  channel.dismiss();
  assert.equal(channel.snapshot(), null);
  assert.equal(notified, 3);
  assert.equal(await runOpenOrNotify(async () => {}, 'D:/ok.mp3', { channel }), true);
  assert.equal(channel.snapshot(), null, 'une ouverture réussie ne publie rien');
  const local = [];
  await runOpenOrNotify(async () => { throw cause; }, 'D:/sortie', { channel, onFailure: failure => local.push(failure) });
  assert.equal(local.length, 1, 'un tunnel affiche le motif sur place');
  assert.equal(channel.snapshot(), null);
});

test('N5 : une file en erreur porte une marque d’erreur durable, jamais une coche', () => {
  assert.equal(queueBadge({ activeCount: 2, hasErrors: true, hasResults: true }), 'active');
  assert.equal(queueBadge({ activeCount: 0, hasErrors: true, hasResults: true }), 'error', 'cas mixte : un succès, un échec');
  assert.equal(queueBadge({ activeCount: 0, hasErrors: false, hasResults: true }), 'done');
  assert.equal(queueBadge({}), null);
  assert.equal(jobsHaveErrors([{ status: 'done' }, { status: 'error' }]), true);
  assert.equal(jobsHaveErrors([{ status: 'done' }]), false);
  assert.equal(jobsHaveErrors(undefined), false);
});
