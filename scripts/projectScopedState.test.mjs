import test from 'node:test';
import assert from 'node:assert/strict';
import {
  projectSessionGuard, readProjectScoped, refusalWhileReason, scopeToProject,
} from '../src/store/projectScopedState.js';

test('un refus posé dans le projet A disparaît à la fermeture et n’apparaît pas dans B', () => {
  const epoch = { current: 1 };
  const refusal = { title: 'Outil audio indisponible' };
  const entry = scopeToProject(refusal, epoch.current);
  assert.equal(readProjectScoped(entry, epoch.current), refusal);
  epoch.current += 1; // fermeture : l'époque change, sans effet de remise à zéro
  assert.equal(readProjectScoped(entry, epoch.current), null);
  epoch.current += 1; // projet B
  assert.equal(readProjectScoped(entry, epoch.current), null);
  assert.equal(scopeToProject(null, epoch.current), null);
  assert.equal(readProjectScoped(null, epoch.current), null);
});

test('un résultat asynchrone du projet A arrivé après l’ouverture de B est ignoré', async () => {
  const epoch = { current: 4 };
  let release;
  const verification = new Promise(resolve => { release = resolve; });
  const published = [];
  async function generate() {
    const sessionOpen = projectSessionGuard(epoch);
    await verification;
    if (!sessionOpen()) return;
    published.push('refus');
  }
  const running = generate();
  epoch.current += 1;
  release();
  await running;
  assert.deepEqual(published, []);
  const sameSession = projectSessionGuard(epoch);
  assert.equal(sameSession(), true);
});

test('le refus « vérification en cours » s’efface quand son motif disparaît, les autres restent', () => {
  const checking = { title: 'Vérification en cours', whileReason: true };
  const blocked = { title: 'Génération bloquée' };
  assert.equal(refusalWhileReason(checking, true), checking);
  assert.equal(refusalWhileReason(checking, false), null);
  assert.equal(refusalWhileReason(blocked, false), blocked);
  assert.equal(refusalWhileReason(null, true), null);
});
