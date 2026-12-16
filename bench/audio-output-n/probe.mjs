// Sonde acoustique WebAudio contre natif : même sortie, même micro, même analyse. Une commande par étape.
//
//   node bench/audio-output-n/probe.mjs build                  compile tout (hors mesure ; une fois)
//   node bench/audio-output-n/probe.mjs warm                   compile la variante `tauri dev` de la page (hors mesure ; sans clic ; refus attendu)
//   node bench/audio-output-n/probe.mjs check                 10 s : périphériques et sortie par défaut, ne joue rien
//   node bench/audio-output-n/probe.mjs webaudio [--autostart] [--appimage <squashfs-root>]
//                                                              Play/Stop × 25 par le transport WebAudio de l'application (~2,5 min) ;
//                                                              --appimage (Linux) : avec le WebKitGTK d'une AppImage extraite
//   node bench/audio-output-n/probe.mjs native                 Play/Stop × 25 par le moteur natif (~1,5 min)
//   node bench/audio-output-n/probe.mjs compare                les deux colonnes côte à côte
//
// Options : --device "<micro>" (capture, jamais la carte de sortie ; requis), --output "Casque (Realtek" (sortie voulue,
// qui doit aussi être la sortie par défaut du système ; défaut hors Windows : aucune sortie désignée, la sortie par
// défaut du système est suivie et consignée — sous Linux, cpal n'expose que le PCM « default » et le nom lu est celui
// de la sortie du serveur de son, `pactl`), --amp 0.32 (palier fixe, le même pour les deux colonnes ; `auto` : montée
// par paliers), --trials 25, --root <dossier>, --label <nom> (suffixe du dossier de résultats, pour garder deux passages
// d'un même mode ; `compare --web <nom> --native <nom>` les relit).
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { compare, describe, describeCompare, analyzeProbe } from './probe-analyze.mjs';
import { deadline, run, start } from './process.mjs';

const MIN = 60_000;
const args = process.argv.slice(2);
const command = args[0];
const option = (name, fallback) => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : fallback; };
const repo = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const root = resolve(option('root', join(homedir(), 'ss-qualif-n')));
const device = option('device', process.env.SS_ARA_DEVICE ?? '');
const output = option('output', process.platform === 'win32' ? 'Casque (Realtek' : '');
const amp = option('amp', '0.32');
const trials = option('trials', '25');
const label = option('label', '');
const dir = (mode, suffix = label) => join(root, 'run', `probe-${mode}${suffix ? `-${suffix}` : ''}`);
const tauri = join(repo, 'src-tauri');

const probeEnv = mode => ({
  ...process.env,
  SS_BENCH_OUT: dir(mode),
  SS_ARA_DEVICE: device,
  SS_ARA_OUTPUT: output,
  SS_ARA_TRIALS: trials,
  ...(amp === 'auto' ? {} : { SS_ARA_AMP: amp }),
});

const cargoTest = (filter, mode, minutes) => run('cargo', ['test', '--lib', '--release', filter, '--', '--ignored', '--nocapture'],
  { cwd: tauri, env: probeEnv(mode) }, minutes * MIN);

function fresh(mode) {
  rmSync(dir(mode), { recursive: true, force: true });
  mkdirSync(dir(mode), { recursive: true });
}

function summaryOf(mode) {
  const file = join(dir(mode), 'probe-summary.json');
  return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null;
}

function report(mode) {
  const summary = summaryOf(mode);
  if (!summary) { console.log('ÉCHEC : aucun résultat écrit (voir le journal ci-dessus).'); return 2; }
  const result = analyzeProbe(dir(mode));
  writeFileSync(join(dir(mode), 'probe-resultat.json'), JSON.stringify(result, null, 2));
  console.log('\n' + describe(result).join('\n'));
  console.log(`Détail : ${join(dir(mode), 'probe-resultat.json')}`);
  return result.verdict === 'mesuré' ? 0 : 2;
}

