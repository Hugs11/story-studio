import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createGenerationFailureState,
  dismissGenerationFailure,
  trackGenerationFailures,
} from '../src/store/production/generationFailureNotice.js';

const job = (id, status) => ({ id, status });

test('N5b : une génération qui échoue file non visible donne une notification, file visible rien', () => {
  let state = createGenerationFailureState([job('a', 'running')]);
  state = trackGenerationFailures(state, { jobs: [job('a', 'error')], queueVisible: false });
  assert.ok(state.notice, 'panneau fermé ou autre onglet : la notification paraît');
  const first = state.notice.sequence;

  // Rendu suivant sans nouvel échec : la même carte, sans nouvelle annonce.
  const before = state;
  state = trackGenerationFailures(state, { jobs: [job('a', 'error')], queueVisible: false });
  assert.equal(state.notice.sequence, first);
  assert.equal(state, before, 'rien ne change : le même état est rendu (pas de rendu React inutile)');

  // Un deuxième échec relance l'annonce, sans empiler une seconde carte.
  state = trackGenerationFailures(state, { jobs: [job('a', 'error'), job('b', 'error')], queueVisible: false });
  assert.ok(state.notice.sequence > first);

  // File devenue visible : la carte se ferme, l'échec se lit dans la file.
  state = trackGenerationFailures(state, { jobs: [job('a', 'error'), job('b', 'error')], queueVisible: true });
  assert.equal(state.notice, null);

  // File déjà visible au moment de l'échec : aucune notification.
  let visible = createGenerationFailureState([job('c', 'running')]);
  visible = trackGenerationFailures(visible, { jobs: [job('c', 'error')], queueVisible: true });
  assert.equal(visible.notice, null);
  visible = trackGenerationFailures(visible, { jobs: [job('c', 'error')], queueVisible: false });
  assert.equal(visible.notice, null, 'fermer le panneau ensuite ne ré-annonce pas un échec déjà vu');
});

test('N5b : succès, annulation et échecs antérieurs au montage ne sont pas annoncés ; une relance qui échoue l’est', () => {
  let state = createGenerationFailureState([job('old', 'error')]);
  state = trackGenerationFailures(state, { jobs: [job('old', 'error'), job('ok', 'done'), job('stop', 'canceled')], queueVisible: false });
  assert.equal(state.notice, null);

  state = trackGenerationFailures(state, { jobs: [job('old', 'pending')], queueVisible: false });
  state = trackGenerationFailures(state, { jobs: [job('old', 'error')], queueVisible: false });
  assert.ok(state.notice, 'le même travail relancé puis en échec est un nouvel échec');

  const closed = dismissGenerationFailure(state);
  assert.equal(closed.notice, null, 'fermeture par la croix ou par « Voir »');
  assert.equal(dismissGenerationFailure(closed), closed);
  assert.equal(trackGenerationFailures(closed, { jobs: [job('old', 'error')], queueVisible: false }).notice, null,
    'une carte fermée ne revient pas sans nouvel échec');
});
