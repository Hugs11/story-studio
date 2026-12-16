// Validation acoustique : concordance de l'horloge du pilote par boucle acoustique, une seule commande (≤ 10 min hors
// compilation). Lecture ET capture natives (cpal) sur un même périphérique USB choisi par une sous-chaîne de son nom.
//
//   node bench/audio-output-n/ara.mjs                       liste les périphériques d'entrée et de sortie
//   node bench/audio-output-n/ara.mjs --device "<nom>"      validation (casque branché sur la prise, contre le micro)
//
// Mode d'emploi : LISEZMOI.md, section « Validation acoustique ».
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { analyzeAra } from './ara-analyze.mjs';
import { DRIVER_CLOCK_LABEL } from './analyze.mjs';
import { run } from './process.mjs';

const args = process.argv.slice(2);
const option = (name, fallback) => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : fallback; };
const repo = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const root = resolve(option('root', join(homedir(), 'ss-qualif-n')));
const device = option('device');
const ffmpeg = option('ffmpeg', process.env.STORY_STUDIO_FFMPEG_PATH);
const MIN = 60_000;
const dir = join(root, 'run', 'ara');

const cargo = (extra, env, minutes) => run('cargo',
  ['test', '--lib', '--release', 'ara_validation', ...extra],
  { cwd: join(repo, 'src-tauri'), env: { ...process.env, ...(ffmpeg ? { STORY_STUDIO_FFMPEG_PATH: ffmpeg } : {}), SS_BENCH_OUT: dir, ...env } },
  minutes * MIN);

rmSync(dir, { recursive: true, force: true });
mkdirSync(dir, { recursive: true });

if (!device) {
  await cargo(['--', '--ignored', '--nocapture'], { SS_ARA_LIST: '1' }, 40);
  const list = JSON.parse(readFileSync(join(dir, 'devices.json'), 'utf8'));
  console.log('Périphériques de sortie :\n  ' + list.outputs.join('\n  '));
  console.log('Périphériques d’entrée :\n  ' + list.inputs.join('\n  '));
  console.log('\nRelance avec --device "<une partie du nom de la carte USB>" (elle doit figurer dans les deux listes).');
  process.exit(2);
}

console.log('Compilation (une fois)…');
await run('cargo', ['test', '--lib', '--release', '--no-run'], { cwd: join(repo, 'src-tauri') }, 40 * MIN);
console.log(`Validation acoustique sur « ${device} » : le casque joue des tons très bas puis un peu plus fort. Ne rien toucher, ≈ 8 min.`);
await cargo(['--', '--ignored', '--nocapture'], { SS_ARA_DEVICE: device }, 12);

const refusal = existsSync(join(dir, 'ara-summary.json')) ? JSON.parse(readFileSync(join(dir, 'ara-summary.json'), 'utf8')) : null;
if (refusal && refusal.ok === false) {
  console.log(`REFUSÉ : ${refusal.reason}`);
  writeFileSync(join(dir, 'ara-resultat.json'), JSON.stringify({ verdict: 'refusé', ...refusal }, null, 2));
  process.exit(2);
}
const result = analyzeAra(dir);
writeFileSync(join(dir, 'ara-resultat.json'), JSON.stringify({ label: DRIVER_CLOCK_LABEL, device, ...result }, null, 2));
for (const [kind, stats] of Object.entries(result.kinds)) {
  console.log(`${kind.padEnd(5)} ${stats.valid}/${stats.trials} essais valides, écart médian ${stats.signedMs.p50?.toFixed(1)} ms, p95 |écart| ${stats.absMs.p95?.toFixed(1)} ms`);
}
console.log(`\nRÉSULTAT : ${result.text}`);
// Verdict de seuil : plus défavorable de la latence acoustique et du pilote augmenté du biais signé (la tolérance de
// concordance, plus large que la marge d'arrêt, ne prouve pas le seuil).
for (const [kind, gate] of Object.entries(result.gate)) {
  const ranks = Object.entries(gate.ranks).map(([rank, r]) => `${rank} ${r.worstMs?.toFixed(1)} ms (acoustique ${r.acousticMs?.toFixed(1)}, pilote + biais ${r.augmentedMs?.toFixed(1)}) / ${r.limitMs}`).join(' ; ');
  console.log(`SEUIL ${kind.padEnd(5)} ${gate.verdict} : ${ranks}`);
}
console.log(`SEUIL GLOBAL : ${result.gateVerdict}`);
console.log(`Détail :${join(dir, 'ara-resultat.json')}`);
process.exit(result.verdict === 'concorde' && result.gateVerdict === 'tenu' ? 0 : 2);