if (command === 'build') {
  console.log('Compilation (hors mesure, quelques minutes la première fois)…');
  await run('cargo', ['test', '--lib', '--release', '--no-run'], { cwd: tauri }, 40 * MIN);
  await run('cargo', ['build', '--release', '--features', 'audio-probe'], { cwd: tauri }, 40 * MIN);
  console.log('Compilé : plus rien à compiler pendant la mesure.');
} else if (command === 'check') {
  fresh('check');
  await cargoTest('acoustic_probe_check', 'check', 5);
  const file = join(dir('check'), 'probe-check.json');
  const check = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null;
  if (!check) { console.log('ÉCHEC : vérification non écrite.'); process.exit(2); }
  console.log(`\nSortie par défaut du système : ${check.defaultOutput}`);
  console.log(output ? `Sortie voulue (« ${output} ») : ${check.outputDevice}` : 'Sortie voulue : aucune désignée, la sortie par défaut du système est suivie (vérifier ci-dessus que c’est le casque).');
  console.log(`Capture (« ${device} ») : ${check.inputDevice}`);
  console.log(`Sorties : ${check.outputs.join(' | ')}\nEntrées : ${check.inputs.join(' | ')}`);
  console.log(check.ok ? '\nVÉRIFICATION OK : la sortie voulue est la sortie par défaut ; la capture est sur le micro.' : `\nVÉRIFICATION REFUSÉE :\n  ${check.refusals.join('\n  ')}`);
  process.exit(check.ok ? 0 : 2);
} else if (command === 'native') {
  fresh('native');
  console.log(`Natif : Play/Stop × ${trials} sur « ${output} », capture « ${device} » (≈ 1,5 min, ventilateurs calmes, pas de compilation).`);
  await cargoTest('acoustic_probe_native', 'native', 8).catch(error => console.log(String(error.message).slice(-800)));
  process.exit(report('native'));
} else if (command === 'webaudio' || command === 'warm') {
  // `warm` : compile la variante `tauri dev` (première fois : 10 à 20 min sous Linux) sans rien mesurer ni cliquer ;
  // la page démarre seule et la sonde refuse (périphérique inexistant) : l'application se ferme, résultat dans `probe-warm`.
  const warm = command === 'warm';
  const mode = warm ? 'warm' : 'webaudio';
  fresh(mode);
  const autostart = warm || args.includes('--autostart');
  // `tauri dev` compile lui-même avant d'ouvrir la fenêtre (sa configuration change la clé de
  // compilation) ; la page attend ensuite `VITE_AUDIO_PROBE_SETTLE_MS` avant le premier essai
  // pour que la mesure parte machine calme.
  console.log(`WebAudio : Play/Stop × ${trials} sur « ${output} », capture « ${device} » (≈ 2,5 min après l'ouverture de la fenêtre).`);
  if (!autostart) console.log('Quand la fenêtre « Sonde acoustique WebAudio » s’ouvre : cliquer sur « Démarrer la mesure » (la page attend ensuite 20 s que la machine se calme), puis ne plus toucher à rien.');
  // `--autostart` : seulement WebView2 (Windows) accepte l'option d'autoplay ; sous WebKitGTK / WKWebView la variable est
  // sans effet et un contexte qui reste suspendu est refusé au bout de 8 s (clic requis, relancer sans `--autostart`).
  const env = {
    ...probeEnv(mode),
    ...(warm ? { SS_ARA_DEVICE: '(préchauffage : refus attendu)' } : {}),
    VITE_AUDIO_PROBE: '1',
    VITE_AUDIO_PROBE_SETTLE_MS: '20000',
    ...(autostart ? { VITE_AUDIO_PROBE_AUTOSTART: '1' } : {}),
    ...(autostart && process.platform === 'win32' ? { WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: '--autoplay-policy=no-user-gesture-required' } : {}),
  };
  const appimage = option('appimage', '');
  const piped = ['ignore', 'pipe', 'pipe'];
  const shell = process.platform === 'win32';
  const processes = [];
  if (appimage) {
    // Facultatif, Linux : WebKitGTK de l'AppImage (2.50) à la place de celui du système (2.54), le reste du système inchangé
    // (configuration « WebKit AppImage + GStreamer système »). Le binaire de sonde, déjà
    // compilé par un `webaudio` précédent (profil banc), est lancé directement depuis `<appimage>/usr` : le WebKit de
    // l'AppImage cherche ses processus auxiliaires par un chemin relatif ; la page vient d'un Vite lancé à part.
    const usr = join(resolve(appimage), 'usr');
    const binary = join(tauri, 'target', 'release', 'story-studio');
    if (!existsSync(join(usr, 'lib')) || !existsSync(binary)) { console.log(`REFUSÉ : ${usr}/lib (AppImage extraite par --appimage-extract) ou ${binary} (lancer d'abord un \`webaudio\` normal) introuvable.`); process.exit(2); }
    const libs = join(root, 'run', 'appimage-webkit-libs');
    rmSync(libs, { recursive: true, force: true });
    mkdirSync(libs, { recursive: true });
    for (const file of readdirSync(join(usr, 'lib')).filter(f => /^(libwebkit2gtk|libjavascriptcoregtk|libicu|libjpeg\.so\.8|libwoff2)/.test(f) && f.includes('.so'))) symlinkSync(join(usr, 'lib', file), join(libs, file));
    processes.push(start('npm', ['run', 'dev'], { cwd: repo, env, shell, stdio: piped }));
    for (let i = 0; i < 60; i++) { if (await fetch('http://127.0.0.1:1420').then(r => r.ok, () => false)) break; await new Promise(r => setTimeout(r, 1000)); }
    processes.push(start(binary, [], { cwd: usr, env: { ...env, LD_LIBRARY_PATH: [libs, process.env.LD_LIBRARY_PATH].filter(Boolean).join(':') }, stdio: piped }));
    console.log(`WebKitGTK de l'AppImage : ${libs}`);
  } else {
    processes.push(start('npm', ['run', 'tauri', '--', 'dev', '--release', '--features', 'audio-probe', '--config', 'src-tauri/tauri.e2e.conf.json'],
      { cwd: repo, env, shell, stdio: piped }));
  }
  const app = processes.at(-1);
  try {
    // 25 min : la première compilation de `tauri dev` en release, puis le clic, puis la mesure.
    await deadline(app.done, 25 * MIN, 'délai de 25 min dépassé (fenêtre jamais cliquée ou application bloquée)');
  } catch (error) {
    console.log(String(error.message).slice(-600));
  } finally {
    for (const item of processes.reverse()) await item.kill();
  }
  if (warm) {
    const refused = summaryOf('warm');
    console.log(refused && refused.ok === false ? 'Préchauffage terminé (refus attendu : aucun périphérique de ce nom). Plus rien à compiler pour `webaudio`.' : 'ÉCHEC du préchauffage : l’application n’a pas démarré ou n’a rien écrit (voir ci-dessus).');
    process.exit(refused && refused.ok === false ? 0 : 2);
  }
  process.exit(report('webaudio'));
} else if (command === 'compare') {
  const suffixes = [option('web', label), option('native', label)];
  const [web, native] = [['webaudio', suffixes[0]], ['native', suffixes[1]]]
    .map(([mode, suffix]) => (existsSync(join(dir(mode, suffix), 'probe-summary.json')) && JSON.parse(readFileSync(join(dir(mode, suffix), 'probe-summary.json'), 'utf8')).ok ? analyzeProbe(dir(mode, suffix)) : null));
  if (!web || !native) { console.log('Il faut une mesure `webaudio` ET une mesure `native` réussies (--web <nom> --native <nom> pour les passages étiquetés).'); process.exit(2); }
  const result = compare(web, native);
  writeFileSync(join(root, 'run', `probe-comparaison${suffixes.some(Boolean) ? `-${suffixes.join('_')}` : ''}.json`), JSON.stringify(result, null, 2));
  console.log(describeCompare(result).join('\n'));
} else {
  console.log('Commande : build | warm | check | webaudio [--autostart] [--appimage <dossier>] | native | compare');
  process.exit(2);
}
