// Prépare une copie du moteur d'origine ; n'exécute jamais le moteur de la tête.
import { spawnSync } from 'node:child_process';
import { appendFileSync, copyFileSync, mkdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = fileURLToPath(new URL('../../', import.meta.url));
const root = resolve(repo, 'src-tauri/target/e47-origin');
const archive = `${root}.tar`;
function run(command, args) {
  const result = spawnSync(command, args, { cwd: repo, stdio: 'inherit' });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${command} : ${result.status}`);
}
// Le dossier doit être neuf : aucune capture ne peut réutiliser une tête modifiée.
mkdirSync(root);
run('git', ['archive', '05b43bc8', '-o', archive]);
run('tar', ['-xf', relative(repo, archive).replaceAll('\\', '/'), '-C', relative(repo, root).replaceAll('\\', '/')]);
const tests = 'src-tauri/src/native_pack/assets/advanced/tests';
for (const file of ['e47_reference.rs', 'e47_reference.json']) {
  copyFileSync(join(repo, tests, file), join(root, tests, file));
}
appendFileSync(join(root, tests, 'e47_reference.rs'), readFileSync(join(repo, 'bench/sound-oracle/e47-capture-writer.rs')));
appendFileSync(join(root, tests, 'mod.rs'), '\nmod e47_reference;\n');
console.log(`Copie de 05b43bc8 prête : ${root}`);
console.log('Voir LISEZMOI.md pour le lancement du test ignoré et la fusion de la nouvelle entrée.');
