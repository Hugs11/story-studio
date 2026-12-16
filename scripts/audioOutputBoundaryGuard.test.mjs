import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Garde de frontière : l'écoute du transport natif n'emprunte aucun des chemins de la chaîne d'harmonisation
// des sons (normalisation, pastille de niveau, vérificateur, envoi). Elle passe par le mixeur de
// l'atelier, les fournisseurs du profil v1 et le rééchantillonneur du moteur.
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'src-tauri', 'src');
const FORBIDDEN = ['audio_norm', 'audio_level', 'project_files::audio', 'loudness', 'AudioLevelMark', 'audioLevel'];

async function guardedFiles() {
  const dir = path.join(root, 'services', 'audio_output');
  const names = (await readdir(dir)).filter((name) => name.endsWith('.rs'));
  const files = names.map((name) => path.join(dir, name));
  files.push(path.join(root, 'commands', 'audio_output.rs'));
  // Côté interface : le client natif, son transport et l'horloge de position.
  for (const name of ['nativeAudioPlayer', 'nativeTransport', 'positionClock']) {
    files.push(path.join(root, '..', '..', 'src', 'audio', `${name}.js`));
  }
  return files;
}

export function findForbidden(source) {
  return FORBIDDEN.filter((word) => source.includes(word));
}

test('garde de frontière : le moteur audio et ses commandes ne citent aucun chemin de l\'harmonisation', async () => {
  const files = await guardedFiles();
  assert.ok(files.length > 10, 'les fichiers du moteur sont trouvés');
  for (const file of files) {
    const hits = findForbidden(await readFile(file, 'utf8'));
    assert.deepEqual(hits, [], `${path.relative(root, file)} cite ${hits.join(', ')}`);
  }
});

test('garde de frontière : preuve par mutation, la garde échoue sur chaque mot interdit', async () => {
  const sample = await readFile(path.join(root, 'commands', 'audio_output.rs'), 'utf8');
  assert.ok((await guardedFiles()).some((file) => file.endsWith('nativeAudioPlayer.js')), 'les fichiers JS sont gardés');
  for (const word of FORBIDDEN) {
    assert.deepEqual(findForbidden(`${sample}\nuse crate::${word}::x;`), [word]);
  }
});
