import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createCampaignProcessManager } from './campaign-processes.mjs';

const created = '2026-12-04T10:00:00.0000000Z';
const root = { pid: 100, created };
const child = (pid, parentPid, seconds = '01') => ({ pid, parentPid, created: `2026-12-04T10:00:${seconds}.0000000Z` });

function fixture(t, processes, now = Date.now) {
  const base = join(import.meta.dirname, '..', 'artifacts', 'process-tests');
  mkdirSync(base, { recursive: true });
  const dir = mkdtempSync(join(base, 'case-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'processes.json');
  writeFileSync(file, JSON.stringify({ version: 1, roots: [root] }));
  const killed = [];
  const manager = createCampaignProcessManager({
    platform: 'win32', isPortOccupied: () => false, now,
    run(command, args) {
      if (command === 'taskkill') {
        assert.ok(!args.includes('/T'), 'chaque identité est vérifiée individuellement');
        const pid = Number(args[1]);
        killed.push(pid);
        processes = processes.filter(process => process.pid !== pid);
        return { status: 0 };
      }
      const script = args.at(-1);
      const pid = /ProcessId=(\d+)/.exec(script)?.[1];
      const value = pid ? processes.find(process => process.pid === Number(pid)) : processes;
      return { status: 0, stdout: value ? JSON.stringify(value) : '' };
    },
  });
  return { manager, file, killed };
}

test('npm terminé : app et Vite descendants arrêtés, autres processus épargnés', async t => {
  const { manager, file, killed } = fixture(t, [
    child(101, 100), child(102, 101, '02'), child(103, 101, '03'),
    { ...child(200, 999), executablePath: 'C:\\repo\\src-tauri\\target\\debug\\story-studio.exe' },
    child(201, 999),
  ]);
  await manager.cleanupOwnedAppProcesses(file);
  assert.deepEqual(killed.sort(), [101, 102, 103]);
});

test('PID racine réattribué : ni son nouveau propriétaire ni ses enfants ne sont arrêtés', async t => {
  const { manager, file, killed } = fixture(t, [child(100, 999, '05'), child(101, 100, '06')]);
  await manager.cleanupOwnedAppProcesses(file);
  assert.deepEqual(killed, []);
});

test('racine vivante : arrêt de toute la filiation, aucun processus extérieur', async t => {
  const { manager, file, killed } = fixture(t, [root, child(101, 100), child(102, 101, '02'), child(200, 999)]);
  await manager.cleanupOwnedAppProcesses(file);
  assert.deepEqual(killed, [100, 101, 102]);
});

test('descendant mémorisé : arrêt possible après disparition des parents', async t => {
  const { manager, file, killed } = fixture(t, [child(103, 102, '03'), child(204, 999)]);
  writeFileSync(file, JSON.stringify({ version: 1, roots: [root], descendants: [child(102, 101, '02'), child(103, 102, '03')] }));
  await manager.cleanupOwnedAppProcesses(file);
  assert.deepEqual(killed, [103]);
});

test('descendant mort puis PID réutilisé : petit-enfant inconnu non adopté et non tué', async t => {
  const processes = [root, child(101, 100)];
  const { manager, file, killed } = fixture(t, processes);
  manager.captureAppProcesses(file);
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')).descendants, [child(101, 100)]);

  // Le descendant meurt ; un cmd étranger réutilise son PID, lance 103 puis
  // se termine avant l'inventaire suivant.
  processes.splice(1, 1, child(103, 101, '03'));
  manager.captureAppProcesses(file);
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')).descendants, []);

  // Une réutilisation encore présente ne doit pas non plus rétablir la filiation.
  processes.push(child(101, 999, '04'), child(104, 101, '05'));
  manager.captureAppProcesses(file);
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')).descendants, []);
  await manager.cleanupOwnedAppProcesses(file);
  assert.deepEqual(killed, [100]);
});

test('racine absente : orphelin créé après la capture constatant l’absence non adopté et non tué', async t => {
  let capturedAt = Date.parse('2026-12-04T10:00:10Z');
  const processes = [];
  const { manager, file, killed } = fixture(t, processes, () => capturedAt);
  manager.captureAppProcesses(file);
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { version: 1, roots: [], descendants: [] });

  // La première absence est déjà constatée quand cet enfant apparaît.
  processes.push(child(101, 100, '11'));
  capturedAt = Date.parse('2026-12-04T10:00:20Z');
  manager.captureAppProcesses(file);
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')).descendants, []);
  await manager.cleanupOwnedAppProcesses(file);
  assert.deepEqual(killed, []);
});

test('N1 : orphelin antérieur à lastSeenAlive, absent de la capture vivante, non adopté et non tué', async t => {
  let capturedAt = Date.parse('2026-12-04T10:00:10Z');
  const processes = [root];
  const { manager, file, killed } = fixture(t, processes, () => capturedAt);
  manager.captureAppProcesses(file);
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).roots[0].lastSeenAlive, '2026-12-04T10:00:10.000Z');
  // Cas construit : cet orphelin ancien n'était pas dans l'inventaire vivant.
  processes.splice(0, 1, child(101, 100, '05'));
  capturedAt = Date.parse('2026-12-04T10:00:20Z');
  manager.captureAppProcesses(file);
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')).descendants, []);
  await manager.cleanupOwnedAppProcesses(file);
  assert.deepEqual(killed, []);
});

test('N1 : npm terminé avant l’app, orphelin créé après lastSeenAlive adopté et arrêté', async t => {
  let capturedAt = Date.parse('2026-12-04T10:00:10Z');
  const processes = [root];
  const { manager, file, killed } = fixture(t, processes, () => capturedAt);
  manager.captureAppProcesses(file);
  processes.splice(0, 1, child(101, 100, '11'));
  capturedAt = Date.parse('2026-12-04T10:00:20Z');
  manager.captureAppProcesses(file);
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')).descendants, [child(101, 100, '11')]);
  await manager.cleanupOwnedAppProcesses(file);
  assert.deepEqual(killed, [101]);
});

test('N2 : première absence, orphelin déjà inventorié mais créé après capturedAt non adopté et non tué', async t => {
  const { manager, file, killed } = fixture(t, [child(101, 100, '11')],
    () => Date.parse('2026-12-04T10:00:10Z'));
  manager.captureAppProcesses(file);
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')).descendants, []);
  await manager.cleanupOwnedAppProcesses(file);
  assert.deepEqual(killed, []);
});

test('registre : lastSeenAlive facultatif mais date ISO exigée si présent', t => {
  const { manager, file } = fixture(t, [root]);
  for (const lastSeenAlive of [null, 123, '', 'hier', '12/04/2026', '2026-99-04T10:00:00Z']) {
    writeFileSync(file, JSON.stringify({ version: 1, roots: [{ ...root, lastSeenAlive }] }));
    assert.throws(() => manager.captureAppProcesses(file), /Registre E2E incompatible/);
  }
});
