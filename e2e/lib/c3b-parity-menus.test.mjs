import assert from 'node:assert/strict';
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { runInNewContext } from 'node:vm';

const source = readFileSync(new URL('../parcours/c3b-parity-menus.mjs', import.meta.url), 'utf8');

test('menus : copie du projet et des assets imbriqués, sauvegarde isolée du corpus', t => {
  const base = join(import.meta.dirname, '..', 'artifacts', 'project-copy-tests');
  mkdirSync(base, { recursive: true });
  const dir = mkdtempSync(join(base, 'case-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const projectsDir = join(dir, 'corpus');
  const copyDir = join(dir, 'run', 'projets', 'projet');
  mkdirSync(join(projectsDir, 'assets', 'audio'), { recursive: true });
  mkdirSync(copyDir, { recursive: true });
  const original = JSON.stringify({ audio: './assets/audio/son.flac' });
  writeFileSync(join(projectsDir, 'projet.mbah'), original);
  writeFileSync(join(projectsDir, 'assets', 'audio', 'son.flac'), 'media');
  // Exécuter la préparation du parcours sans lancer l'application.
  const preparation = source.slice(source.indexOf("      const copyDir = ctx.dir('projets', name);"),
    source.indexOf('      const label = `user-${name}`;'));
  const copied = runInNewContext(`${preparation}\ncopyPath;`, {
    projectsDir, name: 'projet', ctx: { dir: () => copyDir }, join, copyFileSync, cpSync, existsSync,
  });
  assert.equal(copied, join(copyDir, 'projet.mbah'));
  assert.equal(readFileSync(copied, 'utf8'), original);
  const mediaCopy = join(copyDir, 'assets', 'audio', 'son.flac');
  assert.equal(readFileSync(mediaCopy, 'utf8'), 'media');
  writeFileSync(copied, 'sauvegarde automatique');
  writeFileSync(mediaCopy, 'media modifié');
  assert.equal(readFileSync(join(projectsDir, 'projet.mbah'), 'utf8'), original);
  assert.equal(readFileSync(join(projectsDir, 'assets', 'audio', 'son.flac'), 'utf8'), 'media');
});

test('menus : modale de médias introuvables => contrôle nommé en échec, aucune parité lancée', async () => {
  const checks = [];
  const records = [];
  const runOne = runInNewContext(source.slice(source.indexOf('async function runOne('),
    source.indexOf('\nfunction appendRecord(')) + '\nrunOne;', {
    goHome: async () => {}, returnHome: async () => {},
    dismissMissingMediaModalIfPresent: async () => ({ appeared: true, missingCount: 1, names: ['son.flac'] }),
    appendRecord: (_path, rec) => records.push(rec),
    traceProjectFromRoot: () => { throw new Error('Une trace ne doit pas démarrer'); },
  });
  const result = await runOne({ waitForTimeout: async () => {} }, {
    check: (name, verdict, details) => checks.push({ name, verdict, details }),
  }, { key: 'user-projet', label: 'user-projet', open: async () => {}, dataPath: 'records' });
  assert.equal(checks.length, 1);
  assert.match(checks[0].name, /user-projet : parité impossible, médias introuvables/);
  assert.equal(checks[0].verdict, false);
  assert.equal(checks[0].details.names[0], 'son.flac');
  assert.equal(result.parityIdentical, false);
  assert.equal(result.refusal, 'missing-media');
  assert.equal(records.length, 1);
});
