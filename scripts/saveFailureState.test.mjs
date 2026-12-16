import test from 'node:test';
import assert from 'node:assert/strict';
import { initialSaveFailureState, saveFailureReducer, shouldAnnounce } from '../src/store/saveFailureState.js';

const fail = (state, at, kind = 'auto') => saveFailureReducer(state, {
  type: 'failed', at, kind, reason: `Cause ${at}`, path: '/project.mbah',
});

test('échecs répétés, fermeture de l’avis et reprise de la sauvegarde', () => {
  const first = fail(initialSaveFailureState, 10);
  assert.equal(shouldAnnounce(initialSaveFailureState, first), true);
  const second = fail(first, 20);
  assert.equal(shouldAnnounce(first, second), false);
  assert.deepEqual(second.saveFailure, { firstAt: 10, lastAt: 20, reason: 'Cause 20', path: '/project.mbah' });
  assert.equal(second.announcement, first.saveFailure);

  const dismissed = saveFailureReducer(second, { type: 'dismiss' });
  assert.equal(dismissed.saveFailure, second.saveFailure);
  assert.equal(fail(dismissed, 30).announcement, null);

  const saved = saveFailureReducer(dismissed, { type: 'saved', at: 40 });
  assert.deepEqual(saved, { saveFailure: null, announcement: null, lastSavedAt: 40 });
  assert.equal(shouldAnnounce(saved, fail(saved, 50)), true);
});

test('échec manuel, autosave dans le même épisode et changement de projet', () => {
  const saved = saveFailureReducer(initialSaveFailureState, { type: 'saved', at: 10 });
  for (const kind of ['manual', 'save-as']) {
    const failure = fail(saved, 20, kind);
    assert.ok(failure.saveFailure);
    assert.equal(failure.lastSavedAt, 10);
    assert.equal(shouldAnnounce(saved, failure), false);
    const afterAuto = fail(failure, 30);
    assert.equal(afterAuto.announcement, null);
    assert.equal(saveFailureReducer(afterAuto, { type: 'reset' }), initialSaveFailureState);
  }
});

test('un fichier de reprise ne répare pas un échec du fichier projet', () => {
  const snapshotError = fail(initialSaveFailureState, 10, 'snapshot');
  const recovered = { type: 'saved', at: 20, recovery: true };
  const failedRecovery = { type: 'failed', at: 20, kind: 'auto', reason: 'Disque plein', path: 'reprise.mbah', recovery: true };
  assert.equal(saveFailureReducer(snapshotError, recovered), snapshotError);
  assert.equal(saveFailureReducer(snapshotError, failedRecovery), snapshotError);
  const recoveryError = saveFailureReducer(initialSaveFailureState, failedRecovery);
  assert.ok(recoveryError.announcement);
  assert.equal(saveFailureReducer(recoveryError, recovered).saveFailure, null);
});
